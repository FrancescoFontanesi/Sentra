import {
  asNum,
  asObj,
  asStr,
  asTs,
  compactIds,
  hasInvalidTokenCounters,
  type JsonObject,
  type ObservationEnvelope,
  type SourcePosition,
  type SourceRef,
} from '../../acquisition/types.js';
import type { AntigravitySqliteStepUsage } from './sqlite-reader.js';

export interface AntigravityParseContext {
  conversationId: string;
  parentConversationId?: string;
  agentName?: string;
  workspace?: string;
  /** Mutable current user turn ID tracked across sequential `transcript.jsonl` records. */
  currentTurnId?: string;
  extractAuditDetails?: boolean;
}

/**
 * Parses a single record from Antigravity `transcript.jsonl` into canonical observations.
 * Strictly allowlists numeric/metadata fields — never retains prompt, response, or thinking text.
 * - `PLANNER_RESPONSE` -> `usage_point` (+ `runtime_evidence` tool_call names when auditing)
 * - `USER_INPUT` -> `lifecycle` (`user_input`, turn boundary)
 * - `CHECKPOINT` (only `status === 'DONE'`) -> `lifecycle` (`compaction`, never agentic usage_point; P5)
 */
export function parseAntigravityTranscriptRecord(
  raw: unknown,
  source: SourceRef,
  position: SourcePosition,
  ctx: AntigravityParseContext
): ObservationEnvelope[] {
  const obj = asObj(raw);
  if (!obj) return [];

  const type = asStr(obj.type);
  if (!type) return [];

  const stepIndex = asNum(obj.step_index);
  const status = asStr(obj.status);
  const recSource = asStr(obj.source);
  const timestamp = asTs(obj.created_at);
  const baseIds = compactIds({
    sessionId: ctx.conversationId,
    conversationId: ctx.conversationId,
    ...(ctx.parentConversationId ? { parentThreadId: ctx.parentConversationId } : {}),
    ...(ctx.agentName ? { agentId: ctx.agentName } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
  });

  if (type === 'USER_INPUT') {
    if (recSource && recSource !== 'USER_EXPLICIT') return [];
    const turnId = stepIndex !== undefined ? `step:${stepIndex}` : `line:${position.kind === 'byte_range' ? position.lineNumber : 0}`;
    ctx.currentTurnId = turnId;
    return [
      {
        provider: 'antigravity',
        category: 'lifecycle',
        eventType: 'user_input',
        nativeIds: compactIds({ ...baseIds, turnId }),
        timestamp,
        source,
        position,
        payload: {
          ...(ctx.workspace ? { workspace: ctx.workspace } : {}),
          ...(status ? { status } : {}),
        },
      },
    ];
  }

  if (type === 'CHECKPOINT') {
    // P5: only confirmed completed checkpoints emit a compaction marker; never pollute agentic context.
    if (status !== 'DONE') return [];
    return [
      {
        provider: 'antigravity',
        category: 'lifecycle',
        eventType: 'compaction',
        nativeIds: baseIds,
        timestamp,
        source,
        position,
        payload: {
          status,
          ...(stepIndex !== undefined ? { stepIndex } : {}),
        },
      },
    ];
  }

  if (type === 'PLANNER_RESPONSE') {
    const out: ObservationEnvelope[] = [];
    const inputTokens = asNum(obj.input_tokens);
    const cacheReadTokens = asNum(obj.cache_read_tokens);
    const cacheWriteTokens = asNum(obj.cache_write_tokens);
    const outputTokens = asNum(obj.output_tokens);
    const model = asStr(obj.model);

    const hasUsage = inputTokens !== undefined ||
      cacheReadTokens !== undefined ||
      cacheWriteTokens !== undefined ||
      outputTokens !== undefined;
    if (hasUsage || ctx.extractAuditDetails) {
      const usage: JsonObject = {};
      if (inputTokens !== undefined) usage.input_tokens = inputTokens;
      if (cacheReadTokens !== undefined) usage.cache_read_tokens = cacheReadTokens;
      if (cacheWriteTokens !== undefined) usage.cache_write_tokens = cacheWriteTokens;
      if (outputTokens !== undefined) usage.output_tokens = outputTokens;

      out.push({
        provider: 'antigravity',
        category: hasUsage ? 'usage_point' : 'runtime_evidence',
        eventType: hasUsage ? 'planner_response' : 'audit_unmeasured_request',
        nativeIds: compactIds({
          ...baseIds,
          ...(ctx.currentTurnId ? { turnId: ctx.currentTurnId } : {}),
        }),
        timestamp,
        source,
        position,
        payload: {
          usage,
          ...(ctx.extractAuditDetails && hasInvalidTokenCounters(obj, ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens']) ? { auditUsageInvalid: true } : {}),
          ...(model ? { model } : {}),
          ...(status ? { status } : {}),
          ...(ctx.workspace ? { workspace: ctx.workspace } : {}),
        },
      });
    }

    if (ctx.extractAuditDetails && Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        const tco = asObj(tc);
        const name = asStr(tco?.name) ?? asStr(tco?.tool_name);
        if (!name) continue;
        const callId = asStr(tco?.id) ?? asStr(tco?.call_id);
        out.push({
          provider: 'antigravity',
          category: 'runtime_evidence',
          eventType: 'tool_call',
          nativeIds: compactIds({ ...baseIds, ...(callId ? { callId } : {}) }),
          timestamp,
          source,
          position,
          payload: { name },
        });
      }
    }

    return out;
  }

  return [];
}

/**
 * Converts a SQLite `steps.metadata` `ModelUsage` record into a complementary `usage_point`
 * observation that enriches (never duplicates) the corresponding `transcript.jsonl` step via P1.
 */
export function parseAntigravitySqliteStepEnrichment(
  step: AntigravitySqliteStepUsage,
  source: SourceRef,
  ctx: AntigravityParseContext
): ObservationEnvelope | undefined {
  const u = step.usage;
  const usage: JsonObject = {};
  if (u.inputTokens !== undefined) usage.input_tokens = u.inputTokens;
  if (u.cacheReadTokens !== undefined) usage.cache_read_tokens = u.cacheReadTokens;
  if (u.cacheWriteTokens !== undefined) usage.cache_write_tokens = u.cacheWriteTokens;
  if (u.outputTokens !== undefined) usage.output_tokens = u.outputTokens;
  if (u.reasoningTokens !== undefined) usage.reasoning_tokens = u.reasoningTokens;

  if (Object.keys(usage).length === 0 && !u.responseId) return undefined;

  return {
    provider: 'antigravity',
    category: 'usage_point',
    eventType: 'sqlite_step_usage',
    nativeIds: compactIds({
      sessionId: ctx.conversationId,
      conversationId: ctx.conversationId,
      ...(ctx.parentConversationId ? { parentThreadId: ctx.parentConversationId } : {}),
      ...(ctx.agentName ? { agentId: ctx.agentName } : {}),
      stepIndex: step.stepIndex,
      ...(u.responseId ? { responseId: u.responseId } : {}),
    }),
    timestamp: step.createdAtMs,
    source,
    position: { kind: 'sqlite_row', table: 'steps', rowIndex: step.stepIndex },
    payload: {
      usage,
      ...(ctx.workspace ? { workspace: ctx.workspace } : {}),
      sqliteStatus: step.status,
    },
  };
}
