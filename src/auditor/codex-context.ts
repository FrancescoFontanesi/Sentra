import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveCodexHome } from '../providers/codex/discovery.js';
import { asSafeObj, sanitizeUntrustedScalar } from './readers.js';
import { cliInfo, nativeExecutable, runNativeCommand } from './native-command.js';
import { matchesSkill } from './codex-startup.js';
import type { AuditOptions, ConfiguredStartup, ProviderAuditSection } from './types.js';

type Row = ConfiguredStartup['rows'][number];

/** Size the model-visible input rendered by `codex debug prompt-input`. Only counts and skill names survive. */
export function parseCodexPromptInput(stdout: string, section: ProviderAuditSection): ConfiguredStartup | undefined {
  let items: unknown;
  try { items = JSON.parse(stdout); } catch { return; }
  if (!Array.isArray(items)) return;
  const points = new Map<string, number>();
  const entries: NonNullable<Row['nativeEntries']> = [];
  const add = (category: string, text: string) => points.set(category, (points.get(category) ?? 0) + [...text].length);
  let hasSystemPrompt = false;

  const addTools = (tool: unknown) => {
    const name = asSafeObj(tool)?.name;
    add(typeof name === 'string' && /^(mcp__|codex_apps)/.test(name) ? 'mcp_tools' : 'system_tools', JSON.stringify(tool));
  };

  for (const value of items) {
    const item = asSafeObj(value);
    if (item?.type === 'additional_tools' && Array.isArray(item.tools)) {
      item.tools.forEach(addTools);
      continue;
    }
    if (item?.type !== 'message' || !Array.isArray(item.content)) {
      add('other', JSON.stringify(value));
      continue;
    }
    for (const part of item.content) {
      const text = asSafeObj(part)?.text;
      if (typeof text !== 'string') { add('other', JSON.stringify(part)); continue; }
      if (item.role === 'developer' && !hasSystemPrompt && text.startsWith('You are ')) {
        hasSystemPrompt = true;
        add('system_prompt', text);
      } else if (item.role === 'developer' && text.startsWith('<skills_instructions>')) {
        add('skills', text);
        for (const line of text.split(/\r?\n/)) {
          if (!/SKILL\.md\)\s*$/.test(line)) continue;
          const name = sanitizeUntrustedScalar(/^- ([\w.:-]{1,200}): /.exec(line)?.[1] ?? '', 200);
          if (!name) continue;
          const matches = section.inventory.filter(c => matchesSkill(c, name));
          const componentIds = matches.map(c => c.id);
          const source = !matches.length ? 'unknown' : matches.some(c => c.originPluginId) ? 'plugin' : 'user';
          entries.push({ name, source, estimatedTokens: Math.ceil([...line].length / 4), componentIds });
        }
      } else if (item.role === 'developer' && text.startsWith('<multi_agent')) {
        add('agents', text);
      } else if (item.role === 'user' && text.startsWith('# AGENTS.md instructions')) {
        add('instructions', text);
      } else {
        add('other', text);
      }
    }
  }
  if (!hasSystemPrompt) return;

  const rows: Row[] = [...points].map(([category, n]) => ({
    category, label: category, tokens: Math.ceil(n / 4), unquantifiedComponentIds: [],
    components: category !== 'skills' ? [] : entries.flatMap(entry => entry.componentIds.length === 1
      ? [{ componentId: entry.componentIds[0]!, estimatedTokens: entry.estimatedTokens }] : []),
    ...(category === 'skills' ? { nativeEntries: entries } : {}),
  }));
  return {
    provider: 'codex', scope: 'global_configuration', source: 'native_prompt', method: 'unicode_codepoints_div_4',
    coverage: 'partial', rows, subtotalTokens: rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0),
    limitations: [
      'Model-visible input rendered by codex debug prompt-input, sized at code points / 4 (uncalibrated, tends to overstate tool JSON).',
      'Rendered from an empty directory: project instructions and user prompts are excluded.',
      'Tools injected only by the IDE or TUI session may be absent. The command can refresh Codex logs and bundled skills.',
    ],
  };
}

export async function collectCodexContext(options: AuditOptions, section: ProviderAuditSection, model: string | undefined): Promise<ConfiguredStartup | undefined> {
  if (options.codexContext?.enabled === false || options.signal?.aborted) return;
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), CODEX_HOME: resolveCodexHome(options) };
  const cli = await nativeExecutable('codex', env, options.codexContext?.executable);
  if (!cli) return;
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sentra-codex-context-'));
  const control = new AbortController();
  const cancel = () => control.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const timer = setTimeout(cancel, options.codexContext?.timeoutMs ?? 15_000);
  timer.unref();
  try {
    const launcher = options.codexContext?.launcherArgs ?? [];
    const run = { cwd, env, signal: control.signal };
    const override = model && /^[A-Za-z0-9._:-]{1,80}$/.test(model) ? ['-c', 'model="' + model + '"'] : [];
    const stdout = await runNativeCommand(cli, [...launcher, 'debug', 'prompt-input', ...override], run);
    const result = stdout ? parseCodexPromptInput(stdout, section) : undefined;
    if (result) {
      result.model = model;
      const info = await cliInfo(cli, launcher, run, options.homeDir);
      if (info) result.cli = info;
    }
    return result;
  } finally {
    cancel();
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
