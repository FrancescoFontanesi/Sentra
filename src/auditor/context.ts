import { asObj, type JsonObject, type ObservationEnvelope, type ProviderId } from '../acquisition/types.js';
import type { SentraState } from '../core/model.js';
import type { SessionSelection } from '../core/session-monitor.js';
import { computeProviderMetrics, toEpochMs } from '../observatory/metrics.js';
import { sanitizeUntrustedScalar } from './readers.js';
import type { AuditContextSnapshot, AuditOptions, FirstObservedInput, HarnessAuditReport, OverlapFinding, ProviderAuditSection, RuntimeAuditSection } from './types.js';

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Earliest reconciled direct request, not proof of an initial prompt. No discovery or additional reads. */
export function captureFirstObservedInput(
  state: SentraState,
  selection: SessionSelection,
  observations: readonly ObservationEnvelope<JsonObject>[],
  workspaceMatch: RuntimeAuditSection['workspaceMatch']
): FirstObservedInput {
  const sessionKey = `${selection.provider}:${selection.sessionId}`;
  const requests = Object.values(state.inferences).filter((request) =>
    request.provider === selection.provider && request.ownerSessionId === sessionKey &&
    !request.agentId && !request.nativeIds.parentThreadId && !state.sessions[sessionKey]?.isSubagent);
  const limitations = ['session_start_and_transcript_completeness_unverified'];
  if (selection.ambiguous) limitations.push('ambiguous_session_selection');
  if (selection.roleUnverified) limitations.push('subagent_role_unverified');
  if (workspaceMatch !== 'matched' && workspaceMatch !== 'no_workspace_filter') limitations.push(`runtime_session_workspace_${workspaceMatch}`);
  if (requests.length > 1) limitations.push('multiple_direct_inferences_observed');
  const unordered = requests.some((request) => toEpochMs(request.timestamp) === undefined);
  requests.sort((a, b) => (toEpochMs(a.timestamp) ?? 0) - (toEpochMs(b.timestamp) ?? 0));
  const first = requests[0];
  const at = first ? toEpochMs(first.timestamp) ?? null : null;
  const ownObservations = observations.filter((o) => o.provider === selection.provider &&
    o.nativeIds.sessionId === selection.sessionId && !o.nativeIds.parentThreadId && !o.nativeIds.agentId);
  const requestIdKeys = ['responseId', 'messageId', 'requestId', 'requestRef'] as const;
  const firstIds = new Set(requestIdKeys.map((key) => first?.nativeIds[key]).filter((id) => id !== undefined));
  const matchesFirst = (o: ObservationEnvelope<JsonObject>) => first !== undefined && (
    requestIdKeys.some((key) => o.nativeIds[key] !== undefined && firstIds.has(o.nativeIds[key])) ||
    (o.source.logicalKey === first.sourceKey && (
      (o.nativeIds.stepIndex !== undefined && o.nativeIds.stepIndex === first.nativeIds.stepIndex) ||
      ('lineNumber' in o.position && 'lineNumber' in first.position && o.position.lineNumber === first.position.lineNumber))));
  const firstEvidence = ownObservations.filter(matchesFirst);
  // Reconciliation can intentionally omit errors or requests without usage. Do not silently skip those.
  const earlierUnreconciled = ownObservations.some((o) => (o.category === 'usage_point' || o.eventType === 'api-request' || o.eventType === 'audit_unmeasured_request') &&
    !matchesFirst(o) && (at === null || toEpochMs(o.timestamp) === undefined || toEpochMs(o.timestamp)! <= at));
  if (earlierUnreconciled) limitations.push('earlier_or_unordered_request_not_reconciled_as_first');
  if (unordered) limitations.push('request_order_unavailable');
  const tied = requests.length > 1 && at !== null && toEpochMs(requests[1]!.timestamp) === at;
  if (tied) limitations.push('first_request_order_ambiguous');
  if (first?.hasConflictingDuplicates) limitations.push('conflicting_first_request_counters');
  if (first?.isApiError) limitations.push('first_request_api_error');
  const aggregated = firstEvidence.some((o) => {
    const iterations = asObj(o.payload.usage)?.iterations;
    return Array.isArray(iterations) && iterations.length > 1;
  }) || (Array.isArray(first?.nativeUsage.iterations) && first.nativeUsage.iterations.length > 1);
  if (aggregated) limitations.push('first_usage_aggregates_server_iterations');
  const invalid = firstEvidence.some((o) => o.payload.auditUsageInvalid === true) ||
    Object.values(first?.tokens ?? {}).some((value) => typeof value === 'number' && tokenCount(value) === null);
  if (invalid) limitations.push('invalid_first_request_counters');
  const input = tokenCount(first?.tokens.totalInputTokens);
  if (input === null) limitations.push('first_direct_input_unavailable');
  if (ownObservations.some((o) => o.eventType === 'tool_use' || o.payload.kind === 'tool_call' || o.eventType === 'tool_call')) {
    limitations.push('tool_activity_observed_in_session');
  }
  if (Object.values(state.sessions).some((session) => session.parentSessionId === sessionKey)) limitations.push('subagent_activity_observed');
  if (Object.values(state.lifecycleEvents).some((event) => event.sessionId === sessionKey && event.kind === 'compaction' &&
      (at === null || toEpochMs(event.timestamp) === undefined || toEpochMs(event.timestamp)! <= at))) {
    limitations.push('compaction_before_or_unordered_with_first_observation');
  }
  const usable = first !== undefined && !unordered && !tied && !earlierUnreconciled && !first.hasConflictingDuplicates && !first.isApiError && !aggregated && !invalid && input !== null;
  return {
    status: usable ? 'candidate' : 'unavailable', provenance: 'observed', source: 'reconciled.direct_inference',
    isVerifiedInitialContext: false,
    ...(selection.sessionId ? { sessionId: sanitizeUntrustedScalar(selection.sessionId, 120) } : {}),
    ...(usable && first.model ? { model: sanitizeUntrustedScalar(first.model, 80) } : {}),
    observedAt: usable ? at : null, directInferenceCount: requests.length,
    tokens: usable ? {
      input, uncachedInput: tokenCount(first.tokens.uncachedInputTokens), cacheRead: tokenCount(first.tokens.cacheReadTokens),
      cacheWrite: tokenCount(first.tokens.cacheWriteTokens), output: tokenCount(first.tokens.outputTokens),
      reasoning: tokenCount(first.tokens.reasoningTokens), total: tokenCount(first.tokens.totalTokens),
    } : null,
    limitations,
  };
}

/** Projects the state already read by the Auditor; does not discover, read, spawn, or refresh anything. */
export function captureAuditContext(
  state: SentraState,
  selection: SessionSelection,
  observations: readonly ObservationEnvelope<JsonObject>[],
  options: AuditOptions,
  workspaceMatch: RuntimeAuditSection['workspaceMatch']
): AuditContextSnapshot {
  const provider = selection.provider;
  const capturedAt = options.nowMs?.() ?? Date.now();
  const snapshot = computeProviderMetrics(provider, state, selection, capturedAt, {
    contextWindowTokens: options.contextCapacity?.[provider], subscriptionQuotaEnabled: false,
  });
  const context = snapshot.context;
  const currentInputTokens = tokenCount(context.currentContextTokens);
  const observedAt = context.currentContextTimestampMs ?? null;
  const limitations: string[] = [];
  const compactionAfter = (at: number | null) => context.compactions.some((c) =>
    c.timestampMs === undefined || at === null || c.timestampMs >= at);
  if (compactionAfter(observedAt)) limitations.push('compaction_after_measurement');
  if (observedAt === null) limitations.push('measurement_timestamp_unavailable');
  if (!context.isCurrentContextFromLatestInference) limitations.push('not_latest_direct_inference');
  if (selection.ambiguous) limitations.push('ambiguous_session_selection');
  if (selection.roleUnverified) limitations.push('subagent_role_unverified');
  const scopeAligned = workspaceMatch === 'matched' || workspaceMatch === 'no_workspace_filter';
  if (!scopeAligned) limitations.push(`runtime_session_workspace_${workspaceMatch}`);
  if (snapshot.coverage.level !== 'complete') limitations.push(`usage_coverage_${snapshot.coverage.level}`);
  const isCurrent = currentInputTokens !== null && observedAt !== null &&
    context.isCurrentContextFromLatestInference && !compactionAfter(observedAt) && !selection.ambiguous && !selection.roleUnverified && scopeAligned;

  let measurementModel: string | undefined;
  for (let i = context.series.length - 1; i >= 0; i--) {
    const point = context.series[i]!;
    if (point.totalInputTokens === undefined || point.isAggregatedServerSide) continue;
    measurementModel = point.model;
    break;
  }

  let native: AuditContextSnapshot['native'] = null;
  let producerVersion: string | undefined;
  let nativeModel: string | undefined;
  let nativeModelAt: number | undefined;
  let latestNativeEventAt: number | null = null;
  let nativeOrderUnknown = false;
  // Only the selected primary session. Subagent/account records cannot supply its context.
  for (const o of observations) {
    if (o.provider !== provider || o.nativeIds.sessionId !== selection.sessionId || o.nativeIds.parentThreadId || o.nativeIds.agentId) continue;
    if (o.eventType === 'session_meta' && typeof o.payload.cli_version === 'string') producerVersion = o.payload.cli_version;
    if (o.eventType === 'turn_context' && typeof o.payload.model === 'string') {
      nativeModel = o.payload.model;
      nativeModelAt = toEpochMs(o.timestamp);
    }
    if (provider !== 'codex' || o.category !== 'usage_snapshot' || o.payload.kind !== 'token_count') continue;
    const at = toEpochMs(o.timestamp) ?? null;
    if (at === null) nativeOrderUnknown = true;
    else latestNativeEventAt = Math.max(latestNativeEventAt ?? at, at);
    const usedTokens = tokenCount(asObj(o.payload.last_token_usage)?.total_tokens);
    if (usedTokens === null) continue;
    // Unknown order never displaces the latest timestamped value. Keep that value as historical.
    if (native?.observedAt !== null && native?.observedAt !== undefined && (at === null || at < native.observedAt)) continue;
    if (native && at === native.observedAt && usedTokens !== native.usedTokens) nativeOrderUnknown = true;
    const windowTokens = tokenCount(o.payload.model_context_window);
    const version = o.harnessVersion ?? producerVersion;
    // Mirrors rust-v0.164.0 token_usage.rs. This is a display percentage, not raw free-space tokens.
    const remainingPercent: number | null = version === '0.164.0' && windowTokens !== null && windowTokens > 0
      ? windowTokens <= 12000 ? 0 : Math.round(Math.max(0, Math.min(1,
          (windowTokens - 12000 - Math.max(usedTokens - 12000, 0)) / (windowTokens - 12000))) * 100)
      : null;
    native = {
      provenance: 'native', source: 'codex.token_count.last_token_usage', observedAt: at,
      ...(nativeModel && nativeModelAt !== undefined && at !== null && nativeModelAt <= at
        ? { model: sanitizeUntrustedScalar(nativeModel, 80) } : {}),
      ...(version ? { producerVersion: sanitizeUntrustedScalar(version, 60) } : {}),
      usedTokens, windowTokens: windowTokens !== null && windowTokens > 0 ? windowTokens : null,
      remainingPercent, isCurrent: isCurrent && at !== null && observedAt !== null && at >= observedAt && !compactionAfter(at),
    };
  }
  if (native && (nativeOrderUnknown || native.observedAt === null ||
      (latestNativeEventAt !== null && latestNativeEventAt > native.observedAt))) {
    native.isCurrent = false;
    limitations.push('native_context_newer_or_unordered_observation');
  }
  return {
    firstObservedInput: captureFirstObservedInput(state, selection, observations, workspaceMatch),
    provider, workspaceMatch, ...(selection.sessionId ? { sessionId: sanitizeUntrustedScalar(selection.sessionId, 120) } : {}),
    ...(measurementModel ? { model: sanitizeUntrustedScalar(measurementModel, 80) } : {}),
    capturedAt, observedAt, provenance: 'observed', source: 'observatory.direct_input', currentInputTokens,
    capacityTokens: context.contextWindowTokens ?? null,
    capacitySource: context.contextWindowTokens === undefined ? 'unavailable' : 'manual',
    occupancyPercent: currentInputTokens === null ? null : context.contextOccupancyPercent ?? null,
    availability: currentInputTokens === null ? 'unavailable' : isCurrent && limitations.length === 0 ? 'observed' : 'partial',
    isCurrent, limitations, native,
  };
}

export type ContextCategory = 'system_prompt' | 'system_tools' | 'mcp_tools' | 'skills' |
  'instructions_rules_memory' | 'plugins_customizations' | 'conversation' | 'tool_outputs' | 'free_space' | 'buffer';

export interface ContextOptimizationReport {
  schemaVersion: 'sentra.context-optimization.v1';
  auditedAt: string;
  workspace: HarnessAuditReport['workspace'];
  providers: Array<{
    provider: ProviderId;
    context: AuditContextSnapshot | null;
    runtime: ProviderAuditSection['runtime'];
    footprint: ProviderAuditSection['footprint'];
    coverage: ProviderAuditSection['coverage'];
    overlaps: OverlapFinding[];
    initialContext: { method: string; calibration: 'not_empirically_validated'; subtotalTokens: number | null; coverage: string } | null;
    breakdown: Array<{ category: ContextCategory; tokens: number | null; provenance: 'unknown' | 'estimated'; partial: boolean; basis?: string; evidence: string[] }>;
    opportunities: Array<{
      id: string;
      kind: OverlapFinding['kind'] | 'exposed_without_observed_invocation';
      componentIds: string[];
      tokenSavings: null;
      filesystemReductionBytes: number | null;
      evidence: string;
      uncertainty: string;
    }>;
    totalTokenSavings: null;
  }>;
}

/** Hypothetical deletion of all but one identical physical file; never a token estimate or an action. */
function duplicateFileReduction(section: ProviderAuditSection, finding: OverlapFinding): number | null {
  if (finding.kind !== 'exact_content_duplicate' || finding.projectionScope !== 'full_content') return null;
  const files = new Map<string, number>();
  for (const id of finding.componentIds) {
    const c = section.inventory.find((item) => item.id === id);
    if (!c?.canonicalPath || tokenCount(c.footprint.staticFileBytes) === null) return null;
    const size = c.footprint.staticFileBytes!;
    if (files.has(c.canonicalPath) && files.get(c.canonicalPath) !== size) return null;
    files.set(c.canonicalPath, size);
  }
  const sizes = [...files.values()];
  if (sizes.length < 2 || !sizes.every((n) => n === sizes[0])) return null;
  const reduction = (sizes.length - 1) * sizes[0]!;
  return Number.isSafeInteger(reduction) ? reduction : null;
}

/** Independent read-only projection; no global totals, residual attribution, or installed-to-loaded inference. */
export function buildContextOptimizationReport(report: HarnessAuditReport): ContextOptimizationReport {
  const categories: ContextCategory[] = ['system_prompt', 'system_tools', 'mcp_tools', 'skills',
    'instructions_rules_memory', 'plugins_customizations', 'conversation', 'tool_outputs', 'free_space', 'buffer'];
  const providers: ContextOptimizationReport['providers'] = [];
  for (const provider of report.scopeSummary.providers) {
    const section = report.providers[provider];
    if (!section) continue;
    const fp = section.footprint;
    const opportunities: ContextOptimizationReport['providers'][number]['opportunities'] = section.overlaps.map((finding) => ({
      id: finding.id, kind: finding.kind, componentIds: [...finding.componentIds], tokenSavings: null,
      filesystemReductionBytes: duplicateFileReduction(section, finding),
      evidence: `${finding.criterion} (${finding.projectionScope})`,
      uncertainty: 'Review scope, precedence and functional equivalence. File deletion is hypothetical; loaded tokens are not attributable. Opportunities can overlap and must not be summed.',
    }));
    for (const tool of section.runtime.exposedTools) {
      if (section.runtime.invokedTools.some((inv) => inv.name === tool.name && inv.namespace === tool.namespace)) continue;
      opportunities.push({
        id: `exposure:${tool.namespace ?? ''}:${tool.name}`, kind: 'exposed_without_observed_invocation', componentIds: [],
        tokenSavings: null, filesystemReductionBytes: null,
        evidence: `${tool.namespace ? `${tool.namespace}::` : ''}${tool.name}: exposed in audited session; no invocation observed.`,
        uncertainty: 'Not observed in this session does not mean unused. Exposure and attribution may be partial; deferred definitions are not necessarily loaded.',
      });
    }
    const systemBytes = fp.observedRuntime.codexBaseInstructionsBytes ?? fp.observedRuntime.systemBlocksLatestBytes?.total;
    providers.push({
      provider, context: section.runtime.context ?? null, runtime: section.runtime,
      footprint: section.footprint, coverage: section.coverage, overlaps: section.overlaps,
      initialContext: section.initialContext ? {
        method: section.initialContext.method, calibration: section.initialContext.calibration, subtotalTokens: section.initialContext.subtotalTokens,
        coverage: section.initialContext.coverage,
      } : null,
      breakdown: categories.map((category) => {
        const evidence = ['No session-bound native token attribution for this category; N/A is not zero.'];
        if (category === 'system_prompt' && systemBytes !== undefined) evidence.push(`${systemBytes} observed UTF-8 bytes of base instructions/system blocks; includes potentially shared surfaces, not attributed tokens.`);
        if (category === 'system_tools') evidence.push('Additional tool deltas and request shapes do not establish complete current built-in tool exposure.');
        if (category === 'mcp_tools') evidence.push(`${section.runtime.exposedTools.filter((t) => t.attribution.mcpServer !== undefined).length} attributed tool definitions observed during this session; no current token count.`);
        if (category === 'skills') evidence.push(`${fp.declaredConfiguration.skillDefinitionsUtf8Bytes} declared definition bytes; installed does not imply loaded.`);
        if (category === 'instructions_rules_memory') evidence.push('Instruction scopes may be conditional or overridden; memory is not separately attributable.');
        if (category === 'plugins_customizations') evidence.push(`${fp.declaredConfiguration.pluginProvidedComponents} plugin-provided components; parent and child surfaces can overlap.`);
        if (category === 'conversation' || category === 'tool_outputs') evidence.push('No residual attribution or reconstruction from raw conversation/tool content.');
        if (category === 'free_space' || category === 'buffer') evidence.push('Manual capacity minus observed input is not native free space or checkpoint buffer.');
        const key = category === 'plugins_customizations' ? 'other' : category;
        const estimate = section.initialContext && key in section.initialContext.categories
          ? section.initialContext.categories[key as keyof typeof section.initialContext.categories] : undefined;
        const tokens = estimate?.estimatedTokens ?? null;
        if (tokens !== null) evidence.unshift('Approximate potential initial exposure (Unicode code points / 4), not empirically calibrated; not native/current occupancy. Session-derived system/tool alternatives are not added to the static subtotal.');
        return { category, tokens, provenance: tokens === null ? 'unknown' : 'estimated', partial: estimate?.partial ?? true, ...(estimate ? {basis: estimate.basis} : {}), evidence };
      }),
      opportunities, totalTokenSavings: null,
    });
  }
  return { schemaVersion: 'sentra.context-optimization.v1', auditedAt: report.auditedAt, workspace: report.workspace, providers };
}
