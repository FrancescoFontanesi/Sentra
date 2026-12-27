import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { scanRecentUtilization } from '../src/auditor/recent.js';

test('counts native calls across recent sessions without counting user text', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, { recursive: true });
    const call = { type: 'response_item', timestamp: '2026-01-01T00:00:00Z', payload: { type: 'function_call', name: 'mcp__server__tool', call_id: 'call-1' } };
    fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), [call, call, { type: 'message', content: 'mcp__fake__tool' }].map((v) => JSON.stringify(v)).join('\n') + '\n');
    const result = await scanRecentUtilization('codex', { homeDir: home, env: {} });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]?.calls, 1);
    assert.equal(result.items[0]?.sessions, 1);
    assert.equal(result.items[0]?.name, 'mcp__server__tool');
    assert.ok(result.performance.peakSampledRssBytes > 0);
    assert.equal(typeof result.performance.rssDeltaBytes, 'number');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});


test('Claude families and Antigravity planner calls are counted without user or result text', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  const write = (p: string, rows: object[]) => { const f = path.join(home, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, rows.map(v => JSON.stringify(v)).join('\n') + '\n'); };
  try {
    const call = { type: 'assistant', timestamp: '2026-01-02T00:00:00Z', message: { content: [{ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'review' } }, { type: 'tool_use', id: 'm1', name: 'mcp__srv__query' }] } };
    write('.claude/projects/work/parent.jsonl', [call, { type: 'user', message: { content: [{ type: 'tool_use', name: 'mcp__fake__x' }] } }]);
    write('.claude/projects/work/parent/subagents/agent-child.jsonl', [call]);
    const c = await scanRecentUtilization('claude', { homeDir: home, env: {} });
    assert.equal(c.selection.selectedSessions, 1);
    assert.deepEqual(c.items.map(i => [i.name, i.calls, i.sessions]), [['mcp__srv__query', 2, 1], ['review', 2, 1]]);
    write('.gemini/antigravity/brain/12345678-1234-1234-1234-123456789abc/.system_generated/logs/transcript.jsonl', [
      { type: 'PLANNER_RESPONSE', created_at: '2026-01-03T00:00:00Z', tool_calls: [{ id: '1', tool_name: 'mcp_basic_memory_search' }, { id: '2', name: 'Skill', args: { skill: 'plan' } }] },
    ]);
    const a = await scanRecentUtilization('antigravity', { homeDir: home, env: {} });
    assert.deepEqual(a.items.map(i => i.name), ['mcp_basic_memory_search', 'plan']);
    assert.equal(a.items[0]?.lastObservedAt, '2026-01-03T00:00:00.000Z');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('selection covers fifty newest sessions independent of workspace and reports malformed candidates', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    for (let i = 0; i < 52; i++) {
      const dir = path.join(home, '.claude', 'projects', `work${i}`); fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, `session${i}.jsonl`);
      fs.writeFileSync(f, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `c${i}`, name: 'mcp__srv__tool' }] } }) + '\n');
      fs.utimesSync(f, new Date(100000 + i * 1000), new Date(100000 + i * 1000));
    }
    fs.appendFileSync(path.join(home, '.claude', 'projects', 'work51', 'session51.jsonl'), '{"tool_use":\n');
    const r = await scanRecentUtilization('claude', { homeDir: home, workspace: path.join(home, 'elsewhere'), env: {} });
    assert.equal(r.selection.discoveredSessions, 52); assert.equal(r.selection.selectedSessions, 50);
    assert.equal(r.items[0]?.calls, 50); assert.equal(r.items[0]?.sessions, 50);
    assert.equal(r.coverage.status, 'partial'); assert.ok(r.coverage.reasons.includes('malformed_candidate'));
    const controller = new AbortController(); controller.abort();
    const cancelled = await scanRecentUtilization('claude', { homeDir: home, env: {}, signal: controller.signal });
    assert.ok(cancelled.coverage.reasons.includes('cancelled')); assert.equal(cancelled.selection.scannedSessions, 0);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('oversized noncandidate content is bounded and marks coverage partial', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rollout-large.jsonl'), JSON.stringify({ type: 'user', text: 'x'.repeat(3 * 1024 * 1024) }) + '\n');
    const r = await scanRecentUtilization('codex', { homeDir: home, env: {} });
    assert.ok(r.coverage.reasons.includes('line_limit')); assert.equal(r.performance.recordsParsed, 0); assert.equal(r.items.length, 0);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('Codex rollout segments with the same filename UUID share a session', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, { recursive: true });
    const id = '12345678-1234-1234-1234-123456789abc';
    for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(dir, `rollout-${i}-${id}.jsonl`), JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'mcp__srv__tool', call_id: `call-${i}` } }) + '\n');
    const r = await scanRecentUtilization('codex', { homeDir: home, env: {} });
    assert.equal(r.selection.selectedSessions, 1); assert.equal(r.items[0]?.calls, 2); assert.equal(r.items[0]?.sessions, 1);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});


test('compressed Codex variant is read once when native zstd is available', { skip: typeof zlib.zstdCompressSync !== 'function' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, { recursive: true });
    const row = JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'mcp__srv__tool', call_id: 'a' } }) + '\n';
    fs.writeFileSync(path.join(dir, 'rollout-a.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(row)));
    let r = await scanRecentUtilization('codex', { homeDir: home, env: {} }); assert.equal(r.items[0]?.calls, 1);
    fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), row);
    r = await scanRecentUtilization('codex', { homeDir: home, env: {} }); assert.equal(r.items[0]?.calls, 1); assert.equal(r.selection.selectedSessions, 1);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('Claude subagents have independent call IDs and explicit skill attribution', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.claude', 'projects', 'work'); fs.mkdirSync(path.join(dir, 'parent', 'subagents'), { recursive: true });
    const row = JSON.stringify({ type: 'assistant', attributionSkill: 'review', message: { content: [{ type: 'tool_use', id: 'same', name: 'mcp__my_server__search' }] } }) + '\n';
    fs.writeFileSync(path.join(dir, 'parent.jsonl'), row + row);
    fs.writeFileSync(path.join(dir, 'parent', 'subagents', 'agent-child.jsonl'), row);
    const r = await scanRecentUtilization('claude', { homeDir: home, env: {} });
    assert.deepEqual(r.items.map(i => [i.name, i.calls, i.sessions, i.server]), [['mcp__my_server__search', 2, 1, 'my_server'], ['review', 2, 1, undefined]]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});


test('skill launches and attributed helper activity remain separate evidence', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.claude', 'projects', 'work'); fs.mkdirSync(dir, { recursive: true });
    const rows = [
      { type: 'assistant', attributionSkill: 'review', message: { content: [{ type: 'tool_use', id: 'launch', name: 'Skill', input: { skill: 'review' } }] } },
      ...['a', 'b'].map(id => ({ type: 'assistant', attributionSkill: 'review', message: { content: [{ type: 'tool_use', id, name: 'Read' }] } })),
    ];
    fs.writeFileSync(path.join(dir, 'parent.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const r = await scanRecentUtilization('claude', { homeDir: home, env: {} });
    assert.deepEqual(r.items.filter(i => i.kind === 'skill').map(i => [i.basis, i.calls]).sort(), [['attributed_tool_call', 2], ['explicit_invocation', 1]]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});



test('discovery traversal stops at an entry budget and observes cancellation', async () => {
  const { walkFilesSafe } = await import('../src/acquisition/paths.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-discovery-'));
  try {
    for (let i = 0; i < 80; i++) fs.writeFileSync(path.join(home, `${i}.jsonl`), '');
    const budget = { remaining: 20, limited: false };
    const found = await walkFilesSafe(home, 16, budget);
    assert.equal(found.length, 20); assert.equal(budget.limited, true);
    const controller = new AbortController();
    const cancellable = { remaining: 1000, limited: false, signal: controller.signal };
    const promise = walkFilesSafe(home, 16, cancellable); setTimeout(() => controller.abort(), 0);
    const partial = await promise;
    assert.ok(controller.signal.aborted); assert.ok(partial.length < 80);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('scanner reports a bounded discovery when the directory has over 20000 entries', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-limit-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 20001; i++) fs.writeFileSync(path.join(dir, `unused-${i}`), '');
    const r = await scanRecentUtilization('codex', { homeDir: home, env: {} });
    assert.ok(r.coverage.reasons.includes('discovery_entry_limit'));
    assert.equal(r.coverage.status, 'partial');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('scanner reports cancellation during directory discovery', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-cancel-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(dir, `rollout-${i}.jsonl`), '{}\n');
    const controller = new AbortController();
    const pending = scanRecentUtilization('codex', { homeDir: home, env: {}, signal: controller.signal });
    setTimeout(() => controller.abort(), 0);
    const r = await pending;
    assert.ok(r.coverage.reasons.includes('cancelled')); assert.ok(r.selection.discoveredSessions < 100);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});


test('Codex namespace-qualified MCP calls retain native identity and timestamp evidence', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, { recursive: true });
    const rows = [
      { type: 'response_item', timestamp: 1767225600000, payload: { type: 'function_call', namespace: 'mcp__alpha', name: 'search_a', call_id: 'a' } },
      { type: 'response_item', payload: { type: 'function_call', namespace: 'mcp__beta', name: 'search_b', call_id: 'b' } },
    ];
    fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const r = await scanRecentUtilization('codex', { homeDir: home, env: {} });
    assert.deepEqual(r.items.map(i => [i.name, i.server, i.lastObservedAt]), [
      ['mcp__alpha::search_a', 'alpha', '2026-01-01T00:00:00.000Z'], ['mcp__beta::search_b', 'beta', null],
    ]);
    assert.ok(r.coverage.reasons.includes('usage_timestamp_unavailable'));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('malformed candidate diagnostics stay bounded and expose an incomplete scan', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-malformed-'));
  try {
    const dir = path.join(home, '.codex', 'sessions'); fs.mkdirSync(dir, {recursive: true});
    const valid = {type: 'response_item', payload: {type: 'function_call', name: 'mcp__srv__query', call_id: 'after-errors'}};
    fs.writeFileSync(path.join(dir, 'rollout-errors.jsonl'), 'tool_use INVALID_JSON\n'.repeat(1001) + JSON.stringify(valid) + '\n');
    const result = await scanRecentUtilization('codex', {homeDir: home, env: {}});
    assert.ok(result.coverage.reasons.includes('diagnostic_limit'));
    assert.ok(result.performance.candidateRecords <= 1000);
    assert.equal(result.items.length, 0, 'later records remain unknown when the malformed-record bound stops this source');
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
});

test('literal read requests and indirect MCP calls remain distinct from tool use and mentions', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-recent-'));
  try {
    const dir = path.join(home, '.codex', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const commands = ["Get-Content -Raw 'C:\\private folder\\demo\\SKILL.md'", 'cat /private/demo/SKILL.md',
      'echo cat /private/fake/SKILL.md', 'cat /private/fake/SKILL.md; echo hi'];
    const rows = commands.map((cmd, i) => ({type: 'function_call', name: 'exec_command', arguments: JSON.stringify({cmd}), call_id: String(i)}));
    const calls = [...rows, rows[0], {type: 'custom_tool_call', name: 'exec', input: 'text(await tools.mcp__drive__list({}))'},
      {type: 'custom_tool_call', name: 'exec', input: 'text("await tools.mcp__fake__list({})")'}];
    fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), calls.map(payload => JSON.stringify({type: 'response_item', payload})).join('\n') + '\n');
    const r = await scanRecentUtilization('codex', {homeDir: home, env: {}});
    assert.deepEqual(r.items.map(i => [i.name, i.basis, i.calls]), [
      ['mcp__drive__list', 'indirect_call_request', 1], ['demo', 'skill_read_request', 2],
      ['exec', 'explicit_invocation', 2], ['exec_command', 'explicit_invocation', 4],
    ]);
    assert.doesNotMatch(JSON.stringify(r), /private|fake/);
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
});
