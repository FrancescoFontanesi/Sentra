import fs from 'node:fs';
import path from 'node:path';
import { readJsonlSource, SourceCursorStore, type JsonlScanOptions } from '../acquisition/jsonl-reader.js';
import type { DiscoveredSource, ProviderId } from '../acquisition/types.js';
import { discoverCodexSources } from '../providers/codex/discovery.js';
import { discoverClaudeSources } from '../providers/claude/discovery.js';
import { discoverAntigravitySources } from '../providers/antigravity/discovery.js';
import { codexPrefix } from './codex-startup.js';
import type { AuditOptions, ProviderAuditSection } from './types.js';

const SESSION_LIMIT = 50;
const BYTE_LIMIT = 512 * 1024 * 1024;
const LINE_LIMIT = 2 * 1024 * 1024;
const DEDUP_LIMIT = 100_000;
const FILE_LIMIT = 20_000;
const CANDIDATE = /(?:function_call|custom_tool_call|tool_use|tool_calls|attributionSkill)/;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const str = (v: unknown): string | undefined => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v) ? v : undefined;

// A literal read request does not prove execution or successful loading.
function requestedSkill(name: string, args: Obj): string | undefined {
  let file: unknown;
  if (name === 'Read' || name === 'read_file' || name === 'view_file') {
    file = args.file_path ?? args.path ?? args.AbsolutePath;
  } else if (['exec_command', 'shell_command', 'Bash', 'run_command'].includes(name)) {
    const cmd = args.cmd ?? args.command ?? args.CommandLine;
    if (typeof cmd !== 'string') return;
    const match = /^\s*(?:cat|Get-Content)(?:\s+-(?:Raw|LiteralPath|Path))*\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|<>]+))(?:\s+-Raw)?\s*$/i.exec(cmd);
    file = match?.[1] ?? match?.[2] ?? match?.[3];
  }
  return typeof file === 'string' ? /(?:^|[\\/])((?:\.system[\\/])?[\w.-]+)[\\/]SKILL\.md$/i.exec(file)?.[1]?.replace('\\', '/') : undefined;
}

export interface RecentUtilizationItem {
  kind: 'skill' | 'mcp_tool' | 'tool'; name: string; server?: string;
  basis: 'explicit_invocation' | 'attributed_tool_call' | 'skill_read_request' | 'indirect_call_request';
  calls: number; sessions: number; lastObservedAt: string | null; evidence: 'observed';
}
export interface RecentUtilizationReport {
  selection: { limit: number; discoveredSessions: number; selectedSessions: number; scannedSessions: number; ordering: 'newest_file_mtime'; scope: string };
  coverage: { status: 'complete' | 'partial'; reasons: string[] };
  items: RecentUtilizationItem[];
  /** Memory deltas and sampled peaks describe the whole process, not scanner-only allocation. */
  performance: { durationMs: number; bytesRead: number; candidateRecords: number; recordsParsed: number; memoryDeltaBytes: number; peakSampledMemoryBytes: number; rssDeltaBytes: number; peakSampledRssBytes: number };
}

/** Scans logical session families across workspaces. Names are native evidence, not inventory attribution. */
export async function scanRecentUtilization(provider: ProviderId, options: AuditOptions, section?: ProviderAuditSection): Promise<RecentUtilizationReport> {
  const start = Date.now(), initialMemory = process.memoryUsage();
  const result: RecentUtilizationReport = {
    selection: { limit: SESSION_LIMIT, discoveredSessions: 0, selectedSessions: 0, scannedSessions: 0, ordering: 'newest_file_mtime', scope: provider === 'claude' ? 'Parent transcript and its subagent transcripts count as one session.' : provider === 'codex' ? 'Rollouts grouped by filename UUID when present, otherwise by filename; across all workspaces.' : 'Transcript session across all workspaces.' },
    coverage: { status: 'complete', reasons: [] }, items: [],
    performance: { durationMs: 0, bytesRead: 0, candidateRecords: 0, recordsParsed: 0, memoryDeltaBytes: 0, peakSampledMemoryBytes: initialMemory.heapUsed, rssDeltaBytes: 0, peakSampledRssBytes: initialMemory.rss },
  };
  const partial = (reason: string) => { result.coverage.status = 'partial'; if (!result.coverage.reasons.includes(reason)) result.coverage.reasons.push(reason); };
  const stopped = () => { if (options.signal?.aborted) { partial('cancelled'); return true; } return false; };
  // Existing discovery suppresses inaccessible-directory errors.
  partial('discovery_visibility_limited');
  const groups = new Map<string, { sources: DiscoveredSource[]; mtime: number }>();
  const items = new Map<string, RecentUtilizationItem>();
  try {
    const discoveryBudget = { remaining: FILE_LIMIT, limited: false, signal: options.signal };
    let sources: DiscoveredSource[] = [];
    if (!stopped()) {
      if (provider === 'codex') sources = await discoverCodexSources({ discoveryBudget, codexHome: options.codexHome, homeDir: options.homeDir, env: options.env });
      else if (provider === 'claude') sources = await discoverClaudeSources({ discoveryBudget, claudeConfigDir: options.claudeConfigDir, claudeJsonPath: options.claudeJsonPath, homeDir: options.homeDir, env: options.env });
      else sources = await discoverAntigravitySources({ discoveryBudget, agyDir: options.antigravityDir, agyCliDir: options.antigravityCliDir, configDir: options.antigravityConfigDir, homeDir: options.homeDir, env: options.env });
    }
    if (discoveryBudget.limited) partial('discovery_entry_limit');
    stopped();
    sources = sources.filter(s => provider === 'codex' ? s.kind === 'rollout' || s.kind === 'archived_rollout' : provider === 'claude' ? s.kind === 'transcript' || s.kind === 'subagent_transcript' : s.kind === 'transcript');
    if (sources.length > FILE_LIMIT) { partial('discovered_file_limit'); sources = sources.slice(0, FILE_LIMIT); }
    for (const source of sources) {
      if (stopped()) break;
      try {
        const stat = await fs.promises.stat(source.path);
        let key = source.logicalKey;
        if (provider === 'codex') {
          const uuid = path.basename(source.path).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ig)?.at(-1);
          if (uuid) key = 'codex:session:' + uuid.toLowerCase();
        }
        if (provider === 'claude' && source.kind === 'subagent_transcript') key = `claude:transcript:${source.logicalKey.slice('claude:subagent:'.length).split('/').slice(0, 2).join('/')}`;
        const group = groups.get(key) ?? { sources: [], mtime: 0 };
        group.mtime = Math.max(group.mtime, stat.mtimeMs);
        // Codex plain and compressed variants share a logical key; prefer the plain source.
        const duplicate = provider === 'codex' ? group.sources.findIndex(s => s.logicalKey === source.logicalKey) : -1;
        if (duplicate >= 0) {
          if (group.sources[duplicate]!.compressed && !source.compressed) group.sources[duplicate] = source;
        } else group.sources.push(source);
        groups.set(key, group);
      } catch { partial('source_unreadable'); }
    }
    result.selection.discoveredSessions = groups.size;
    const selected = [...groups.entries()].sort((a, b) => b[1].mtime - a[1].mtime || a[0].localeCompare(b[0])).slice(0, SESSION_LIMIT);
    result.selection.selectedSessions = selected.length;
    const skills = provider === 'codex' ? section?.inventory.filter(c => c.category === 'skill' && c.scope !== 'workspace' && c.scope !== 'workspace_local') : undefined;
    for (const [, group] of selected) {
      if (stopped()) break;
      const seen = new Set<string>(); const sessionItems = new Set<string>();
      result.selection.scannedSessions++;
      for (const source of group.sources) {
        if (stopped()) break;
        const stats: JsonlScanOptions['stats'] = { bytesRead: 0, candidates: 0, parsed: 0 };
        let prefix = skills && group.sources.length === 1 ? codexPrefix(skills) : undefined;
        const scan: JsonlScanOptions = {
          filter: prefix ? /./ : CANDIDATE, signal: options.signal,
          maxBytes: BYTE_LIMIT - result.performance.bytesRead, maxLineBytes: LINE_LIMIT, stats,
          onChunk: () => {
            const sample = process.memoryUsage();
            result.performance.peakSampledMemoryBytes = Math.max(result.performance.peakSampledMemoryBytes, sample.heapUsed);
            result.performance.peakSampledRssBytes = Math.max(result.performance.peakSampledRssBytes, sample.rss);
          },
        };
        const read = await readJsonlSource(source, new SourceCursorStore(), {
          scan,
          onRecord: (rec, ref) => {
            if (prefix) {
              const candidate = prefix(rec, ref);
              if (candidate) {
                prefix = undefined;
                scan.filter = CANDIDATE;
                if (candidate !== 'skip' && section && candidate.observedAt > (section.runtime.codexStartup?.observedAt ?? -1)) {
                  section.runtime.codexStartup = candidate;
                }
              }
            }
            const { value, position } = rec;
            const record = obj(value);
            const line = 'lineNumber' in position ? position.lineNumber : 0;
            const timestampRaw = record.timestamp ?? record.created_at;
            const timeMs = typeof timestampRaw === 'number' ? timestampRaw : typeof timestampRaw === 'string' ? Date.parse(timestampRaw) : NaN;
            const date = new Date(timeMs);
            const timestamp = Number.isFinite(date.getTime()) ? date.toISOString() : null;
            const add = (kind: RecentUtilizationItem['kind'], name: unknown, id: unknown, index: number, basis: RecentUtilizationItem['basis'] = 'explicit_invocation', nativeServer?: string) => {
              const n = str(name); if (!n || !/^[A-Za-z0-9_.:\/\\-]+$/.test(n)) { partial('invalid_logical_name'); return; }
              const scope = provider === 'claude' ? source.logicalKey : 'session';
              const callKey = str(id) ? `${kind}:${basis}:${scope}:id:${str(id)}` : `${kind}:${basis}:position:${source.logicalKey}:${line}:${index}`;
              if (seen.has(callKey)) return;
              if (seen.size >= DEDUP_LIMIT) { partial('dedup_limit'); return; }
              seen.add(callKey);
              if (timestamp === null) partial('usage_timestamp_unavailable');
              const key = `${kind}:${basis}:${n}`;
              let item = items.get(key);
              if (!item) {
                const parts = kind === 'mcp_tool' ? n.split('__') : [];
                const server = nativeServer ?? (parts.length === 3 && parts[0] === 'mcp' ? parts[1] : undefined);
                item = { kind, name: n, basis, ...(server ? { server } : {}), calls: 0, sessions: 0, lastObservedAt: null, evidence: 'observed' }; items.set(key, item);
              }
              item.calls++; if (!sessionItems.has(key)) { sessionItems.add(key); item.sessions++; }
              if (timestamp && (!item.lastObservedAt || timestamp > item.lastObservedAt)) item.lastObservedAt = timestamp;
            };
            const tool = (call: Obj, index: number, id: unknown, attr?: unknown) => {
              const name = str(call.name) ?? (provider === 'antigravity' ? str(call.tool_name) : undefined);
              if (!name) return;
              const namespace = str(call.namespace);
              const mcp = namespace && namespace.startsWith('mcp__');
              const launch = !mcp && name.toLowerCase() === 'skill';
              if (mcp) add('mcp_tool', namespace + '::' + name, id, index, 'explicit_invocation', namespace.slice(5));
              else if (name.startsWith('mcp_') || (provider === 'antigravity' && name.includes('__'))) add('mcp_tool', name, id, index);
              else if (!launch) add('tool', namespace ? namespace + '::' + name : name, id, index);
              if (!launch && str(attr)) add('skill', attr, id, index, 'attributed_tool_call');
              if (mcp) return;

              let args = call.input ?? call.arguments ?? call.args;
              if (provider === 'codex' && name === 'exec' && typeof args === 'string') {
                // Inspect only the first direct await. Never evaluate script text.
                const nested = /^\s*(?:text\(\s*(?:\(\s*)?|(?:const|let)\s+\w+\s*=\s*)?await\s+tools\.(mcp__[\w-]{1,250}|exec_command)\s*\(/.exec(args);
                if (!nested) return;
                if (nested[1] !== 'exec_command') {
                  add('mcp_tool', nested[1], id, index, 'indirect_call_request');
                  return;
                }
                const cmd = /^\s*\{\s*(?:cmd|"cmd")\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/.exec(args.slice(nested[0].length))?.[1];
                if (!cmd) return;
                try { args = { cmd: JSON.parse(cmd) }; } catch { return; }
              }
              if (typeof args === 'string') {
                if (!launch && !/SKILL\.md/i.test(args)) return;
                try { args = JSON.parse(args); } catch { if (launch) partial('invalid_skill_arguments'); return; }
              }
              if (launch) {
                const skill = str(obj(args).skill) ?? str(obj(args).name) ?? str(attr);
                if (skill) add('skill', skill, id, index); else partial('unattributed_skill_call');
              } else {
                const skill = requestedSkill(provider === 'codex' && name === 'exec' ? 'exec_command' : name, obj(args));
                if (skill) add('skill', skill, id, index, 'skill_read_request');
              }
            };
            if (provider === 'codex' && record.type === 'response_item') { const p = obj(record.payload); if (p.type === 'function_call' || p.type === 'custom_tool_call') tool(p, 0, p.call_id); }
            if (provider === 'claude' && record.type === 'assistant') {
              const content = obj(record.message).content;
              if (Array.isArray(content)) content.forEach((v, i) => { const c = obj(v); if (c.type === 'tool_use') tool(c, i, c.id, record.attributionSkill); });
            }
            if (provider === 'antigravity' && record.type === 'PLANNER_RESPONSE' && Array.isArray(record.tool_calls)) record.tool_calls.forEach((v, i) => { const c = obj(v); tool(c, i, c.id ?? c.call_id); });
          },
        });
        result.performance.bytesRead += stats.bytesRead;
        result.performance.candidateRecords += stats.candidates;
        result.performance.recordsParsed += stats.parsed;
        if (stats.stopReason) partial(stats.stopReason);
        for (const diagnostic of read.diagnostics) {
          if (diagnostic.code === 'malformed_json') partial('malformed_candidate');
          else if (diagnostic.code !== 'incomplete_trailing_line') partial(diagnostic.code);
        }
        if (result.performance.bytesRead >= BYTE_LIMIT) break;
      }
      if (result.performance.bytesRead >= BYTE_LIMIT) break;
    }
  } catch { partial('discovery_failed'); }
  result.items = [...items.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.basis.localeCompare(b.basis));
  result.performance.durationMs = Date.now() - start;
  const finalMemory = process.memoryUsage();
  result.performance.memoryDeltaBytes = finalMemory.heapUsed - initialMemory.heapUsed;
  result.performance.rssDeltaBytes = finalMemory.rss - initialMemory.rss;
  return result;
}
