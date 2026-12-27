import fs from 'node:fs';
import { isAllowedAntigravitySqlitePath, resolveCanonicalPath } from '../../acquisition/paths.js';
import {
  decodeAntigravityContextBreakdown,
  decodeAntigravityStepMetadata,
  decodeAntigravityTrajectoryWorkspace,
  workspaceUriToPath,
  type AntigravityContextBreakdown,
  type AntigravityModelUsage,
} from './proto.js';

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec?(sql: string): void;
  close(): void;
}

type DatabaseSyncCtor = new (location: string, options?: { readOnly?: boolean }) => SqliteDatabase;

let cachedLoader: (() => DatabaseSyncCtor | null) | undefined;

function defaultLoadDatabaseSync(): DatabaseSyncCtor | null {
  try {
    // Conditional load: zero npm dependencies, degrades cleanly to JSONL-only if unavailable.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor };
    return typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

/** Test seam to simulate missing/unavailable `node:sqlite` without patching Node internals. */
export function setAntigravitySqliteLoader(loader?: () => DatabaseSyncCtor | null): void {
  cachedLoader = loader;
}

export function isAntigravitySqliteAvailable(): boolean {
  return (cachedLoader ?? defaultLoadDatabaseSync)() !== null;
}

export interface AntigravitySummaryRow {
  conversationId: string;
  lastModifiedMs?: number;
  lastUserInputMs?: number;
  workspace?: string;
  status?: string;
  source?: string;
  parentConversationId?: string;
  nestingDepth: number;
  agentName?: string;
  stepCount: number;
  notFullyIdle: boolean;
}

export interface AntigravitySqliteStepUsage {
  stepIndex: number;
  stepType: number;
  status: number;
  createdAtMs?: number;
  usage: AntigravityModelUsage;
}

export interface AntigravityDbCursor {
  dbMtimeMs: number;
  dbSize: number;
  walMtimeMs: number;
  walSize: number;
  lastStepIdx: number;
}

export interface AntigravityConversationEnrichment {
  available: boolean;
  unchanged: boolean;
  workspace?: string;
  steps: AntigravitySqliteStepUsage[];
  cursor?: AntigravityDbCursor;
  error?: string;
}

const TAIL_RESCAN_STEPS = 8;

async function statDbAndWal(dbPath: string): Promise<{
  dbMtimeMs: number;
  dbSize: number;
  walMtimeMs: number;
  walSize: number;
} | null> {
  try {
    const st = await fs.promises.stat(dbPath);
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      const wst = await fs.promises.stat(`${dbPath}-wal`);
      walMtimeMs = wst.mtimeMs;
      walSize = wst.size;
    } catch {
      // No active WAL file.
    }
    return { dbMtimeMs: st.mtimeMs, dbSize: st.size, walMtimeMs, walSize };
  } catch {
    return null;
  }
}

function openReadOnly(dbPath: string): SqliteDatabase | null {
  const Ctor = (cachedLoader ?? defaultLoadDatabaseSync)();
  if (!Ctor) return null;
  // Strictly Node 22.15-compatible options (`{ readOnly: true }`, no `timeout` option).
  const db = new Ctor(dbPath, { readOnly: true });
  try {
    db.exec?.('PRAGMA busy_timeout = 150;');
  } catch {
    // Ignore if PRAGMA is unsupported.
  }
  return db;
}

function parseSqliteTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const iso = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function parseFirstWorkspace(rawUris: unknown): string | undefined {
  if (typeof rawUris !== 'string' || !rawUris.trim()) return undefined;
  try {
    const parsed = JSON.parse(rawUris) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string') {
          const p = workspaceUriToPath(item);
          if (p) return p;
        }
      }
    }
  } catch {
    // Ignore malformed JSON array.
  }
  return undefined;
}

/**
 * Reads safe metadata columns from `conversation_summaries.db` (never `title`, `preview`,
 * `raw_summary`, or `conversations_fts*`).
 */
export async function readAntigravitySummaries(
  dbPath: string,
  allowedRoots: readonly string[],
  limit = 40
): Promise<{ available: boolean; rows: AntigravitySummaryRow[]; error?: string }> {
  const canonical = await resolveCanonicalPath(dbPath);
  const canonicalRoots = await Promise.all(allowedRoots.map((r) => resolveCanonicalPath(r)));
  if (!isAllowedAntigravitySqlitePath(canonical, canonicalRoots)) {
    return { available: false, rows: [], error: 'sqlite_path_not_allowed' };
  }
  let db: SqliteDatabase | null = null;
  try {
    db = openReadOnly(canonical);
    if (!db) return { available: false, rows: [], error: 'node_sqlite_unavailable' };
    const rawRows = db
      .prepare(
        `SELECT conversation_id, last_modified_time, last_user_input_time, workspace_uris,
                status, source, parent_conversation_id, nesting_depth, agent_name,
                step_count, not_fully_idle
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT ?`
      )
      .all(limit);
    const rows: AntigravitySummaryRow[] = [];
    for (const r of rawRows) {
      const id = typeof r.conversation_id === 'string' ? r.conversation_id.toLowerCase() : '';
      if (!id) continue;
      const parentRaw =
        typeof r.parent_conversation_id === 'string' && r.parent_conversation_id.trim()
          ? r.parent_conversation_id.trim().toLowerCase()
          : undefined;
      rows.push({
        conversationId: id,
        lastModifiedMs: parseSqliteTimestampMs(r.last_modified_time),
        lastUserInputMs: parseSqliteTimestampMs(r.last_user_input_time),
        workspace: parseFirstWorkspace(r.workspace_uris),
        status: typeof r.status === 'string' ? r.status : undefined,
        source: typeof r.source === 'string' ? r.source : undefined,
        parentConversationId: parentRaw,
        nestingDepth: typeof r.nesting_depth === 'number' ? r.nesting_depth : Number(r.nesting_depth ?? 0) || 0,
        agentName: typeof r.agent_name === 'string' && r.agent_name.trim() ? r.agent_name.trim() : undefined,
        stepCount: typeof r.step_count === 'number' ? r.step_count : Number(r.step_count ?? 0) || 0,
        notFullyIdle: Boolean(r.not_fully_idle),
      });
    }
    return { available: true, rows };
  } catch (err) {
    return {
      available: false,
      rows: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

/**
 * Reads complementary usage metadata (`ModelUsage` from `steps.metadata` for `step_type = 15`)
 * and workspace URI fallback (`trajectory_metadata_blob`) from a single `conversations/<uuid>.db`.
 * Re-scans a small tail window (`TAIL_RESCAN_STEPS`) on DB/WAL change so late row updates (P3)
 * are preserved without full-table rescans.
 */
export async function readAntigravityConversationEnrichment(
  dbPath: string,
  allowedRoots: readonly string[],
  cursor?: AntigravityDbCursor
): Promise<AntigravityConversationEnrichment> {
  const canonical = await resolveCanonicalPath(dbPath);
  const canonicalRoots = await Promise.all(allowedRoots.map((r) => resolveCanonicalPath(r)));
  if (!isAllowedAntigravitySqlitePath(canonical, canonicalRoots)) {
    return { available: false, unchanged: false, steps: [], error: 'sqlite_path_not_allowed' };
  }

  const st = await statDbAndWal(canonical);
  if (!st) {
    return { available: false, unchanged: false, steps: [], error: 'db_not_found' };
  }
  if (
    cursor &&
    cursor.dbMtimeMs === st.dbMtimeMs &&
    cursor.dbSize === st.dbSize &&
    cursor.walMtimeMs === st.walMtimeMs &&
    cursor.walSize === st.walSize
  ) {
    return { available: true, unchanged: true, steps: [], cursor };
  }

  let db: SqliteDatabase | null = null;
  try {
    db = openReadOnly(canonical);
    if (!db) {
      return { available: false, unchanged: false, steps: [], error: 'node_sqlite_unavailable' };
    }

    let workspace: string | undefined;
    if (!cursor) {
      try {
        const blobRow = db
          .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1")
          .get();
        if (blobRow && blobRow.data instanceof Uint8Array) {
          workspace = decodeAntigravityTrajectoryWorkspace(blobRow.data);
        }
      } catch {
        // Optional table/row.
      }
    }

    const fromIdx = cursor ? Math.max(0, cursor.lastStepIdx - TAIL_RESCAN_STEPS) : 0;
    const rawSteps = db
      .prepare(
        `SELECT idx, step_type, status, metadata
         FROM steps
         WHERE idx >= ? AND step_type = 15 AND metadata IS NOT NULL
         ORDER BY idx ASC`
      )
      .all(fromIdx);

    const steps: AntigravitySqliteStepUsage[] = [];
    let maxIdx = cursor?.lastStepIdx ?? -1;
    for (const r of rawSteps) {
      const idx = typeof r.idx === 'number' ? r.idx : Number(r.idx);
      if (!Number.isInteger(idx) || idx < 0) continue;
      if (idx > maxIdx) maxIdx = idx;
      if (!(r.metadata instanceof Uint8Array)) continue;
      const meta = decodeAntigravityStepMetadata(r.metadata);
      if (!meta?.usage) continue;
      steps.push({
        stepIndex: idx,
        stepType: typeof r.step_type === 'number' ? r.step_type : Number(r.step_type ?? 15),
        status: typeof r.status === 'number' ? r.status : Number(r.status ?? 0),
        ...(meta.createdAtMs !== undefined ? { createdAtMs: meta.createdAtMs } : {}),
        usage: meta.usage,
      });
    }

    return {
      available: true,
      unchanged: false,
      ...(workspace ? { workspace } : {}),
      steps,
      cursor: { ...st, lastStepIdx: maxIdx },
    };
  } catch (err) {
    return {
      available: false,
      unchanged: false,
      steps: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

/** Context breakdown recorded with the first generation of one conversation, if any. */
export async function readAntigravityContextBreakdown(
  dbPath: string,
  allowedRoots: readonly string[]
): Promise<AntigravityContextBreakdown | undefined> {
  const canonical = await resolveCanonicalPath(dbPath);
  const canonicalRoots = await Promise.all(allowedRoots.map((r) => resolveCanonicalPath(r)));
  if (!isAllowedAntigravitySqlitePath(canonical, canonicalRoots)) return undefined;
  let db: SqliteDatabase | null = null;
  try {
    db = openReadOnly(canonical);
    const row = db?.prepare('SELECT data FROM gen_metadata ORDER BY idx LIMIT 1').get();
    return row?.data instanceof Uint8Array ? decodeAntigravityContextBreakdown(row.data) : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}
