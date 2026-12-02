import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  ProviderSessionMonitor,
  selectClaudeSession,
  selectCodexSession,
} from '../src/core/session-monitor.js';

const tmpDir = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function writeWithMtime(filePath: string, content: string | Buffer, mtimeMs: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  const d = new Date(mtimeMs);
  fs.utimesSync(filePath, d, d);
}

test('Codex monitor selects workspace primary session (never subagent), reconstructs compressed segments, updates incrementally, and resets on session switch', async () => {
  const root = tmpDir('sentra-codex-mon-');
  const now = Date.now();
  try {
    const day = path.join(root, 'sessions', '2026', '11', '24');
    const arch = path.join(root, 'archived_sessions');

    // Unrelated historical session (MUST NOT be indexed or read).
    writeWithMtime(
      path.join(arch, 'rollout-unrelated.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(
        '{"timestamp":"2026-11-01T00:00:00Z","type":"session_meta","payload":{"id":"old-sess","cwd":"F:\\\\Other"}}\n' +
        '{"timestamp":"2026-11-01T00:00:01Z","type":"token_usage_record","payload":{"session_id":"old-sess","response_id":"resp-old","usage":{"input_tokens":999,"cached_input_tokens":0,"output_tokens":1,"total_tokens":1000}}}\n'
      )),
      now - 86_400_000
    );

    // Earlier compressed segment of active session `sess-A` + active segment + subagent of `sess-A`.
    const seg1 =
      '{"timestamp":"2026-11-24T10:00:00Z","type":"session_meta","payload":{"id":"sess-A","session_id":"sess-A","cwd":"F:\\\\Work\\\\Sentra","cli_version":"0.171.0"}}\n' +
      '{"timestamp":"2026-11-24T10:00:01Z","type":"token_usage_record","payload":{"session_id":"sess-A","response_id":"resp-seg1","usage":{"input_tokens":500,"cached_input_tokens":100,"output_tokens":50,"total_tokens":550}}}\n';
    writeWithMtime(path.join(day, 'rollout-sess-A-part1.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(seg1)), now - 60_000);

    const activePath = path.join(day, 'rollout-sess-A-part2.jsonl');
    writeWithMtime(
      activePath,
      '{"timestamp":"2026-11-24T10:05:00Z","type":"session_meta","payload":{"id":"sess-A","session_id":"sess-A","cwd":"F:\\\\Work\\\\Sentra","cli_version":"0.171.0"}}\n' +
      '{"timestamp":"2026-11-24T10:05:01Z","type":"token_usage_record","payload":{"session_id":"sess-A","response_id":"resp-seg2","usage":{"input_tokens":600,"cached_input_tokens":200,"output_tokens":60,"total_tokens":660}}}\n' +
      '{"timestamp":"2026-11-24T10:05:02Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":14,"window_minutes":300,"resets_at":1795600000}}}}\n',
      now - 5_000
    );

    // Subagent rollout is NEWER than main rollout, shares parent `session_id` on token_usage_record, and MUST NOT replace `sess-A` or merge into parent direct inferences.
    writeWithMtime(
      path.join(day, 'rollout-sub-1.jsonl'),
      '{"timestamp":"2026-11-24T10:06:00Z","type":"session_meta","payload":{"id":"sub-1","session_id":"sess-A","parent_thread_id":"sess-A","agent_role":"worker","cwd":"F:\\\\Work\\\\Sentra"}}\n' +
      '{"timestamp":"2026-11-24T10:06:01Z","type":"token_usage_record","payload":{"session_id":"sess-A","thread_id":"sub-1","response_id":"resp-sub1","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":20,"total_tokens":120}}}\n',
      now - 1_000
    );

    const monitor = new ProviderSessionMonitor('codex', {
      codexHome: root,
      workspace: 'F:\\Work\\Sentra',
      nowMs: () => now,
    });

    const r1 = await monitor.refresh();
    assert.equal(r1.selection.sessionId, 'sess-A');
    assert.equal(r1.selection.reason, 'runtime_workspace');
    assert.equal(r1.selection.ambiguous, false);
    assert.equal(r1.filesRead, 3); // seg1.zst + seg2.jsonl + sub-1.jsonl (NOT unrelated archive!)
    assert.equal(monitor.currentState.inferences['codex:resp:resp-old'], undefined);
    assert.ok(monitor.currentState.inferences['codex:resp:resp-seg1']);
    assert.ok(monitor.currentState.inferences['codex:resp:resp-seg2']);
    assert.ok(monitor.currentState.inferences['codex:resp:resp-sub1']);
    assert.equal(monitor.currentState.sessions['codex:sess-A']?.isSubagent, false);
    assert.equal(monitor.currentState.sessions['codex:sub-1']?.isSubagent, true);
    assert.deepEqual(monitor.currentState.sessions['codex:sess-A']?.childSessionIds, ['codex:sub-1']);
    assert.deepEqual(monitor.currentState.sessions['codex:sub-1']?.directInferenceIds, ['codex:resp:resp-sub1']);
    assert.equal(monitor.currentState.sessions['codex:sess-A']?.directInferenceIds.includes('codex:resp:resp-sub1'), false);

    // Incremental append on active rollout reads only the new line.
    const appendedLine =
      '{"timestamp":"2026-11-24T10:07:00Z","type":"token_usage_record","payload":{"session_id":"sess-A","response_id":"resp-seg3","usage":{"input_tokens":700,"cached_input_tokens":300,"output_tokens":70,"total_tokens":770}}}\n';
    fs.appendFileSync(activePath, appendedLine);
    const r2 = await monitor.refresh();
    assert.equal(r2.switched, false);
    assert.equal(r2.filesRead, 1);
    assert.equal(r2.filesSkippedUnchanged, 2);
    assert.equal(r2.bytesRead, Buffer.byteLength(appendedLine, 'utf8'));
    assert.ok(monitor.currentState.inferences['codex:resp:resp-seg3']);

    // Unchanged refresh skips all files.
    const r3 = await monitor.refresh();
    assert.equal(r3.filesRead, 0);
    assert.equal(r3.filesSkippedUnchanged, 3);

    // Switch to a brand-new session `sess-B` -> previous session state discarded, provider quota retained.
    writeWithMtime(
      path.join(day, 'rollout-sess-B.jsonl'),
      '{"timestamp":"2026-11-24T11:00:00Z","type":"session_meta","payload":{"id":"sess-B","session_id":"sess-B","cwd":"F:\\\\Work\\\\Sentra"}}\n' +
      '{"timestamp":"2026-11-24T11:00:01Z","type":"token_usage_record","payload":{"session_id":"sess-B","response_id":"resp-B1","usage":{"input_tokens":50,"cached_input_tokens":0,"output_tokens":10,"total_tokens":60}}}\n',
      now + 5_000
    );
    // Mark `sess-A` inactive by advancing monitor clock past active window for `sess-A` only, or test ambiguity first.
    const amb = await selectCodexSession({ codexHome: root, workspace: 'F:\\Work\\Sentra', nowMs: now + 6_000 });
    assert.equal(amb.sessionId, 'sess-B');
    assert.equal(amb.ambiguous, true);
    assert.equal(amb.candidates.length, 2);

    const r4 = await monitor.refresh();
    assert.equal(r4.switched, true);
    assert.equal(r4.selection.sessionId, 'sess-B');
    assert.equal(monitor.currentState.inferences['codex:resp:resp-seg1'], undefined);
    assert.equal(monitor.currentState.sessions['codex:sess-A'], undefined);
    assert.ok(monitor.currentState.inferences['codex:resp:resp-B1']);
    // Provider-scoped quota survives session switch.
    assert.ok(monitor.currentState.latestQuotaByCategory['codex:codex']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude monitor prioritizes runtime session + workspace, isolates subagents, skips unrelated sessions, and resets cleanly on switch', async () => {
  const home = tmpDir('sentra-claude-mon-');
  const configDir = path.join(home, '.claude');
  const claudeJson = path.join(home, '.claude.json');
  const now = Date.now();
  try {
    const proj = path.join(configDir, 'projects', 'F--Work-Sentra');
    const sessDir = path.join(configDir, 'sessions');

    // Unrelated older session (must never be read).
    writeWithMtime(
      path.join(proj, 'old-c.jsonl'),
      '{"type":"assistant","sessionId":"old-c","cwd":"F:\\\\Other","message":{"id":"m-old","model":"claude-opus-4-6","usage":{"input_tokens":999,"output_tokens":99},"content":[]}}\n',
      now - 86_400_000
    );

    // Current session `c-1` + its subagent + active runtime PID file + ~/.claude.json quota.
    const c1Path = path.join(proj, 'c-1.jsonl');
    writeWithMtime(
      c1Path,
      '{"type":"user","sessionId":"c-1","uuid":"u1","cwd":"F:\\\\Work\\\\Sentra","timestamp":"2026-11-24T10:00:00Z"}\n' +
      '{"type":"assistant","sessionId":"c-1","uuid":"a1","cwd":"F:\\\\Work\\\\Sentra","message":{"id":"m-c1","model":"claude-opus-4-6","usage":{"input_tokens":100,"cache_read_input_tokens":200,"output_tokens":40},"content":[]}}\n',
      now - 10_000
    );
    // Newer subagent file must NOT hijack primary target.
    writeWithMtime(
      path.join(proj, 'c-1', 'subagents', 'agent-s1.jsonl'),
      '{"type":"assistant","sessionId":"c-1","uuid":"sa1","cwd":"F:\\\\Work\\\\Sentra","message":{"id":"m-sub","model":"claude-haiku-4-5","usage":{"input_tokens":20,"output_tokens":10},"content":[]}}\n',
      now - 1_000
    );
    writeWithMtime(
      path.join(sessDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'c-1', cwd: 'F:\\Work\\Sentra', status: 'running', updatedAt: now - 2_000 }),
      now - 2_000
    );
    writeWithMtime(
      claudeJson,
      JSON.stringify({
        cachedUsageUtilization: {
          fetchedAtMs: now - 3_000,
          accountUuid: 'secret-acct',
          utilization: { five_hour: { utilization: 22, resets_at: '2026-11-24T16:00:00Z' } },
        },
      }),
      now - 3_000
    );

    const monitor = new ProviderSessionMonitor('claude', {
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Sentra',
    });

    const r1 = await monitor.refresh();
    assert.equal(r1.selection.sessionId, 'c-1');
    assert.equal(r1.selection.reason, 'runtime_workspace');
    assert.equal(r1.filesRead, 4); // c-1.jsonl + agent-s1.jsonl + <pid>.json + .claude.json (NOT old-c.jsonl!)
    assert.equal(monitor.currentState.inferences['claude:msg:m-old'], undefined);
    assert.ok(monitor.currentState.inferences['claude:msg:m-c1']);
    assert.ok(monitor.currentState.inferences['claude:msg:m-sub']);
    assert.equal(monitor.currentState.sessions['claude:c-1']?.isSubagent, false);
    assert.equal(monitor.currentState.sessions['claude:c-1:agent:s1']?.isSubagent, true);
    assert.ok(monitor.currentState.latestQuotaByCategory['claude:cached_utilization']);
    assert.ok(
      Object.values(monitor.currentState.lifecycleEvents).some(
        (ev) => ev.kind === 'runtime_session' && ev.sessionId === 'claude:c-1' && ev.details.status === 'running'
      )
    );

    // Two active runtime sessions in the same workspace -> ambiguity explicitly preserved.
    writeWithMtime(
      path.join(proj, 'c-2.jsonl'),
      '{"type":"assistant","sessionId":"c-2","cwd":"F:\\\\Work\\\\Sentra","message":{"id":"m-c2","model":"claude-opus-4-6","usage":{"input_tokens":30,"output_tokens":15},"content":[]}}\n',
      now + 2_000
    );
    writeWithMtime(
      path.join(sessDir, `${process.pid + 1}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'c-2', cwd: 'F:\\Work\\Sentra', status: 'running', updatedAt: now + 2_000 }),
      now + 2_000
    );
    const sel = await selectClaudeSession({
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Sentra',
      checkPidLiveness: false,
    });
    assert.equal(sel.sessionId, 'c-2');
    assert.equal(sel.ambiguous, true);
    assert.equal(sel.candidates.length, 2);

    // Switch to `c-2` -> `c-1` state dropped, provider quota preserved.
    const r2 = await monitor.refresh();
    assert.equal(r2.switched, true);
    assert.equal(r2.selection.sessionId, 'c-2');
    assert.equal(monitor.currentState.sessions['claude:c-1'], undefined);
    assert.equal(monitor.currentState.inferences['claude:msg:m-c1'], undefined);
    assert.ok(monitor.currentState.inferences['claude:msg:m-c2']);
    assert.ok(monitor.currentState.latestQuotaByCategory['claude:cached_utilization']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Activity-first Codex selection picks most recent observed activity across workspaces, ignores non-activity mtime touches, attributes subagent activity, resumes older sessions, and preserves account quota', async () => {
  const root = tmpDir('sentra-codex-act-');
  const now = Date.parse('2026-11-25T12:00:00Z');
  try {
    const day = path.join(root, 'sessions', '2026', '11', '25');
    const wsSentra = 'F:\\Work\\Sentra';
    const wsOther = 'F:\\Work\\OtherProject';

    // Session in open VS Code workspace (Sentra) with OLDER event (11:50:00Z), even if file mtime is touched later!
    const sentraPath = path.join(day, 'rollout-sentra.jsonl');
    writeWithMtime(
      sentraPath,
      '{"timestamp":"2026-11-25T11:50:00Z","type":"session_meta","payload":{"id":"sess-sentra","session_id":"sess-sentra","cwd":"F:\\\\Work\\\\Sentra"}}\n' +
      '{"timestamp":"2026-11-25T11:50:05Z","type":"token_usage_record","payload":{"session_id":"sess-sentra","response_id":"resp-s1","usage":{"input_tokens":200,"cached_input_tokens":0,"output_tokens":20,"total_tokens":220}}}\n' +
      '{"timestamp":"2026-11-25T11:50:06Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":35,"window_minutes":300,"resets_at":1795600000}}}}\n',
      now - 1_000 // Touched 1s ago without any new agentic event!
    );

    // Session in DIFFERENT workspace with NEWER observed agentic event (11:59:30Z).
    const otherPath = path.join(day, 'rollout-other.jsonl');
    writeWithMtime(
      otherPath,
      '{"timestamp":"2026-11-25T11:58:00Z","type":"session_meta","payload":{"id":"sess-other","session_id":"sess-other","cwd":"F:\\\\Work\\\\OtherProject"}}\n' +
      '{"timestamp":"2026-11-25T11:59:30Z","type":"token_usage_record","payload":{"session_id":"sess-other","response_id":"resp-o1","usage":{"input_tokens":400,"cached_input_tokens":100,"output_tokens":40,"total_tokens":440}}}\n',
      now - 30_000
    );

    const monitor = new ProviderSessionMonitor('codex', {
      codexHome: root,
      workspace: wsSentra,
      selectionPolicy: 'activity_first',
      nowMs: () => now,
    });

    // 1. Cross-workspace most recent observed activity wins over touched older workspace session.
    const r1 = await monitor.refresh();
    assert.equal(r1.selection.sessionId, 'sess-other');
    assert.equal(r1.selection.reason, 'activity_recent');
    assert.equal(r1.selection.workspace, wsOther);
    assert.equal(r1.selection.ambiguous, false);
    assert.ok(monitor.currentState.inferences['codex:resp:resp-o1']);
    assert.equal(monitor.currentState.inferences['codex:resp:resp-s1'], undefined);

    // Auditor workspace_first policy on the SAME directory still prioritizes wsSentra!
    const auditorSel = await selectCodexSession({
      codexHome: root,
      workspace: wsSentra,
      selectionPolicy: 'workspace_first',
      nowMs: now,
    });
    assert.equal(auditorSel.sessionId, 'sess-sentra');
    assert.equal(auditorSel.reason, 'runtime_workspace');

    // 2. Subagent of `sess-sentra` gets newer activity (11:59:50Z) -> switches to parent `sess-sentra`, NEVER promotes subagent!
    writeWithMtime(
      path.join(day, 'rollout-sub-sentra.jsonl'),
      '{"timestamp":"2026-11-25T11:59:45Z","type":"session_meta","payload":{"id":"sub-sentra","session_id":"sess-sentra","parent_thread_id":"sess-sentra","agent_role":"worker","cwd":"F:\\\\Work\\\\Sentra"}}\n' +
      '{"timestamp":"2026-11-25T11:59:50Z","type":"token_usage_record","payload":{"session_id":"sess-sentra","thread_id":"sub-sentra","response_id":"resp-sub-s","usage":{"input_tokens":120,"cached_input_tokens":0,"output_tokens":15,"total_tokens":135}}}\n',
      now - 10_000
    );

    const r2 = await monitor.refresh();
    assert.equal(r2.switched, true);
    assert.equal(r2.selection.sessionId, 'sess-sentra');
    assert.equal(r2.selection.reason, 'activity_recent');
    assert.equal(monitor.currentState.sessions['codex:sess-other'], undefined);
    assert.equal(monitor.currentState.inferences['codex:resp:resp-o1'], undefined);
    assert.ok(monitor.currentState.inferences['codex:resp:resp-sub-s']);
    assert.ok(monitor.currentState.latestQuotaByCategory['codex:codex']);

    // 3. Resume `sess-other` with a brand-new event (12:00:05Z) -> switches back cleanly and preserves account quota!
    fs.appendFileSync(
      otherPath,
      '{"timestamp":"2026-11-25T12:00:05Z","type":"token_usage_record","payload":{"session_id":"sess-other","response_id":"resp-o2","usage":{"input_tokens":500,"cached_input_tokens":200,"output_tokens":50,"total_tokens":550}}}\n'
    );
    const r3 = await monitor.refresh();
    assert.equal(r3.switched, true);
    assert.equal(r3.selection.sessionId, 'sess-other');
    assert.equal(monitor.currentState.sessions['codex:sess-sentra'], undefined);
    assert.ok(monitor.currentState.inferences['codex:resp:resp-o2']);
    assert.ok(monitor.currentState.latestQuotaByCategory['codex:codex']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Activity-first Claude selection ignores idle runtime PID in open workspace, ignores non-activity metadata lines, attributes subagent activity, and handles missing/tied timestamps deterministically', async () => {
  const home = tmpDir('sentra-claude-act-');
  const configDir = path.join(home, '.claude');
  const claudeJson = path.join(home, '.claude.json');
  const now = Date.parse('2026-11-25T12:00:00Z');
  try {
    const projA = path.join(configDir, 'projects', 'F--Work-Sentra');
    const projB = path.join(configDir, 'projects', 'F--Work-Other');
    const sessDir = path.join(configDir, 'sessions');

    // Session in open workspace has a LIVE but IDLE runtime process and an appended non-activity `file-history-snapshot` line.
    writeWithMtime(
      path.join(projA, 'c-idle-ws.jsonl'),
      '{"type":"assistant","sessionId":"c-idle-ws","uuid":"a1","cwd":"F:\\\\Work\\\\Sentra","timestamp":"2026-11-25T10:00:00Z","message":{"id":"m-idle","model":"claude-opus-4-6","usage":{"input_tokens":100,"output_tokens":20},"content":[]}}\n' +
      '{"type":"file-history-snapshot","sessionId":"c-idle-ws","timestamp":"2026-11-25T11:59:59Z","snapshot":{}}\n',
      now - 500 // mtime is newest, but NO new agentic activity!
    );
    writeWithMtime(
      path.join(sessDir, `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: 'c-idle-ws', cwd: 'F:\\Work\\Sentra', status: 'idle', updatedAt: now - 1_000 }),
      now - 1_000
    );

    // Session in ANOTHER workspace has genuinely newer observed assistant activity (11:59:00Z).
    writeWithMtime(
      path.join(projB, 'c-active-other.jsonl'),
      '{"type":"assistant","sessionId":"c-active-other","uuid":"a2","cwd":"F:\\\\Work\\\\Other","timestamp":"2026-11-25T11:59:00Z","message":{"id":"m-other","model":"claude-sonnet-4-6","usage":{"input_tokens":300,"output_tokens":50},"content":[]}}\n',
      now - 60_000
    );
    writeWithMtime(
      claudeJson,
      JSON.stringify({
        cachedUsageUtilization: {
          fetchedAtMs: now - 5_000,
          utilization: { five_hour: { utilization: 18, resets_at: '2026-11-25T16:00:00Z' } },
        },
      }),
      now - 5_000
    );

    // Activity-first selects `c-active-other` despite idle PID + newer mtime on `c-idle-ws`.
    const selAct = await selectClaudeSession({
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Sentra',
      selectionPolicy: 'activity_first',
      nowMs: now,
    });
    assert.equal(selAct.sessionId, 'c-active-other');
    assert.equal(selAct.reason, 'activity_recent');
    assert.equal(selAct.workspace, 'F:\\Work\\Other');
    assert.equal(selAct.ambiguous, false);

    // Auditor workspace_first still selects `c-idle-ws` (runtime_workspace).
    const selAud = await selectClaudeSession({
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Sentra',
      selectionPolicy: 'workspace_first',
      nowMs: now,
    });
    assert.equal(selAud.sessionId, 'c-idle-ws');
    assert.equal(selAud.reason, 'runtime_workspace');

    // Subagent under `c-idle-ws` produces activity at 11:59:50Z -> attributes to parent `c-idle-ws` without promoting subagent!
    writeWithMtime(
      path.join(projA, 'c-idle-ws', 'subagents', 'agent-sub1.jsonl'),
      '{"type":"assistant","sessionId":"c-idle-ws","uuid":"sa1","cwd":"F:\\\\Work\\\\Sentra","timestamp":"2026-11-25T11:59:50Z","message":{"id":"m-sub1","model":"claude-haiku-4-5","usage":{"input_tokens":40,"output_tokens":10},"content":[]}}\n',
      now - 10_000
    );
    const selSub = await selectClaudeSession({
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Other',
      selectionPolicy: 'activity_first',
      nowMs: now,
    });
    assert.equal(selSub.sessionId, 'c-idle-ws');
    assert.equal(selSub.reason, 'activity_recent');

    // Concurrent activity within 5 s -> explicitly flagged ambiguous.
    writeWithMtime(
      path.join(projB, 'c-active-other.jsonl'),
      '{"type":"assistant","sessionId":"c-active-other","uuid":"a3","cwd":"F:\\\\Work\\\\Other","timestamp":"2026-11-25T11:59:52Z","message":{"id":"m-other2","model":"claude-sonnet-4-6","usage":{"input_tokens":350,"output_tokens":55},"content":[]}}\n',
      now - 8_000
    );
    const selAmb = await selectClaudeSession({
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Sentra',
      selectionPolicy: 'activity_first',
      nowMs: now,
    });
    assert.equal(selAmb.sessionId, 'c-active-other');
    assert.equal(selAmb.ambiguous, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Activity-first falls back explicitly to mtime_fallback when timestamps are missing', async () => {
  const root = tmpDir('sentra-codex-notime-');
  const now = Date.parse('2026-11-25T12:00:00Z');
  try {
    const day = path.join(root, 'sessions', '2026', '11', '25');
    writeWithMtime(
      path.join(day, 'rollout-a.jsonl'),
      '{"type":"session_meta","payload":{"id":"sess-a","session_id":"sess-a","cwd":"F:\\\\A"}}\n' +
      '{"type":"token_usage_record","payload":{"session_id":"sess-a","response_id":"r1","usage":{"input_tokens":10,"output_tokens":5}}}\n',
      now - 20_000
    );
    writeWithMtime(
      path.join(day, 'rollout-b.jsonl'),
      '{"type":"session_meta","payload":{"id":"sess-b","session_id":"sess-b","cwd":"F:\\\\B"}}\n' +
      '{"type":"token_usage_record","payload":{"session_id":"sess-b","response_id":"r2","usage":{"input_tokens":10,"output_tokens":5}}}\n',
      now - 5_000
    );

    const sel = await selectCodexSession({
      codexHome: root,
      workspace: 'F:\\A',
      selectionPolicy: 'activity_first',
      nowMs: now,
    });
    assert.equal(sel.sessionId, 'sess-b');
    assert.equal(sel.reason, 'mtime_fallback');
    assert.equal(sel.candidates[0]?.recencySource, 'mtime_fallback');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PF-003: Claude activity-first stays stable across >32KB lines, >512KB non-activity bursts, partial JSONL flushes, stale subagents, progress events, and cache rewrite invalidation', async () => {
  const home = tmpDir('sentra-claude-pf003-');
  const configDir = path.join(home, '.claude');
  const claudeJson = path.join(home, '.claude.json');
  const now = Date.parse('2026-12-02T12:00:00Z');
  try {
    const projA = path.join(configDir, 'projects', 'F--Work-Active');
    const projB = path.join(configDir, 'projects', 'F--Work-Hist');
    const activePath = path.join(projA, 'c-active.jsonl');
    const histPath = path.join(projB, 'c-hist.jsonl');

    // Historical session B from 1 hour ago (with a small assistant line in its 32KB tail).
    writeWithMtime(
      histPath,
      '{"type":"assistant","sessionId":"c-hist","uuid":"h1","cwd":"F:\\\\Work\\\\Hist","timestamp":"2026-12-02T11:00:00Z","message":{"id":"m-h1","model":"claude-opus-5-5","usage":{"input_tokens":100,"output_tokens":20},"content":[]}}\n',
      now - 3_600_000
    );

    // Active session A has a stale subagent from 2 hours ago AND a >32KB user event at 11:59:00Z.
    writeWithMtime(
      path.join(projA, 'c-active', 'subagents', 'agent-old.jsonl'),
      '{"type":"assistant","sessionId":"c-active","uuid":"sa-old","cwd":"F:\\\\Work\\\\Active","timestamp":"2026-12-02T10:00:00Z","message":{"id":"m-sa","model":"claude-haiku-5-5","usage":{"input_tokens":10,"output_tokens":5},"content":[]}}\n',
      now - 7_200_000
    );
    const bigUserPayload = '🚀é'.repeat(10 * 1024); // ~60 KB UTF-8 multibyte payload straddling the 32 KB boundary.
    writeWithMtime(
      activePath,
      `{"type":"user","sessionId":"c-active","uuid":"u1","cwd":"F:\\\\Work\\\\Active","timestamp":"2026-12-02T11:59:00Z","message":{"role":"user","content":"${bigUserPayload}"}}\n`,
      now - 60_000
    );

    const monitor = new ProviderSessionMonitor('claude', {
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Hist',
      selectionPolicy: 'activity_first',
      nowMs: () => now,
    });

    // 1. Cold start with a single 48KB user line (>32KB): progressive tail expansion finds 11:59:00Z immediately.
    const r1 = await monitor.refresh();
    assert.equal(r1.selection.sessionId, 'c-active');
    assert.equal(r1.selection.reason, 'activity_recent');
    assert.equal(r1.selection.candidates[0]?.updatedAtMs, Date.parse('2026-12-02T11:59:00Z'));

    // 2. Append 100KB non-activity burst (api-request-shape + attachment) -> still c-active, never regresses to stale subagent or c-hist.
    fs.appendFileSync(
      activePath,
      `{"type":"api-request-shape","sessionId":"c-active","shape":{"blob":"${'s'.repeat(60 * 1024)}"}}\n` +
      `{"type":"attachment","sessionId":"c-active","data":"${'a'.repeat(40 * 1024)}"}\n`
    );
    const r2 = await monitor.refresh();
    assert.equal(r2.switched, false);
    assert.equal(r2.selection.sessionId, 'c-active');
    assert.equal(r2.selection.candidates[0]?.updatedAtMs, Date.parse('2026-12-02T11:59:00Z'));

    // 3. Append >512KB non-activity burst (exceeds physical 512KB tail cap) -> monotonic cache preserves 11:59:00Z and cwd!
    fs.appendFileSync(
      activePath,
      `{"type":"attachment","sessionId":"c-active","data":"${'b'.repeat(560 * 1024)}"}\n`
    );
    const r3 = await monitor.refresh();
    assert.equal(r3.switched, false);
    assert.equal(r3.selection.sessionId, 'c-active');
    assert.equal(r3.selection.workspace, 'F:\\Work\\Active');
    assert.equal(r3.selection.candidates[0]?.updatedAtMs, Date.parse('2026-12-02T11:59:00Z'));

    // 4. Append a partial/truncated mid-write JSONL line -> no oscillation, timestamp preserved.
    fs.appendFileSync(activePath, '{"type":"assistant","sessionId":"c-active","timestamp":"2026-12-02T11:59:30Z","msg":');
    const r4 = await monitor.refresh();
    assert.equal(r4.switched, false);
    assert.equal(r4.selection.sessionId, 'c-active');
    assert.equal(r4.selection.candidates[0]?.updatedAtMs, Date.parse('2026-12-02T11:59:00Z'));

    // 5. OQ1: Historical session receives a `progress` event at 11:59:55Z -> ignored, does NOT steal selection.
    fs.appendFileSync(
      histPath,
      '{"type":"progress","sessionId":"c-hist","timestamp":"2026-12-02T11:59:55Z","data":{"type":"hook_progress"}}\n'
    );
    const r5 = await monitor.refresh();
    assert.equal(r5.switched, false);
    assert.equal(r5.selection.sessionId, 'c-active');

    // 6. In-place rewrite of activePath with SAME inode and larger size (head bytes changed, no activity lines) -> cache invalidated!
    const fd = fs.openSync(activePath, 'r+');
    try {
      const rewritten = `{"type":"cost-state","sessionId":"c-active","pad":"${'z'.repeat(700 * 1024)}"}\n`;
      fs.writeSync(fd, rewritten, 0, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    const r6 = await monitor.refresh();
    assert.equal(r6.switched, true);
    assert.equal(r6.selection.sessionId, 'c-hist');
    assert.equal(r6.selection.reason, 'activity_recent');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('PF-003: Claude candidate stability prevents cost-state eviction, breaks exact ties on currentSessionId, switches immediately on newer authentic activity, and preserves Auditor workspace_first', async () => {
  const home = tmpDir('sentra-claude-pf003-cand-');
  const configDir = path.join(home, '.claude');
  const claudeJson = path.join(home, '.claude.json');
  const now = Date.parse('2026-12-02T12:00:00Z');
  try {
    const projMain = path.join(configDir, 'projects', 'F--Work-Main');
    const projOther = path.join(configDir, 'projects', 'F--Work-Other');

    // Current session A has observed activity at 11:58:00Z (no live PID).
    const activePath = path.join(projOther, 'c-current.jsonl');
    writeWithMtime(
      activePath,
      '{"type":"assistant","sessionId":"c-current","uuid":"a1","cwd":"F:\\\\Work\\\\Other","timestamp":"2026-12-02T11:58:00Z","message":{"id":"m-cur","model":"claude-opus-5-5","usage":{"input_tokens":50,"output_tokens":10},"content":[]}}\n',
      now - 120_000
    );

    const monitor = new ProviderSessionMonitor('claude', {
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Main',
      selectionPolicy: 'activity_first',
      nowMs: () => now,
    });
    const r1 = await monitor.refresh();
    assert.equal(r1.selection.sessionId, 'c-current');

    // 18 older sessions receive post-close `cost-state` writes with newer mtimes (pushing c-current outside top 16 by mtime).
    for (let i = 0; i < 18; i += 1) {
      writeWithMtime(
        path.join(projMain, `c-old-${String(i).padStart(2, '0')}.jsonl`),
        `{"type":"assistant","sessionId":"c-old-${i}","uuid":"o${i}","cwd":"F:\\\\Work\\\\Main","timestamp":"2026-12-02T10:00:00Z","message":{"id":"m-o${i}","model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":5},"content":[]}}\n` +
        '{"type":"cost-state","totalCostUSD":0.1}\n',
        now - 1_000 + i
      );
    }

    // c-current stays in candidateIds and wins because 11:58:00Z > 10:00:00Z.
    const r2 = await monitor.refresh();
    assert.equal(r2.switched, false);
    assert.equal(r2.selection.sessionId, 'c-current');

    // OQ2: Another session in the open workspace has an EXACT millisecond tie (11:58:00Z) -> stays on c-current!
    const tiedPath = path.join(projMain, 'c-tied.jsonl');
    writeWithMtime(
      tiedPath,
      '{"type":"assistant","sessionId":"c-tied","uuid":"t1","cwd":"F:\\\\Work\\\\Main","timestamp":"2026-12-02T11:58:00Z","message":{"id":"m-t1","model":"claude-opus-5-5","usage":{"input_tokens":20,"output_tokens":5},"content":[]}}\n',
      now - 500
    );
    const r3 = await monitor.refresh();
    assert.equal(r3.switched, false);
    assert.equal(r3.selection.sessionId, 'c-current');
    assert.equal(r3.selection.ambiguous, true);

    // Authentic newer activity on c-tied (11:58:01Z) -> switches immediately (no cooldown!).
    fs.appendFileSync(
      tiedPath,
      '{"type":"user","sessionId":"c-tied","uuid":"t2","cwd":"F:\\\\Work\\\\Main","timestamp":"2026-12-02T11:58:01Z","message":{"role":"user","content":"next turn"}}\n'
    );
    const r4 = await monitor.refresh();
    assert.equal(r4.switched, true);
    assert.equal(r4.selection.sessionId, 'c-tied');

    // Auditor workspace_first policy remains completely unaffected.
    const audSel = await selectClaudeSession({
      claudeConfigDir: configDir,
      claudeJsonPath: claudeJson,
      workspace: 'F:\\Work\\Main',
      selectionPolicy: 'workspace_first',
      nowMs: now,
    });
    assert.equal(audSel.reason, 'workspace_recent');
    assert.equal(audSel.workspace, 'F:\\Work\\Main');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
