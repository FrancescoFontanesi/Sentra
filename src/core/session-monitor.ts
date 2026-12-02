import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readJsonlSource, readJsonSnapshot, SourceCursorStore } from '../acquisition/jsonl-reader.js';
import { normalizeFsPath } from '../acquisition/paths.js';
import {
  asNum,
  asObj,
  asStr,
  type DiagnosticEvent,
  type DiscoveredSource,
  type JsonObject,
  type ObservationEnvelope,
  type ProviderId,
} from '../acquisition/types.js';
import {
  discoverAntigravitySources,
  resolveAntigravityPaths,
  type AntigravityDiscoveryOptions,
} from '../providers/antigravity/discovery.js';
import {
  parseAntigravitySqliteStepEnrichment,
  parseAntigravityTranscriptRecord,
  type AntigravityParseContext,
} from '../providers/antigravity/parser.js';
import {
  readAntigravityConversationEnrichment,
  readAntigravitySummaries,
  type AntigravityDbCursor,
  type AntigravitySummaryRow,
} from '../providers/antigravity/sqlite-reader.js';
import {
  discoverClaudeSources,
  type ClaudeDiscoveryOptions,
} from '../providers/claude/discovery.js';
import {
  parseClaudeCachedUsageUtilization,
  parseClaudeRuntimeSession,
  parseClaudeSubagentMeta,
  parseClaudeTranscriptRecord,
} from '../providers/claude/parser.js';
import {
  discoverCodexSources,
  resolveCodexHome,
  type CodexDiscoveryOptions,
} from '../providers/codex/discovery.js';
import { parseCodexRolloutRecord, type CodexParseContext } from '../providers/codex/parser.js';
import { createEmptyState, type SentraState } from './model.js';
import { reconcileObservations, type ReconcileSummary } from './reconcile.js';

export type SelectionPolicy = 'activity_first' | 'workspace_first';

export type SelectionReason =
  | 'activity_recent'
  | 'mtime_fallback'
  | 'runtime_workspace'
  | 'runtime_active'
  | 'workspace_recent'
  | 'most_recent'
  | 'none';

export type RecencySource = 'observed_event' | 'runtime_active' | 'mtime_fallback';

export interface SessionCandidate {
  sessionId: string;
  workspace?: string;
  updatedAtMs: number;
  recencySource?: RecencySource;
  sourcePath: string;
}

export interface SessionSelection {
  provider: ProviderId;
  sessionId?: string;
  reason: SelectionReason;
  workspace?: string;
  ambiguous: boolean;
  /** True when parent/subagent roles could not be verified (e.g. Antigravity JSONL-only fallback; P4). */
  roleUnverified?: boolean;
  /** Optional per-conversation metadata (parent/agent/workspace) for Antigravity subagent attribution. */
  conversationMeta?: Record<string, { parentConversationId?: string; agentName?: string; workspace?: string }>;
  candidates: SessionCandidate[];
  sources: DiscoveredSource[];
}

export interface SessionRefreshResult {
  selection: SessionSelection;
  switched: boolean;
  filesRead: number;
  filesSkippedUnchanged: number;
  bytesRead: number;
  summary: ReconcileSummary;
  diagnostics: DiagnosticEvent[];
}

export interface CodexHeaderMeta {
  sessionId?: string;
  threadId?: string;
  parentThreadId?: string;
  isSubagent: boolean;
  cwd?: string;
}

export interface CodexHeaderCacheEntry {
  mtimeMs: number;
  size: number;
  ino: bigint;
  meta?: CodexHeaderMeta;
}

export interface TailActivityCacheEntry {
  mtimeMs: number;
  size: number;
  ino: bigint;
  headHash?: string;
  headLength?: number;
  lastActivityAtMs?: number;
  cwd?: string;
}

const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const CONCURRENT_ACTIVITY_AMBIGUITY_MS = 5 * 1000;
const CODEX_HEADER_PEEK_LIMIT = 40;
const CODEX_TAIL_PEEK_LIMIT = 16;
const CLAUDE_WORKSPACE_PEEK_LIMIT = 15;
const CLAUDE_TAIL_PEEK_LIMIT = 16;
const CLAUDE_SUBAGENT_PEEK_LIMIT = 12;
const ANTIGRAVITY_TAIL_PEEK_LIMIT = 16;
const TAIL_PEEK_WINDOWS = [32 * 1024, 128 * 1024, 512 * 1024] as const;
const TAIL_HEAD_BYTES = 256;
const MAX_RECENT_QUOTA_SNAPSHOTS = 1000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sameWorkspace(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const na = normalizeFsPath(a);
  const nb = normalizeFsPath(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** Reads only the first JSONL line (handling plain and `.zst`) without loading the full file. */
async function peekFirstJsonlLine(filePath: string): Promise<JsonObject | undefined> {
  const isZst = filePath.endsWith('.zst');
  return new Promise((resolve) => {
    const src = fs.createReadStream(filePath);
    const stream = isZst ? src.pipe(zlib.createZstdDecompress()) : src;
    const chunks: Buffer[] = [];
    let len = 0;
    let done = false;
    const finish = (val: JsonObject | undefined) => {
      if (done) return;
      done = true;
      src.destroy();
      if (isZst) stream.destroy();
      resolve(val);
    };
    stream.on('data', (raw: Buffer | string) => {
      const c = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      const nl = c.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(c.subarray(0, nl));
        const end = len + nl;
        const buf = Buffer.concat(chunks, end);
        const trim = buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.length - 1 : buf.length;
        try {
          finish(asObj(JSON.parse(buf.subarray(0, trim).toString('utf8'))));
        } catch {
          finish(undefined);
        }
      } else {
        chunks.push(Buffer.from(c));
        len += c.length;
      }
    });
    stream.on('error', () => finish(undefined));
    stream.on('end', () => finish(undefined));
  });
}

/** Peeks the first few JSONL lines of a Claude transcript to read its `cwd` without full parsing. */
async function peekClaudeCwd(filePath: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const src = fs.createReadStream(filePath);
    let pending = Buffer.alloc(0);
    let linesChecked = 0;
    let done = false;
    const finish = (cwd?: string) => {
      if (done) return;
      done = true;
      src.destroy();
      resolve(cwd);
    };
    src.on('data', (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      const combined = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      while (start < combined.length) {
        const nl = combined.indexOf(0x0a, start);
        if (nl === -1) break;
        const text = combined.subarray(start, nl).toString('utf8').trim();
        start = nl + 1;
        if (!text) continue;
        linesChecked += 1;
        try {
          const obj = asObj(JSON.parse(text));
          const cwd = asStr(obj?.cwd);
          if (cwd) { finish(cwd); return; }
        } catch {
          // Ignore malformed early line.
        }
        if (linesChecked >= 8) { finish(undefined); return; }
      }
      pending = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    });
    src.on('error', () => finish(undefined));
    src.on('end', () => finish(undefined));
  });
}

function parseCodexHeader(hdr: JsonObject | undefined): CodexHeaderMeta | undefined {
  if (!hdr || hdr.type !== 'session_meta') return undefined;
  const p = asObj(hdr.payload);
  if (!p) return undefined;
  const parentThreadId = asStr(p.parent_thread_id);
  const srcObj = asObj(p.source);
  const isSubagent = Boolean(parentThreadId || (srcObj && 'subagent' in srcObj));
  return {
    sessionId: asStr(p.session_id) ?? asStr(p.id),
    threadId: asStr(p.id),
    parentThreadId,
    isSubagent,
    cwd: asStr(p.cwd),
  };
}

async function statMeta(filePath: string): Promise<{ mtimeMs: number; size: number; ino: bigint }> {
  try {
    const st = await fs.promises.stat(filePath, { bigint: true });
    return { mtimeMs: Number(st.mtimeMs), size: Number(st.size), ino: st.ino };
  } catch {
    return { mtimeMs: 0, size: 0, ino: 0n };
  }
}

async function statMtime(filePath: string): Promise<number> {
  return (await statMeta(filePath)).mtimeMs;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.length > 0) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

const CODEX_ACTIVITY_EVENT_TYPES = new Set([
  'user_message',
  'agent_message',
  'task_started',
  'task_complete',
  'turn_aborted',
  'token_count',
  'agent_reasoning',
  'context_compacted',
]);

function extractCodexActivityTs(obj: JsonObject): number | undefined {
  const type = asStr(obj.type);
  if (!type || type === 'session_meta') return undefined;
  const payload = asObj(obj.payload);
  if (type === 'token_usage_record' || type === 'response_item' || type === 'turn_context') {
    return parseTimestampMs(obj.timestamp) ?? parseTimestampMs(payload?.timestamp);
  }
  if (type === 'event_msg') {
    const sub = asStr(payload?.type);
    if (sub && CODEX_ACTIVITY_EVENT_TYPES.has(sub)) {
      return parseTimestampMs(obj.timestamp) ?? parseTimestampMs(payload?.timestamp);
    }
  }
  return undefined;
}

function extractClaudeActivityTs(obj: JsonObject): { ts?: number; cwd?: string } {
  const cwd = asStr(obj.cwd);
  const type = asStr(obj.type);
  if (!type) return { cwd };
  if (type === 'assistant') {
    const msg = asObj(obj.message);
    if (asStr(msg?.model) === '<synthetic>') return { cwd };
    return { ts: parseTimestampMs(obj.timestamp) ?? parseTimestampMs(msg?.timestamp), cwd };
  }
  if (type === 'user') {
    if (obj.isMeta === true) return { cwd };
    return { ts: parseTimestampMs(obj.timestamp), cwd };
  }
  if (type === 'tool_result') {
    return { ts: parseTimestampMs(obj.timestamp), cwd };
  }
  return { cwd };
}

function extractAntigravityActivityTs(obj: JsonObject): number | undefined {
  const type = asStr(obj.type);
  if (type === 'PLANNER_RESPONSE' || type === 'USER_INPUT' || type === 'CHECKPOINT') {
    return parseTimestampMs(obj.created_at);
  }
  return undefined;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface TailPeekResult {
  lastActivityAtMs?: number;
  cwd?: string;
  headHash?: string;
  headLength?: number;
  prevHeadMatched?: boolean;
  readError?: boolean;
}

/**
 * Progressively reads disjoint trailing slices (32 KB -> 128 KB -> 512 KB total cap) of an
 * uncompressed JSONL file on a single FileHandle to locate the latest verifiable user/agentic
 * activity timestamp, plus a 256-byte head hash as a lightweight heuristic for in-place rewrites.
 */
async function peekLastActivityFromTail(
  filePath: string,
  size: number,
  provider: ProviderId,
  prevHead?: { hash: string; length: number }
): Promise<TailPeekResult> {
  if (filePath.endsWith('.zst') || size <= 0) return {};
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, 'r');

    // Heuristic rewrite check: hash up to 256 bytes at offset 0 on the same FileHandle.
    const headLen = Math.min(size, TAIL_HEAD_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const { bytesRead: headRead } = await fh.read(headBuf, 0, headLen, 0);
    const actualHead = headBuf.subarray(0, headRead);
    const headHash = headRead > 0 ? sha256Hex(actualHead) : '';
    const prevHeadMatched =
      prevHead !== undefined
        ? prevHead.length === 0 || (headRead >= prevHead.length && sha256Hex(actualHead.subarray(0, prevHead.length)) === prevHead.hash)
        : undefined;

    let lastActivityAtMs: number | undefined;
    let cwd: string | undefined;
    let prevStart = size;
    let carry: Buffer = Buffer.alloc(0);

    for (const winBytes of TAIL_PEEK_WINDOWS) {
      const start = Math.max(0, size - winBytes);
      const readLen = prevStart - start;
      if (readLen <= 0) break;

      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, start);
      if (bytesRead <= 0) break;

      // Only stitch `carry` when the full requested slice was read (guards against concurrent truncation).
      const slice = buf.subarray(0, bytesRead);
      const chunk = carry.length > 0 && bytesRead === readLen ? Buffer.concat([slice, carry]) : slice;

      let complete: Buffer;
      if (start > 0) {
        const firstNl = chunk.indexOf(0x0a);
        if (firstNl === -1) {
          carry = chunk;
          prevStart = start;
          continue;
        }
        carry = chunk.subarray(0, firstNl);
        complete = chunk.subarray(firstNl + 1);
      } else {
        carry = Buffer.alloc(0);
        complete = chunk;
      }

      if (complete.length > 0) {
        const lines = complete.toString('utf8').split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const line = lines[i]?.trim();
          if (!line) continue;
          let obj: JsonObject | undefined;
          try {
            obj = asObj(JSON.parse(line));
          } catch {
            continue;
          }
          if (!obj) continue;
          if (provider === 'codex') {
            const ts = extractCodexActivityTs(obj);
            if (ts !== undefined) {
              lastActivityAtMs = ts;
              break;
            }
          } else if (provider === 'antigravity') {
            const ts = extractAntigravityActivityTs(obj);
            if (ts !== undefined) {
              lastActivityAtMs = ts;
              break;
            }
          } else {
            const res = extractClaudeActivityTs(obj);
            if (!cwd && res.cwd) cwd = res.cwd;
            if (lastActivityAtMs === undefined && res.ts !== undefined) {
              lastActivityAtMs = res.ts;
            }
            if (lastActivityAtMs !== undefined && cwd) break;
          }
        }
      }

      prevStart = start;
      if (lastActivityAtMs !== undefined || start === 0) break;
    }

    return { lastActivityAtMs, cwd, headHash, headLength: headRead, prevHeadMatched };
  } catch {
    return { readError: true };
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function getCachedTailActivity(
  filePath: string,
  st: { mtimeMs: number; size: number; ino: bigint },
  provider: ProviderId,
  cache?: Map<string, TailActivityCacheEntry>
): Promise<{ lastActivityAtMs?: number; cwd?: string }> {
  const cached = cache?.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
    return { lastActivityAtMs: cached.lastActivityAtMs, cwd: cached.cwd };
  }
  // Transient stat failure (`statMeta` returns all zeros): keep prior evidence without clobbering cache.
  if (cached && st.mtimeMs === 0 && st.size === 0 && st.ino === 0n) {
    return { lastActivityAtMs: cached.lastActivityAtMs, cwd: cached.cwd };
  }

  const sameAppendCandidate = Boolean(
    cached && cached.ino === st.ino && st.size >= cached.size && cached.headHash !== undefined && cached.headLength !== undefined
  );
  const res = await peekLastActivityFromTail(
    filePath,
    st.size,
    provider,
    sameAppendCandidate ? { hash: cached!.headHash!, length: cached!.headLength! } : undefined
  );

  // Transient read error: preserve previously observed evidence and retry on the next refresh.
  if (res.readError) {
    return { lastActivityAtMs: cached?.lastActivityAtMs, cwd: cached?.cwd };
  }

  const isAppendOnly = sameAppendCandidate && res.prevHeadMatched === true;
  const lastActivityAtMs = isAppendOnly
    ? res.lastActivityAtMs !== undefined && cached!.lastActivityAtMs !== undefined
      ? Math.max(res.lastActivityAtMs, cached!.lastActivityAtMs)
      : (res.lastActivityAtMs ?? cached!.lastActivityAtMs)
    : res.lastActivityAtMs;
  const cwd = isAppendOnly ? (res.cwd ?? cached!.cwd) : res.cwd;

  cache?.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: st.ino,
    headHash: res.headHash,
    headLength: res.headLength,
    lastActivityAtMs,
    cwd,
  });
  return { lastActivityAtMs, cwd };
}

function isRuntimeStatusActive(status?: string): boolean {
  const norm = status?.toLowerCase();
  return norm === 'running' || norm === 'busy' || norm === 'active' || norm === 'streaming';
}

function isActivityFirstAmbiguous(
  pool: ReadonlyArray<{ updatedAtMs: number; recencySource: RecencySource }>,
  nowMs: number
): boolean {
  if (pool.length < 2) return false;
  const a = pool[0]!;
  const b = pool[1]!;
  if (a.recencySource !== b.recencySource) return false;
  if (a.updatedAtMs === b.updatedAtMs) return true;
  // Two distinct sessions producing observed events within 5 s of each other while active.
  return (
    a.recencySource === 'observed_event' &&
    nowMs - a.updatedAtMs <= ACTIVE_WINDOW_MS &&
    a.updatedAtMs - b.updatedAtMs <= CONCURRENT_ACTIVITY_AMBIGUITY_MS
  );
}

/**
 * Selects the current Codex session without scanning the full history:
 * - `workspace_first` (default, used by Harness Auditor): prioritizes active rollouts + workspace match.
 * - `activity_first` (used by Usage Observatory): prioritizes the primary session with the most recent
 *   observed user/agentic event timestamp (including attributed subagent activity), independent of workspace.
 * Never promotes a subagent to primary target.
 */
export async function selectCodexSession(
  options: CodexDiscoveryOptions & {
    workspace?: string;
    nowMs?: number;
    selectionPolicy?: SelectionPolicy;
    headerCache?: Map<string, CodexHeaderCacheEntry>;
    tailCache?: Map<string, TailActivityCacheEntry>;
  } = {}
): Promise<SessionSelection> {
  const nowMs = options.nowMs ?? Date.now();
  const policy: SelectionPolicy = options.selectionPolicy ?? 'workspace_first';
  const discovered = (await discoverCodexSources({ ...options, mode: 'incremental' })).filter(
    (s) => s.kind === 'rollout'
  );
  if (discovered.length === 0) {
    options.headerCache?.clear();
    options.tailCache?.clear();
    return { provider: 'codex', reason: 'none', ambiguous: false, candidates: [], sources: [] };
  }

  const ranked = await Promise.all(
    discovered.map(async (s) => {
      const st = await statMeta(s.path);
      return { s, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    })
  );
  ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Prune header/tail cache entries for removed rollouts so memory stays bounded.
  const livePaths = new Set(discovered.map((s) => s.path));
  if (options.headerCache) {
    for (const k of options.headerCache.keys()) {
      if (!livePaths.has(k)) options.headerCache.delete(k);
    }
  }
  if (options.tailCache) {
    for (const k of options.tailCache.keys()) {
      if (!livePaths.has(k)) options.tailCache.delete(k);
    }
  }

  // Peek headers only for the most recent rollouts (reusing cached metadata when unchanged).
  const inspected: Array<{
    s: DiscoveredSource;
    mtimeMs: number;
    size: number;
    ino: bigint;
    meta?: CodexHeaderMeta;
    lastActivityAtMs?: number;
  }> = [];
  for (const item of ranked.slice(0, CODEX_HEADER_PEEK_LIMIT)) {
    const cached = options.headerCache?.get(item.s.path);
    let meta: CodexHeaderMeta | undefined;
    if (cached && cached.mtimeMs === item.mtimeMs && cached.size === item.size && cached.ino === item.ino) {
      meta = cached.meta;
    } else {
      meta = parseCodexHeader(await peekFirstJsonlLine(item.s.path));
      options.headerCache?.set(item.s.path, { mtimeMs: item.mtimeMs, size: item.size, ino: item.ino, meta });
    }
    inspected.push({ s: item.s, mtimeMs: item.mtimeMs, size: item.size, ino: item.ino, meta });
  }

  if (policy === 'activity_first') {
    // Peek trailing event timestamps only for the top candidate rollouts (O(1) per changed file, 0 I/O when unchanged).
    await Promise.all(
      inspected.slice(0, CODEX_TAIL_PEEK_LIMIT).map(async (item) => {
        const tail = await getCachedTailActivity(item.s.path, item, 'codex', options.tailCache);
        item.lastActivityAtMs = tail.lastActivityAtMs;
      })
    );
  }

  // Attribute subagent activity to its verifiable parent session (never promoting subagent to primary).
  const subagentActivityByParent = new Map<string, { eventTs?: number; mtimeMs: number }>();
  for (const item of inspected) {
    if (!item.meta?.isSubagent) continue;
    const parentId =
      item.meta.parentThreadId ??
      (item.meta.sessionId && item.meta.sessionId !== item.meta.threadId ? item.meta.sessionId : undefined);
    if (!parentId) continue;
    const prev = subagentActivityByParent.get(parentId);
    const bestEvent =
      item.lastActivityAtMs !== undefined
        ? Math.max(item.lastActivityAtMs, prev?.eventTs ?? -Infinity)
        : prev?.eventTs;
    const bestMtime = Math.max(item.mtimeMs, prev?.mtimeMs ?? 0);
    subagentActivityByParent.set(parentId, { eventTs: bestEvent, mtimeMs: bestMtime });
  }

  // If a recent subagent's parent rollout fell outside the top peek slice, promote it by filename match.
  if (policy === 'activity_first' && subagentActivityByParent.size > 0) {
    const inspectedPaths = new Set(inspected.map((i) => i.s.path));
    for (const parentId of subagentActivityByParent.keys()) {
      const hasPrimary = inspected.some((i) => i.meta && !i.meta.isSubagent && i.meta.sessionId === parentId);
      if (hasPrimary) continue;
      for (const item of ranked.slice(CODEX_HEADER_PEEK_LIMIT)) {
        if (inspectedPaths.has(item.s.path) || !path.basename(item.s.path).includes(parentId)) continue;
        const meta = parseCodexHeader(await peekFirstJsonlLine(item.s.path));
        if (meta && !meta.isSubagent && meta.sessionId === parentId) {
          const tail = await getCachedTailActivity(item.s.path, item, 'codex', options.tailCache);
          inspected.push({ ...item, meta, lastActivityAtMs: tail.lastActivityAtMs });
          inspectedPaths.add(item.s.path);
          break;
        }
      }
    }
  }

  const primaryBySession = new Map<
    string,
    SessionCandidate & { active: boolean; workspaceMatch: boolean; recencySource: RecencySource }
  >();
  for (const item of inspected) {
    if (!item.meta?.sessionId || item.meta.isSubagent) continue;
    const sid = item.meta.sessionId;
    const isActive = !item.s.compressed && nowMs - item.mtimeMs <= ACTIVE_WINDOW_MS;
    const wsMatch = sameWorkspace(item.meta.cwd, options.workspace);
    const prev = primaryBySession.get(sid);

    if (policy === 'activity_first') {
      const subAct = subagentActivityByParent.get(sid);
      const candEventTs =
        item.lastActivityAtMs !== undefined && subAct?.eventTs !== undefined
          ? Math.max(item.lastActivityAtMs, subAct.eventTs)
          : (item.lastActivityAtMs ?? subAct?.eventTs);
      const candSource: RecencySource = candEventTs !== undefined ? 'observed_event' : 'mtime_fallback';
      const candTs = candEventTs ?? Math.max(item.mtimeMs, subAct?.mtimeMs ?? 0);

      const better =
        !prev ||
        (candSource === 'observed_event' && prev.recencySource !== 'observed_event') ||
        (candSource === prev.recencySource && candTs > prev.updatedAtMs);
      if (better) {
        primaryBySession.set(sid, {
          sessionId: sid,
          workspace: item.meta.cwd ?? prev?.workspace,
          updatedAtMs: candTs,
          recencySource: candSource,
          sourcePath: item.s.path,
          active: isActive || Boolean(prev?.active),
          workspaceMatch: wsMatch || Boolean(prev?.workspaceMatch),
        });
      }
    } else if (!prev || item.mtimeMs > prev.updatedAtMs) {
      primaryBySession.set(sid, {
        sessionId: sid,
        workspace: item.meta.cwd ?? prev?.workspace,
        updatedAtMs: item.mtimeMs,
        recencySource: 'mtime_fallback',
        sourcePath: item.s.path,
        active: isActive || Boolean(prev?.active),
        workspaceMatch: wsMatch || Boolean(prev?.workspaceMatch),
      });
    }
  }

  const allPrimary = [...primaryBySession.values()];
  if (allPrimary.length === 0) {
    return { provider: 'codex', reason: 'none', ambiguous: false, candidates: [], sources: [] };
  }

  let reason: SelectionReason;
  let pool: typeof allPrimary;
  let ambiguous: boolean;

  if (policy === 'activity_first') {
    allPrimary.sort((a, b) => {
      if (a.recencySource !== b.recencySource) {
        return a.recencySource === 'observed_event' ? -1 : 1;
      }
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      if (a.workspaceMatch !== b.workspaceMatch) return a.workspaceMatch ? -1 : 1;
      return a.sessionId.localeCompare(b.sessionId);
    });
    const observedPool = allPrimary.filter((c) => c.recencySource === 'observed_event');
    if (observedPool.length > 0) {
      reason = 'activity_recent';
      pool = observedPool;
    } else {
      reason = 'mtime_fallback';
      pool = allPrimary;
    }
    ambiguous = isActivityFirstAmbiguous(pool, nowMs);
  } else {
    allPrimary.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.sessionId.localeCompare(b.sessionId));
    const tiers: Array<[SelectionReason, typeof allPrimary]> = [
      ['runtime_workspace', allPrimary.filter((c) => c.active && c.workspaceMatch)],
      ['runtime_active', allPrimary.filter((c) => c.active)],
      ['workspace_recent', allPrimary.filter((c) => c.workspaceMatch)],
      ['most_recent', allPrimary],
    ];
    [reason, pool] = tiers.find(([, list]) => list.length > 0)!;
    ambiguous =
      reason === 'runtime_workspace' || reason === 'runtime_active'
        ? pool.length > 1
        : pool.length > 1 && pool[0]!.updatedAtMs === pool[1]!.updatedAtMs;
  }

  const chosen = pool[0]!;

  // Gather ONLY segments & subagents belonging to `chosen.sessionId`.
  const chosenSources: DiscoveredSource[] = [];
  const seenPaths = new Set<string>();
  const addSource = (s: DiscoveredSource) => {
    if (!seenPaths.has(s.path)) {
      seenPaths.add(s.path);
      chosenSources.push(s);
    }
  };

  for (const item of inspected) {
    if (!item.meta) continue;
    const matchesSession =
      item.meta.sessionId === chosen.sessionId ||
      item.meta.threadId === chosen.sessionId ||
      item.meta.parentThreadId === chosen.sessionId;
    if (matchesSession) addSource(item.s);
  }

  // Also pick up older compressed segments whose filename carries the exact sessionId (without full history scan).
  for (const item of ranked.slice(CODEX_HEADER_PEEK_LIMIT)) {
    if (path.basename(item.s.path).includes(chosen.sessionId)) addSource(item.s);
  }
  const archivedDir = path.join(resolveCodexHome(options), 'archived_sessions');
  if (fs.existsSync(archivedDir)) {
    try {
      for (const name of await fs.promises.readdir(archivedDir)) {
        if (name.includes(chosen.sessionId) && (name.endsWith('.jsonl.zst') || name.endsWith('.jsonl'))) {
          const full = normalizeFsPath(path.join(archivedDir, name));
          addSource({
            provider: 'codex',
            path: full,
            logicalKey: `codex:rollout:${name.replace(/\.jsonl(\.zst)?$/, '')}`,
            kind: 'archived_rollout',
            compressed: name.endsWith('.jsonl.zst'),
            watchable: false,
          });
        }
      }
    } catch {
      // Unreadable archive dir skipped.
    }
  }

  return {
    provider: 'codex',
    sessionId: chosen.sessionId,
    reason,
    workspace: chosen.workspace,
    ambiguous,
    candidates: pool.slice(0, 10).map(({ sessionId, workspace, updatedAtMs, recencySource, sourcePath }) => ({
      sessionId,
      workspace,
      updatedAtMs,
      recencySource,
      sourcePath,
    })),
    sources: chosenSources,
  };
}

/**
 * Selects the current Claude Code session:
 * - `workspace_first` (default, used by Harness Auditor): prioritizes live `sessions/<pid>.json` + workspace match.
 * - `activity_first` (used by Usage Observatory): prioritizes the primary session with the most recent
 *   observed user/agentic event timestamp (including attributed subagent transcripts), independent of workspace
 *   and without letting an idle runtime process override newer transcript activity.
 */
export async function selectClaudeSession(
  options: ClaudeDiscoveryOptions & {
    workspace?: string;
    nowMs?: number;
    checkPidLiveness?: boolean;
    selectionPolicy?: SelectionPolicy;
    currentSessionId?: string;
    tailCache?: Map<string, TailActivityCacheEntry>;
  } = {}
): Promise<SessionSelection> {
  const nowMs = options.nowMs ?? Date.now();
  const policy: SelectionPolicy = options.selectionPolicy ?? 'workspace_first';
  const discovered = await discoverClaudeSources(options);
  const mainTranscripts = discovered.filter((s) => s.kind === 'transcript');
  if (mainTranscripts.length === 0) {
    options.tailCache?.clear();
    // Provider-scoped cached quota remains observable even before any Claude session transcript exists.
    return {
      provider: 'claude',
      reason: 'none',
      ambiguous: false,
      candidates: [],
      sources: discovered.filter((s) => s.kind === 'claude_json_usage'),
    };
  }

  const transcriptById = new Map<string, { s: DiscoveredSource; mtimeMs: number; size: number; ino: bigint }>();
  const rankedTranscripts = await Promise.all(
    mainTranscripts.map(async (s) => {
      const st = await statMeta(s.path);
      const id = path.basename(s.path, '.jsonl');
      transcriptById.set(id, { s, ...st });
      return { id, s, ...st };
    })
  );
  rankedTranscripts.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Prune tail cache entries for deleted files.
  if (options.tailCache) {
    const livePaths = new Set(discovered.map((s) => s.path));
    for (const k of options.tailCache.keys()) {
      if (!livePaths.has(k)) options.tailCache.delete(k);
    }
  }

  // 1. Inspect runtime `sessions/<pid>.json` files.
  const activeRuntime: Array<
    SessionCandidate & { workspaceMatch: boolean; runtimeStatus?: string; runtimeUpdatedAtMs: number }
  > = [];
  const runtimeBySession = new Map<
    string,
    { cwd?: string; status?: string; updatedAtMs: number }
  >();
  const runtimePathsBySession = new Map<string, Set<string>>();
  const checkPid = options.checkPidLiveness ?? true;
  for (const rs of discovered.filter((s) => s.kind === 'runtime_session')) {
    try {
      const data = asObj(JSON.parse(await fs.promises.readFile(rs.path, 'utf8')));
      const sid = asStr(data?.sessionId);
      const pid = asNum(data?.pid);
      if (!sid) continue;
      if (checkPid && pid !== undefined && !isProcessAlive(pid)) continue;
      let pathSet = runtimePathsBySession.get(sid);
      if (!pathSet) {
        pathSet = new Set();
        runtimePathsBySession.set(sid, pathSet);
      }
      pathSet.add(rs.path);
      const cwd = asStr(data?.cwd);
      const status = asStr(data?.status);
      const updated = asNum(data?.updatedAt) ?? asNum(data?.statusUpdatedAt) ?? (await statMtime(rs.path));
      const prevRt = runtimeBySession.get(sid);
      if (!prevRt || updated >= prevRt.updatedAtMs) {
        runtimeBySession.set(sid, { cwd: cwd ?? prevRt?.cwd, status: status ?? prevRt?.status, updatedAtMs: updated });
      }
      const t = transcriptById.get(sid);
      activeRuntime.push({
        sessionId: sid,
        workspace: cwd,
        updatedAtMs: Math.max(updated, t?.mtimeMs ?? 0),
        runtimeUpdatedAtMs: updated,
        runtimeStatus: status,
        sourcePath: t?.s.path ?? rs.path,
        workspaceMatch: sameWorkspace(cwd, options.workspace),
      });
    } catch {
      // Ignore unreadable runtime session file.
    }
  }
  activeRuntime.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  let reason: SelectionReason = 'most_recent';
  let pool: SessionCandidate[] = [];
  let ambiguous = false;

  if (policy === 'activity_first') {
    // Attribute recent subagent transcript activity back to its parent main transcript.
    const subagentTranscripts = discovered.filter((s) => s.kind === 'subagent_transcript');
    const subActivityByParent = new Map<string, { eventTs?: number; mtimeMs: number }>();
    if (subagentTranscripts.length > 0) {
      const rankedSubs = await Promise.all(
        subagentTranscripts.map(async (s) => {
          const st = await statMeta(s.path);
          // Path pattern: .../<parentSessionId>/subagents/agent-<id>.jsonl
          const subDir = path.dirname(s.path);
          const parentId = path.basename(path.dirname(subDir));
          return { s, parentId, ...st };
        })
      );
      rankedSubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      await Promise.all(
        rankedSubs.slice(0, CLAUDE_SUBAGENT_PEEK_LIMIT).map(async (sub) => {
          if (!transcriptById.has(sub.parentId)) return;
          const tail = await getCachedTailActivity(sub.s.path, sub, 'claude', options.tailCache);
          const prev = subActivityByParent.get(sub.parentId);
          const bestEvent =
            tail.lastActivityAtMs !== undefined
              ? Math.max(tail.lastActivityAtMs, prev?.eventTs ?? -Infinity)
              : prev?.eventTs;
          subActivityByParent.set(sub.parentId, {
            eventTs: bestEvent,
            mtimeMs: Math.max(sub.mtimeMs, prev?.mtimeMs ?? 0),
          });
        })
      );
    }

    // Build bounded candidate set: top transcripts by mtime + any parent with recent subagent activity + live runtime transcripts.
    const candidateIds = new Set<string>();
    for (const t of rankedTranscripts.slice(0, CLAUDE_TAIL_PEEK_LIMIT)) candidateIds.add(t.id);
    for (const parentId of subActivityByParent.keys()) {
      if (transcriptById.has(parentId)) candidateIds.add(parentId);
    }
    for (const sid of runtimeBySession.keys()) {
      if (transcriptById.has(sid)) candidateIds.add(sid);
    }
    if (options.currentSessionId && transcriptById.has(options.currentSessionId)) {
      candidateIds.add(options.currentSessionId);
    }

    const evaluated = await Promise.all(
      [...candidateIds].map(async (id) => {
        const t = transcriptById.get(id)!;
        const tail = await getCachedTailActivity(t.s.path, t, 'claude', options.tailCache);
        const subAct = subActivityByParent.get(id);
        const rt = runtimeBySession.get(id);
        const cwd = rt?.cwd ?? tail.cwd ?? (await peekClaudeCwd(t.s.path));
        const observedEventTs =
          tail.lastActivityAtMs !== undefined && subAct?.eventTs !== undefined
            ? Math.max(tail.lastActivityAtMs, subAct.eventTs)
            : (tail.lastActivityAtMs ?? subAct?.eventTs);

        let recencySource: RecencySource;
        let updatedAtMs: number;
        if (observedEventTs !== undefined) {
          recencySource = 'observed_event';
          updatedAtMs = observedEventTs;
        } else if (rt && isRuntimeStatusActive(rt.status)) {
          // Brand-new actively running runtime session before its first transcript event is flushed.
          recencySource = 'runtime_active';
          updatedAtMs = rt.updatedAtMs;
        } else {
          recencySource = 'mtime_fallback';
          updatedAtMs = Math.max(t.mtimeMs, subAct?.mtimeMs ?? 0);
        }

        return {
          sessionId: id,
          workspace: cwd,
          updatedAtMs,
          recencySource,
          sourcePath: t.s.path,
          workspaceMatch: sameWorkspace(cwd, options.workspace),
        };
      })
    );

    const sourceRank = (r: RecencySource) => (r === 'observed_event' ? 0 : r === 'runtime_active' ? 1 : 2);
    evaluated.sort((a, b) => {
      const sr = sourceRank(a.recencySource) - sourceRank(b.recencySource);
      if (sr !== 0) return sr;
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      if (options.currentSessionId) {
        const aCur = a.sessionId === options.currentSessionId;
        const bCur = b.sessionId === options.currentSessionId;
        if (aCur !== bCur) return aCur ? -1 : 1;
      }
      if (a.workspaceMatch !== b.workspaceMatch) return a.workspaceMatch ? -1 : 1;
      return a.sessionId.localeCompare(b.sessionId);
    });

    const observedPool = evaluated.filter((c) => c.recencySource === 'observed_event');
    const rtActivePool = evaluated.filter((c) => c.recencySource === 'runtime_active');
    let chosenPool: typeof evaluated;
    if (observedPool.length > 0) {
      reason = 'activity_recent';
      chosenPool = observedPool;
    } else if (rtActivePool.length > 0) {
      reason = 'runtime_active';
      chosenPool = rtActivePool;
    } else {
      reason = 'mtime_fallback';
      chosenPool = evaluated;
    }
    ambiguous = isActivityFirstAmbiguous(chosenPool, nowMs);
    pool = chosenPool.slice(0, 10).map(({ sessionId, workspace, updatedAtMs, recencySource, sourcePath }) => ({
      sessionId,
      workspace,
      updatedAtMs,
      recencySource,
      sourcePath,
    }));
  } else {
    const rtWs = activeRuntime.filter((c) => c.workspaceMatch);
    if (rtWs.length > 0) {
      reason = 'runtime_workspace';
      pool = rtWs;
    } else if (activeRuntime.length > 0) {
      reason = 'runtime_active';
      pool = activeRuntime;
    } else if (options.workspace) {
      const wsMatches: SessionCandidate[] = [];
      for (const t of rankedTranscripts.slice(0, CLAUDE_WORKSPACE_PEEK_LIMIT)) {
        const cwd = await peekClaudeCwd(t.s.path);
        if (sameWorkspace(cwd, options.workspace)) {
          wsMatches.push({ sessionId: t.id, workspace: cwd, updatedAtMs: t.mtimeMs, sourcePath: t.s.path });
        }
      }
      if (wsMatches.length > 0) {
        reason = 'workspace_recent';
        pool = wsMatches;
      }
    }

    if (pool.length === 0) {
      reason = 'most_recent';
      pool = rankedTranscripts.slice(0, 5).map((t) => ({
        sessionId: t.id,
        updatedAtMs: t.mtimeMs,
        sourcePath: t.s.path,
      }));
    }

    ambiguous =
      reason === 'runtime_workspace' || reason === 'runtime_active'
        ? pool.length > 1
        : pool.length > 1 && pool[0]!.updatedAtMs === pool[1]!.updatedAtMs;
  }

  const chosen = pool[0]!;

  // Gather ONLY the chosen session's transcript, its own subagents, its runtime json, and provider quota.
  const subPrefix = `/${chosen.sessionId}/`;
  const chosenRuntimePaths = runtimePathsBySession.get(chosen.sessionId);
  const chosenSources = discovered.filter(
    (s) =>
      (s.kind === 'transcript' && path.basename(s.path, '.jsonl') === chosen.sessionId) ||
      ((s.kind === 'subagent_transcript' || s.kind === 'subagent_meta') && s.logicalKey.includes(subPrefix)) ||
      (s.kind === 'runtime_session' && Boolean(chosenRuntimePaths?.has(s.path))) ||
      s.kind === 'claude_json_usage'
  );

  return {
    provider: 'claude',
    sessionId: chosen.sessionId,
    reason,
    workspace: chosen.workspace,
    ambiguous,
    candidates: pool,
    sources: chosenSources,
  };
}

/**
 * Selects the current Antigravity session across unified (`~/.gemini/antigravity`) and legacy
 * (`~/.gemini/antigravity-cli`) roots, deduplicated by conversation UUID:
 * - `activity_first` (Usage Observatory): prioritizes the primary conversation with the most recent
 *   observed `transcript.jsonl` event timestamp (`created_at`), attributing verified subagents back
 *   to their parent without ever promoting a subagent to primary.
 * - `workspace_first` (Harness Auditor): prioritizes matching workspace + recency.
 * - When SQLite summaries are unavailable (JSONL-only fallback), sets `roleUnverified: true` (P4).
 */
export async function selectAntigravitySession(
  options: AntigravityDiscoveryOptions & {
    workspace?: string;
    nowMs?: number;
    selectionPolicy?: SelectionPolicy;
    tailCache?: Map<string, TailActivityCacheEntry>;
  } = {}
): Promise<SessionSelection> {
  const nowMs = options.nowMs ?? Date.now();
  const policy: SelectionPolicy = options.selectionPolicy ?? 'workspace_first';
  const { roots } = resolveAntigravityPaths(options);
  const discovered = await discoverAntigravitySources(options);

  const transcripts = discovered.filter((s) => s.kind === 'transcript');
  const convDbs = discovered.filter((s) => s.kind === 'conversation_db');
  const summaryDbs = discovered.filter((s) => s.kind === 'summaries_db');

  if (transcripts.length === 0 && convDbs.length === 0) {
    options.tailCache?.clear();
    return { provider: 'antigravity', reason: 'none', ambiguous: false, candidates: [], sources: [] };
  }

  const transcriptById = new Map<string, { s: DiscoveredSource; mtimeMs: number; size: number; ino: bigint }>();
  for (const s of transcripts) {
    const id = s.logicalKey.replace(/^antigravity:transcript:/, '');
    const st = await statMeta(s.path);
    transcriptById.set(id, { s, ...st });
  }
  const dbById = new Map<string, { s: DiscoveredSource; mtimeMs: number }>();
  for (const s of convDbs) {
    const id = s.logicalKey.replace(/^antigravity:conversation_db:/, '');
    const st = await statMeta(s.path);
    const walSt = await statMeta(`${s.path}-wal`);
    dbById.set(id, { s, mtimeMs: Math.max(st.mtimeMs, walSt.mtimeMs) });
  }

  // Prune tail cache entries for removed transcripts.
  if (options.tailCache) {
    const livePaths = new Set(transcripts.map((s) => s.path));
    for (const k of options.tailCache.keys()) {
      if (!livePaths.has(k)) options.tailCache.delete(k);
    }
  }

  // Read summaries DBs (unified + legacy) when SQLite is available.
  const summaryById = new Map<string, AntigravitySummaryRow>();
  let anySummariesReadable = false;
  for (const sdb of summaryDbs) {
    const res = await readAntigravitySummaries(sdb.path, roots, 60);
    if (res.available) {
      anySummariesReadable = true;
      for (const row of res.rows) {
        const prev = summaryById.get(row.conversationId);
        if (!prev || (row.lastModifiedMs ?? 0) > (prev.lastModifiedMs ?? 0)) {
          summaryById.set(row.conversationId, row);
        }
      }
    }
  }

  // Collect all known conversation IDs that have at least one readable source.
  const allIds = new Set<string>([...transcriptById.keys(), ...dbById.keys()]);

  // Identify verified subagents and attribute their activity back to their parent.
  const subagentsByParent = new Map<string, string[]>();
  const subActivityByParent = new Map<string, { eventTs?: number; mtimeMs: number }>();
  const verifiedSubagentIds = new Set<string>();

  for (const id of allIds) {
    const sum = summaryById.get(id);
    if (!sum) continue;
    if (sum.parentConversationId || sum.nestingDepth > 0) {
      verifiedSubagentIds.add(id);
      if (sum.parentConversationId) {
        const list = subagentsByParent.get(sum.parentConversationId) ?? [];
        list.push(id);
        subagentsByParent.set(sum.parentConversationId, list);

        const tr = transcriptById.get(id);
        const db = dbById.get(id);
        const mtime = Math.max(tr?.mtimeMs ?? 0, db?.mtimeMs ?? 0, sum.lastModifiedMs ?? 0);
        let eventTs: number | undefined;
        if (tr) {
          const tail = await getCachedTailActivity(tr.s.path, tr, 'antigravity', options.tailCache);
          eventTs = tail.lastActivityAtMs;
        }
        const prev = subActivityByParent.get(sum.parentConversationId);
        const bestEvent =
          eventTs !== undefined ? Math.max(eventTs, prev?.eventTs ?? -Infinity) : prev?.eventTs;
        subActivityByParent.set(sum.parentConversationId, {
          eventTs: bestEvent,
          mtimeMs: Math.max(mtime, prev?.mtimeMs ?? 0),
        });
      }
    }
  }

  // Build primary candidate pool (never promoting verified subagents).
  const rawPrimary: Array<{ id: string; mtimeMs: number; sum?: AntigravitySummaryRow }> = [];
  for (const id of allIds) {
    if (verifiedSubagentIds.has(id)) continue;
    const tr = transcriptById.get(id);
    const db = dbById.get(id);
    const sum = summaryById.get(id);
    const subAct = subActivityByParent.get(id);
    const mtimeMs = Math.max(
      tr?.mtimeMs ?? 0,
      db?.mtimeMs ?? 0,
      sum?.lastModifiedMs ?? 0,
      subAct?.mtimeMs ?? 0
    );
    rawPrimary.push({ id, mtimeMs, sum });
  }
  if (rawPrimary.length === 0) {
    return { provider: 'antigravity', reason: 'none', ambiguous: false, candidates: [], sources: [] };
  }
  rawPrimary.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));

  // Tail-peek top candidate transcripts for observed `created_at` timestamps.
  const topCandidates = rawPrimary.slice(0, ANTIGRAVITY_TAIL_PEEK_LIMIT);
  const enriched: Array<
    SessionCandidate & {
      active: boolean;
      workspaceMatch: boolean;
      recencySource: RecencySource;
      roleVerified: boolean;
    }
  > = [];

  await Promise.all(
    topCandidates.map(async (item) => {
      const tr = transcriptById.get(item.id);
      const db = dbById.get(item.id);
      const sum = item.sum;
      const subAct = subActivityByParent.get(item.id);
      let eventTs: number | undefined;
      if (tr) {
        const tail = await getCachedTailActivity(tr.s.path, tr, 'antigravity', options.tailCache);
        eventTs = tail.lastActivityAtMs;
      }
      const candEventTs =
        eventTs !== undefined && subAct?.eventTs !== undefined
          ? Math.max(eventTs, subAct.eventTs)
          : (eventTs ?? subAct?.eventTs);
      const recencySource: RecencySource =
        candEventTs !== undefined ? 'observed_event' : 'mtime_fallback';
      const updatedAtMs = candEventTs ?? item.mtimeMs;
      const ws = sum?.workspace;
      const isRunning =
        sum?.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        Boolean(sum?.notFullyIdle) ||
        nowMs - item.mtimeMs <= ACTIVE_WINDOW_MS;

      enriched.push({
        sessionId: item.id,
        workspace: ws,
        updatedAtMs,
        recencySource,
        sourcePath: tr?.s.path ?? db!.s.path,
        active: isRunning,
        workspaceMatch: sameWorkspace(ws, options.workspace),
        roleVerified: anySummariesReadable && sum !== undefined,
      });
    })
  );

  let reason: SelectionReason;
  let pool: typeof enriched;
  let ambiguous: boolean;

  if (policy === 'activity_first') {
    enriched.sort((a, b) => {
      if (a.recencySource !== b.recencySource) {
        return a.recencySource === 'observed_event' ? -1 : 1;
      }
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      if (a.workspaceMatch !== b.workspaceMatch) return a.workspaceMatch ? -1 : 1;
      return a.sessionId.localeCompare(b.sessionId);
    });
    const observedPool = enriched.filter((c) => c.recencySource === 'observed_event');
    if (observedPool.length > 0) {
      reason = 'activity_recent';
      pool = observedPool;
    } else {
      reason = 'mtime_fallback';
      pool = enriched;
    }
    ambiguous = isActivityFirstAmbiguous(pool, nowMs);
  } else {
    enriched.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.sessionId.localeCompare(b.sessionId));
    const tiers: Array<[SelectionReason, typeof enriched]> = [
      ['runtime_workspace', enriched.filter((c) => c.active && c.workspaceMatch)],
      ['runtime_active', enriched.filter((c) => c.active)],
      ['workspace_recent', enriched.filter((c) => c.workspaceMatch)],
      ['most_recent', enriched],
    ];
    [reason, pool] = tiers.find(([, list]) => list.length > 0)!;
    ambiguous =
      reason === 'runtime_workspace' || reason === 'runtime_active'
        ? pool.length > 1
        : pool.length > 1 && pool[0]!.updatedAtMs === pool[1]!.updatedAtMs;
  }

  const chosen = pool[0]!;
  const chosenSources: DiscoveredSource[] = [];
  const conversationMeta: Record<string, { parentConversationId?: string; agentName?: string; workspace?: string }> = {};

  const includeConv = (convId: string, parentConversationId?: string) => {
    const sum = summaryById.get(convId);
    conversationMeta[convId] = {
      ...(parentConversationId ? { parentConversationId } : {}),
      ...(sum?.agentName ? { agentName: sum.agentName } : {}),
      ...(sum?.workspace ? { workspace: sum.workspace } : {}),
    };
    const tr = transcriptById.get(convId);
    if (tr) chosenSources.push(tr.s);
    const db = dbById.get(convId);
    if (db) chosenSources.push(db.s);
  };

  includeConv(chosen.sessionId);
  for (const childId of subagentsByParent.get(chosen.sessionId) ?? []) {
    includeConv(childId, chosen.sessionId);
  }

  return {
    provider: 'antigravity',
    sessionId: chosen.sessionId,
    reason,
    workspace: chosen.workspace,
    ambiguous,
    ...(chosen.roleVerified ? {} : { roleUnverified: true }),
    conversationMeta,
    candidates: pool.slice(0, 10).map(({ sessionId, workspace, updatedAtMs, recencySource, sourcePath }) => ({
      sessionId,
      workspace,
      updatedAtMs,
      recencySource,
      sourcePath,
    })),
    sources: chosenSources,
  };
}

/**
 * In-memory session-centric monitor for a single provider (Codex or Claude Code).
 * Tracks only the current session (+ its subagents) and provider-scoped quota state;
 * switching sessions discards previous session state so memory never grows unboundedly.
 */
export class ProviderSessionMonitor {
  private state: SentraState = createEmptyState();
  private cursors = new SourceCursorStore();
  private currentSelection?: SessionSelection;
  private readonly codexHeaderCache = new Map<string, CodexHeaderCacheEntry>();
  private readonly tailActivityCache = new Map<string, TailActivityCacheEntry>();
  private readonly antigravityDbCursors = new Map<string, AntigravityDbCursor>();
  private readonly antigravityTurnState = new Map<string, string>();
  private workspace?: string;

  constructor(
    public readonly provider: ProviderId,
    private readonly options: (CodexDiscoveryOptions & ClaudeDiscoveryOptions & AntigravityDiscoveryOptions) & {
      workspace?: string;
      selectionPolicy?: SelectionPolicy;
      checkPidLiveness?: boolean;
      nowMs?: () => number;
    } = {}
  ) {
    this.workspace = options.workspace;
  }

  get currentState(): SentraState {
    return this.state;
  }

  get selection(): SessionSelection | undefined {
    return this.currentSelection;
  }

  get targetWorkspace(): string | undefined {
    return this.workspace;
  }

  setWorkspace(workspace?: string): void {
    this.workspace = workspace;
  }

  /** Clears all in-memory session, cursor, cache, and quota state when the provider is removed. */
  reset(): void {
    this.state = createEmptyState();
    this.cursors = new SourceCursorStore();
    this.currentSelection = undefined;
    this.codexHeaderCache.clear();
    this.tailActivityCache.clear();
    this.antigravityDbCursors.clear();
    this.antigravityTurnState.clear();
  }

  /** Reconciles external account-scoped quota observations (e.g. Antigravity CLI `/quota`). */
  reconcileExternalObservations(observations: ReadonlyArray<ObservationEnvelope<JsonObject>>): ReconcileSummary {
    return reconcileObservations(this.state, undefined, observations);
  }

  async refresh(): Promise<SessionRefreshResult> {
    const selection =
      this.provider === 'codex'
        ? await selectCodexSession({
            ...this.options,
            workspace: this.workspace,
            nowMs: this.options.nowMs?.(),
            headerCache: this.codexHeaderCache,
            tailCache: this.tailActivityCache,
          })
        : this.provider === 'antigravity'
          ? await selectAntigravitySession({
              ...this.options,
              workspace: this.workspace,
              nowMs: this.options.nowMs?.(),
              tailCache: this.tailActivityCache,
            })
          : await selectClaudeSession({
              ...this.options,
              workspace: this.workspace,
              nowMs: this.options.nowMs?.(),
              currentSessionId: this.currentSelection?.sessionId,
              tailCache: this.tailActivityCache,
            });

    const prevId = this.currentSelection?.sessionId;
    const switched = Boolean(prevId && selection.sessionId !== prevId);

    if (switched) {
      // Drop previous session state while preserving provider/account-scoped quota history.
      const prevQuotas = this.state.quotaSnapshots.slice(-MAX_RECENT_QUOTA_SNAPSHOTS);
      const prevLatestQuota = { ...this.state.latestQuotaByCategory };
      this.state = createEmptyState();
      this.state.quotaSnapshots = prevQuotas;
      this.state.latestQuotaByCategory = prevLatestQuota;
      this.cursors = new SourceCursorStore();
      this.antigravityDbCursors.clear();
      this.antigravityTurnState.clear();
    }

    this.currentSelection = selection;
    const observations: Array<ObservationEnvelope<JsonObject>> = [];
    const diagnostics: DiagnosticEvent[] = [];
    let filesRead = 0;
    let filesSkippedUnchanged = 0;
    let bytesRead = 0;

    const activeSession = selection.sessionId
      ? this.state.sessions[`${this.provider}:${selection.sessionId}`]
      : undefined;
    const agyRoots =
      this.provider === 'antigravity' ? resolveAntigravityPaths(this.options).roots : [];

    for (const source of selection.sources) {
      if (this.provider === 'antigravity' && source.kind === 'conversation_db') {
        const convId = source.logicalKey.replace(/^antigravity:conversation_db:/, '');
        const meta = selection.conversationMeta?.[convId];
        const prevCur = this.antigravityDbCursors.get(source.path);
        const enr = await readAntigravityConversationEnrichment(source.path, agyRoots, prevCur);
        if (!enr.available) {
          if (enr.error && enr.error !== 'node_sqlite_unavailable') {
            diagnostics.push({
              severity: 'warn',
              code: 'source_unreadable',
              provider: 'antigravity',
              sourcePath: source.path,
              message: `Antigravity SQLite enrichment skipped (${enr.error})`,
            });
          }
          continue;
        }
        if (enr.unchanged) {
          filesSkippedUnchanged += 1;
          continue;
        }
        filesRead += 1;
        if (enr.cursor) this.antigravityDbCursors.set(source.path, enr.cursor);
        const ref = {
          path: source.path,
          logicalKey: source.logicalKey,
          kind: source.kind,
          compressed: false,
          generation: 1,
        };
        const agyCtx: AntigravityParseContext = {
          conversationId: convId,
          parentConversationId: meta?.parentConversationId,
          agentName: meta?.agentName,
          workspace: meta?.workspace ?? enr.workspace,
        };
        for (const step of enr.steps) {
          const obs = parseAntigravitySqliteStepEnrichment(step, ref, agyCtx);
          if (obs) observations.push(obs);
        }
        continue;
      }

      if (source.kind === 'subagent_meta' || source.kind === 'runtime_session' || source.kind === 'claude_json_usage') {
        const snap = await readJsonSnapshot(source, this.cursors);
        diagnostics.push(...snap.diagnostics);
        if (snap.skippedUnchanged) { filesSkippedUnchanged += 1; continue; }
        filesRead += 1;
        bytesRead += this.cursors.getByPath(snap.sourceRef.path)?.size ?? 0;
        if (snap.data !== undefined) {
          const parsed =
            source.kind === 'subagent_meta'
              ? parseClaudeSubagentMeta(snap.data, snap.sourceRef, {
                  parentSessionId: selection.sessionId,
                  agentId: path.basename(source.path, '.meta.json').replace(/^agent-/, ''),
                })
              : source.kind === 'runtime_session'
                ? parseClaudeRuntimeSession(snap.data, snap.sourceRef)
                : parseClaudeCachedUsageUtilization(snap.data, snap.sourceRef);
          observations.push(...parsed.observations);
          diagnostics.push(...parsed.diagnostics);
        }
        continue;
      }

      const prevOffset = this.cursors.getByLogicalKey(source.logicalKey)?.byteOffset ?? 0;
      const cachedHdr = this.provider === 'codex' ? this.codexHeaderCache.get(source.path)?.meta : undefined;
      const codexCtx: CodexParseContext = {
        sessionId: cachedHdr?.isSubagent
          ? (cachedHdr.threadId ?? cachedHdr.sessionId ?? selection.sessionId)
          : (cachedHdr?.sessionId ?? selection.sessionId),
        parentThreadId: cachedHdr?.parentThreadId,
        harnessVersion: activeSession?.harnessVersion,
      };
      const claudeSubCtx =
        source.kind === 'subagent_transcript'
          ? {
              parentSessionId: selection.sessionId,
              agentId: path.basename(source.path, '.jsonl').replace(/^agent-/, ''),
            }
          : { parentSessionId: selection.sessionId };
      const agyConvId =
        this.provider === 'antigravity'
          ? source.logicalKey.replace(/^antigravity:transcript:/, '')
          : '';
      const agyMeta = this.provider === 'antigravity' ? selection.conversationMeta?.[agyConvId] : undefined;
      const agyCtx: AntigravityParseContext = {
        conversationId: agyConvId,
        parentConversationId: agyMeta?.parentConversationId,
        agentName: agyMeta?.agentName,
        workspace: agyMeta?.workspace,
        currentTurnId: this.antigravityTurnState.get(source.logicalKey),
      };

      const res = await readJsonlSource(source, this.cursors, {
        onRecord: (rec, ref) => {
          if (this.provider === 'antigravity') {
            if (ref.rereadReason) agyCtx.currentTurnId = undefined;
            observations.push(...parseAntigravityTranscriptRecord(rec.value, ref, rec.position, agyCtx));
            return;
          }
          const parsed =
            this.provider === 'codex'
              ? parseCodexRolloutRecord(rec.value, ref, rec.position, codexCtx)
              : parseClaudeTranscriptRecord(rec.value, ref, rec.position, claudeSubCtx);
          observations.push(...parsed.observations);
          diagnostics.push(...parsed.diagnostics);
        },
      });
      if (this.provider === 'antigravity' && agyCtx.currentTurnId) {
        this.antigravityTurnState.set(source.logicalKey, agyCtx.currentTurnId);
      }
      diagnostics.push(...res.diagnostics);
      if (res.skippedUnchanged) {
        filesSkippedUnchanged += 1;
      } else {
        filesRead += 1;
        const cur = this.cursors.getByPath(res.sourceRef.path);
        bytesRead += cur ? Math.max(0, cur.byteOffset - prevOffset) : 0;
      }
    }

    const summary = reconcileObservations(this.state, undefined, observations);
    return {
      selection,
      switched,
      filesRead,
      filesSkippedUnchanged,
      bytesRead,
      summary,
      diagnostics,
    };
  }
}
