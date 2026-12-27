import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveAntigravityPaths } from '../providers/antigravity/discovery.js';
import { readAntigravityContextBreakdown, readAntigravitySummaries } from '../providers/antigravity/sqlite-reader.js';
import { asSafeObj, sanitizeDisplayPath, sanitizeUntrustedScalar } from './readers.js';
import { matchesSkill } from './codex-startup.js';
import { describeCli, nativeExecutable, runNativeCommand } from './native-command.js';
import { answersQuotaVersion } from '../providers/antigravity/quota-cli.js';
import type { AuditOptions, ConfiguredStartup, ProviderAuditSection } from './types.js';

/** Native read-only commands must confirm zero usage and no conversation identity. */
export function parseAntigravityCommand(stdout: string, command: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return; }
  const output = asSafeObj(parsed);
  const usage = asSafeObj(output?.usage);
  const result = asSafeObj(output?.command);
  if (!output || output.status !== 'SUCCESS' || output.num_turns !== 0 || output.conversation_id !== '' || !usage ||
      ['input_tokens', 'output_tokens', 'total_tokens', 'thinking_tokens', 'cache_read_tokens'].some(k => usage[k] !== 0) ||
      result?.name !== command) return;
  return asSafeObj(result.data);
}

/** Newest primary conversation that recorded a consistent per-category breakdown. */
async function recordedBreakdown(options: AuditOptions) {
  const { roots } = resolveAntigravityPaths({
    homeDir: options.homeDir, agyDir: options.antigravityDir, agyCliDir: options.antigravityCliDir,
  });
  const files: Array<{ id: string; file: string; mtimeMs: number }> = [];
  const nested = new Set<string>();
  const workspaces = new Map<string, string>();
  for (const root of roots) {
    const summaries = await readAntigravitySummaries(path.join(root, 'conversation_summaries.db'), roots, 200);
    for (const row of summaries.rows) {
      if (row.parentConversationId || row.nestingDepth > 0) nested.add(row.conversationId);
      if (row.workspace) workspaces.set(row.conversationId, row.workspace);
    }
    const dir = path.join(root, 'conversations');
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!name.endsWith('.db')) continue;
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat) files.push({ id: name.slice(0, -3).toLowerCase(), file, mtimeMs: stat.mtimeMs });
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  // shortcut: only the 20 newest conversations are probed; raise if older breakdowns must be found.
  for (const { id, file, mtimeMs } of files.filter(f => !nested.has(f.id)).slice(0, 20)) {
    const breakdown = await readAntigravityContextBreakdown(file, roots);
    const workspace = workspaces.get(id);
    if (breakdown) return { ...breakdown, id, recordedAt: new Date(mtimeMs).toISOString(),
      ...(workspace ? { workspace: sanitizeDisplayPath(workspace, {homeDir: options.homeDir ?? os.homedir()}) } : {}) };
  }
}

/** Replace local heuristics with the recorded native categories, all expressed in the native unit (bytes / 3). */
function withBreakdown(rows: ConfiguredStartup['rows'], recorded: NonNullable<Awaited<ReturnType<typeof recordedBreakdown>>>,
  section: ProviderAuditSection): ConfiguredStartup['rows'] {
  const native = (label: string) => recorded.categories.find(c => c.label === label);
  const session = (category: string, label: string) => ({
    // Categories add up to the stored total, so an absent MCP one is zero; other absences are unknown.
    category, label: category, tokens: native(label)?.tokens ?? (category === 'mcp_tools' ? 0 : null), components: [], unquantifiedComponentIds: [],
    nativeEntries: (native(label)?.entries ?? []).map(e => ({
      name: e.name, source: 'builtin' as const, estimatedTokens: e.tokens, componentIds: [],
    })),
  });
  const bytes = new Map(section.inventory.map(c => [c.id, c.footprint.staticFileBytes]));
  const local = rows.map(row => {
    if (row.category !== 'instructions') return row;
    const components = row.components.map(e => ({
      componentId: e.componentId, estimatedTokens: Math.ceil((bytes.get(e.componentId) ?? e.estimatedTokens * 4) / 3),
    }));
    return { ...row, components, tokens: components.length ? components.reduce((n, e) => n + e.estimatedTokens, 0) : row.tokens };
  });
  const agents = local.find(row => row.category === 'agents');
  const harnessAgents = session('agents', 'Subagents');
  const known = ['System Prompt', 'Tools', 'Mcp Tools', 'Subagents', 'Skills', 'Rules', 'Chat Messages'];
  const unknown = recorded.categories.filter(c => !known.includes(c.label));
  return [
    ...unknown.map(c => session('other', c.label)),
    ...local.filter(row => row.category === 'skills' || row.category === 'instructions'),
    session('system_prompt', 'System Prompt'), session('system_tools', 'Tools'), session('mcp_tools', 'Mcp Tools'),
    { ...harnessAgents, tokens: (harnessAgents.tokens ?? 0) + (agents?.tokens ?? 0), components: agents?.components ?? [],
      unquantifiedComponentIds: agents?.unquantifiedComponentIds ?? [],
      nativeEntries: [...harnessAgents.nativeEntries, ...(agents?.nativeEntries ?? [])] },
  ];
}

function catalogRow(items: unknown, category: 'skills' | 'agents', section: ProviderAuditSection, nativeUnit: boolean, homeDir?: string): ConfiguredStartup['rows'][number] | undefined {
  if (!Array.isArray(items) || items.length > 2000) return;
  const row: ConfiguredStartup['rows'][number] = {
    category, label: category === 'skills' ? 'Skill catalog metadata' : 'Custom agent metadata',
    tokens: 0, components: [], unquantifiedComponentIds: [], nativeEntries: [],
  };
  const names = new Set<string>();
  for (const value of items) {
    const item = asSafeObj(value);
    if (!item || typeof item.name !== 'string' || typeof item.description !== 'string' || item.name.length > 256 ||
        item.description.length > 32_000) return;
    if (category === 'skills') {
      if (typeof item.model_invocable !== 'boolean' || typeof item.builtin !== 'boolean' || typeof item.path !== 'string') return;
      if (!item.model_invocable) continue;
    }
    const name = sanitizeUntrustedScalar(item.name, 160);
    if (!name || name !== item.name || names.has(name)) return;
    names.add(name);
    // Size only catalog fields. Full skill/agent bodies are loaded on invocation.
    const text = JSON.stringify({name: item.name, description: item.description,
      ...(category === 'skills' ? {path: item.path} : {})});
    // With a recorded breakdown, size the line as the prompt renders it, in the native unit.
    const estimatedTokens = nativeUnit
      ? Math.ceil(Buffer.byteLength('- ' + item.name + (category === 'skills' ? ' (' + String(item.path) + ')' : '') + ': ' + item.description + '\n') / 3)
      : Math.ceil([...text].length / 4);
    const candidates = section.inventory.filter(c => c.scope !== 'workspace' && c.scope !== 'workspace_local' &&
      (category === 'skills' ? matchesSkill(c, name) : c.category === 'agent' && c.name === name));
    const componentIds = candidates.map(c => c.id);
    const source = item.builtin ? 'builtin' : candidates.some(c => c.originPluginId) ? 'plugin' : candidates.length ? 'user' : 'unknown';
    // Unmatched entries have no inventory component: keep their location so they can still be found.
    const at = !componentIds.length && typeof item.path === 'string' && item.path
      ? sanitizeDisplayPath(item.path, {homeDir: homeDir ?? os.homedir()}) : undefined;
    row.nativeEntries!.push({name, source, estimatedTokens, componentIds, ...(at ? {path: at} : {})});
    if (componentIds.length === 1) row.components.push({componentId: componentIds[0]!, estimatedTokens});
    row.tokens! += estimatedTokens;
  }
  return row;
}

/** Read the global model/catalog without creating a conversation or sending a prompt. */
export async function collectAntigravityContext(options: AuditOptions, section: ProviderAuditSection): Promise<ConfiguredStartup | undefined> {
  if (options.antigravityContext?.enabled === false || options.signal?.aborted || !section.configuredStartup) return;
  const env: NodeJS.ProcessEnv = {...(options.env ?? process.env)};
  if (options.homeDir) {
    env.HOME = options.homeDir;
    env.USERPROFILE = options.homeDir;
  }
  const cli = await nativeExecutable('agy', env, options.antigravityContext?.executable);
  if (!cli) return;
  // Antigravity can retain its working-directory handle in a background service.
  // Use the existing temporary root, which also excludes the audited workspace.
  const cwd = os.tmpdir();
  const control = new AbortController();
  const cancel = () => control.abort();
  options.signal?.addEventListener('abort', cancel, {once: true});
  if (options.signal?.aborted) cancel();
  const timer = setTimeout(cancel, options.antigravityContext?.timeoutMs ?? 15_000);
  timer.unref();
  const run = (args: string[]) => runNativeCommand(cli, [...(options.antigravityContext?.launcherArgs ?? []), ...args],
    {cwd, env, signal: control.signal});
  try {
    const version = await run(['--version']);
    // Versions before the read-only slash-command fix could send unknown commands as prompts.
    if (!version || !answersQuotaVersion(version)) return;
    const command = async (name: string) => {
      const stdout = await run(['-p', '/' + name, '--output-format', 'json']);
      return stdout ? parseAntigravityCommand(stdout, name) : undefined;
    };
    const help = await command('help');
    if (!Array.isArray(help?.commands)) return;
    const supported = new Set(help.commands.map(raw => asSafeObj(raw)?.name));
    if (!supported.has('model') || !supported.has('skills')) return;
    const [model, skills, agents] = await Promise.all([
      command('model'), command('skills'), supported.has('agents') ? command('agents') : undefined,
    ]);
    if (typeof model?.id !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(model.id)) return;
    const recorded = await recordedBreakdown(options);
    const skillRow = catalogRow(skills?.skills, 'skills', section, !!recorded, options.homeDir);
    if (!skillRow) return;
    const agentRow = agents ? catalogRow(agents.agents, 'agents', section, !!recorded, options.homeDir) : undefined;
    const info = describeCli(version, cli, options.homeDir);
    if (control.signal.aborted) return;
    const current = section.configuredStartup;
    const catalog = current.rows.map(row => row.category === 'skills' ? skillRow : row.category === 'agents' && agentRow ? agentRow : row);
    const rows = recorded ? withBreakdown(catalog, recorded, section) : catalog;
    return {
      ...current, source: recorded ? 'native_session' : 'native_catalog', model: model.id, rows,
      ...(recorded ? {method: 'utf8_bytes_div_3' as const, session: {id: recorded.id, recordedAt: recorded.recordedAt, ...(recorded.workspace ? {workspace: recorded.workspace} : {})}} : {}),
      ...(info ? {cli: info} : {}),
      subtotalTokens: rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0),
      coverage: 'partial',
      limitations: [
        ...(recorded ? [
          'System prompt, tools, MCP and subagent text come from the recorded session below; skills and rules are current.',
          'Native unit is UTF-8 bytes / 3, which overstates billed input tokens. Chat messages are excluded.',
          'That session may use another model, workspace or CLI version than the current ones.',
          'Files included in rules with @path are not expanded.',
        ] : [...current.limitations,
          'Antigravity has no headless context command and no recorded breakdown was found: system prompt and tool definitions are unavailable.']),
        'Native Antigravity catalog commands confirmed zero turns, zero token usage and no conversation.',
        'Native catalog discovery may refresh provider caches or logs.',
        'Catalog estimates include names, descriptions and skill paths; no full skill or agent bodies.',
      ],
    };
  } catch {
    return;
  } finally {
    cancel();
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
