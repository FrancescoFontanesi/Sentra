import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { collectClaudeContext, parseClaudeContext } from '../src/auditor/claude-context.js';
import { runHarnessAudit, formatAuditReportJson, formatAuditReportMarkdown } from '../src/auditor/report.js';
import { buildAuditSummaryViewModel } from '../src/ui/viewmodel.js';
import type { ProviderAuditSection } from '../src/auditor/types.js';

const fixture = path.resolve(__dirname, '../../test/fixtures/fake-claude-context.mjs');

test('Claude native context only forwards token counts and preserves rounded categories without adding deferred tools', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sentra-native-claude-'));
  const requests: string[] = [];
  let redirect = false;
  const server = http.createServer((request, response) => {
    requests.push(request.method + ' ' + request.url);
    request.resume();
    response.writeHead(redirect ? 302 : 200, redirect ? {Location: '/v1/messages'} : {'Content-Type': 'application/json'});
    response.end(redirect ? '' : '{"input_tokens":123}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as {port: number}).port;
    const config = path.join(homeDir, '.claude');
    await fs.mkdir(path.join(config, 'skills/demo'), {recursive: true});
    await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({model: 'opus', env: {ANTHROPIC_BASE_URL: base}}));
    await fs.writeFile(path.join(config, 'skills/demo/SKILL.md'), '---\nname: demo\ndescription: test\n---\nPRIVATE_BODY');
    const options = {
      homeDir, env: {}, providers: ['claude' as const], managedClaudeDirs: [], checkPidLiveness: false,
      claudeContext: {executable: process.execPath, launcherArgs: [fixture, 'ok']},
    };
    const report = await runHarnessAudit(options);
    const current = report.providers.claude!.configuredStartup!;
    assert.equal(current.method, 'claude_context_estimate');
    assert.equal(current.subtotalTokens, 26300);
    assert.equal(current.deferredToolTokens, 8500);
    assert.equal(current.model, 'claude-opus-5-5');
    assert.equal(current.tokenCountSource, 'api');
    assert.equal(current.rows.find(row => row.category === 'system_tools')?.tokens, 11900);
    assert.equal(current.rows.find(row => row.category === 'skills')?.components[0]?.estimatedTokens, 230);
    assert.equal(current.rows.find(row => row.category === 'skills')?.nativeEntries?.[1]?.source, 'builtin');
    assert.ok(current.limitations.some(note => note.includes('configured count_tokens endpoint')));
    assert.deepEqual(requests, ['POST /v1/messages/count_tokens?beta=true']);
    const vm = buildAuditSummaryViewModel(report, 0).sections[0]!.startup!;
    assert.equal(vm.input, current.subtotalTokens);
    assert.equal(vm.deferredToolTokens, 8500);
    const json = formatAuditReportJson(report);
    assert.deepEqual(JSON.parse(json).providers.claude.configuredStartup, current);
    assert.doesNotMatch(json + formatAuditReportMarkdown(report), /PRIVATE_|sentra-local-context/);

    const valid = {
      is_error: false, num_turns: 0, total_cost_usd: 0,
      usage: {input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0},
      result: '**Model:** opus\n**Tokens:** 2k / 600k\n### Estimated usage by category\n| System prompt | 1k |\n| System tools | 1k |',
    };
    assert.equal(parseClaudeContext(JSON.stringify(valid), report.providers.claude!)?.subtotalTokens, 2000);
    for (const patch of [{num_turns: 1}, {total_cost_usd: 0.01}, {usage: {input_tokens: 2}}, {
      modelUsage: {opus: {inputTokens: 1}},
    }, {result: valid.result.replace('2k', '9k')}, {result: 'invalid'}]) {
      assert.equal(parseClaudeContext(JSON.stringify({...valid, ...patch}), report.providers.claude!), undefined);
    }

    redirect = true;
    const noRedirect = await collectClaudeContext({...options, claudeContext: {
      executable: process.execPath, launcherArgs: [fixture, 'redirect'],
    }}, report.providers.claude!, base);
    assert.equal(noRedirect?.tokenCountSource, 'local_fallback');
    assert.ok(noRedirect?.limitations.some(note => note.includes('fallback estimates')));
    assert.deepEqual(requests, ['POST /v1/messages/count_tokens?beta=true', 'POST /v1/messages/count_tokens?beta=true']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(homeDir, {recursive: true, force: true});
  }
});

test('Claude native context has bounded execution and aborts without exposing a partial result', async () => {
  const section = {inventory: []} as unknown as ProviderAuditSection;
  const options = {env: {}, claudeContext: {
    executable: process.execPath, launcherArgs: [fixture, 'hang'], timeoutMs: 200,
  }};
  const before = Date.now();
  assert.equal(await collectClaudeContext(options, section), undefined);
  assert.ok(Date.now() - before < 3000);
  const abort = new AbortController();
  const abortedAt = Date.now();
  const running = collectClaudeContext({...options, claudeContext: {...options.claudeContext, timeoutMs: 3000}, signal: abort.signal}, section);
  abort.abort();
  assert.equal(await running, undefined);
  assert.ok(Date.now() - abortedAt < 1000);
});
