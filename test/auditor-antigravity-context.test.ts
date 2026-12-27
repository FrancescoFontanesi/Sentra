import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectAntigravityContext, parseAntigravityCommand } from '../src/auditor/antigravity-context.js';
import { runHarnessAudit, formatAuditReportJson, formatAuditReportMarkdown, buildCompactAuditReport, formatCompactAuditReportMarkdown } from '../src/auditor/report.js';
import { matchesSkill } from '../src/auditor/codex-startup.js';
import { buildAuditSummaryViewModel } from '../src/ui/viewmodel.js';
import type { AuditOptions, ProviderAuditSection } from '../src/auditor/types.js';

const fixture = path.resolve(__dirname, '../../test/fixtures/fake-agy-context.mjs');

test('Antigravity shares current composition, reads native catalogs and excludes historical usage from missing categories', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sentra-agy-audit-'));
  const write = async (relative: string, value: string) => {
    const file = path.join(homeDir, relative);
    await fs.mkdir(path.dirname(file), {recursive: true});
    await fs.writeFile(file, value);
  };
  try {
    await write('.gemini/AGENTS.md', '12345678');
    await write('.gemini/skills/demo/SKILL.md', '---\nname: demo\ndescription: description\n---\nPRIVATE_BODY');
    await write('repo/AGENTS.md', 'PRIVATE_PROJECT'.repeat(100));
    await write('.gemini/antigravity/brain/12345678-1234-1234-1234-123456789abc/.system_generated/logs/transcript.jsonl',
      JSON.stringify({type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, status: 'DONE',
        created_at: '2026-12-01T10:00:00Z', model: 'old', input_tokens: 90000, output_tokens: 5}) + '\n');
    const options: AuditOptions = {
      homeDir, env: {}, providers: ['antigravity'],
      antigravityContext: {executable: process.execPath, launcherArgs: [fixture, 'ok']},
    };
    await write('.gemini/config/plugins/pack/plugin.json', '{"name":"pack"}');
    await write('.gemini/config/plugins/pack/skills/extra/SKILL.md', '---\nname: extra\ndescription: test\n---\n');
    let previous;
    for (const workspace of [undefined, path.join(homeDir, 'repo')]) {
      const report = await runHarnessAudit({...options, workspace});
      const current = report.providers.antigravity!.configuredStartup!;
      assert.equal(current.model, 'gemini-current');
      assert.equal(current.scope, 'global_configuration');
      assert.equal(current.source, 'native_catalog');
      const pluginSkill = report.providers.antigravity!.inventory.find(c => c.category === 'skill' && c.name === 'extra')!;
      assert.equal(matchesSkill(pluginSkill, 'pack:extra'), true);
      const skills = current.rows.find(row => row.category === 'skills')!;
      assert.equal(skills.nativeEntries?.length, 2);
      assert.equal(skills.nativeEntries?.[1]?.source, 'builtin');
      assert.equal(skills.components.length, 1);
      const expected = [
        {name: 'demo', description: 'description', path: '/PRIVATE_HOME/demo/SKILL.md'},
        {name: 'internal', description: 'builtin', path: ''},
      ].reduce((sum, item) => sum + Math.ceil([...JSON.stringify(item)].length / 4), 0);
      assert.equal(skills.tokens, expected);
      assert.equal(current.subtotalTokens, expected + 2);
      assert.equal(current.rows.find(row => row.category === 'system_prompt')?.tokens, null);
      assert.equal(current.rows.find(row => row.category === 'system_tools')?.tokens, null);
      assert.equal(current.rows.find(row => row.category === 'agents')?.tokens, 0);
      const vm = buildAuditSummaryViewModel(report, 0).sections[0]!.startup!;
      assert.equal(vm.input, current.subtotalTokens);
      assert.equal(vm.model, 'gemini-current');
      assert.equal(vm.appCatalog, undefined);
      assert.deepEqual(JSON.parse(formatAuditReportJson(report)).providers.antigravity.configuredStartup, current);
      assert.deepEqual(buildCompactAuditReport(report).providers[0]!.configuredStartup, current);
      const md = formatAuditReportMarkdown(report);
      assert.match(md, /current global configuration/);
      assert.doesNotMatch(md, /Historical observations/);
      assert.match(formatCompactAuditReportMarkdown(buildCompactAuditReport(report)), /current global configuration/);
      assert.doesNotMatch(JSON.stringify(current) + JSON.stringify(vm), /PRIVATE_|manual|90000/);
      assert.doesNotMatch(md, /PRIVATE_/);
      if (previous) assert.deepEqual(current, previous);
      previous = current;
    }
    const fallback = async () => (await runHarnessAudit({...options, antigravityContext: {enabled: false}})).providers.antigravity!.configuredStartup!;
    const before = await fallback();
    assert.equal(before.subtotalTokens, 9);
    assert.equal(before.source, 'local_files');
    await write('.gemini/config/config.json', JSON.stringify({plugins: {pack: {enabled: false}}}));
    const disabled = await fallback();
    assert.equal(disabled.subtotalTokens, 6);
    await write('.gemini/AGENTS.md', '1234567890123456');
    assert.equal((await fallback()).subtotalTokens, 8);
  } finally { await fs.rm(homeDir, {recursive: true, force: true}); }
});

test('Antigravity catalogs reject incompatible, ambiguous, persisted and nonzero-turn results with bounded execution', async () => {
  const section = {inventory: [], configuredStartup: {rows: [], limitations: []}} as unknown as ProviderAuditSection;
  for (const mode of ['old', 'used', 'persisted', 'ambiguous', 'hang']) {
    assert.equal(await collectAntigravityContext({
      env: {}, antigravityContext: {executable: process.execPath, launcherArgs: [fixture, mode], timeoutMs: mode === 'hang' ? 250 : 4000},
    }, section), undefined);
  }
  const valid = {status: 'SUCCESS', conversation_id: '', num_turns: 0,
    usage: {input_tokens: 0, output_tokens: 0, total_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0},
    command: {name: 'skills', data: {skills: []}}};
  assert.deepEqual(parseAntigravityCommand(JSON.stringify(valid), 'skills'), {skills: []});
  for (const patch of [{num_turns: 1}, {conversation_id: 'history'}, {usage: {...valid.usage, input_tokens: 1}}]) {
    assert.equal(parseAntigravityCommand(JSON.stringify({...valid, ...patch}), 'skills'), undefined);
  }
  const abort = new AbortController();
  const running = collectAntigravityContext({env: {}, signal: abort.signal,
    antigravityContext: {executable: process.execPath, launcherArgs: [fixture, 'hang'], timeoutMs: 3000}}, section);
  abort.abort();
  assert.equal(await running, undefined);
});
