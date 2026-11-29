import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asNum, asObj, asStr, type JsonObject } from '../../acquisition/types.js';

export const DEFAULT_ANTIGRAVITY_QUOTA_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_ANTIGRAVITY_QUOTA_ERROR_BACKOFF_MS = 60 * 1000;
export const DEFAULT_ANTIGRAVITY_QUOTA_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

/** Minimum `agy` version that answers `/quota` in print mode with `num_turns === 0`. */
const MIN_QUOTA_VERSION: readonly [number, number, number] = [1, 1, 11];

/** API key env vars stripped before spawning `agy` so subscription auth is never overridden. */
const STRIPPED_API_KEY_VARS = new Set([
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_ACCESS_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
]);

export interface AntigravityQuotaBucket {
  id: string;
  windowId: string;
  name?: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAtMs?: number;
}

export interface AntigravityQuotaGroup {
  name: string;
  groupKey: string;
  buckets: AntigravityQuotaBucket[];
}

export interface AntigravityQuotaReadResult {
  observedAtMs: number;
  groups: AntigravityQuotaGroup[];
}

export interface AntigravityQuotaCliOptions {
  /** Control flag allowing future post-fix to disable quota CLI acquisition cleanly. */
  enabled?: boolean;
  executable?: string;
  launcherArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  ttlMs?: number;
  errorBackoffMs?: number;
  nowMs?: () => number;
}

export function sanitizeQuotaChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !STRIPPED_API_KEY_VARS.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  return out;
}

/** Returns true iff `versionOutput` contains a semver >= `1.1.11`. */
export function answersQuotaVersion(versionOutput: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
  if (!m) return false;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i += 1) {
    if (parts[i]! !== MIN_QUOTA_VERSION[i]!) return parts[i]! > MIN_QUOTA_VERSION[i]!;
  }
  return true;
}

function slugifyGroup(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'default';
}

function parseResetTimeMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  // Treat invalid dates or epoch <= 0 (`1970-01-01T00:00:00Z` on untouched 100% buckets) as unset.
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return ms;
}

/**
 * Validates and normalizes `agy -p "/quota" --output-format json` stdout.
 * Preserves ALL groups and buckets without aggregating across groups.
 */
export function parseAntigravityQuotaPayload(rawStdout: string): AntigravityQuotaGroup[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch {
    return null;
  }
  const root = asObj(parsed);
  if (!root) return null;
  if (root.status !== 'SUCCESS') return null;
  if (root.num_turns !== 0) return null;
  const cmd = asObj(root.command);
  if (!cmd || cmd.name !== 'usage') return null;
  const data = asObj(cmd.data);
  if (!data || !Array.isArray(data.groups)) return null;

  const groups: AntigravityQuotaGroup[] = [];
  for (const rawGroup of data.groups) {
    const g = asObj(rawGroup);
    if (!g) continue;
    const name = asStr(g.name)?.trim() || 'Default';
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: AntigravityQuotaBucket[] = [];
    for (const rawBucket of rawBuckets) {
      const b = asObj(rawBucket);
      if (!b) continue;
      const windowId = asStr(b.window)?.trim();
      const remFrac = asNum(b.remaining_fraction);
      if (!windowId || remFrac === undefined || remFrac < 0 || remFrac > 1) continue;
      const remainingPercent = Number((remFrac * 100).toFixed(2));
      const usedPercent = Number(((1 - remFrac) * 100).toFixed(2));
      const resetsAtMs = parseResetTimeMs(b.reset_time);
      const id = asStr(b.id)?.trim() || `${slugifyGroup(name)}-${windowId}`;
      buckets.push({
        id,
        windowId,
        ...(asStr(b.name) ? { name: asStr(b.name) } : {}),
        usedPercent,
        remainingPercent,
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({ name, groupKey: slugifyGroup(name), buckets });
    }
  }
  return groups;
}

/** Resolves the native `agy` binary path without invoking a shell. */
export function resolveAgyExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
  }
  const pathEnv = env.PATH ?? env.Path ?? '';
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd'] : ['agy'];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) candidates.push(path.join(dir, n));
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // Skip inaccessible candidate.
    }
  }
  return undefined;
}

function runAgyCommand(
  executable: string,
  launcherArgs: readonly string[],
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal
): Promise<{ stdout: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const child = spawn(executable, [...launcherArgs, ...args], {
      env: sanitizeQuotaChildEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let outBytes = 0;
    let errBytes = 0;
    const outChunks: Buffer[] = [];
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    };

    const killChild = () => {
      try {
        child.kill();
      } catch {
        // Ignore already exited child.
      }
    };

    const onAbort = () => {
      killChild();
      finish(() => reject(new Error('aborted')));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(() => reject(new Error('timeout')));
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        killChild();
        finish(() => reject(new Error('output_limit_exceeded')));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes > MAX_OUTPUT_BYTES) {
        killChild();
        finish(() => reject(new Error('stderr_limit_exceeded')));
      }
    });
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code) => {
      finish(() => resolve({ stdout: Buffer.concat(outChunks).toString('utf8'), exitCode: code }));
    });
  });
}

interface VersionCacheEntry {
  executable: string;
  mtimeMs: number;
  size: number;
  compatible: boolean;
}

/**
 * Non-blocking, TTL-gated, disposable Antigravity CLI quota reader (`agy -p "/quota" --output-format json`).
 * Never blocks Observatory refresh ticks, prevents concurrent runs, invalidates version cache on binary
 * update, and kills pending child processes on `dispose()`.
 */
export class AntigravityQuotaPoller {
  private enabled: boolean;
  private readonly explicitExecutable?: string;
  private readonly launcherArgs: readonly string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly errorBackoffMs: number;
  private readonly nowMs: () => number;

  private versionCache?: VersionCacheEntry;
  private latest?: AntigravityQuotaReadResult;
  private lastError?: string;
  private lastAttemptAtMs = -Infinity;
  private lastSuccessAtMs = -Infinity;
  private inFlight?: Promise<void>;
  private activeAbort?: AbortController;
  private disposed = false;

  constructor(options: AntigravityQuotaCliOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.explicitExecutable = options.executable;
    this.launcherArgs = options.launcherArgs ?? [];
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ANTIGRAVITY_QUOTA_TIMEOUT_MS;
    this.ttlMs = options.ttlMs ?? DEFAULT_ANTIGRAVITY_QUOTA_TTL_MS;
    this.errorBackoffMs = options.errorBackoffMs ?? DEFAULT_ANTIGRAVITY_QUOTA_ERROR_BACKOFF_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getLatest(): AntigravityQuotaReadResult | undefined {
    return this.latest;
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  /** Enables or disables CLI quota polling live; disabling aborts any in-flight subprocess. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.activeAbort?.abort();
      this.activeAbort = undefined;
    }
  }

  /**
   * Triggers a non-blocking background poll when TTL / error backoff has elapsed.
   * Calls `onUpdated` once a fresh result lands (never after `dispose()`).
   */
  maybePoll(onUpdated?: () => void): Promise<void> | undefined {
    if (this.disposed || !this.enabled) return undefined;
    if (this.inFlight) return this.inFlight;
    const now = this.nowMs();
    if (this.latest && now - this.lastSuccessAtMs < this.ttlMs) return undefined;
    if (!this.latest && now - this.lastAttemptAtMs < this.errorBackoffMs) return undefined;
    if (this.latest && now - this.lastAttemptAtMs < this.errorBackoffMs) return undefined;

    this.lastAttemptAtMs = now;
    const run = this.executePoll(onUpdated).finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeAbort?.abort();
    this.activeAbort = undefined;
  }

  private async executePoll(onUpdated?: () => void): Promise<void> {
    const executable = this.explicitExecutable ?? resolveAgyExecutable(this.env);
    if (!executable) {
      this.lastError = 'agy_executable_not_found';
      return;
    }

    const ac = new AbortController();
    this.activeAbort = ac;
    try {
      const compatible = await this.checkVersionCompatible(executable, ac.signal);
      if (this.disposed) return;
      if (!compatible) {
        this.lastError = 'agy_version_incompatible';
        return;
      }

      const res = await runAgyCommand(
        executable,
        this.launcherArgs,
        ['-p', '/quota', '--output-format', 'json'],
        this.env,
        this.timeoutMs,
        ac.signal
      );
      if (this.disposed) return;
      if (res.exitCode !== 0) {
        this.lastError = `agy_exit_${res.exitCode ?? 'null'}`;
        return;
      }

      const groups = parseAntigravityQuotaPayload(res.stdout);
      if (!groups || groups.length === 0) {
        this.lastError = 'agy_quota_invalid_payload';
        return;
      }

      const now = this.nowMs();
      this.latest = { observedAtMs: now, groups };
      this.lastSuccessAtMs = now;
      this.lastError = undefined;
      onUpdated?.();
    } catch (err) {
      if (this.disposed) return;
      this.lastError = err instanceof Error ? err.message : 'agy_quota_error';
    } finally {
      if (this.activeAbort === ac) this.activeAbort = undefined;
    }
  }

  private async checkVersionCompatible(executable: string, signal: AbortSignal): Promise<boolean> {
    let mtimeMs = 0;
    let size = 0;
    try {
      const st = await fs.promises.stat(executable);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      // Proceed to spawn check if executable is a PATH name or unstatable shim.
    }
    if (
      this.versionCache &&
      this.versionCache.executable === executable &&
      this.versionCache.mtimeMs === mtimeMs &&
      this.versionCache.size === size
    ) {
      return this.versionCache.compatible;
    }
    const res = await runAgyCommand(
      executable,
      this.launcherArgs,
      ['--version'],
      this.env,
      this.timeoutMs,
      signal
    );
    const compatible = res.exitCode === 0 && answersQuotaVersion(res.stdout);
    this.versionCache = { executable, mtimeMs, size, compatible };
    return compatible;
  }
}

/** Converts normalized Antigravity quota groups into canonical `QuotaSnapshotRecord`-ready windows map. */
export function buildAntigravityQuotaWindowsPayload(group: AntigravityQuotaGroup): JsonObject {
  const windows: JsonObject = {};
  for (const b of group.buckets) {
    windows[b.windowId] = {
      id: b.id,
      windowId: b.windowId,
      ...(b.name ? { name: b.name } : {}),
      usedPercent: b.usedPercent,
      remainingPercent: b.remainingPercent,
      ...(b.resetsAtMs !== undefined ? { resetsAtMs: b.resetsAtMs } : {}),
    };
  }
  return windows;
}
