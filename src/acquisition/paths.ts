import fs from 'node:fs';
import path from 'node:path';

const WIN_EXT = '\\\\?\\';
const WIN_UNC = '\\\\?\\UNC\\';

const CREDENTIAL_OR_SECRET_FILES = new Set([
  'auth.json', 'auth.json.lock', 'auth.lock', '.credentials.json', 'credentials.json',
  'cap_sid', 'installation_id',
]);

const USAGE_BLOCKED_CONFIG_FILES = new Set([
  'config.toml', 'settings.json', 'settings.json.bak',
]);

const SENSITIVE_EXTS = ['.key', '.pem', '.p12', '.pfx', '.sqlite', '.sqlite-wal', '.sqlite-shm', '.db'];
const SENSITIVE_DIRS = new Set(['.sandbox-secrets', 'shell-snapshots', 'file-history', 'session-env', 'backups', 'sqlite']);

export function normalizeFsPath(raw: string): string {
  if (raw.startsWith(WIN_UNC)) return path.normalize('\\\\' + raw.slice(WIN_UNC.length));
  if (raw.startsWith(WIN_EXT)) {
    const stripped = raw.slice(WIN_EXT.length);
    return stripped.length >= 260 ? WIN_EXT + path.normalize(stripped) : path.normalize(stripped);
  }
  return path.normalize(raw);
}

export async function resolveCanonicalPath(raw: string): Promise<string> {
  const resolved = normalizeFsPath(path.resolve(raw));
  try {
    return normalizeFsPath(await fs.promises.realpath(resolved));
  } catch {
    return resolved;
  }
}

export const stripRolloutExtension = (filePath: string): string =>
  filePath.endsWith('.jsonl.zst')
    ? filePath.slice(0, -10)
    : filePath.endsWith('.jsonl')
      ? filePath.slice(0, -6)
      : filePath;

/** Absolute denylist for credentials, keys, env files, databases, and secret directories. */
export function isCredentialOrSecretPath(targetPath: string): boolean {
  const parts = normalizeFsPath(targetPath).split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;

  const base = parts[parts.length - 1]!.toLowerCase();
  if (CREDENTIAL_OR_SECRET_FILES.has(base) || base === '.env' || base.startsWith('.env.')) return true;
  if (SENSITIVE_EXTS.some((ext) => base.endsWith(ext))) return true;
  return parts.slice(0, -1).some((seg) => SENSITIVE_DIRS.has(seg.toLowerCase()));
}

/** Usage-acquisition path guard (ADR-002): blocks credentials/secrets plus config files not read by usage monitors. */
export function isSensitivePath(targetPath: string): boolean {
  if (isCredentialOrSecretPath(targetPath)) return true;
  const parts = normalizeFsPath(targetPath).split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  return USAGE_BLOCKED_CONFIG_FILES.has(parts[parts.length - 1]!.toLowerCase());
}

/** Returns true if `targetPath` is equal to or strictly inside `rootPath` (safe against prefix collisions). */
export function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizeFsPath(path.resolve(targetPath));
  const normRoot = normalizeFsPath(path.resolve(rootPath));
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const rel = path.relative(cmpRoot, cmpTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const UUID_DB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/i;

/**
 * Narrow ADR-008 exception to the global `.db` denylist: allows read-only access ONLY to
 * validated Antigravity conversation databases (`conversation_summaries.db` and
 * `conversations/<uuid>.db`) strictly inside authorized Antigravity roots.
 */
export function isAllowedAntigravitySqlitePath(
  targetPath: string,
  allowedRoots: readonly string[]
): boolean {
  const normTarget = normalizeFsPath(path.resolve(targetPath));
  for (const root of allowedRoots) {
    if (!root || !isPathWithinRoot(normTarget, root)) continue;
    const normRoot = normalizeFsPath(path.resolve(root));
    const rel = path.relative(normRoot, normTarget);
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 1 && parts[0]!.toLowerCase() === 'conversation_summaries.db') {
      return true;
    }
    if (
      parts.length === 2 &&
      parts[0]!.toLowerCase() === 'conversations' &&
      UUID_DB_RE.test(parts[1]!)
    ) {
      return true;
    }
  }
  return false;
}

/** Shared across roots; each visited directory entry consumes one unit. */
export interface DiscoveryBudget {
  remaining: number;
  limited: boolean;
  signal?: AbortSignal;
}

/** Bounded mode streams entries; default retains the existing readdir behavior. */
export async function* discoveryEntries(dir: string, budget?: DiscoveryBudget): AsyncGenerator<fs.Dirent> {
  if (!budget) {
    yield* await fs.promises.readdir(dir, { withFileTypes: true });
    return;
  }
  if (budget.signal?.aborted || budget.limited) return;
  const handle = await fs.promises.opendir(dir);
  for await (const entry of handle) {
    if (budget.signal?.aborted) break;
    if (budget.remaining <= 0) { budget.limited = true; break; }
    budget.remaining--;
    yield entry;
  }
}

/** Symlink/junction-safe walk with realpath cycle detection. */
export async function walkFilesSafe(rootDir: string, maxDepth = 16, budget?: DiscoveryBudget): Promise<string[]> {
  const results: string[] = [];
  const visited = new Set<string>();
  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || budget?.limited || budget?.signal?.aborted) return;
    let real: string;
    try { real = normalizeFsPath(await fs.promises.realpath(dir)); } catch { return; }
    if (visited.has(real)) return;
    visited.add(real);
    try {
      for await (const e of discoveryEntries(dir, budget)) {
        const full = normalizeFsPath(path.join(dir, e.name));
        if (e.isDirectory()) await visit(full, depth + 1);
        else if (e.isFile()) results.push(full);
        else if (e.isSymbolicLink()) {
          try {
            const st = await fs.promises.stat(full);
            if (st.isDirectory()) await visit(full, depth + 1);
            else if (st.isFile()) results.push(full);
          } catch { /* Ignore broken symlinks/junctions. */ }
        }
      }
    } catch { /* Ignore unreadable directories. */ }
  }
  await visit(rootDir, 0);
  return results;
}
