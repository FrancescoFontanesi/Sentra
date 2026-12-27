import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveCodexHome } from '../providers/codex/discovery.js';
import { asSafeObj, inspectPathSafe, parseJsonSafe, readTextFileChecked, resolveAuthorizedRoots } from './readers.js';
import type { RecentUtilizationReport } from './recent.js';
import type { JsonObject } from '../acquisition/types.js';
import type { AuditOptions } from './types.js';

interface AppSchema {
  name: string;
  tools: number;
  schemaBytes: number;
  estimatedTokens: number;
  directCalls: number | null;
  indirectRequests: number | null;
  lastObservedAt: string | null;
}

export type CodexApps =
  | { status: 'unavailable'; reason: 'config' | 'missing' | 'ambiguous' | 'unreadable' | 'unsupported' | 'limit' }
  | {
      status: 'cached';
      exposure: 'unknown';
      disabled?: boolean;
      method: 'unicode_codepoints_div_4';
      tools: number;
      schemaBytes: number;
      estimatedTokens: number;
      modifiedAt: string | null;
      apps: AppSchema[];
    };

export function codexAppSettings(config: JsonObject) {
  const enabled = asSafeObj(config.features)?.apps;
  const disabled = new Set<string>();
  for (const [id, value] of Object.entries(asSafeObj(config.apps) ?? {})) {
    if (asSafeObj(value)?.enabled === false) disabled.add(id);
  }
  return { enabled: enabled !== false, disabled };
}

function namespaceFor(name: string) {
  return 'codex_apps__' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

// The cache is account-scoped. Never merge accounts or infer the active one from mtime.
export async function collectCodexApps(options: AuditOptions, recent: RecentUtilizationReport,
  settings: ReturnType<typeof codexAppSettings> | undefined): Promise<CodexApps> {
  if (!settings) return { status: 'unavailable', reason: 'config' };
  if (!settings.enabled) return {
    status: 'cached', disabled: true, exposure: 'unknown', method: 'unicode_codepoints_div_4',
    modifiedAt: null, tools: 0, schemaBytes: 0, estimatedTokens: 0, apps: [],
  };
  const home = resolveCodexHome(options);
  const roots = await resolveAuthorizedRoots([home]);
  const dir = path.join(home, 'cache', 'codex_apps_tools');
  const meta = await inspectPathSafe(dir, roots);
  if (!meta.exists && !meta.errorCode) return { status: 'unavailable', reason: 'missing' };
  if (!meta.isDirectory || !meta.withinAuthorizedRoot || meta.isSymlink) return { status: 'unavailable', reason: 'unreadable' };
  try {
    const files = (await fs.readdir(dir)).filter(name => /^[a-f0-9]{40}\.json$/i.test(name));
    if (files.length !== 1) return { status: 'unavailable', reason: files.length ? 'ambiguous' : 'missing' };
    const file = path.join(dir, files[0]!);
    const info = await inspectPathSafe(file, roots);
    if (!info.isFile || !info.withinAuthorizedRoot || info.isSymlink) return { status: 'unavailable', reason: 'unreadable' };
    if ((info.fileBytes ?? 0) > 16 * 1024 * 1024) return { status: 'unavailable', reason: 'limit' };
    const read = await readTextFileChecked(file, roots);
    if (!read.ok || !read.text) return { status: 'unavailable', reason: 'unreadable' };
    const parsed = parseJsonSafe(read.text);
    const cache = parsed.ok ? asSafeObj(parsed.data) : undefined;
    if (cache?.schema_version !== 4 || !Array.isArray(cache.tools)) return { status: 'unavailable', reason: 'unsupported' };

    if (cache.tools.length > 10_000) return { status: 'unavailable', reason: 'limit' };
    // Prefer the tool's connector ID. Older cache rows only identify the app by name.
    const connectors = new Map<string, string | null>();
    const metadata = asSafeObj(cache.tool_list_meta)?.['openai/apps'];
    if (Array.isArray(metadata)) {
      for (const entry of metadata) {
        const app = asSafeObj(entry);
        if (typeof app?.connectorId !== 'string' || typeof app.connectorName !== 'string') continue;
        const key = namespaceFor(app.connectorName);
        connectors.set(key, connectors.has(key) && connectors.get(key) !== app.connectorId ? null : app.connectorId);
      }
    }
    const groups = new Map<string, Map<string, string>>();
    for (const raw of cache.tools) {
      const row = asSafeObj(raw);
      const tool = asSafeObj(row?.tool);
      const ns = row?.tool_namespace;
      const name = row?.tool_name;
      if (row?.server_name !== 'codex_apps' || typeof ns !== 'string' || !/^codex_apps__[\w-]{1,100}$/.test(ns) ||
          typeof name !== 'string' || !/^[\w-]{1,160}$/.test(name) || !asSafeObj(tool?.inputSchema) ||
          typeof tool?.description !== 'string') return { status: 'unavailable', reason: 'unsupported' };
      const id = typeof row.connector_id === 'string' && row.connector_id ? row.connector_id :
        connectors.get(typeof row.connector_name === 'string' && row.connector_name ? namespaceFor(row.connector_name) : ns);
      if (id === null && settings.disabled.size) return { status: 'unavailable', reason: 'ambiguous' };
      if (id && settings.disabled.has(id)) continue;
      const tools = groups.get(ns) ?? new Map<string, string>();
      // Only a model-facing projection. Never include output schemas, annotations or account metadata.
      const schema = JSON.stringify({ type: 'function', name, description: tool.description, parameters: tool.inputSchema });
      if (tools.has(name) && tools.get(name) !== schema) return { status: 'unavailable', reason: 'ambiguous' };
      tools.set(name, schema);
      groups.set(ns, tools);
    }
    if (groups.size > 256) return { status: 'unavailable', reason: 'limit' };
    const apps: AppSchema[] = [];
    let points = 0;
    const initial = recent.selection.scannedSessions ? 0 : null;
    const aliases = new Map<string, AppSchema | null>();
    for (const [ns, tools] of groups) {
      const text = '[' + [...tools.values()].join(',') + ']';
      const length = [...text].length;
      points += length;
      const app: AppSchema = {
        name: ns.slice('codex_apps__'.length), tools: tools.size, schemaBytes: Buffer.byteLength(text),
        estimatedTokens: Math.ceil(length / 4), directCalls: initial, indirectRequests: initial, lastObservedAt: null,
      };
      apps.push(app);
      for (const name of tools.keys()) {
        const prefix = 'mcp__' + ns;
        const suffix = name.replace(/^_/, '');
        for (const key of [prefix + '::' + name, prefix + '::' + suffix, prefix + '_' + suffix, prefix + '__' + suffix]) {
          aliases.set(key, aliases.has(key) && aliases.get(key) !== app ? null : app);
        }
      }
    }
    for (const item of recent.items) {
      if (item.kind !== 'mcp_tool') continue;
      const app = aliases.get(item.name);
      if (!app) continue;
      if (item.basis === 'indirect_call_request') app.indirectRequests = (app.indirectRequests ?? 0) + item.calls;
      else app.directCalls = (app.directCalls ?? 0) + item.calls;
      if (item.lastObservedAt && (!app.lastObservedAt || item.lastObservedAt > app.lastObservedAt)) app.lastObservedAt = item.lastObservedAt;
    }
    return {
      status: 'cached', exposure: 'unknown', method: 'unicode_codepoints_div_4',
      modifiedAt: read.mtimeMs === undefined ? null : new Date(read.mtimeMs).toISOString(),
      tools: apps.reduce((sum, app) => sum + app.tools, 0), schemaBytes: apps.reduce((sum, app) => sum + app.schemaBytes, 0),
      estimatedTokens: Math.ceil(points / 4), apps: apps.sort((a, b) => b.schemaBytes - a.schemaBytes || a.name.localeCompare(b.name)),
    };
  } catch {
    return { status: 'unavailable', reason: 'unreadable' };
  }
}
