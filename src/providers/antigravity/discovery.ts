import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoveryEntries, isAllowedAntigravitySqlitePath, normalizeFsPath, resolveCanonicalPath, type DiscoveryBudget } from '../../acquisition/paths.js';
import type { DiscoveredSource } from '../../acquisition/types.js';

export interface AntigravityDiscoveryOptions {
  discoveryBudget?: DiscoveryBudget;
  /** Override unified root (`~/.gemini/antigravity`). */
  agyDir?: string;
  /** Override legacy CLI root (`~/.gemini/antigravity-cli`). */
  agyCliDir?: string;
  /** Override shared customization config root (`~/.gemini/config`). */
  configDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AntigravityResolvedPaths {
  agyDir: string;
  agyCliDir: string;
  configDir: string;
  roots: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveAntigravityPaths(
  options: AntigravityDiscoveryOptions = {}
): AntigravityResolvedPaths {
  const home = options.homeDir ?? os.homedir();
  const agyDir = normalizeFsPath(path.resolve(options.agyDir ?? path.join(home, '.gemini', 'antigravity')));
  const agyCliDir = normalizeFsPath(
    path.resolve(options.agyCliDir ?? path.join(home, '.gemini', 'antigravity-cli'))
  );
  const configDir = normalizeFsPath(
    path.resolve(options.configDir ?? path.join(home, '.gemini', 'config'))
  );
  const roots = agyDir.toLowerCase() === agyCliDir.toLowerCase() ? [agyDir] : [agyDir, agyCliDir];
  return { agyDir, agyCliDir, configDir, roots };
}

async function safeMtime(p: string): Promise<number> {
  try {
    return (await fs.promises.stat(p)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Discovers Antigravity sources across BOTH unified (`~/.gemini/antigravity`) and legacy
 * (`~/.gemini/antigravity-cli`) roots, deduplicating conversations by verified UUID identity.
 * Ignores `transcript_full.jsonl` (redundant with `transcript.jsonl`).
 */
export async function discoverAntigravitySources(
  options: AntigravityDiscoveryOptions = {}
): Promise<DiscoveredSource[]> {
  const { roots } = resolveAntigravityPaths(options);
  const canonicalRoots = await Promise.all(roots.map((r) => resolveCanonicalPath(r)));
  const sources: DiscoveredSource[] = [];
  const transcriptById = new Map<string, { source: DiscoveredSource; mtimeMs: number; rootRank: number }>();
  const dbById = new Map<string, { source: DiscoveredSource; mtimeMs: number; rootRank: number }>();

  for (let rootRank = 0; rootRank < roots.length; rootRank += 1) {
    const root = roots[rootRank]!;
    if (!fs.existsSync(root)) continue;

    // 1. conversation_summaries.db (one per existing root)
    const sumPath = normalizeFsPath(path.join(root, 'conversation_summaries.db'));
    if (fs.existsSync(sumPath)) {
      const canonical = await resolveCanonicalPath(sumPath);
      if (isAllowedAntigravitySqlitePath(canonical, canonicalRoots)) {
        sources.push({
          provider: 'antigravity',
          path: sumPath,
          logicalKey: `antigravity:summaries:${rootRank}`,
          kind: 'summaries_db',
          compressed: false,
          watchable: true,
        });
      }
    }

    // 2. brain/<uuid>/.system_generated/logs/transcript.jsonl (ignoring transcript_full.jsonl)
    const brainDir = path.join(root, 'brain');
    if (fs.existsSync(brainDir)) {
      try {
        for await (const e of discoveryEntries(brainDir, options.discoveryBudget)) {
          if (!e.isDirectory() || !UUID_RE.test(e.name)) continue;
          const convId = e.name.toLowerCase();
          const trPath = normalizeFsPath(
            path.join(brainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl')
          );
          if (!fs.existsSync(trPath)) continue;
          const mtimeMs = await safeMtime(trPath);
          const prev = transcriptById.get(convId);
          if (!prev || mtimeMs > prev.mtimeMs || (mtimeMs === prev.mtimeMs && rootRank < prev.rootRank)) {
            transcriptById.set(convId, {
              mtimeMs,
              rootRank,
              source: {
                provider: 'antigravity',
                path: trPath,
                logicalKey: `antigravity:transcript:${convId}`,
                kind: 'transcript',
                compressed: false,
                watchable: true,
              },
            });
          }
        }
      } catch {
        // Unreadable brain dir skipped.
      }
    }

    // 3. conversations/<uuid>.db (validated via narrow ADR-008 SQLite allowlist)
    const convDir = path.join(root, 'conversations');
    if (fs.existsSync(convDir)) {
      try {
        for await (const e of discoveryEntries(convDir, options.discoveryBudget)) {
          if (!e.isFile() || !e.name.toLowerCase().endsWith('.db')) continue;
          const convId = e.name.slice(0, -3).toLowerCase();
          if (!UUID_RE.test(convId)) continue;
          const dbPath = normalizeFsPath(path.join(convDir, e.name));
          const canonical = await resolveCanonicalPath(dbPath);
          if (!isAllowedAntigravitySqlitePath(canonical, canonicalRoots)) continue;
          const walMtime = await safeMtime(`${dbPath}-wal`);
          const mtimeMs = Math.max(await safeMtime(dbPath), walMtime);
          const prev = dbById.get(convId);
          if (!prev || mtimeMs > prev.mtimeMs || (mtimeMs === prev.mtimeMs && rootRank < prev.rootRank)) {
            dbById.set(convId, {
              mtimeMs,
              rootRank,
              source: {
                provider: 'antigravity',
                path: dbPath,
                logicalKey: `antigravity:conversation_db:${convId}`,
                kind: 'conversation_db',
                compressed: false,
                watchable: true,
              },
            });
          }
        }
      } catch {
        // Unreadable conversations dir skipped.
      }
    }
  }

  for (const { source } of transcriptById.values()) sources.push(source);
  for (const { source } of dbById.values()) sources.push(source);
  return sources;
}
