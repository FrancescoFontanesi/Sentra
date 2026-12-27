import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildAuditSummaryViewModel } from '../src/ui/viewmodel.js';
import * as reportApi from '../src/auditor/report.js';
import type { AuditOptions } from '../src/auditor/types.js';

const T0 = '2026-12-06T10:00:00Z';
const T1 = '2026-12-06T10:01:00Z';
const T2 = '2026-12-06T10:02:00Z';

test('passive first input remains distinct from last input, native totals and uncalibrated estimates', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [
      { type: 'token_usage_record', timestamp: T2, payload: { session_id: 'primary', thread_id: 'primary', response_id: 'r2', usage: { input_tokens: 30000, cached_input_tokens: 20000, output_tokens: 10, reasoning_output_tokens: 5 } } },
      { type: 'token_usage_record', timestamp: T0, payload: { session_id: 'other', thread_id: 'other', response_id: 'foreign', usage: { input_tokens: 1 } } },
      { type: 'token_usage_record', timestamp: T0, payload: { session_id: 'primary', thread_id: 'child', response_id: 'sub', usage: { input_tokens: 2 } } },
    ]));
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const context = report.providers.codex!.runtime.context!;
    const first = Reflect.get(context, 'firstObservedInput');
    assert.ok(first, 'a passive first-observed candidate must be exposed');
    assert.equal(first.status, 'candidate');
    assert.equal(first.isVerifiedInitialContext, false);
    assert.equal(first.sessionId, 'primary');
    assert.equal(first.model, 'gpt-test');
    assert.equal(first.directInferenceCount, 2);
    assert.equal(first.observedAt, Date.parse(T1));
    assert.deepEqual(first.tokens, { input: 20000, uncachedInput: 10000, cacheRead: 10000, cacheWrite: null, output: 1000, reasoning: null, total: 21000 });
    assert.ok(first.limitations.includes('session_start_and_transcript_completeness_unverified'));
    assert.ok(first.limitations.includes('multiple_direct_inferences_observed'));
    assert.equal(context.currentInputTokens, 30000);
    const compact = reportApi.buildCompactAuditReport(report);
    assert.equal(Reflect.get(compact.providers[0]!.initialContext!, 'calibration'), 'not_empirically_validated');
    assert.match(reportApi.formatCompactAuditReportMarkdown(compact), /not empirically calibrated/i);
    assert.match(reportApi.formatCompactAuditReportMarkdown(compact), /first observed input/i);
  } finally { f.close(); }
});

test('native snapshots without direct requests cannot supply a passive first input', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace).filter((_, i) => i !== 2));
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const first = Reflect.get(report.providers.codex!.runtime.context!, 'firstObservedInput');
    assert.ok(first);
    assert.equal(first.status, 'unavailable');
    assert.equal(first.tokens, null);
    assert.equal(first.directInferenceCount, 0);
  } finally { f.close(); }
});

test('missing ordering and conflicting first counters suppress a passive initial candidate', async () => {
  const f = fixture();
  try {
    for (const extra of [
      { type: 'token_usage_record', payload: { session_id: 'primary', thread_id: 'primary', response_id: 'missing-time', usage: { input_tokens: 3 } } },
      { type: 'token_usage_record', timestamp: T1, payload: { session_id: 'primary', thread_id: 'primary', response_id: 'r1', usage: { input_tokens: 3 } } },
      { type: 'token_usage_record', timestamp: T1, payload: { session_id: 'primary', thread_id: 'primary', response_id: 'tied', usage: { input_tokens: 3 } } },
    ]) {
      f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [extra]));
      const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
      const first = Reflect.get(report.providers.codex!.runtime.context!, 'firstObservedInput');
      assert.ok(first);
      assert.equal(first.status, 'unavailable');
      assert.equal(first.tokens, null);
      assert.equal(first.isVerifiedInitialContext, false);
    }
  } finally { f.close(); }
});

test('compaction before the earliest recorded input stays explicit and does not certify initial context', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', [
      codexRecords(f.workspace)[0], { type: 'compacted', timestamp: T0, payload: {} }, ...codexRecords(f.workspace).slice(1),
    ]);
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const first = Reflect.get(report.providers.codex!.runtime.context!, 'firstObservedInput');
    assert.ok(first);
    assert.ok(first.tokens);
    assert.equal(first.tokens.input, 20000);
    assert.equal(first.isVerifiedInitialContext, false);
    assert.ok(first.limitations.includes('compaction_before_or_unordered_with_first_observation'));
  } finally { f.close(); }
});

test('aggregated server iterations and malformed first counters cannot masquerade as one initial request', async () => {
  const f = fixture();
  try {
    for (const usage of [
      { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10, iterations: [{ type: 'message' }, { type: 'message' }] },
      { input_tokens: -1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 10 },
    ]) {
      f.write('.claude/projects/repo/claude-primary.jsonl', [
        { type: 'user', sessionId: 'claude-primary', uuid: 'u1', cwd: f.workspace, timestamp: T0, message: { content: 'PRIVATE' } },
        { type: 'assistant', sessionId: 'claude-primary', uuid: 'a1', requestId: 'r1', timestamp: T1, message: { id: 'm1', model: 'test', content: [], usage } },
      ]);
      const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['claude'] });
      const first = report.providers.claude!.runtime.context!.firstObservedInput;
      assert.equal(first.status, 'unavailable');
      assert.equal(first.tokens, null);
    }
  } finally { f.close(); }
});

test('a later successful request never replaces an earlier unmeasured or synthetic failed request', async () => {
  const f = fixture();
  try {
    for (const failed of [
      { type: 'assistant', sessionId: 'claude-primary', uuid: 'failed', requestId: 'r0', timestamp: T0, isApiErrorMessage: true, message: { id: 'm0', model: '<synthetic>', content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: 'assistant', sessionId: 'claude-primary', uuid: 'missing', requestId: 'r0', timestamp: T0, message: { id: 'm0', model: 'test', content: [] } },
    ]) {
      f.write('.claude/projects/repo/claude-primary.jsonl', [
        { type: 'user', sessionId: 'claude-primary', uuid: 'u1', cwd: f.workspace, timestamp: T0, message: { content: 'PRIVATE' } },
        failed,
        { type: 'assistant', sessionId: 'claude-primary', uuid: 'a1', requestId: 'r1', timestamp: T1, message: { id: 'm1', model: 'test', content: [], usage: { input_tokens: 100, output_tokens: 10 } } },
      ]);
      const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['claude'] });
      assert.equal(report.providers.claude!.runtime.context!.firstObservedInput.status, 'unavailable');
    }
  } finally { f.close(); }
});

test('malformed native cache fields cannot disappear into an apparently valid first input', async () => {
  const f = fixture();
  try {
    f.write('.claude/projects/repo/claude-primary.jsonl', [
      { type: 'user', sessionId: 'claude-primary', uuid: 'u1', cwd: f.workspace, timestamp: T0, message: { content: 'PRIVATE' } },
      { type: 'assistant', sessionId: 'claude-primary', uuid: 'a1', requestId: 'r1', timestamp: T1, message: { id: 'm1', model: 'test', content: [], usage: { input_tokens: 100, cache_read_input_tokens: 'bad', output_tokens: 10 } } },
    ]);
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', [
      ...codexRecords(f.workspace).slice(0, 2),
      { type: 'token_usage_record', timestamp: T1, payload: { session_id: 'primary', thread_id: 'primary', response_id: 'r1', usage: { input_tokens: 100, cached_input_tokens: 'bad', output_tokens: 10 } } },
    ]);
    const id = '11111111-1111-4111-8111-111111111111';
    f.write(`.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`, [
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: 1, created_at: T1, model: 'test', input_tokens: 100, cache_read_tokens: 'bad', output_tokens: 10 },
    ]);
    const report = await reportApi.runHarnessAudit(f.options);
    for (const provider of ['codex', 'claude', 'antigravity'] as const) {
      assert.equal(report.providers[provider]!.runtime.context!.firstObservedInput.status, 'unavailable', provider);
    }
  } finally { f.close(); }
});

test('server iterations introduced by a later duplicate invalidate the first input candidate', async () => {
  const f = fixture();
  try {
    const assistant = { type: 'assistant', sessionId: 'claude-primary', uuid: 'a1', requestId: 'r1', timestamp: T1, message: { id: 'm1', model: 'test', content: [], usage: { input_tokens: 100, output_tokens: 10 } } };
    f.write('.claude/projects/repo/claude-primary.jsonl', [
      { type: 'user', sessionId: 'claude-primary', uuid: 'u1', cwd: f.workspace, timestamp: T0, message: { content: 'PRIVATE' } },
      assistant,
      { ...assistant, uuid: 'a2', timestamp: T2, message: { ...assistant.message, usage: { ...assistant.message.usage, iterations: [{ type: 'message' }, { type: 'message' }] } } },
    ]);
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['claude'] });
    assert.equal(report.providers.claude!.runtime.context!.firstObservedInput.status, 'unavailable');
  } finally { f.close(); }
});

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-context-'));
  const workspace = path.join(home, 'repo');
  fs.mkdirSync(workspace);
  const options: AuditOptions = {
    claudeContext: {enabled: false}, codexContext: {enabled: false},
    homeDir: home, workspace, codexHome: path.join(home, '.codex'),
    claudeConfigDir: path.join(home, '.claude'), claudeJsonPath: path.join(home, '.claude.json'),
    antigravityDir: path.join(home, '.gemini', 'antigravity'),
    antigravityCliDir: path.join(home, '.gemini', 'antigravity-cli'),
    antigravityConfigDir: path.join(home, '.config', 'antigravity'),
    managedCodexDirs: [], managedClaudeDirs: [], env: {}, checkPidLiveness: false,
    nowMs: () => Date.parse('2026-12-06T10:03:00Z'),
  };
  const write = (relative: string, value: string | object[]) => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : value.map((v) => JSON.stringify(v)).join('\n') + '\n');
    return file;
  };
  return { home, workspace, options, write, close: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function codexRecords(workspace: string, extra: object[] = []) {
  return [
    { type: 'session_meta', timestamp: T0, payload: { id: 'primary', cwd: workspace, cli_version: '0.164.0', base_instructions: 'PRIVATE_BASE_TEXT' } },
    { type: 'turn_context', timestamp: T0, payload: { turn_id: 'turn-1', model: 'gpt-test' } },
    { type: 'token_usage_record', timestamp: T1, payload: { session_id: 'primary', thread_id: 'primary', response_id: 'r1', usage: { input_tokens: 20000, cached_input_tokens: 10000, output_tokens: 1000, total_tokens: 21000 } } },
    { type: 'event_msg', timestamp: T1, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 20000, output_tokens: 1000, total_tokens: 21000 }, total_token_usage: { input_tokens: 90000, output_tokens: 5000, total_tokens: 95000 }, model_context_window: 100000 } } },
    ...extra,
  ];
}

test('audit context keeps the selected native session, Observatory input and native Codex status distinct without writes', async () => {
  const f = fixture();
  try {
    const file = f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace));
    f.write('.codex/sessions/2026/12/06/rollout-other.jsonl', [
      { type: 'session_meta', timestamp: T2, payload: { id: 'other', cwd: path.join(f.home, 'elsewhere'), cli_version: '0.164.0' } },
      { type: 'token_usage_record', timestamp: T2, payload: { session_id: 'other', thread_id: 'other', response_id: 'r2', usage: { input_tokens: 99000, output_tokens: 1 } } },
    ]);
    const before = { hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), mtime: fs.statSync(file).mtimeMs };
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'], contextCapacity: { codex: 200000 } });
    const c = report.providers.codex!.runtime.context;
    assert.ok(c, 'the audited session must carry context evidence');
    assert.equal(c.sessionId, 'primary');
    assert.equal(c.model, 'gpt-test');
    assert.equal(c.currentInputTokens, 20000);
    assert.equal(c.capacityTokens, 200000);
    assert.equal(c.capacitySource, 'manual');
    assert.equal(c.occupancyPercent, 10);
    assert.equal(c.observedAt, Date.parse(T1));
    assert.ok(c.native);
    assert.equal(c.native.usedTokens, 21000, 'native status uses last total, not cumulative or Observatory input');
    assert.equal(c.native.windowTokens, 100000);
    assert.equal(c.native.remainingPercent, 90, 'pinned Codex formula excludes its 12k baseline');
    assert.equal(c.native.source, 'codex.token_count.last_token_usage');
    assert.equal(c.native.provenance, 'native');
    assert.equal(JSON.stringify(c).includes('PRIVATE_BASE_TEXT'), false);
    assert.deepEqual({ hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), mtime: fs.statSync(file).mtimeMs }, before);
  } finally { f.close(); }
});

test('compaction invalidates claims of current input/native status until a later direct inference', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [{ type: 'compacted', timestamp: T2, payload: {} }]));
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const c = report.providers.codex!.runtime.context;
    assert.ok(c);
    assert.equal(c.currentInputTokens, 20000, 'last known input remains available as historical evidence');
    assert.equal(c.availability, 'partial');
    assert.equal(c.isCurrent, false);
    assert.ok(c.native);
    assert.equal(c.native.isCurrent, false);
    assert.ok(c.limitations.includes('compaction_after_measurement'));
    assert.equal(c.capacityTokens, null);
    assert.equal(c.occupancyPercent, null);
  } finally { f.close(); }
});

test('Claude audit includes cache buckets once and never invents a detailed native breakdown', async () => {
  const f = fixture();
  try {
    f.write('.claude/projects/repo/claude-primary.jsonl', [
      { type: 'user', sessionId: 'claude-primary', uuid: 'u1', cwd: f.workspace, version: '2.1.318', timestamp: T0, message: { content: 'PRIVATE_USER_TEXT' } },
      { type: 'assistant', sessionId: 'claude-primary', uuid: 'a1', requestId: 'r1', timestamp: T1, message: { id: 'm1', model: 'claude-test', content: [], usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, output_tokens: 40 } } },
      { type: 'assistant', sessionId: 'claude-primary', uuid: 'a2', requestId: 'r1', timestamp: T1, message: { id: 'm1', model: 'claude-test', content: [], usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, output_tokens: 40 } } },
    ]);
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['claude'] });
    const c = report.providers.claude!.runtime.context;
    assert.ok(c);
    assert.equal(c.currentInputTokens, 800);
    assert.equal(c.sessionId, 'claude-primary');
    assert.equal(c.native, null);
    assert.equal(c.firstObservedInput.directInferenceCount, 1, 'assistant content blocks are one request');
    assert.deepEqual(c.firstObservedInput.tokens, { input: 800, uncachedInput: 100, cacheRead: 500, cacheWrite: 200, output: 40, reasoning: null, total: 840 });
    const section = reportApi.buildContextOptimizationReport(report).providers[0]!;
    assert.ok(section.breakdown.every((row) => row.tokens === null && row.provenance === 'unknown'));
    assert.equal(JSON.stringify(section).includes('PRIVATE_USER_TEXT'), false);
  } finally { f.close(); }
});

test('Antigravity audit reuses primary transcript usage and separates checkpoint from current observations', async () => {
  const f = fixture();
  try {
    const id = '11111111-1111-4111-8111-111111111111';
    f.write(`.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`, [
      { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', step_index: 1, created_at: T1, model: 'gemini-test', input_tokens: 1000, cache_read_tokens: 200, output_tokens: 100 },
      { type: 'CHECKPOINT', status: 'DONE', step_index: 2, created_at: T2 },
    ]);
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['antigravity'] });
    const c = report.providers.antigravity!.runtime.context;
    assert.ok(c);
    assert.equal(c.sessionId, id);
    assert.equal(c.currentInputTokens, 1200, 'reuse Observatory normalization: 1000 uncached + 200 cache read');
    assert.equal(c.firstObservedInput.tokens?.input, 1200);
    assert.equal(c.firstObservedInput.isVerifiedInitialContext, false);
    assert.equal(c.isCurrent, false);
    assert.equal(c.native, null);
  } finally { f.close(); }
});

test('context optimization estimates instruction text separately from unknown categories and duplicate filesystem bytes', async () => {
  const f = fixture();
  try {
    f.write('.codex/AGENTS.md', 'same instructions\n');
    f.write('repo/AGENTS.md', 'same instructions\n');
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const view = reportApi.buildContextOptimizationReport(report);
    const section = view.providers[0]!;
    assert.equal(section.context, null);
    assert.equal(section.breakdown.length, 10);
    const instructions = section.breakdown.find((row) => row.category === 'instructions_rules_memory')!;
    assert.equal(instructions.provenance, 'estimated');
    assert.ok(instructions.tokens !== null && instructions.tokens > 0);
    assert.ok(section.breakdown.filter((row) => row.category !== 'instructions_rules_memory').every((row) => row.tokens === null));
    assert.equal(section.totalTokenSavings, null);
    const duplicate = section.opportunities.find((o) => o.kind === 'exact_content_duplicate');
    assert.ok(duplicate);
    assert.equal(duplicate.tokenSavings, null);
    assert.equal(duplicate.filesystemReductionBytes, 18);
    assert.ok(duplicate.uncertainty);
    const markdown = reportApi.formatContextOptimizationReportMarkdown(view);
    for (const heading of ['Context Overview', 'Context Breakdown', 'Harness Footprint', 'Audited Session Utilization', 'Overlaps & Redundancies', 'Potential Optimization Opportunities']) assert.ok(markdown.includes(heading));
    assert.ok(markdown.includes('N/A'));
    assert.equal(reportApi.formatAuditReportMarkdown(report).includes('## 02 / Context Footprint'), true, 'the original formatter contract stays available');
    assert.deepEqual(reportApi.buildContextOptimizationReport(report), view, 'projection is deterministic');
  } finally { f.close(); }
});

test('new direct inference after compaction recovers current context and excludes subagent input', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [
      { type: 'compacted', timestamp: T2, payload: {} },
      { type: 'token_usage_record', timestamp: '2026-12-06T10:02:30Z', payload: { session_id: 'primary', thread_id: 'primary', response_id: 'after', usage: { input_tokens: 3000, output_tokens: 10 } } },
    ]));
    f.write('.codex/sessions/2026/12/06/rollout-child.jsonl', [
      { type: 'session_meta', timestamp: T0, payload: { id: 'child', session_id: 'primary', parent_thread_id: 'primary', cwd: f.workspace, cli_version: '0.164.0' } },
      { type: 'token_usage_record', timestamp: '2026-12-06T10:02:40Z', payload: { session_id: 'primary', thread_id: 'child', response_id: 'child-response', usage: { input_tokens: 80000, output_tokens: 100 } } },
      { type: 'event_msg', timestamp: '2026-12-06T10:02:40Z', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 80100 }, model_context_window: 100000 } } },
    ]);
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const c = report.providers.codex!.runtime.context!;
    assert.equal(c.currentInputTokens, 3000);
    assert.equal(c.isCurrent, true);
    assert.equal(c.native?.usedTokens, 21000, 'child snapshot must not replace the primary snapshot');
    assert.equal(c.native?.isCurrent, false);
  } finally { f.close(); }
});

test('missing input/timestamps and unverified producer versions stay unavailable or partial', async () => {
  const f = fixture();
  try {
    const records = codexRecords(f.workspace);
    records[0] = { type: 'session_meta', timestamp: T0, payload: { id: 'primary', cwd: f.workspace, cli_version: '0.163.0' } };
    records[2] = { type: 'token_usage_record', payload: { session_id: 'primary', thread_id: 'primary', response_id: 'r1', usage: { output_tokens: 10 } } };
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', records);
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'], contextCapacity: { codex: 0 } });
    const c = report.providers.codex!.runtime.context!;
    assert.equal(c.currentInputTokens, null);
    assert.equal(c.availability, 'unavailable');
    assert.equal(c.capacityTokens, null);
    assert.equal(c.occupancyPercent, null);
    assert.equal(c.observedAt, null);
    assert.equal(c.isCurrent, false);
    assert.equal(c.native?.remainingPercent, null, 'do not extrapolate a version-specific display formula');
    assert.equal(c.native?.usedTokens, 21000, 'native aggregate can exist without direct-inference usage');
  } finally { f.close(); }
});

test('malformed native counters and same-physical-file aliases cannot produce invented savings', async () => {
  const f = fixture();
  try {
    f.write('.codex/AGENTS.md', 'same instructions\n');
    f.write('repo/AGENTS.md', 'same instructions\n');
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [
      { type: 'event_msg', timestamp: T2, payload: { type: 'token_count', info: { last_token_usage: { total_tokens: -100 }, model_context_window: 0 } } },
    ]));
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const section = report.providers.codex!;
    assert.equal(section.runtime.context?.native?.usedTokens, 21000);
    assert.equal(section.runtime.context?.native?.isCurrent, false, 'a newer invalid native observation makes the prior value historical');
    const duplicate = section.overlaps.find((o) => o.kind === 'exact_content_duplicate')!;
    const components = duplicate.componentIds.map((id) => section.inventory.find((c) => c.id === id)!);
    components[1]!.canonicalPath = components[0]!.canonicalPath;
    const view = reportApi.buildContextOptimizationReport(report);
    assert.equal(view.providers[0]!.opportunities.find((o) => o.id === duplicate.id)!.filesystemReductionBytes, null);
    assert.equal(view.providers[0]!.totalTokenSavings, null);
  } finally { f.close(); }
});

test('untrusted tool names in the optimization report remain inert Markdown data', async () => {
  const f = fixture();
  try {
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    report.providers.codex!.runtime.exposedTools.push({
      name: 'evil`[OPEN](command:evil)', loadingModes: ['unknown'], exposedInShapeCount: 1, attribution: { kind: 'unattributed' },
    });
    const markdown = reportApi.formatContextOptimizationReportMarkdown(reportApi.buildContextOptimizationReport(report));
    assert.ok(markdown.includes("`evil'[OPEN](command:evil): exposed"), 'untrusted evidence must be contained in an escaped code span');
  } finally { f.close(); }
});

test('model identity follows each measurement rather than a later model selection', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [
      { type: 'turn_context', timestamp: T2, payload: { turn_id: 'next-turn', model: 'next-model' } },
    ]));
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const c = report.providers.codex!.runtime.context!;
    assert.equal(c.model, 'gpt-test');
    assert.equal(c.native?.model, 'gpt-test');
    assert.equal(c.native?.producerVersion, '0.164.0');
  } finally { f.close(); }
});

test('fallback to another workspace never presents that session context as current for the audited workspace', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(path.join(f.home, 'another-repo')));
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    assert.equal(report.providers.codex!.runtime.workspaceMatch, 'mismatched');
    const c = report.providers.codex!.runtime.context!;
    assert.equal(c.isCurrent, false);
    assert.equal(c.native?.isCurrent, false);
    assert.ok(c.limitations.includes('runtime_session_workspace_mismatched'));
  } finally { f.close(); }
});

test('untimestamped native records cannot make older timestamped usage replace the latest known measurement', async () => {
  const f = fixture();
  try {
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 30000 }, model_context_window: 100000 } } },
      { type: 'event_msg', timestamp: T0, payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 12345 }, model_context_window: 100000 } } },
    ]));
    const report = await reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    const native = report.providers.codex!.runtime.context!.native!;
    assert.equal(native.usedTokens, 21000, 'retain the greatest known observation timestamp');
    assert.equal(native.observedAt, Date.parse(T1));
    assert.equal(native.isCurrent, false, 'unknown observation order prevents claims of currentness');
  } finally { f.close(); }
});

test('Codex startup links recorded catalog lines to recent usage without retaining text or counting later turns', async () => {
  const f = fixture();
  try {
    for (const name of ['seen', 'review', 'absent']) {
      f.write('.codex/skills/' + name + '/SKILL.md', '---\nname: ' + name + '\ndescription: test\n---\nPRIVATE_BODY');
    }
    const message = (role: string, text: string) => ({
      type: 'response_item', timestamp: T0, payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
    });
    const usage = {type: 'response_item', timestamp: T2, payload: {type: 'function_call', name: 'Skill', arguments: '{"skill":"seen"}'}};
    const line = '- review: PRIVATE_CATALOG (file: r0/review/SKILL.md)';
    const block = '- seen: test (file: r0/seen/SKILL.md)\n' + line + '\n';
    const catalog = '### Available skills\n' + block + '</skills_instructions>';
    const instructions = '# AGENTS.md instructions\n<INSTRUCTIONS>PRIVATE_RULE</INSTRUCTIONS>';
    const records = codexRecords(f.workspace);
    const prefix = [records[0]!, message('developer', catalog), message('user', instructions), message('user', 'hello')];
    const audit = async (rows: object[]) => {
      f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', rows);
      return reportApi.runHarnessAudit({ ...f.options, providers: ['codex'] });
    };
    const report = await audit([...prefix, ...records.slice(1), message('developer', catalog), usage]);
    const startup = report.providers.codex!.runtime.codexStartup!;
    assert.equal(startup.estimatedTokens.skillCatalog, Math.ceil(block.length / 4));
    assert.equal(startup.estimatedTokens.instructions, Math.ceil(instructions.length / 4));
    assert.equal(startup.estimatedTokens.userOther, 2);
    assert.equal(startup.linked.length, 2);
    assert.equal(startup.reviewScenario?.componentIds.length, 1);
    assert.match(startup.reviewScenario!.componentIds[0]!, /review/);
    const vm = buildAuditSummaryViewModel(report, 1).sections[0]!.startup!;
    assert.equal(startup.inputTokens, 20000);
    assert.equal(vm.input, Math.ceil('seentest'.length / 4) + Math.ceil('reviewtest'.length / 4) + Math.ceil('absenttest'.length / 4));
    assert.equal(vm.review?.tokens, 6);
    assert.equal(startup.reviewScenario?.estimatedTokens, Math.ceil(line.length / 4));
    const md = reportApi.formatAuditReportMarkdown(report);
    assert.match(md, /Historical scenario/);
    assert.ok(md.includes('(~' + startup.reviewScenario!.estimatedTokens + ' tokens)'));
    assert.deepEqual(JSON.parse(reportApi.formatAuditReportJson(report)).providers.codex.runtime.codexStartup, startup);
    assert.match(reportApi.formatCompactAuditReportMarkdown(reportApi.buildCompactAuditReport(report)), /Historical scenario/);
    assert.doesNotMatch(md + reportApi.formatAuditReportJson(report) + JSON.stringify(vm), /PRIVATE_|r0\/review/);
    const unknown = await audit([...prefix, ...records.slice(1)]);
    assert.equal(unknown.providers.codex!.runtime.codexStartup?.reviewScenario, undefined);
    const missing = await audit([...prefix, usage]);
    assert.equal(missing.providers.codex!.runtime.codexStartup, undefined);
  } finally { f.close(); }
});

test('Codex projects cached input schemas separately from first input and links only matching calls', async () => {
  const f = fixture();
  try {
    const cache = '.codex/cache/codex_apps_tools/' + 'a'.repeat(40) + '.json';
    const app = (name: string, description: string) => ({
      server_name: 'codex_apps', tool_namespace: 'codex_apps__' + name, tool_name: '_list',
      tool: {description, inputSchema: {type: 'object'}, outputSchema: {title: 'PRIVATE_OUTPUT'}, _meta: 'PRIVATE_META'},
    });
    const first = app('sample', 'PRIVATE_DESCRIPTION');
    const second = app('sample_extra', 'short');
    const writeCache = () => f.write(cache, JSON.stringify({
      schema_version: 4, discovery_scope: 'PRIVATE_ACCOUNT', tools: [second, first, first],
    }));
    writeCache();
    const audit = () => reportApi.runHarnessAudit({...f.options, providers: ['codex']});
    const before = (await audit()).providers.codex!.codexApps!;
    assert.equal(before.status, 'cached');
    assert.equal(before.apps[0]!.directCalls, null);
    first.tool.outputSchema.title = 'PRIVATE_OUTPUT'.repeat(100);
    writeCache();
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace, [
      {type: 'response_item', timestamp: T2, payload: {type: 'function_call', namespace: 'mcp__codex_apps__sample', name: '_list', call_id: 'a'}},
      {type: 'response_item', timestamp: T2, payload: {type: 'custom_tool_call', name: 'exec', input: 'await tools.mcp__codex_apps__sample_list({})', call_id: 'b'}},
      {type: 'response_item', timestamp: T2, payload: {type: 'custom_tool_call', name: 'exec', input: 'await tools.mcp__codex_apps__sample_extra_missing({})', call_id: 'c'}},
    ]));
    const r = await audit();
    const result = r.providers.codex!.codexApps!;
    assert.equal(result.status, 'cached');
    assert.equal(result.exposure, 'unknown');
    assert.equal(result.tools, 2);
    assert.equal(result.schemaBytes, before.schemaBytes);
    assert.equal(result.schemaBytes, result.apps.reduce((n, a) => n + a.schemaBytes, 0));
    assert.equal(result.estimatedTokens, Math.ceil(result.schemaBytes / 4));
    assert.deepEqual(result.apps.map(a => [a.name, a.directCalls, a.indirectRequests]), [['sample', 1, 1], ['sample_extra', 0, 0]]);
    const vm = buildAuditSummaryViewModel(r, 1).sections[0]!.startup!;
    assert.equal(vm.input, null, 'cached app schemas have unknown exposure');
    assert.equal(vm.appCatalog?.bytes, result.schemaBytes);
    assert.equal(vm.appCatalog?.apps.length, 2);
    const compact = reportApi.buildCompactAuditReport(r);
    assert.deepEqual(compact.providers[0]!.codexApps, result);
    const json = reportApi.formatAuditReportJson(r);
    assert.deepEqual(JSON.parse(json).providers.codex.codexApps, result);
    for (const md of [reportApi.formatAuditReportMarkdown(r), reportApi.formatCompactAuditReportMarkdown(compact)]) {
      assert.match(md, /Codex app schemas/);
      assert.match(md, /sample.*\| 1 \| 1 \|/);
      assert.doesNotMatch(md + json + JSON.stringify(vm), /PRIVATE_(OUTPUT|ACCOUNT|META|DESCRIPTION)|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\.json/);
    }
  } finally { f.close(); }
});

test('Codex refuses ambiguous, unsupported and external app caches without losing the audit', async () => {
  const f = fixture();
  try {
    const cache = '.codex/cache/codex_apps_tools/';
    const audit = async () => (await reportApi.runHarnessAudit({...f.options, providers: ['codex']})).providers.codex!.codexApps;
    assert.deepEqual(await audit(), {status: 'unavailable', reason: 'missing'});
    const target = f.write('other/' + 'a'.repeat(40) + '.json', '{"schema_version":4,"tools":[]}');
    fs.mkdirSync(path.join(f.home, '.codex/cache'), {recursive: true});
    fs.symlinkSync(path.dirname(target), path.join(f.home, cache), 'junction');
    assert.deepEqual(await audit(), {status: 'unavailable', reason: 'unreadable'});
    fs.unlinkSync(path.join(f.home, cache));
    f.write(cache + 'a'.repeat(40) + '.json', '{"schema_version":99,"tools":[]}');
    assert.deepEqual(await audit(), {status: 'unavailable', reason: 'unsupported'});
    f.write(cache + 'b'.repeat(40) + '.json', '{"schema_version":4,"tools":[]}');
    assert.deepEqual(await audit(), {status: 'unavailable', reason: 'ambiguous'});
  } finally { f.close(); }
});

test('Codex applies global and connector settings on every audit without changing the app cache', async () => {
  const f = fixture();
  try {
    const cache = '.codex/cache/codex_apps_tools/' + 'a'.repeat(40) + '.json';
    const tools = ['first', 'second', 'third'].map(name => ({
      server_name: 'codex_apps', tool_namespace: 'codex_apps__' + name, tool_name: '_list',
      tool: {description: 'test', inputSchema: {type: 'object'}},
    }));
    f.write(cache, JSON.stringify({
      schema_version: 4, tool_list_meta: {'openai/apps': [
        {connectorId: 'private-id', connectorName: 'First'},
        {connectorId: 'another-id', connectorName: 'Second'},
      ]}, tools: [tools[0], {...tools[1], connector_id: 'another-id'}, {...tools[2], connector_id: 'third-id'}],
    }));
    const audit = async (config: string) => {
      f.write('.codex/config.toml', config);
      return reportApi.runHarnessAudit({...f.options, providers: ['codex']});
    };
    const filtered = await audit('[apps."private-id"]\nenabled = false\n[apps.third-id]\nenabled = false');
    const result = filtered.providers.codex!.codexApps!;
    assert.equal(result.status, 'cached');
    assert.deepEqual(result.apps.map(a => a.name), ['second']);
    assert.equal(result.schemaBytes, result.apps[0]!.schemaBytes);
    assert.equal(result.estimatedTokens, result.apps[0]!.estimatedTokens);
    assert.equal(buildAuditSummaryViewModel(filtered, 1).sections[0]!.startup!.appCatalog?.tools, 1);
    assert.doesNotMatch(reportApi.formatAuditReportJson(filtered), /private-id|another-id|third-id/);
    assert.doesNotMatch(reportApi.formatAuditReportMarkdown(filtered), /\| .(first|third). \|/);
    const enabled = (await audit('[features]\napps = true\n[apps."private-id"]\nenabled = true')).providers.codex!.codexApps!;
    assert.equal(enabled.status, 'cached');
    assert.equal(enabled.tools, 3);
    const off = await audit('[features]\napps = false\n[apps."private-id"]\nenabled = true');
    const vm = buildAuditSummaryViewModel(off, 1).sections[0]!.startup!;
    assert.equal(vm.appCatalog?.tools, 0);
    assert.equal(vm.appCatalog?.estimatedTokens, 0);
    assert.deepEqual(vm.appCatalog?.apps, []);
    assert.match(reportApi.formatAuditReportMarkdown(off), /disabled/i);
    assert.equal((await audit('[apps.broken')).providers.codex!.codexApps?.status, 'unavailable');
  } finally { f.close(); }
});

test('Codex baseline follows the newest valid first request across workspaces and archives, separate from runtime', async () => {
  const f = fixture();
  try {
    const archived = codexRecords(path.join(f.home, 'elsewhere'));
    f.write('.codex/archived_sessions/rollout-primary.jsonl', [
      archived[0]!, {type: 'response_item', payload: {type: 'message', role: 'user',
        content: [{text: '# AGENTS.md instructions\n<INSTRUCTIONS>PRIVATE_FOREIGN</INSTRUCTIONS>'}]}},
      ...archived.slice(1),
      {type: 'token_usage_record', timestamp: T2, payload: {session_id: 'primary', response_id: 'later', usage: {input_tokens: 90000}}},
    ]);
    f.write('.codex/sessions/2026/12/06/rollout-empty.jsonl', [
      {type: 'session_meta', timestamp: T2, payload: {id: 'empty', cwd: f.workspace}},
    ]);
    for (const id of ['child', 'fork']) {
      f.write('.codex/sessions/2026/12/06/rollout-' + id + '.jsonl', [
        {type: 'session_meta', timestamp: T2, payload: {id, cwd: f.home,
          ...(id === 'child' ? {parent_thread_id: 'parent'} : {forked_from_id: 'previous'})}},
        {type: 'token_usage_record', timestamp: T2, payload: {session_id: id, thread_id: id, response_id: id, usage: {input_tokens: 99999}}},
      ]);
    }
    for (const workspace of [f.workspace, undefined, path.join(f.home, 'new')]) {
      const report = await reportApi.runHarnessAudit({...f.options, workspace, providers: ['codex']});
      const vm = buildAuditSummaryViewModel(report, 1).sections[0]!.startup!;
      if (workspace === f.workspace) assert.equal(report.providers.codex!.runtime.sessionId, 'empty');
      const historical = report.providers.codex!.runtime.codexStartup!;
      assert.equal(historical.inputTokens, 20000);
      assert.equal(historical.model, 'gpt-test');
      assert.ok(historical.estimatedTokens.instructions);
      assert.equal(vm.input, null);
      assert.equal(vm.model, undefined);
      assert.match(reportApi.formatAuditReportMarkdown(report), /across workspaces.*20000/i);
      assert.doesNotMatch(reportApi.formatAuditReportJson(report), /PRIVATE_FOREIGN/);
    }
  } finally { f.close(); }
});

test('Codex startup reads current global settings independently of workspace and past requests', async () => {
  const f = fixture();
  try {
    f.write('.codex/models_cache.json', JSON.stringify({models: [
      {slug: 'now', model_messages: {instructions_template: 'PRIVATE_TEMPLATE'}},
      {slug: 'other', base_instructions: '12345678'},
    ]}));
    f.write('.codex/AGENTS.md', '123456789');
    f.write('repo/AGENTS.md', 'ignore'.repeat(100));
    f.write('repo/.codex/config.toml', 'model="project"');
    f.write('.codex/cache/codex_apps_tools/' + 'a'.repeat(40) + '.json', JSON.stringify({
      schema_version: 4, tools: [{server_name: 'codex_apps', tool_namespace: 'codex_apps__test',
        tool_name: '_list', tool: {description: 'tool', inputSchema: {type: 'object'}}}],
    }));
    const audit = async (model: string, apps: boolean) => {
      f.write('.codex/config.toml', 'model="' + model + '"\n[features]\napps=' + apps);
      const r = await reportApi.runHarnessAudit({...f.options, providers: ['codex']});
      const vm = buildAuditSummaryViewModel(r, 1).sections[0]!.startup!;
      assert.equal(vm.model, model);
      assert.equal(vm.input, r.providers.codex!.configuredStartup!.subtotalTokens);
      assert.doesNotMatch(JSON.stringify(vm) + reportApi.formatAuditReportJson(r), /PRIVATE_TEMPLATE/);
      assert.match(reportApi.formatAuditReportMarkdown(r), /current global configuration/);
      return vm;
    };
    const before = await audit('now', false);
    assert.equal(before.input, 7);
    f.write('.codex/sessions/2026/12/06/rollout-primary.jsonl', codexRecords(f.workspace));
    assert.equal((await audit('now', false)).input, before.input);
    const enabled = await audit('now', true);
    assert.ok(enabled.appCatalog!.estimatedTokens > 0);
    assert.equal(enabled.input, 7, 'cached app schemas have unknown exposure');
    f.write('.codex/AGENTS.override.md', '1234');
    assert.equal((await audit('other', false)).input, 3);
    assert.equal((await audit('uncached', false)).input, 1);
  } finally { f.close(); }
});

test('Claude reuses current startup composition and excludes project files, conditional rules and agent bodies', async () => {
  const f = fixture();
  try {
    f.write('.claude/settings.json', JSON.stringify({model: 'opus'}));
    f.write('repo/.claude/settings.json', JSON.stringify({model: 'project'}));
    f.write('.claude/CLAUDE.md', '12345678');
    f.write('.claude/rules/global.md', '1234');
    f.write('.claude/rules/conditional.md', '---\npaths:\n  - "*.ts"\n---\n' + 'PRIVATE_CONDITIONAL'.repeat(50));
    f.write('repo/CLAUDE.md', 'PRIVATE_PROJECT'.repeat(50));
    f.write('repo/.claude/skills/project/SKILL.md', '---\nname: project\ndescription: hidden\n---\n');
    f.write('.claude/skills/demo/SKILL.md', '---\nname: demo\ndescription: abcd\n---\nPRIVATE_BODY');
    f.write('.claude/skills/manual/SKILL.md', '---\nname: manual\ndescription: omitted\ndisable-model-invocation: true\n---\n');
    f.write('.claude/agents/find.md', '---\nname: find\ndescription: abcd\n---\n' + 'PRIVATE_AGENT_BODY'.repeat(100));
    const audit = async (workspace: string | undefined) => {
      const r = await reportApi.runHarnessAudit({...f.options, workspace, providers: ['claude']});
      const c = r.providers.claude!.configuredStartup!;
      const vm = buildAuditSummaryViewModel(r, 1).sections[0]!.startup!;
      assert.equal(c.provider, 'claude');
      assert.equal(c.scope, 'global_configuration');
      assert.equal(c.model, 'opus');
      assert.equal(c.subtotalTokens, 7);
      assert.equal(vm.input, 7);
      assert.deepEqual(vm.rows.map(row => row.tokens), [null, null, null, 2, 2, 3, null]);
      assert.equal(vm.appCatalog, undefined);
      assert.deepEqual(c.rows.find(row => row.category === 'skills')!.components.map(e => e.componentId), ['claude:skill:user:claude_user:demo']);
      const md = reportApi.formatAuditReportMarkdown(r);
      assert.match(md, /claude.*startup \/ current global configuration/);
      assert.ok(md.indexOf('current global configuration') < md.indexOf('Historical observations'));
      assert.match(md, /\| `find` \| Agents \| 2 \|/);
      assert.deepEqual(JSON.parse(reportApi.formatAuditReportJson(r)).providers.claude.configuredStartup, c);
      const compact = reportApi.buildCompactAuditReport(r);
      assert.deepEqual(compact.providers[0]!.configuredStartup, c);
      assert.match(reportApi.formatCompactAuditReportMarkdown(compact), /current global configuration/);
      assert.doesNotMatch(JSON.stringify(c) + JSON.stringify(vm), /PRIVATE_|project:|claude:skill:user:claude_user:manual/);
      assert.doesNotMatch(md, /PRIVATE_/);
      return c;
    };
    const before = await audit(f.workspace);
    assert.deepEqual(await audit(undefined), before);
    assert.deepEqual(await audit(path.join(f.home, 'elsewhere')), before);
    f.write('.claude/projects/old/session.jsonl', [
      {type: 'user', sessionId: 'old', uuid: 'u', timestamp: T0, cwd: f.workspace, message: {content: 'old prompt'}},
      {type: 'assistant', sessionId: 'old', uuid: 'a', timestamp: T1, message: {
        id: 'm', model: 'old-model', content: [], usage: {input_tokens: 30000, output_tokens: 3},
      }},
    ]);
    assert.deepEqual(await audit(f.workspace), before);
    f.write('.claude/CLAUDE.md', '1234567890123456');
    const changed = await reportApi.runHarnessAudit({...f.options, providers: ['claude']});
    assert.equal(changed.providers.claude!.configuredStartup!.subtotalTokens, 9);
  } finally { f.close(); }
});

test('Claude current startup updates plugin enablement and reports missing metadata explicitly', async () => {
  const f = fixture();
  try {
    const installPath = path.join(f.home, '.claude/plugins/cache/market/demo/1');
    const settings = (enabled: boolean) => f.write('.claude/settings.json', JSON.stringify({
      model: 'sonnet', enabledPlugins: {'demo@market': enabled},
    }));
    f.write('.claude/plugins/installed_plugins.json', JSON.stringify({version: 2, plugins: {
      'demo@market': [{version: '1', installPath}],
    }}));
    f.write('.claude/plugins/cache/market/demo/1/skills/test/SKILL.md', '---\nname: test\ndescription: abcd\n---\n');
    f.write('.claude/plugins/cache/market/demo/1/agents/find.md', '---\nname: find\ndescription: abcd\n---\nPRIVATE_BODY');
    f.write('.claude/skills/unsupported/SKILL.md', '---\nname: unsupported\ndescription: |\n  block\nref: *unknown\n---\n');
    const audit = async () => (await reportApi.runHarnessAudit({...f.options, providers: ['claude']})).providers.claude!.configuredStartup!;
    settings(false);
    const off = await audit();
    assert.equal(off.subtotalTokens, null);
    assert.ok(off.rows.find(row => row.category === 'skills')!.unquantifiedComponentIds.length);
    settings(true);
    const on = await audit();
    assert.equal(on.subtotalTokens, 4);
    assert.ok(on.limitations.some(note => note.includes('could not be measured')));
    assert.equal(on.rows.find(row => row.category === 'skills')!.tokens, 2);
    f.write('repo/.claude/settings.json', JSON.stringify({model: 'workspace', enabledPlugins: {'demo@market': false}}));
    assert.deepEqual(await audit(), on);
    settings(false);
    assert.deepEqual(await audit(), off);
    settings(true);
    f.write('.claude/plugins/blocklist.json', JSON.stringify(['demo@market']));
    assert.equal((await audit()).subtotalTokens, null);
  } finally { f.close(); }
});
