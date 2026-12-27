import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  isCredentialOrSecretPath,
  isPathWithinRoot,
  normalizeFsPath,
  resolveCanonicalPath,
} from '../acquisition/paths.js';
import type { JsonObject } from '../acquisition/types.js';
import type { InstructionReference } from './types.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Clones untrusted parsed JSON/TOML structures into plain objects while dropping prototype-pollution keys. */
export function stripUnsafeKeys(val: unknown): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.map(stripUnsafeKeys);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = stripUnsafeKeys(v);
  }
  return out;
}

export function asSafeObj(val: unknown): JsonObject | undefined {
  return val !== null && typeof val === 'object' && !Array.isArray(val) ? (val as JsonObject) : undefined;
}

export function parseJsonSafe(text: string): { ok: true; data: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, data: stripUnsafeKeys(JSON.parse(text)) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.name : 'SyntaxError' };
  }
}

export function parseTomlSafe(text: string): { ok: true; data: JsonObject } | { ok: false; error: string } {
  try {
    const parsed = stripUnsafeKeys(parseToml(text));
    const obj = asSafeObj(parsed);
    if (!obj) return { ok: false, error: 'TomlRootNotTable' };
    return { ok: true, data: obj };
  } catch (err) {
    const line = (err as { line?: number }).line;
    return { ok: false, error: line !== undefined ? `TomlParseError(line ${line})` : 'TomlParseError' };
  }
}

export interface FrontmatterParseResult {
  present: boolean;
  supported: boolean;
  fields: Record<string, string | boolean | number | string[]>;
  unsupportedReasons: string[];
}

function parseYamlScalar(raw: string): string | boolean | number {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Bounded YAML frontmatter extractor for SKILL.md / agents/*.md / rules/*.md.
 * Explicitly flags unsupported YAML constructs (block scalars, anchors/aliases, tags, complex nested structures)
 * instead of silently misinterpreting them.
 */
export function parseYamlFrontmatter(text: string): FrontmatterParseResult {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { present: false, supported: true, fields: {}, unsupportedReasons: [] };

  const body = m[1]!;
  const fields: Record<string, string | boolean | number | string[]> = Object.create(null) as Record<
    string,
    string | boolean | number | string[]
  >;
  const unsupportedReasons: string[] = [];
  const lines = body.split(/\r?\n/);

  let currentKey: string | undefined;
  let currentList: string[] | undefined;
  let inFlatNestedMap = false;

  const pushReason = (r: string) => {
    if (!unsupportedReasons.includes(r)) unsupportedReasons.push(r);
  };

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;

    if (/(?:^|\s)[&*][A-Za-z0-9_-]+/.test(rawLine)) {
      pushReason('yaml_anchors_or_aliases');
      continue;
    }
    if (/(?:^|\s)![A-Za-z0-9_!-]+/.test(rawLine)) {
      pushReason('yaml_explicit_tags');
      continue;
    }

    const indentMatch = rawLine.match(/^(\s+)(.*)$/);
    if (indentMatch) {
      const content = indentMatch[2]!.trim();
      if (content.startsWith('- ')) {
        const item = content.slice(2).trim();
        if (item.includes(': ') || item.startsWith('{') || item.startsWith('[')) {
          pushReason('yaml_complex_list_item');
        } else if (currentKey) {
          if (!currentList) {
            currentList = [];
            fields[currentKey] = currentList;
          }
          currentList.push(String(parseYamlScalar(item)));
        }
        continue;
      }
      if (inFlatNestedMap && /^[A-Za-z0-9_.-]+\s*:/.test(content)) {
        // Simple nested metadata key:value pairs are skipped without failing frontmatter support.
        const valPart = content.slice(content.indexOf(':') + 1).trim();
        if (/^[|>][+-]?$/.test(valPart)) pushReason('yaml_block_scalar');
        continue;
      }
      if (currentKey && typeof fields[currentKey] === 'string') {
        // Folded plain scalar continuation line.
        fields[currentKey] = `${fields[currentKey] as string} ${content}`;
        continue;
      }
      pushReason('yaml_unsupported_indentation');
      continue;
    }

    currentList = undefined;
    inFlatNestedMap = false;
    const kv = rawLine.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kv) {
      pushReason('yaml_unrecognized_line');
      continue;
    }

    const key = kv[1]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const val = kv[2]!.trim();
    currentKey = key;

    if (val === '') {
      // May be followed by simple `- item` list or flat metadata map.
      inFlatNestedMap = true;
      continue;
    }
    if (/^[|>][+-]?$/.test(val)) {
      pushReason('yaml_block_scalar');
      continue;
    }
    if (val.startsWith('{')) {
      pushReason('yaml_flow_mapping');
      continue;
    }
    if (val.startsWith('[')) {
      if (!val.endsWith(']')) {
        pushReason('yaml_multiline_flow_sequence');
        continue;
      }
      const inner = val.slice(1, -1).trim();
      if (inner.includes('{') || inner.includes('[')) {
        pushReason('yaml_nested_flow_sequence');
        continue;
      }
      fields[key] = inner
        ? inner.split(',').map((s) => String(parseYamlScalar(s))).filter(Boolean)
        : [];
      continue;
    }

    fields[key] = parseYamlScalar(val);
  }

  return {
    present: true,
    supported: unsupportedReasons.length === 0,
    fields,
    unsupportedReasons,
  };
}

/** Catalog descriptions are rendered as a single line. Accept a simple block description for sizing only. */
export function frontmatterDescription(text: string, fm: FrontmatterParseResult): string | undefined {
  if (fm.supported && typeof fm.fields.description === 'string') return fm.fields.description;
  if (!fm.unsupportedReasons.every(reason => reason === 'yaml_block_scalar' || reason === 'yaml_unsupported_indentation')) return;
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  if (!header) return;
  const lines = header.split(/\r?\n/);
  const index = lines.findIndex(line => /^description: [|>][+-]?\s*(?:#.*)?$/.test(line));
  if (index < 0) return;
  const description: string[] = [];
  for (const line of lines.slice(index + 1)) {
    if (line && !/^\s/.test(line)) break;
    if (line.trim()) description.push(line.trim());
  }
  return description.length ? description.join(' ') : undefined;
}

export function sanitizeEndpoint(rawUrl: string): { origin?: string; hasStrippedParts: boolean } {
  try {
    const u = new URL(rawUrl.trim());
    const hasStrippedParts = Boolean(
      u.username || u.password || (u.pathname && u.pathname !== '/') || u.search || u.hash
    );
    return { origin: `${u.protocol}//${u.host}`, hasStrippedParts };
  } catch {
    return { origin: undefined, hasStrippedParts: true };
  }
}

export function sanitizeExecutableBasename(rawCommand: string): string | undefined {
  const trimmed = rawCommand.trim();
  if (!trimmed) return undefined;
  const firstToken = trimmed.startsWith('"')
    ? trimmed.slice(1, trimmed.indexOf('"', 1) > 0 ? trimmed.indexOf('"', 1) : undefined)
    : trimmed.startsWith("'")
      ? trimmed.slice(1, trimmed.indexOf("'", 1) > 0 ? trimmed.indexOf("'", 1) : undefined)
      : trimmed.split(/\s+/)[0]!;
  const base = path.basename(firstToken.replace(/\\/g, '/'));
  return base ? sanitizeUntrustedScalar(base, 80) : undefined;
}

/** Strips CR/LF and control characters from untrusted harness strings so reports stay structurally intact. */
export function sanitizeUntrustedScalar(value: string, maxLen = 160): string {
  const cleaned = value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) + '...' : cleaned;
}

export function sanitizeDisplayPath(
  rawPath: string,
  opts: { homeDir?: string; workspace?: string }
): string {
  const norm = normalizeFsPath(rawPath);
  const cmp = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  if (opts.workspace && isPathWithinRoot(norm, opts.workspace)) {
    const rel = path.relative(normalizeFsPath(opts.workspace), norm).replace(/\\/g, '/');
    return rel ? `<workspace>/${rel}` : '<workspace>';
  }
  if (opts.homeDir && isPathWithinRoot(norm, opts.homeDir)) {
    const rel = path.relative(normalizeFsPath(opts.homeDir), norm).replace(/\\/g, '/');
    return rel ? `~/${rel}` : '~';
  }
  return cmp(norm) ? norm.replace(/\\/g, '/') : norm;
}

export function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const obj = val as Record<string, unknown>;
  return (
    '{' +
    Object.keys(obj)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k]))
      .join(',') +
    '}'
  );
}

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Canonical(val: unknown): string {
  return sha256Text(canonicalJson(val));
}

export interface CheckedPathMeta {
  exists: boolean;
  blockedSensitive: boolean;
  isSymlink: boolean;
  isDirectory: boolean;
  isFile: boolean;
  canonicalPath?: string;
  withinAuthorizedRoot: boolean;
  fileBytes?: number;
  mtimeMs?: number;
  errorCode?: string;
}

/**
 * Canonicalizes authorized roots so OS path aliases (e.g. Windows 8.3 short paths or macOS `/var`) match
 * `realpath` results, WITHOUT authorizing an external target when a root directory itself is a symlink/junction.
 */
export async function resolveAuthorizedRoots(roots: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const r of roots) {
    if (!r) continue;
    const norm = normalizeFsPath(path.resolve(r));
    out.add(norm);
    try {
      const lst = await fs.promises.lstat(norm);
      if (lst.isSymbolicLink()) {
        // Never widen authorized roots by resolving a symlinked root to an arbitrary external destination.
        continue;
      }
      out.add(await resolveCanonicalPath(norm));
    } catch {
      // Missing root: still resolve its existing parent for Windows 8.3 consistency without creating a symlink escape.
      const parent = path.dirname(norm);
      if (parent && parent !== norm) {
        try {
          const plst = await fs.promises.lstat(parent);
          if (!plst.isSymbolicLink()) {
            const realParent = await resolveCanonicalPath(parent);
            out.add(normalizeFsPath(path.join(realParent, path.basename(norm))));
          }
        } catch {
          // Ignore missing parent.
        }
      }
    }
  }
  return [...out];
}

/**
 * Checks absolute credential/secret denylist BEFORE and AFTER realpath, detects symlinks/junctions,
 * and enforces authorized root boundaries without traversing external directories.
 */
export async function inspectPathSafe(
  targetPath: string,
  authorizedRoots: readonly string[]
): Promise<CheckedPathMeta> {
  const norm = normalizeFsPath(targetPath);
  if (isCredentialOrSecretPath(norm)) {
    return {
      exists: true, blockedSensitive: true, isSymlink: false,
      isDirectory: false, isFile: false, withinAuthorizedRoot: false,
    };
  }

  let lst: fs.Stats;
  try {
    lst = await fs.promises.lstat(norm);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      exists: false, blockedSensitive: false, isSymlink: false,
      isDirectory: false, isFile: false, withinAuthorizedRoot: false,
      errorCode: code === 'ENOENT' ? undefined : (code ?? 'STAT_ERROR'),
    };
  }

  const isSymlink = lst.isSymbolicLink();
  const canonicalPath = await resolveCanonicalPath(norm);
  if (isCredentialOrSecretPath(canonicalPath)) {
    return {
      exists: true, blockedSensitive: true, isSymlink,
      isDirectory: false, isFile: false, canonicalPath, withinAuthorizedRoot: false,
    };
  }

  const withinAuthorizedRoot = authorizedRoots.some((r) => isPathWithinRoot(canonicalPath, r));

  let st: fs.Stats;
  try {
    st = isSymlink ? await fs.promises.stat(norm) : lst;
  } catch (err) {
    return {
      exists: true, blockedSensitive: false, isSymlink,
      isDirectory: false, isFile: false, canonicalPath, withinAuthorizedRoot,
      errorCode: (err as NodeJS.ErrnoException).code ?? 'BROKEN_LINK',
    };
  }

  return {
    exists: true,
    blockedSensitive: false,
    isSymlink,
    isDirectory: st.isDirectory(),
    isFile: st.isFile(),
    canonicalPath,
    withinAuthorizedRoot,
    fileBytes: st.isFile() ? st.size : undefined,
    mtimeMs: st.mtimeMs,
  };
}

export interface ReadTextCheckedResult {
  ok: boolean;
  blockedSensitive?: boolean;
  externalBoundary?: boolean;
  missing?: boolean;
  errorCode?: string;
  canonicalPath?: string;
  fileBytes?: number;
  utf8Bytes?: number;
  mtimeMs?: number;
  text?: string;
  internalContentSha256?: string;
}

export async function readTextFileChecked(
  targetPath: string,
  authorizedRoots: readonly string[]
): Promise<ReadTextCheckedResult> {
  const meta = await inspectPathSafe(targetPath, authorizedRoots);
  if (meta.blockedSensitive) return { ok: false, blockedSensitive: true, canonicalPath: meta.canonicalPath };
  if (!meta.exists) return { ok: false, missing: !meta.errorCode, errorCode: meta.errorCode };
  if (meta.errorCode) return { ok: false, errorCode: meta.errorCode, canonicalPath: meta.canonicalPath };
  if (!meta.withinAuthorizedRoot) {
    return { ok: false, externalBoundary: true, canonicalPath: meta.canonicalPath, fileBytes: meta.fileBytes, mtimeMs: meta.mtimeMs };
  }
  if (!meta.isFile) return { ok: false, errorCode: 'NOT_A_FILE', canonicalPath: meta.canonicalPath };

  try {
    const buf = await fs.promises.readFile(meta.canonicalPath ?? targetPath);
    const text = buf.toString('utf8');
    return {
      ok: true,
      canonicalPath: meta.canonicalPath,
      fileBytes: meta.fileBytes ?? buf.length,
      utf8Bytes: Buffer.byteLength(text, 'utf8'),
      mtimeMs: meta.mtimeMs,
      text,
      internalContentSha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: (err as NodeJS.ErrnoException).code ?? 'READ_ERROR',
      canonicalPath: meta.canonicalPath,
    };
  }
}

/**
 * Extracts 1-hop syntactic file references (`@path` or Markdown links) from an instruction file.
 * Never reads or traverses referenced files; checks `exists` ONLY when the resolved target stays within authorized roots.
 */
export function extractInstructionReferences(
  text: string,
  sourceDir: string,
  authorizedRoots: readonly string[]
): InstructionReference[] {
  const seen = new Set<string>();
  const refs: InstructionReference[] = [];

  const addRef = (raw: string) => {
    const cleaned = raw.trim().replace(/[)>.,;:`'"]+$/, '');
    if (!cleaned || cleaned.length > 200) return;
    if (/^(?:https?:|mailto:|data:|#)/i.test(cleaned)) return;
    if (!/[./\\]/.test(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);

    const resolved = path.isAbsolute(cleaned) ? normalizeFsPath(cleaned) : normalizeFsPath(path.resolve(sourceDir, cleaned));
    let within = !isCredentialOrSecretPath(resolved) && authorizedRoots.some((r) => isPathWithinRoot(resolved, r));
    let exists: boolean | undefined;
    if (within) {
      try {
        const lst = fs.lstatSync(resolved);
        if (lst.isSymbolicLink()) {
          const real = normalizeFsPath(fs.realpathSync(resolved));
          within = !isCredentialOrSecretPath(real) && authorizedRoots.some((r) => isPathWithinRoot(real, r));
          exists = within;
        } else {
          exists = true;
        }
      } catch (err) {
        exists = (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : undefined;
      }
    }
    refs.push({
      rawTarget: sanitizeUntrustedScalar(cleaned, 120),
      withinAuthorizedRoot: within,
      ...(exists !== undefined ? { exists } : {}),
    });
  };

  for (const m of text.matchAll(/(?:^|[\s(])@([A-Za-z0-9_./\\~-]+\.[A-Za-z0-9_-]+)/gm)) {
    addRef(m[1]!);
  }
  for (const m of text.matchAll(/\[[^\]]{1,120}\]\(([^)\s]+)\)/g)) {
    addRef(m[1]!);
  }
  return refs.slice(0, 30);
}

/** Measures non-recursive or bounded companion files inside an authorized skill directory (excluding SKILL.md). */
export async function measureCompanionFilesSafe(
  skillDir: string,
  authorizedRoots: readonly string[],
  maxDepth = 4
): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  const visited = new Set<string>();

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    const meta = await inspectPathSafe(dir, authorizedRoots);
    if (!meta.exists || meta.blockedSensitive || !meta.withinAuthorizedRoot || !meta.isDirectory || !meta.canonicalPath) {
      return;
    }
    if (visited.has(meta.canonicalPath)) return;
    visited.add(meta.canonicalPath);

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (depth === 0 && e.name.toLowerCase() === 'skill.md') continue;
      const child = await inspectPathSafe(full, authorizedRoots);
      if (!child.exists || child.blockedSensitive || !child.withinAuthorizedRoot) continue;
      if (child.isDirectory) await visit(full, depth + 1);
      else if (child.isFile && child.fileBytes !== undefined) {
        count += 1;
        bytes += child.fileBytes;
      }
    }
  }

  await visit(skillDir, 0);
  return { count, bytes };
}
