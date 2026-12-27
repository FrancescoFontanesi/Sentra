import { fileURLToPath } from 'node:url';

export interface AntigravityModelUsage {
  modelEnum?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  responseId?: string;
  reasoningTokens?: number;
  candidateOutputTokens?: number;
}

export interface AntigravityStepMeta {
  createdAtMs?: number;
  usage?: AntigravityModelUsage;
}

interface ProtoField {
  field: number;
  wire: number;
  varint?: number;
  bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, pos: number): [bigint, number] | undefined {
  let val = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++]!;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, pos];
    shift += 7n;
    if (shift > 70n) return undefined;
  }
  return undefined;
}

function decodeFlat(buf: Uint8Array): ProtoField[] | undefined {
  const out: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    if (!tagRes) return undefined;
    const [tag, afterTag] = tagRes;
    pos = afterTag;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field <= 0 || field > 100_000) return undefined;
    if (wire === 0) {
      const valRes = readVarint(buf, pos);
      if (!valRes) return undefined;
      const [v, nextPos] = valRes;
      pos = nextPos;
      out.push({
        field,
        wire,
        varint: v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : undefined,
      });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return undefined;
      pos += 8;
    } else if (wire === 2) {
      const lenRes = readVarint(buf, pos);
      if (!lenRes) return undefined;
      const [lenBig, nextPos] = lenRes;
      const len = Number(lenBig);
      if (!Number.isSafeInteger(len) || len < 0 || nextPos + len > buf.length) return undefined;
      out.push({ field, wire, bytes: buf.subarray(nextPos, nextPos + len) });
      pos = nextPos + len;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return undefined;
      pos += 4;
    } else {
      return undefined;
    }
  }
  return out;
}

function decodeAsciiToken(bytes: Uint8Array | undefined, maxLen = 128): string | undefined {
  if (!bytes || bytes.length === 0 || bytes.length > maxLen) return undefined;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b < 0x20 || b > 0x7e) return undefined;
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

function decodeTimestampMs(bytes: Uint8Array | undefined): number | undefined {
  if (!bytes || bytes.length === 0) return undefined;
  const fields = decodeFlat(bytes);
  if (!fields) return undefined;
  let seconds: number | undefined;
  let nanos = 0;
  for (const f of fields) {
    if (f.field === 1 && f.wire === 0 && f.varint !== undefined) seconds = f.varint;
    if (f.field === 2 && f.wire === 0 && f.varint !== undefined) nanos = f.varint;
  }
  if (seconds === undefined || seconds <= 0) return undefined;
  return seconds * 1000 + Math.floor(nanos / 1_000_000);
}

/** Decodes the `ModelUsage` protobuf message (steps.metadata.f9 / gen_metadata.f1.f4). */
export function decodeAntigravityModelUsage(buf: Uint8Array): AntigravityModelUsage | undefined {
  const fields = decodeFlat(buf);
  if (!fields) return undefined;
  const out: AntigravityModelUsage = {};
  for (const f of fields) {
    if (f.wire === 0 && f.varint !== undefined) {
      if (f.field === 1) out.modelEnum = f.varint;
      else if (f.field === 2) out.inputTokens = f.varint;
      else if (f.field === 3) out.outputTokens = f.varint;
      else if (f.field === 4) out.cacheWriteTokens = f.varint;
      else if (f.field === 5) out.cacheReadTokens = f.varint;
      else if (f.field === 9) out.reasoningTokens = f.varint;
      else if (f.field === 10) out.candidateOutputTokens = f.varint;
    } else if (f.wire === 2 && f.field === 7 && !out.responseId) {
      const id = decodeAsciiToken(f.bytes, 96);
      if (id && /^[A-Za-z0-9_\-.:]+$/.test(id)) out.responseId = id;
    }
  }
  if (
    out.inputTokens === undefined &&
    out.outputTokens === undefined &&
    out.cacheReadTokens === undefined &&
    out.cacheWriteTokens === undefined &&
    out.responseId === undefined
  ) {
    return undefined;
  }
  return out;
}

/** Decodes only timestamp (`f1`) and `ModelUsage` (`f9`) from `steps.metadata`. */
export function decodeAntigravityStepMetadata(buf: Uint8Array): AntigravityStepMeta | undefined {
  const fields = decodeFlat(buf);
  if (!fields) return undefined;
  let createdAtMs: number | undefined;
  let usage: AntigravityModelUsage | undefined;
  for (const f of fields) {
    if (f.field === 1 && f.wire === 2 && createdAtMs === undefined) {
      createdAtMs = decodeTimestampMs(f.bytes);
    } else if (f.field === 9 && f.wire === 2 && f.bytes && !usage) {
      usage = decodeAntigravityModelUsage(f.bytes);
    }
  }
  if (createdAtMs === undefined && !usage) return undefined;
  return {
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(usage ? { usage } : {}),
  };
}

/** Converts a `file:///...` workspace URI to a local filesystem path when valid. */
export function workspaceUriToPath(rawUri: string | undefined): string | undefined {
  if (!rawUri) return undefined;
  const trimmed = rawUri.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

/** Decodes the workspace path from `trajectory_metadata_blob.data` (`f7` or `f1.f1`). */
export function decodeAntigravityTrajectoryWorkspace(buf: Uint8Array): string | undefined {
  const fields = decodeFlat(buf);
  if (!fields) return undefined;
  for (const f of fields) {
    if (f.field === 7 && f.wire === 2) {
      const uri = decodeAsciiToken(f.bytes, 512);
      const p = workspaceUriToPath(uri);
      if (p) return p;
    }
  }
  for (const f of fields) {
    if (f.field === 1 && f.wire === 2 && f.bytes) {
      const nested = decodeFlat(f.bytes);
      const uriField = nested?.find((x) => x.field === 1 && x.wire === 2);
      const uri = decodeAsciiToken(uriField?.bytes, 512);
      const p = workspaceUriToPath(uri);
      if (p) return p;
    }
  }
  return undefined;
}

export interface AntigravityContextBreakdown {
  total: number;
  categories: Array<{ label: string; tokens: number; entries: Array<{ name: string; tokens: number }> }>;
}

/**
 * Per-category context accounting recorded in gen_metadata.f1.f9.f10. Only short labels and counts are
 * decoded: the same blob holds the full prompt. Undefined unless the categories add up to the total.
 */
export function decodeAntigravityContextBreakdown(buf: Uint8Array): AntigravityContextBreakdown | undefined {
  const all = (bytes: Uint8Array | undefined, field: number) =>
    (bytes && decodeFlat(bytes) || []).filter((f) => f.field === field);
  const sub = (bytes: Uint8Array | undefined, field: number) => all(bytes, field)[0]?.bytes;
  const num = (bytes: Uint8Array, field: number) => all(bytes, field)[0]?.varint ?? 0;
  const label = (bytes: Uint8Array) => decodeAsciiToken(sub(bytes, 1), 80);

  const node = sub(sub(sub(buf, 1), 9), 10);
  if (!node) return undefined;
  const total = num(node, 1);
  const categories: AntigravityContextBreakdown['categories'] = [];
  for (const { bytes } of all(sub(node, 3), 1)) {
    const name = bytes && label(bytes);
    if (!bytes || !name) return undefined;
    const entries = all(bytes, 5).flatMap((f) => {
      const entry = f.bytes && label(f.bytes);
      return f.bytes && entry ? [{ name: entry, tokens: num(f.bytes, 3) }] : [];
    });
    categories.push({ label: name, tokens: num(bytes, 4), entries });
  }
  if (!total || categories.reduce((sum, c) => sum + c.tokens, 0) !== total) return undefined;
  return { total, categories };
}
