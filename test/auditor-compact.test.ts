import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as api from '../src/auditor/report.js';

test('compact audit separates initial estimates from observed context and omits definition text/internal metadata', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-compact-'));
  try {
    const workspace = path.join(home, 'repo');
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'abcdefghijklmnop');
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(codexHome);
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.example]\ncommand = "node"\nargs = ["PRIVATE_SECRET_ARGUMENT"]\n');
    const report = await api.runHarnessAudit({ providers: ['codex'], homeDir: home, workspace, codexHome,
      managedCodexDirs: [], env: {}, nowMs: () => Date.parse('2026-12-06T12:00:00Z') });
    const compact = api.buildCompactAuditReport(report);
    const provider = compact.providers[0]!;
    const instruction = provider.components.find((c) => c.category === 'instruction_file');
    assert.ok(instruction);
    assert.ok(instruction.estimate);
    assert.equal(instruction.estimate.initialTokens, 4);
    assert.equal(provider.currentContext, null, 'a startup scenario is not current occupancy');
    const serialized = JSON.stringify(compact);
    for (const secret of ['abcdefghijklmnop', 'PRIVATE_SECRET_ARGUMENT', 'internalMeta', 'internalContentSha256']) assert.equal(serialized.includes(secret), false);
    assert.ok(Buffer.byteLength(serialized) < Buffer.byteLength(JSON.stringify(report)), 'remove duplicated detail rather than definitions from the original report');
    const markdown = api.formatCompactAuditReportMarkdown(compact);
    assert.ok(markdown.includes('POTENTIAL INVENTORY'));
    assert.ok(markdown.includes('ESTIMATED'));
    assert.ok(markdown.includes('RECENT UTILIZATION'));
    assert.ok(markdown.includes('N/A'));
    assert.deepEqual(api.buildCompactAuditReport(report), compact);
    assert.ok(api.formatAuditReportMarkdown(report).includes('## 02 / Context Footprint'));
    const exported = api.formatAuditReportJson(report);
    assert.equal(JSON.parse(exported).providers.codex.recentUtilization.performance, undefined, 'runtime profiling must not break deterministic evidence exports');
    report.providers.codex!.recentUtilization!.performance.durationMs += 100;
    assert.equal(api.formatAuditReportJson(report), exported);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('compact recent usage retains logical ambiguity across duplicate skill entries and omits scan instrumentation', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-compact-logical-'));
  const write = (relative: string, value: string) => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, value);
  };
  try {
    const workspace = path.join(home, 'repo');
    write('.claude/skills/unseen/SKILL.md', '---\nname: unseen\ndescription: other\n---\nPRIVATE_BODY\n');
    write('.claude/skills/demo/SKILL.md', '---\nname: demo\ndescription: user version\n---\nPRIVATE_USER_SKILL\n');
    write('repo/.claude/skills/demo/SKILL.md', '---\nname: demo\ndescription: workspace version\n---\nPRIVATE_WORKSPACE_SKILL\n');
    write('.claude/projects/elsewhere/elsewhere-session.jsonl', [
      JSON.stringify({type: 'user', sessionId: 'elsewhere-session', uuid: 'u1', cwd: path.join(home, 'elsewhere'), timestamp: '2026-12-06T12:00:00Z', message: {content: 'PRIVATE_PROMPT'}}),
      JSON.stringify({type: 'assistant', sessionId: 'elsewhere-session', uuid: 'a1', timestamp: '2026-12-06T12:01:00Z', message: {content: [{type: 'tool_use', id: 'tool-1', name: 'Skill', input: {skill: 'demo'}}]}}),
    ].join('\n') + '\n');
    const audit = await api.runHarnessAudit({providers: ['claude'], workspace, homeDir: home, claudeConfigDir: path.join(home, '.claude'),
      claudeJsonPath: path.join(home, '.claude.json'), managedClaudeDirs: [], env: {}, checkPidLiveness: false});
    const provider = api.buildCompactAuditReport(audit).providers[0]!;
    const usage = provider.recent!.items.find((item) => item.kind === 'skill' && item.name === 'demo')!;
    assert.equal(usage.calls, 1);
    assert.equal(usage.sessions, 1, 'recent usage is independent of audited workspace');
    assert.equal(usage.componentCandidates.length, 2);
    const exported = JSON.parse(api.formatAuditReportJson(audit)).providers.claude.recentUtilization;
    assert.deepEqual(exported, provider.recent);
    assert.ok(exported);
    assert.deepEqual(exported.unmatchedComponentIds, provider.components.filter(c => c.name === 'unseen').map(c => c.id));
    const md = api.formatAuditReportMarkdown(audit);
    assert.match(md, /First observed input/);
    assert.match(md, /\| `demo` \|.*explicit 1/);
    assert.match(md, /\| `unseen` \|.*none observed/);
    assert.doesNotMatch(md, /PRIVATE_/);
    assert.equal(usage.entryAttribution, 'not_observable');
    assert.equal(JSON.stringify(provider).includes('durationMs'), false);
    assert.equal(JSON.stringify(provider).includes('peakSampledMemoryBytes'), false);
    for (const text of ['PRIVATE_PROMPT', 'PRIVATE_USER_SKILL', 'PRIVATE_WORKSPACE_SKILL']) assert.equal(JSON.stringify(provider).includes(text), false);
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
});

test('Codex nested reads match system skills and ambiguous MCP prefixes remain candidates', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentra-linked-'));
  try {
    const codexHome = path.join(home, '.codex');
    const skill = path.join(codexHome, 'skills', '.system', 'demo');
    fs.mkdirSync(skill, {recursive: true});
    fs.mkdirSync(path.join(codexHome, 'sessions'));
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: demo\ndescription: sample\n---\n');
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.team]\ncommand="node"\n[mcp_servers.team__docs]\ncommand="node"\n');
    const rows = [
      {type: 'custom_tool_call', name: 'exec', input: 'text(await tools.exec_command({cmd:"Get-Content /skills/.system/demo/SKILL.md"}))'},
      {type: 'function_call', name: 'mcp__team__docs__search'},
    ];
    fs.writeFileSync(path.join(codexHome, 'sessions', 'rollout-a.jsonl'), rows.map(payload => JSON.stringify({type: 'response_item', payload})).join('\n') + '\n');
    const report = await api.runHarnessAudit({providers: ['codex'], homeDir: home, codexHome, managedCodexDirs: [], env: {}});
    const recent = api.buildCompactAuditReport(report).providers[0]!.recent!;
    assert.equal(recent.items.find(i => i.name === '.system/demo')?.componentCandidates.length, 1);
    assert.equal(recent.items.find(i => i.kind === 'mcp_tool')?.componentCandidates.length, 2);
    assert.deepEqual(recent.unmatchedComponentIds, []);
  } finally { fs.rmSync(home, {recursive: true, force: true}); }
});
