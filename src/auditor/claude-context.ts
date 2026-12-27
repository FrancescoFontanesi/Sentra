import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { resolveClaudePaths } from '../providers/claude/discovery.js';
import { asSafeObj, sanitizeUntrustedScalar } from './readers.js';
import { cliInfo, nativeExecutable, runNativeCommand } from './native-command.js';
import { matchesSkill } from './codex-startup.js';
import type { AuditOptions, ConfiguredStartup, ProviderAuditSection } from './types.js';

const CATEGORIES: Record<string, [string, string]> = {
  'System prompt': ['system_prompt', 'System prompt'],
  'System tools': ['system_tools', 'Native tool schemas'],
  'MCP tools': ['mcp_tools', 'MCP tool schemas'],
  'Custom agents': ['agents', 'Custom agent metadata'],
  'Memory files': ['instructions', 'Memory files / global rules'],
  Skills: ['skills', 'Skill metadata'],
  Messages: ['messages', 'Initial messages'],
};

function count(text: string): number | undefined {
  const match = /^~?([\d,]+(?:\.\d+)?)\s*([km]?)$/i.exec(text.trim());
  if (!match) return;
  const n = Math.round(Number(match[1]!.replace(/,/g, '')) * (match[2]?.toLowerCase() === 'm' ? 1e6 : match[2] ? 1e3 : 1));
  return Number.isSafeInteger(n) && n >= 0 && n <= 10_000_000 ? n : undefined;
}

/** Parse only allowlisted data from the native zero-turn report. Never render its Markdown. */
export function parseClaudeContext(stdout: string, section: ProviderAuditSection): ConfiguredStartup | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return; }
  const output = asSafeObj(parsed);
  const usage = asSafeObj(output?.usage);
  if (!output || output.is_error !== false || output.num_turns !== 0 || output.total_cost_usd !== 0 || !usage ||
      ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].some(k => usage[k] !== 0) ||
      typeof output.result !== 'string') return;
  const models = asSafeObj(output.modelUsage);
  if (models && Object.values(models).some(raw => {
    const model = asSafeObj(raw);
    return model && ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'].some(k =>
      typeof model[k] === 'number' && model[k] > 0);
  })) return;
  const text = output.result;
  const model = /^\*\*Model:\*\*\s+([A-Za-z0-9._:-]{1,120})\s*$/m.exec(text)?.[1];
  const total = count(/^\*\*Tokens:\*\*\s+([^/]+)\//m.exec(text)?.[1] ?? '');
  if (!model || total === undefined) return;

  const rows: ConfiguredStartup['rows'] = [];
  let table = '';
  let deferredToolTokens: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('### ')) { table = line.slice(4).trim(); continue; }
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
    if (table === 'Estimated usage by category' || table === 'Usage by category') {
      if (cells[0] === 'System tools (deferred)' || cells[0] === 'MCP tools (deferred)') {
        const deferred = count(cells[1] ?? '');
        if (deferred === undefined) return;
        deferredToolTokens = (deferredToolTokens ?? 0) + deferred;
        continue;
      }
      const pair = CATEGORIES[cells[0]!];
      if (!pair) continue; // Free space and buffers are capacity reservations.
      if (rows.some(row => row.category === pair[0])) return;
      const tokens = count(cells[1] ?? '');
      if (tokens === undefined) return;
      rows.push({ category: pair[0], label: pair[1], tokens, components: [], unquantifiedComponentIds: [], nativeEntries: [] });
    } else {
      const category = table === 'Skills' ? 'skills' : table === 'Custom Agents' ? 'agents' : table === 'Memory Files' ? 'instructions' : undefined;
      const row = rows.find(row => row.category === category);
      const tokens = count(cells[2] ?? '');
      if (!row || tokens === undefined) continue;
      const name = sanitizeUntrustedScalar(category === 'instructions' ? (cells[1] ?? '').split(/[\\/]/).pop() ?? '' : cells[0] ?? '', 160);
      if (!name) return;
      const candidates = section.inventory.filter(c => {
        if (c.scope === 'workspace' || c.scope === 'workspace_local') return false;
        if (category === 'skills') return matchesSkill(c, name);
        if (category === 'agents') return c.category === 'agent' && c.name === name;
        return c.category === 'instruction_file' && c.name === name;
      });
      const componentIds = candidates.map(c => c.id);
      const origin = category === 'instructions' ? cells[0] ?? '' : cells[1] ?? '';
      const source = /^Built-in$/i.test(origin) ? 'builtin' : /^Plugin/.test(origin) ? 'plugin' :
        /^User$/i.test(origin) ? 'user' : /^Managed$/i.test(origin) ? 'managed' : /^claude\.ai/i.test(origin) ? 'claude_ai' : 'unknown';
      row.nativeEntries!.push({ name, source, estimatedTokens: tokens, componentIds });
      if (componentIds.length === 1) row.components.push({ componentId: componentIds[0]!, estimatedTokens: tokens });
    }
  }
  if (!rows.some(row => row.category === 'system_prompt') || !rows.some(row => row.category === 'system_tools')) return;
  const sum = rows.reduce((n, row) => n + (row.tokens ?? 0), 0);
  if (Math.abs(sum - total) > Math.max(300, total * 0.02)) return;
  return {
    provider: 'claude', scope: 'global_configuration', source: 'native_context', model, method: 'claude_context_estimate',
    coverage: 'partial', subtotalTokens: total, rows, deferredToolTokens,
    limitations: [
      'Native Claude context estimate, rounded by the provider. No inference or session persistence.',
      'Hooks are disabled. Workspace files and user prompts are excluded.',
      'Deferred tool definitions are reported separately and excluded from the initial subtotal.',
      'Plugin initialization may refresh local caches. CLI print mode can differ from an IDE session.',
    ],
  };
}

export async function collectClaudeContext(options: AuditOptions, section: ProviderAuditSection, apiBase = 'https://api.anthropic.com'): Promise<ConfiguredStartup | undefined> {
  if (options.claudeContext?.enabled === false || options.signal?.aborted) return;
  const cli = await nativeExecutable('claude', options.env ?? process.env, options.claudeContext?.executable);
  if (!cli) return;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sentra-claude-context-'));
  let counted = 0;
  let failed = 0;
  // Only token-count requests can leave this loopback proxy. Generations and redirects are always rejected.
  const server = http.createServer((request, response) => {
    const url = request.url ?? '';
    const isCount = request.method === 'POST' && url.split('?')[0] === '/v1/messages/count_tokens';
    const reject = () => {
      if (response.writableEnded || response.destroyed) return;
      if (isCount) failed++;
      response.writeHead(400, { 'Content-Type': 'application/json', Connection: 'close' });
      response.end('{"type":"error","error":{"type":"invalid_request_error","message":"Context token count unavailable"}}');
    };
    if (!isCount ||
        Number(request.headers['content-length'] ?? 0) > 1024 * 1024) {
      request.resume();
      reject();
      return;
    }
    try {
      const target = new URL(apiBase);
      if (!['http:', 'https:'].includes(target.protocol)) { request.resume(); reject(); return; }
      target.pathname = target.pathname.replace(/\/$/, '') + '/v1/messages/count_tokens';
      target.search = url.includes('?') ? url.slice(url.indexOf('?')) : '';
      const { host: _host, connection: _connection, ...headers } = request.headers;
      const upstream = (target.protocol === 'https:' ? https : http).request(target, {
        method: 'POST', headers, signal: control.signal, timeout: 5000,
      }, incoming => {
        if (incoming.statusCode !== 200) { incoming.resume(); reject(); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 64 * 1024) upstream.destroy();
          else chunks.push(chunk);
        });
        incoming.on('end', () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString('utf8')).input_tokens;
            if (!Number.isSafeInteger(value) || value < 0) { reject(); return; }
            counted++;
            response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
            response.end(JSON.stringify({ input_tokens: value }));
          } catch { reject(); }
        });
        incoming.on('error', () => { if (!response.writableEnded) reject(); });
      });
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => { if (!response.writableEnded) reject(); });
      request.pipe(upstream);
    } catch { request.resume(); reject(); }
  });
  const control = new AbortController();
  const cancel = () => control.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) control.abort();
  const timer = setTimeout(cancel, options.claudeContext?.timeoutMs ?? 15_000);
  timer.unref();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    if (control.signal.aborted) return;
    const address = server.address();
    if (!address || typeof address === 'string') return;
    const local = {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + address.port,
      CLAUDE_CODE_USE_BEDROCK: '0', CLAUDE_CODE_USE_VERTEX: '0', CLAUDE_CODE_USE_FOUNDRY: '0',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    };
    const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), ...local };
    env.CLAUDE_CONFIG_DIR = resolveClaudePaths({
      homeDir: options.homeDir, claudeConfigDir: options.claudeConfigDir,
      claudeJsonPath: options.claudeJsonPath, env: options.env,
    }).configDir;
    const args = [...(options.claudeContext?.launcherArgs ?? []),
      '-p', '/context', '--no-session-persistence', '--setting-sources', 'user', '--output-format', 'json',
      '--settings', JSON.stringify({ disableAllHooks: true, apiKeyHelper: '', env: local }),
    ];
    const stdout = await runNativeCommand(cli, args, { cwd: dir, env, signal: control.signal });
    const result = stdout ? parseClaudeContext(stdout, section) : undefined;
    if (result) {
      const info = await cliInfo(cli, options.claudeContext?.launcherArgs ?? [], { cwd: dir, env, signal: control.signal }, options.homeDir);
      if (info) result.cli = info;
      result.tokenCountSource = counted === 0 ? 'local_fallback' : failed ? 'mixed' : 'api';
      result.limitations.push(counted === 0
        ? 'Token-count service unavailable. Claude used local fallback estimates.'
        : failed ? 'Some token-count requests failed. Native values may mix API and fallback estimates.'
        : 'Token counts obtained through the configured count_tokens endpoint. Model generation was blocked.');
    }
    return result;
  } catch {
    return;
  } finally {
    control.abort();
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    server.closeAllConnections();
    server.close();
    // Claude creates a project folder for the temporary cwd. rmdir only succeeds while it is empty.
    const project = path.join(resolveClaudePaths({
      homeDir: options.homeDir, claudeConfigDir: options.claudeConfigDir,
      claudeJsonPath: options.claudeJsonPath, env: options.env,
    }).configDir, 'projects', (await fs.realpath(dir).catch(() => dir)).replace(/[^A-Za-z0-9]/g, '-'));
    for (const folder of [path.join(project, 'memory'), project]) await fs.rmdir(folder).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
