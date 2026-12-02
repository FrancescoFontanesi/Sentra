import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAllowedAntigravitySqlitePath, isCredentialOrSecretPath } from '../src/acquisition/paths.js';
import { runHarnessAudit, formatAuditReportMarkdown } from '../src/auditor/report.js';
import { normalizeAntigravityUsage } from '../src/core/normalize.js';
import { ProviderSessionMonitor, selectAntigravitySession } from '../src/core/session-monitor.js';
import { PreventiveMonitor } from '../src/monitoring/monitoring.js';
import { UsageObservatory } from '../src/observatory/observatory.js';
import { discoverAntigravitySources } from '../src/providers/antigravity/discovery.js';
import {
  decodeAntigravityModelUsage,
  decodeAntigravityStepMetadata,
} from '../src/providers/antigravity/proto.js';
import {
  AntigravityQuotaPoller,
  answersQuotaVersion,
  parseAntigravityQuotaPayload,
} from '../src/providers/antigravity/quota-cli.js';
import {
  isAntigravitySqliteAvailable,
  setAntigravitySqliteLoader,
} from '../src/providers/antigravity/sqlite-reader.js';
import { parseWebviewMessage } from '../src/ui/protocol.js';
import { buildSidebarViewModel, buildStatusBarState } from '../src/ui/viewmodel.js';

const FAKE_AGY = path.resolve(process.cwd(), 'test', 'fixtures', 'fake-agy.mjs');
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_SUB = '33333333-3333-4333-8333-333333333333';

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeFieldVarint(field: number, val: number): Buffer {
  return Buffer.from([...encodeVarint((field << 3) | 0), ...encodeVarint(val)]);
}

function encodeFieldBytes(field: number, payload: Buffer): Buffer {
  return Buffer.from([...encodeVarint((field << 3) | 2), ...encodeVarint(payload.length), ...payload]);
}

function makeModelUsageBlob(opts: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  responseId?: string;
}): Buffer {
  const parts: Buffer[] = [encodeFieldVarint(1, 1533)];
  if (opts.input !== undefined) parts.push(encodeFieldVarint(2, opts.input));
  if (opts.output !== undefined) parts.push(encodeFieldVarint(3, opts.output));
  if (opts.cacheWrite !== undefined) parts.push(encodeFieldVarint(4, opts.cacheWrite));
  if (opts.cacheRead !== undefined) parts.push(encodeFieldVarint(5, opts.cacheRead));
  if (opts.responseId) parts.push(encodeFieldBytes(7, Buffer.from(opts.responseId, 'utf8')));
  if (opts.reasoning !== undefined) parts.push(encodeFieldVarint(9, opts.reasoning));
  return Buffer.concat(parts);
}

function writeTranscript(root: string, id: string, lines: unknown[]): string {
  const dir = path.join(root, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(fp, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n', 'utf8');
  // Also write transcript_full.jsonl to verify discovery ignores it.
  fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), '{"type":"IGNORED"}\n', 'utf8');
  return fp;
}

function createConvDb(
  root: string,
  id: string,
  steps: Array<{ idx: number; stepType: number; status: number; usage?: Parameters<typeof makeModelUsageBlob>[0] }>
): string {
  const convDir = path.join(root, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${id}.db`);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)');
  for (const s of steps) {
    const meta = s.usage ? encodeFieldBytes(9, makeModelUsageBlob(s.usage)) : null;
    ins.run(s.idx, s.stepType, s.status, meta);
  }
  db.close();
  return dbPath;
}

function createSummariesDb(
  root: string,
  rows: Array<{
    id: string;
    modified: string;
    workspaceUri?: string;
    parentId?: string;
    nestingDepth?: number;
    agentName?: string;
    status?: string;
  }>
): string {
  fs.mkdirSync(root, { recursive: true });
  const dbPath = path.join(root, 'conversation_summaries.db');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      source TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL DEFAULT '',
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      last_user_input_time DATETIME NOT NULL DEFAULT ''
    );
  `);
  const ins = db.prepare(`
    INSERT INTO conversation_summaries
      (conversation_id, last_modified_time, workspace_uris, status, parent_conversation_id, nesting_depth, agent_name)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(
      r.id,
      r.modified,
      r.workspaceUri ? JSON.stringify([r.workspaceUri]) : '[]',
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.parentId ?? '',
      r.nestingDepth ?? 0,
      r.agentName ?? ''
    );
  }
  db.close();
  return dbPath;
}

test('Antigravity multi-root discovery deduplicates UUIDs, ignores transcript_full.jsonl, and enforces strict SQLite allowlist', async () => {
  const tmp = mkTempDir('sentra-agy-disc-');
  const agyDir = path.join(tmp, 'antigravity');
  const cliDir = path.join(tmp, 'antigravity-cli');
  try {
    const trUnified = writeTranscript(agyDir, UUID_A, [{ type: 'USER_INPUT', step_index: 0, created_at: '2026-11-29T10:00:00Z' }]);
    const trLegacyDup = writeTranscript(cliDir, UUID_A, [{ type: 'USER_INPUT', step_index: 0, created_at: '2026-11-28T10:00:00Z' }]);
    writeTranscript(cliDir, UUID_B, [{ type: 'USER_INPUT', step_index: 0, created_at: '2026-11-29T11:00:00Z' }]);
    // Make unified newer than legacy for UUID_A
    fs.utimesSync(trLegacyDup, new Date('2026-11-28T10:00:00Z'), new Date('2026-11-28T10:00:00Z'));
    fs.utimesSync(trUnified, new Date('2026-11-29T10:00:00Z'), new Date('2026-11-29T10:00:00Z'));

    const sources = await discoverAntigravitySources({ agyDir, agyCliDir: cliDir });
    const transcripts = sources.filter((s) => s.kind === 'transcript');
    assert.equal(transcripts.length, 2, 'Both unified UUID_A and legacy-only UUID_B discovered, UUID_A deduplicated');
    assert.equal(transcripts.find((s) => s.logicalKey.endsWith(UUID_A))?.path, trUnified);
    assert.ok(sources.every((s) => !s.path.endsWith('transcript_full.jsonl')));

    // Narrow SQLite allowlist vs general denylist
    assert.equal(isCredentialOrSecretPath(path.join(agyDir, 'conversation_summaries.db')), true, 'Global denylist preserved');
    assert.equal(isAllowedAntigravitySqlitePath(path.join(agyDir, 'conversation_summaries.db'), [agyDir, cliDir]), true);
    assert.equal(isAllowedAntigravitySqlitePath(path.join(agyDir, 'conversations', `${UUID_A}.db`), [agyDir, cliDir]), true);
    assert.equal(isAllowedAntigravitySqlitePath(path.join(agyDir, 'conversations', 'not-a-uuid.db'), [agyDir, cliDir]), false);
    assert.equal(isAllowedAntigravitySqlitePath(path.join(tmp, 'other', 'conversation_summaries.db'), [agyDir, cliDir]), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity Protobuf decoder and token normalization handle malformed inputs and P2/OQ1 semantics', () => {
  assert.equal(decodeAntigravityModelUsage(Buffer.from([0xff, 0xff, 0xff])), undefined);
  assert.equal(decodeAntigravityStepMetadata(Buffer.from([0x0a, 0x99])), undefined);

  const blob = makeModelUsageBlob({ input: 2000, cacheRead: 18000, output: 500, reasoning: 200, responseId: 'resp_abc123' });
  const decoded = decodeAntigravityModelUsage(blob);
  assert.deepEqual(decoded, {
    modelEnum: 1533,
    inputTokens: 2000,
    outputTokens: 500,
    cacheReadTokens: 18000,
    responseId: 'resp_abc123',
    reasoningTokens: 200,
  });

  // P2: missing cache_write stays undefined (never 0); reasoning included in output; OQ1 no contextWindow
  const norm = normalizeAntigravityUsage({
    input_tokens: 2000,
    cache_read_tokens: 18000,
    output_tokens: 500,
    reasoning_tokens: 200,
  });
  assert.ok(norm);
  assert.equal(norm.uncachedInputTokens, 2000);
  assert.equal(norm.cacheReadTokens, 18000);
  assert.equal(norm.cacheWriteTokens, undefined);
  assert.equal(norm.totalInputTokens, 20000);
  assert.equal(norm.outputTokens, 500);
  assert.equal(norm.reasoningTokens, 200);
  assert.equal(norm.totalTokens, 20500);
});

test('Antigravity session monitor: P1 late SQLite enrichment without duplication, P3 row updates, P4 subagents, P5 CHECKPOINT compaction', async () => {
  if (!isAntigravitySqliteAvailable()) return;
  const tmp = mkTempDir('sentra-agy-mon-');
  const agyDir = path.join(tmp, 'antigravity');
  try {
    createSummariesDb(agyDir, [
      { id: UUID_A, modified: '2026-11-29 12:00:00+00:00', workspaceUri: 'file:///f:/Sentra' },
      { id: UUID_SUB, modified: '2026-11-29 12:01:00+00:00', parentId: UUID_A, nestingDepth: 1, agentName: 'browser' },
    ]);
    writeTranscript(agyDir, UUID_A, [
      'MALFORMED_JSON_LINE',
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, status: 'DONE', created_at: '2026-11-29T12:00:00Z' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, status: 'DONE', created_at: '2026-11-29T12:00:05Z', model: 'gemini-4-neon-medium', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 400 },
      { type: 'CHECKPOINT', source: 'SYSTEM', step_index: 2, status: 'IN_PROGRESS', created_at: '2026-11-29T12:00:10Z', input_tokens: 99999, output_tokens: 100 },
      { type: 'CHECKPOINT', source: 'SYSTEM', step_index: 3, status: 'DONE', created_at: '2026-11-29T12:00:12Z', input_tokens: 80000, cache_read_tokens: 0, output_tokens: 500 },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 4, status: 'DONE', created_at: '2026-11-29T12:00:20Z', model: 'gemini-4-neon-medium', input_tokens: 3000, cache_read_tokens: 12000, output_tokens: 600 },
    ]);
    writeTranscript(agyDir, UUID_SUB, [
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, status: 'DONE', created_at: '2026-11-29T12:01:00Z', model: 'gemini-4-neon-medium', input_tokens: 5000, cache_read_tokens: 0, output_tokens: 200 },
    ]);

    const mon = new ProviderSessionMonitor('antigravity', {
      agyDir,
      agyCliDir: path.join(tmp, 'none'),
      selectionPolicy: 'activity_first',
      nowMs: () => Date.parse('2026-11-29T12:02:00Z'),
    });

    // First refresh: JSONL only (no conversation DB yet)
    const r1 = await mon.refresh();
    assert.equal(r1.selection.sessionId, UUID_A, 'Subagent never promoted to primary even with newer timestamp');
    assert.equal(r1.selection.roleUnverified, undefined);
    const primary1 = mon.currentState.sessions[`antigravity:${UUID_A}`]!;
    assert.equal(primary1.directInferenceIds.length, 2, 'P5: CHECKPOINT did not pollute agentic inferences');
    const compactions = Object.values(mon.currentState.lifecycleEvents).filter((e) => e.kind === 'compaction');
    assert.equal(compactions.length, 1, 'P5: only DONE checkpoint emitted compaction marker');
    assert.equal(primary1.childSessionIds.length, 1, 'P4: subagent linked to parent');

    // Second refresh: SQLite conversation DB appears later with response_id + reasoning_tokens (P1)
    createConvDb(agyDir, UUID_A, [
      { idx: 1, stepType: 15, status: 3, usage: { input: 10000, cacheRead: 0, output: 400, reasoning: 150, responseId: 'resp_step1' } },
      { idx: 4, stepType: 15, status: 3, usage: { input: 3000, cacheRead: 12000, output: 600, reasoning: 250, responseId: 'resp_step4' } },
    ]);
    await mon.refresh();
    const primary2 = mon.currentState.sessions[`antigravity:${UUID_A}`]!;
    assert.equal(primary2.directInferenceIds.length, 2, 'P1: enriched without duplicating inferences');
    assert.ok(mon.currentState.inferences['antigravity:resp:resp_step1'], 'P1: promoted to canonical responseId key');
    assert.equal(mon.currentState.inferences['antigravity:resp:resp_step1']!.tokens.reasoningTokens, 150);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity JSONL-only fallback (when node:sqlite unavailable) sets roleUnverified (P4)', async () => {
  const tmp = mkTempDir('sentra-agy-nosql-');
  const agyDir = path.join(tmp, 'antigravity');
  try {
    writeTranscript(agyDir, UUID_A, [
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, status: 'DONE', created_at: '2026-11-29T12:00:05Z', model: 'gemini-4-neon-medium', input_tokens: 10000, cache_read_tokens: 0, output_tokens: 400 },
    ]);
    setAntigravitySqliteLoader(() => null);
    const sel = await selectAntigravitySession({ agyDir, agyCliDir: path.join(tmp, 'none'), selectionPolicy: 'activity_first' });
    assert.equal(sel.sessionId, UUID_A);
    assert.equal(sel.roleUnverified, true);
  } finally {
    setAntigravitySqliteLoader(undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity Subscription Quota CLI: version gate, groups, env sanitization, errors, TTL, and dispose', async () => {
  assert.equal(answersQuotaVersion('1.1.10'), false);
  assert.equal(answersQuotaVersion('1.1.11'), true);
  assert.equal(answersQuotaVersion('1.5.16'), true);
  assert.equal(answersQuotaVersion('unknown'), false);

  // Valid multi-group payload + epoch 0 / invalid reset_time safety
  const pOk = new AntigravityQuotaPoller({
    executable: process.execPath,
    launcherArgs: [FAKE_AGY],
    env: { ...process.env, FAKE_AGY_MODE: 'check_env', GEMINI_API_KEY: 'secret-should-strip', OPENAI_API_KEY: 'secret2' },
    nowMs: () => Date.parse('2026-11-29T12:00:00Z'),
  });
  await pOk.maybePoll();
  const latest = pOk.getLatest();
  assert.ok(latest, 'Quota parsed and API keys stripped');
  assert.equal(latest.groups.length, 2);
  assert.equal(latest.groups[0]!.name, 'Gemini Models');
  assert.equal(latest.groups[0]!.buckets.find((b) => b.windowId === '5h')?.usedPercent, 85);
  assert.equal(latest.groups[1]!.name, 'Claude and GPT models');
  assert.equal(latest.groups[1]!.buckets.find((b) => b.windowId === 'weekly')?.resetsAtMs, undefined, 'Epoch 0 not treated as expired reset');
  assert.equal(latest.groups[1]!.buckets.find((b) => b.windowId === '5h')?.resetsAtMs, undefined, 'Invalid date ignored');
  // TTL skips immediate re-poll
  assert.equal(pOk.maybePoll(), undefined);
  pOk.dispose();

  // Incompatible version (< 1.1.11) rejected
  const pOld = new AntigravityQuotaPoller({
    executable: process.execPath,
    launcherArgs: [FAKE_AGY],
    env: { ...process.env, FAKE_AGY_VERSION: '1.1.10' },
  });
  await pOld.maybePoll();
  assert.equal(pOld.getLatest(), undefined);
  assert.equal(pOld.getLastError(), 'agy_version_incompatible');
  pOld.dispose();

  // num_turns !== 0 rejected
  const pTurns = new AntigravityQuotaPoller({
    executable: process.execPath,
    launcherArgs: [FAKE_AGY],
    env: { ...process.env, FAKE_AGY_MODE: 'nonzero_turns' },
  });
  await pTurns.maybePoll();
  assert.equal(pTurns.getLatest(), undefined);
  assert.equal(pTurns.getLastError(), 'agy_quota_invalid_payload');
  pTurns.dispose();

  // Disabled control flag never polls
  const pDisabled = new AntigravityQuotaPoller({
    enabled: false,
    executable: process.execPath,
    launcherArgs: [FAKE_AGY],
  });
  assert.equal(pDisabled.maybePoll(), undefined);
  pDisabled.dispose();

  // Timeout & dispose during slow call
  const pSlow = new AntigravityQuotaPoller({
    executable: process.execPath,
    launcherArgs: [FAKE_AGY],
    env: { ...process.env, FAKE_AGY_MODE: 'slow' },
    timeoutMs: 120,
  });
  await pSlow.maybePoll();
  assert.equal(pSlow.getLastError(), 'timeout');
  pSlow.dispose();

  const pDispose = new AntigravityQuotaPoller({
    executable: process.execPath,
    launcherArgs: [FAKE_AGY],
    env: { ...process.env, FAKE_AGY_MODE: 'slow' },
    timeoutMs: 10_000,
  });
  const pending = pDispose.maybePoll();
  pDispose.dispose();
  await pending;
  assert.equal(pDispose.getLatest(), undefined);

  // Direct payload parser edge checks
  assert.equal(parseAntigravityQuotaPayload('bad'), null);
});

test('UsageObservatory + PreventiveMonitor + ViewModel + StatusBar integrate Antigravity with quota groups & OQ1', async () => {
  const tmp = mkTempDir('sentra-agy-obs-');
  const agyDir = path.join(tmp, 'antigravity');
  try {
    writeTranscript(agyDir, UUID_A, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, status: 'DONE', created_at: '2026-11-29T12:00:00Z' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, status: 'DONE', created_at: '2026-11-29T12:00:05Z', model: 'gemini-4-neon-medium', input_tokens: 50000, cache_read_tokens: 0, output_tokens: 400 },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 2, status: 'DONE', created_at: '2026-11-29T12:00:15Z', model: 'gemini-4-neon-medium', input_tokens: 20000, cache_read_tokens: 80000, output_tokens: 500 },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 3, status: 'DONE', created_at: '2026-11-29T12:00:25Z', model: 'gemini-4-neon-medium', input_tokens: 40000, cache_read_tokens: 110000, output_tokens: 600 },
    ]);

    const nowMs = () => Date.parse('2026-11-29T12:01:00Z');
    const obs = new UsageObservatory({
      nowMs,
      codex: { codexHome: path.join(tmp, 'no-codex') },
      claude: { claudeConfigDir: path.join(tmp, 'no-claude'), claudeJsonPath: path.join(tmp, 'no-claude.json') },
      antigravity: {
        agyDir,
        agyCliDir: path.join(tmp, 'no-cli'),
        quota: {
          executable: process.execPath,
          launcherArgs: [FAKE_AGY],
          env: { ...process.env, FAKE_AGY_REM_5H: '0.15' },
        },
      },
    });
    const mon = new PreventiveMonitor(obs);

    await obs.refreshAll();
    // Wait briefly for the non-blocking background fake-agy CLI to settle
    await new Promise((r) => setTimeout(r, 400));

    const snap = obs.getSnapshot();
    const agySnap = snap.providers.antigravity;
    assert.equal(agySnap.identity.sessionId, `antigravity:${UUID_A}`);
    assert.equal(agySnap.context.currentContextTokens, 150000);
    assert.equal(agySnap.context.contextWindowTokens, undefined, 'OQ1: contextWindowTokens stays undefined');
    assert.equal(agySnap.subscription.categories?.length, 2, 'Both Antigravity quota groups preserved');

    const monSnap = mon.getSnapshot();
    const agyAlerts = monSnap.providers.antigravity.alerts;
    assert.equal(agyAlerts.find((a) => a.ruleId === 'context_pressure')?.state, 'not_evaluable');
    assert.equal(agyAlerts.find((a) => a.ruleId === 'context_growth')?.state, 'active');
    const qAlert = agyAlerts.find((a) => a.ruleId === 'quota_pressure' && a.quotaWindowId === '5h' && a.quotaCategory === 'Gemini Models');
    assert.equal(qAlert?.state, 'active');
    assert.equal(qAlert?.severity, 'warning');

    // PF-004: Manual contextCapacity enables context_pressure live on Antigravity too, and null restores not_evaluable.
    obs.setContextCapacity({ antigravity: 180_000 });
    assert.equal(obs.getProviderSnapshot('antigravity').context.contextWindowTokens, 180_000);
    assert.equal(mon.getProviderSnapshot('antigravity').alerts.find((a) => a.ruleId === 'context_pressure')?.state, 'active');
    assert.equal(mon.getProviderSnapshot('antigravity').alerts.find((a) => a.ruleId === 'context_pressure')?.severity, 'warning');
    obs.setContextCapacity({ antigravity: null });
    assert.equal(obs.getProviderSnapshot('antigravity').context.contextWindowTokens, undefined);
    assert.equal(mon.getProviderSnapshot('antigravity').alerts.find((a) => a.ruleId === 'context_pressure')?.state, 'not_evaluable');

    // ViewModel & Context Budget (uncapped) + 3-provider StatusBar + Protocol
    const sbVm = buildSidebarViewModel(snap, monSnap, 'antigravity', 100_000);
    assert.ok(sbVm.context && sbVm.subscription);
    assert.equal(sbVm.context.budget.enabled, true);
    assert.equal(sbVm.context.budget.currentExcessTokens, 50_000);
    assert.equal(sbVm.context.windowUnavailableReason, 'WINDOW N/A · NOT CONFIGURED');
    assert.ok(sbVm.subscription.windows.some((w) => w.label.includes('Gemini Models') && w.label.includes('5H')));
    assert.ok(sbVm.subscription.windows.some((w) => w.label.includes('Claude and GPT models')));

    const bar = buildStatusBarState(snap, monSnap);
    assert.ok(bar.tooltip.includes('AGY:'));
    assert.deepEqual(parseWebviewMessage({ type: 'selectProvider', provider: 'antigravity' }), {
      type: 'selectProvider',
      provider: 'antigravity',
    });
    assert.deepEqual(parseWebviewMessage({ type: 'runAudit', providers: ['codex', 'claude', 'antigravity'] }), {
      type: 'runAudit',
      providers: ['codex', 'claude', 'antigravity'],
    });

    // Global Subscription Quota toggle: disabling clears quota windows & suppresses quota_pressure alerts live.
    obs.setSubscriptionQuotaEnabled(false);
    await obs.refreshAll();
    const disabledSnap = obs.getSnapshot();
    const disabledMon = mon.getSnapshot();
    for (const pid of ['codex', 'claude', 'antigravity'] as const) {
      assert.equal(disabledSnap.providers[pid].subscription.disabled, true);
      assert.equal(disabledMon.providers[pid].alerts.some((a) => a.ruleId === 'quota_pressure'), false);
    }
    const disabledSb = buildSidebarViewModel(disabledSnap, disabledMon, 'antigravity', 100_000);
    assert.ok(disabledSb.subscription);
    assert.equal(disabledSb.subscription.disabled, true);
    assert.equal(disabledSb.subscription.windows.length, 0);

    // Re-enabling restores quota state cleanly.
    obs.setSubscriptionQuotaEnabled(true);
    await obs.refreshAll();
    const reEnabledSnap = obs.getSnapshot();
    assert.equal(reEnabledSnap.providers.antigravity.subscription.disabled, undefined);
    assert.equal(reEnabledSnap.providers.antigravity.subscription.categories?.length, 2);

    mon.dispose();
    obs.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity Harness Auditor covers 7 categories, plugin overrides, P6 exposure, and compact Markdown', async () => {
  const tmp = mkTempDir('sentra-agy-aud-');
  const home = path.join(tmp, 'home');
  const ws = path.join(tmp, 'workspace');
  const agyDir = path.join(home, '.gemini', 'antigravity');
  const cfgDir = path.join(home, '.gemini', 'config');
  try {
    fs.mkdirSync(path.join(cfgDir, 'plugins', 'demo-plug', 'skills', 'plug-skill'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ plugins: { 'demo-plug': { enabled: true } } }));
    fs.writeFileSync(path.join(cfgDir, 'mcp_config.json'), JSON.stringify({
      mcpServers: { 'basic-memory': { command: 'uvx', args: ['basic-memory'], env: { API_TOKEN: 'secret' } } },
    }));
    fs.writeFileSync(path.join(cfgDir, 'plugins', 'demo-plug', 'plugin.json'), JSON.stringify({ name: 'demo-plug', disabled: true }));
    fs.writeFileSync(path.join(cfgDir, 'plugins', 'demo-plug', 'skills', 'plug-skill', 'SKILL.md'), '---\nname: plug-skill\n---\n# Body\n');
    fs.writeFileSync(path.join(ws, 'GEMINI.md'), '# Project Rules\n');
    fs.writeFileSync(path.join(ws, '.agents', 'hooks.json'), JSON.stringify({
      'lint-hook': { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] },
    }));
    writeTranscript(agyDir, UUID_A, [
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, status: 'DONE', created_at: '2026-11-29T12:00:05Z', model: 'gemini-4-neon-medium', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [{ name: 'mcp_basic_memory_search' }] },
    ]);

    const report = await runHarnessAudit({
      providers: ['antigravity'],
      workspace: ws,
      homeDir: home,
      antigravityDir: agyDir,
      antigravityCliDir: path.join(home, '.gemini', 'antigravity-cli'),
      antigravityConfigDir: cfgDir,
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '150000' },
    });

    const sec = report.providers.antigravity;
    assert.ok(sec);
    const plug = sec.inventory.find((c) => c.category === 'plugin' && c.name === 'demo-plug');
    assert.equal(plug?.lifecycle.enabled, 'enabled', 'config.json overrides plugin.json#disabled');
    const mcp = sec.inventory.find((c) => c.category === 'mcp_server' && c.name === 'basic-memory');
    assert.equal(mcp?.lifecycle.exposedToModel, 'unknown', 'P6: exposure not inferred from static config/cache');
    assert.equal(mcp?.lifecycle.invokedInRuntime, 'observed');
    assert.ok(sec.inventory.some((c) => c.category === 'hook'));
    assert.ok(sec.inventory.some((c) => c.category === 'skill'));
    assert.ok(sec.inventory.some((c) => c.category === 'instruction_file'));
    const routing = sec.inventory.find((c) => c.category === 'provider_routing');
    assert.ok(routing && (routing.details as { routingEnvVarNames: string[] }).routingEnvVarNames.includes('AGY_CLI_AUTO_COMPACT_OVERRIDE'));

    const md = formatAuditReportMarkdown(report);
    assert.ok(md.includes('| Antigravity |'), 'OQ4: Antigravity section displays Antigravity name in Markdown');
    assert.ok(!md.includes('| Claude Code |'), 'OQ4: Antigravity-only report must not mislabel section as Claude Code');
    assert.ok(!md.includes('secret'), 'Secrets never leaked into Markdown report');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
