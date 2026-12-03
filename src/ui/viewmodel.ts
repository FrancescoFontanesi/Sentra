// Pure, deterministic UI viewmodel projections and chart decimation (zero `vscode` imports).

import type { HarnessAuditReport, ProviderAuditSection } from '../auditor/types.js';
import type { MonitoringSnapshot, PreventiveAlert, ProviderMonitoringSnapshot } from '../monitoring/rules.js';
import {
  computeContextBudgetMetrics,
  type CompactionMarker,
  type ContextPoint,
  type ObservatorySnapshot,
  type ProviderObservatorySnapshot,
} from '../observatory/metrics.js';
import type {
  AgenticActivityVM,
  AlertItemVM,
  AuditProviderSummaryVM,
  AuditSummaryVM,
  AuditUiState,
  BurnRateVM,
  ChartPointVM,
  ContextMetricVM,
  ContextualRuleVM,
  CoverageVM,
  DashboardViewId,
  DashboardViewModel,
  DownsampledSeriesVM,
  IdentityVM,
  ProviderAlertSummary,
  QuotaWindowVM,
  SidebarViewModel,
  SubscriptionVM,
  TurnPhase,
  UiProviderId,
} from './protocol.js';

export const DEFAULT_CHART_TARGET_POINTS = 400;
export const SIDEBAR_RECENT_INFERENCES = 100;

const PROVIDER_ORDER: readonly UiProviderId[] = ['codex', 'claude', 'antigravity'];

const PROVIDER_META: Record<UiProviderId, { label: string; short: string }> = {
  codex: { label: 'Codex', short: 'CDX' },
  claude: { label: 'Claude Code', short: 'CLD' },
  antigravity: { label: 'Antigravity', short: 'AGY' },
};

function nextProviderInCycle(
  selected: UiProviderId,
  detected: readonly UiProviderId[]
): UiProviderId | null {
  if (detected.length < 2) return null;
  const idx = detected.indexOf(selected);
  return idx >= 0 ? detected[(idx + 1) % detected.length]! : detected[0]!;
}

function isObservatoryInitializing(obs: ObservatorySnapshot): boolean {
  return (
    obs.detectedProviders.length === 0 &&
    PROVIDER_ORDER.some((p) => obs.providers[p].identity.status === 'initializing')
  );
}

const RULE_LABELS: Record<string, string> = {
  context_pressure: 'Context window nearly full',
  context_growth: 'Context growing quickly',
  repeated_context_processing: 'Large context processed repeatedly',
  agentic_intensity: 'High inference count',
  consumption_acceleration: 'Processing rate accelerating',
  quota_pressure: 'Quota running low',
};

const TURN_PHASE_LABELS: Record<TurnPhase, string> = {
  current: 'current turn',
  completed: 'last completed turn',
  aborted: 'last aborted turn',
  latest_observed: 'latest observed turn',
};

const STATUS_DISPLAY: Record<IdentityVM['status'], { code: string; glyph: string; label: string }> = {
  initializing: { code: 'INIT', glyph: '□', label: 'Initializing' },
  active: { code: 'ACT', glyph: '■', label: 'Active' },
  runtime_idle: { code: 'RT-IDL', glyph: '○', label: 'Runtime Idle' },
  recent: { code: 'REC', glyph: '□', label: 'Recent Transcript' },
  idle: { code: 'IDLE', glyph: '○', label: 'Idle' },
  no_session: { code: 'NO-SES', glyph: '○', label: 'No Session' },
  unavailable: { code: 'UNAVAIL', glyph: '—', label: 'Provider Unavailable' },
  error: { code: 'ERR', glyph: '×', label: 'Acquisition Error' },
};

const FRESHNESS_LABELS: Record<SubscriptionVM['freshness'], string> = {
  observed: 'OBSERVED',
  cached: 'CACHED',
  stale: 'STALE',
  expired_reset: 'QUOTA UNAVAILABLE',
  unavailable: 'UNAVAILABLE',
};

// WeakMap caches keyed by `context.series` object reference so idle ticks (which reuse `prev.context`)
// avoid redundant O(N) decimation passes and tail-slice allocations.
const downsampleCache = new WeakMap<readonly ContextPoint[], Map<string, DownsampledSeriesVM>>();
const sidebarTailCache = new WeakMap<readonly ContextPoint[], DownsampledSeriesVM>();

function fmtNum(n: number, unit?: string): string {
  if (unit === 'percent') return `${n.toFixed(1)}%`;
  if (unit === 'ratio') return `${n.toFixed(2)}x`;
  if (unit === 'inferences') return `${Math.round(n).toLocaleString('en-US')} inferences`;
  if (unit === 'tokens') return `${Math.round(n).toLocaleString('en-US')} tok`;
  return n.toLocaleString('en-US');
}

function projectContextualRule(alert: PreventiveAlert | undefined): ContextualRuleVM | null {
  if (!alert) return null;
  return {
    state: alert.state,
    ...(alert.severity !== undefined ? { severity: alert.severity } : {}),
    ...(alert.observedValue !== undefined ? { observedDisplay: fmtNum(alert.observedValue, alert.unit) } : {}),
    summary: alert.summary,
    ...(alert.coverage.reason !== undefined ? { reason: alert.coverage.reason } : {}),
  };
}

function summarizeProviderAlerts(provider: UiProviderId, mon: ProviderMonitoringSnapshot): ProviderAlertSummary {
  let activeCritical = 0;
  let activeWarning = 0;
  let notEvaluable = 0;
  for (const a of mon.alerts) {
    if (a.state === 'active') {
      if (a.severity === 'critical') activeCritical += 1;
      else if (a.severity === 'warning') activeWarning += 1;
    } else if (a.state === 'not_evaluable') {
      notEvaluable += 1;
    }
  }
  return { provider, activeCritical, activeWarning, notEvaluable };
}

function projectAlert(alert: PreventiveAlert): AlertItemVM {
  const rawPhase = alert.evidence.turnPhase;
  const turnPhase: TurnPhase | undefined =
    alert.ruleId === 'agentic_intensity' &&
    (rawPhase === 'current' || rawPhase === 'completed' || rawPhase === 'aborted' || rawPhase === 'latest_observed')
      ? rawPhase
      : undefined;

  const baseLabel = RULE_LABELS[alert.ruleId] ?? alert.ruleId;
  const label =
    alert.ruleId === 'quota_pressure' && alert.quotaWindowId
      ? `${baseLabel} (${alert.quotaWindowId})`
      : baseLabel;

  return {
    id: alert.id,
    ruleId: alert.ruleId,
    label,
    scope: alert.scope,
    state: alert.state,
    ...(alert.severity !== undefined ? { severity: alert.severity } : {}),
    observedDisplay: alert.observedValue !== undefined ? fmtNum(alert.observedValue, alert.unit) : '—',
    thresholdDisplay: alert.threshold !== undefined ? fmtNum(alert.threshold, alert.unit) : '—',
    ...(turnPhase !== undefined ? { turnPhase, turnPhaseLabel: TURN_PHASE_LABELS[turnPhase] } : {}),
    summary: alert.summary,
    coverageStatus: alert.coverage.status,
    ...(alert.coverage.reason !== undefined ? { coverageReason: alert.coverage.reason } : {}),
    ...(alert.activatedAtMs !== undefined ? { activatedAtMs: alert.activatedAtMs } : {}),
    ...(alert.resolvedAtMs !== undefined ? { resolvedAtMs: alert.resolvedAtMs } : {}),
    updatedAtMs: alert.updatedAtMs,
    evidence: Object.entries(alert.evidence).map(([key, val]) => ({
      key,
      value: typeof val === 'number' ? val.toLocaleString('en-US') : String(val),
    })),
  };
}

function sortAlerts(alerts: readonly AlertItemVM[]): AlertItemVM[] {
  const rank = (a: AlertItemVM): number => {
    if (a.state === 'active' && a.severity === 'critical') return 0;
    if (a.state === 'active' && a.severity === 'warning') return 1;
    if (a.state === 'resolved') return 2;
    return 3;
  };
  return [...alerts].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

function normalizeWsPath(p: string | undefined): string | undefined {
  if (!p) return undefined;
  return p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
}

function projectIdentity(snap: ProviderObservatorySnapshot, activeWorkspace?: string): IdentityVM {
  const id = snap.identity;
  const meta = PROVIDER_META[id.provider];
  const st = STATUS_DISPLAY[id.status];
  const normActive = normalizeWsPath(activeWorkspace);
  const normSess = normalizeWsPath(id.workspace);
  const workspaceMatch: IdentityVM['workspaceMatch'] = !normActive
    ? 'no_workspace'
    : !normSess
      ? 'unknown'
      : normActive === normSess || normSess.startsWith(`${normActive}/`) || normActive.startsWith(`${normSess}/`)
        ? 'matched'
        : 'mismatched';
  const isHistoricalSession =
    id.status === 'idle' ||
    id.selectionReason === 'most_recent' ||
    id.selectionReason === 'mtime_fallback';

  return {
    provider: id.provider,
    providerLabel: meta.label,
    providerShort: meta.short,
    status: id.status,
    statusCode: st.code,
    statusGlyph: st.glyph,
    statusLabel: st.label,
    activityEvidence: id.activityEvidence,
    runtimePresent: id.runtimePresent,
    ...(id.runtimePid !== undefined ? { runtimePid: id.runtimePid } : {}),
    ...(id.runtimeStatus !== undefined ? { runtimeStatus: id.runtimeStatus } : {}),
    ...(id.sessionId !== undefined ? { sessionId: id.sessionId } : {}),
    ...(id.nativeSessionId !== undefined ? { nativeSessionId: id.nativeSessionId } : {}),
    ...(id.workspace !== undefined ? { workspace: id.workspace } : {}),
    ...(id.currentModel !== undefined ? { currentModel: id.currentModel } : {}),
    modelsObserved: [...id.modelsObserved],
    ...(id.startedAtMs !== undefined ? { startedAtMs: id.startedAtMs } : {}),
    ...(id.lastActivityAtMs !== undefined ? { lastActivityAtMs: id.lastActivityAtMs } : {}),
    selectionReason: id.selectionReason,
    workspaceMatch,
    isHistoricalSession,
    ambiguous: id.ambiguous,
    candidateCount: id.candidateCount,
    ...(id.lastError !== undefined ? { lastError: id.lastError } : {}),
  };
}

function projectCoverage(snap: ProviderObservatorySnapshot): CoverageVM {
  const c = snap.coverage;
  const levelLabel =
    c.level === 'complete'
      ? 'COMPLETE'
      : c.level === 'partial'
        ? 'PARTIAL'
        : c.level === 'snapshot_only'
          ? 'SNAPSHOT ONLY'
          : 'UNAVAILABLE';
  return {
    level: c.level,
    levelLabel,
    sourceKind: c.sourceKind,
    inferencesTotal: c.inferencesTotal,
    inferencesWithPartialTokens: c.inferencesWithPartialTokens,
    inferencesWithConflicts: c.inferencesWithConflicts,
    inferencesWithApiError: c.inferencesWithApiError,
    inferencesMissingTimestamp: c.inferencesMissingTimestamp,
    hasSnapshotDiscrepancy: c.hasSnapshotDiscrepancy,
    notes: [...c.notes],
  };
}

function projectContext(
  snap: ProviderObservatorySnapshot,
  alerts: readonly PreventiveAlert[],
  budgetTokens?: number | null
): ContextMetricVM {
  const ctx = snap.context;
  const pressureAlert = projectContextualRule(alerts.find((a) => a.ruleId === 'context_pressure'));
  const windowUnavailableReason =
    ctx.contextWindowTokens === undefined ? 'WINDOW N/A · NOT CONFIGURED' : undefined;

  const budget = computeContextBudgetMetrics(ctx, budgetTokens);

  return {
    currentTokens: ctx.currentContextTokens ?? null,
    windowTokens: ctx.contextWindowTokens ?? null,
    occupancyPercent: ctx.contextOccupancyPercent !== undefined ? Number(ctx.contextOccupancyPercent.toFixed(1)) : null,
    budgetTokens: budget.budgetTokens,
    budgetPercent: budget.budgetOccupancyPercent,
    overBudget: budget.overBudget,
    budget,
    isFromLatestInference: ctx.isCurrentContextFromLatestInference,
    ...(ctx.currentContextTimestampMs !== undefined ? { timestampMs: ctx.currentContextTimestampMs } : {}),
    ...(windowUnavailableReason !== undefined ? { windowUnavailableReason } : {}),
    ...(pressureAlert !== null ? { pressureAlert } : {}),
  };
}

function projectBurnRate(snap: ProviderObservatorySnapshot): BurnRateVM {
  const br = snap.burnRate;
  const prev = br.previousWindow;
  const ratio =
    br.inputTokensPerMin !== undefined &&
    prev?.inputTokensPerMin !== undefined &&
    prev.inputTokensPerMin > 0
      ? Number((br.inputTokensPerMin / prev.inputTokensPerMin).toFixed(2))
      : null;

  return {
    windowMinutes: br.windowMinutes,
    scopeLabel: 'SESSION TOTAL',
    coverage: br.windowCoverage,
    inputPerMin: br.inputTokensPerMin ?? null,
    outputPerMin: br.outputTokensPerMin ?? null,
    cacheReadPerMin: br.cacheReadTokensPerMin ?? null,
    cacheWritePerMin: br.cacheWriteTokensPerMin ?? null,
    inferencesPerMin: br.inferencesPerMin ?? null,
    inferencesInWindow: br.inferencesInWindow,
    missingTimestampCount: br.missingTimestampCount,
    previous: {
      coverage: prev?.windowCoverage ?? 'unavailable',
      inputPerMin: prev?.inputTokensPerMin ?? null,
      outputPerMin: prev?.outputTokensPerMin ?? null,
      inferencesPerMin: prev?.inferencesPerMin ?? null,
      inferencesInWindow: prev?.inferencesInWindow ?? 0,
    },
    ratio,
  };
}

function quotaAlertFor(alerts: readonly PreventiveAlert[], category: string, windowId: string): PreventiveAlert | undefined {
  return alerts.find(
    (a) => a.ruleId === 'quota_pressure' && a.quotaCategory === category && a.quotaWindowId === windowId
  );
}

function projectSubscription(snap: ProviderObservatorySnapshot, alerts: readonly PreventiveAlert[]): SubscriptionVM {
  const sub = snap.subscription;
  const windows: QuotaWindowVM[] = [];
  let lastObservedAtMs: number | undefined;
  let ageMs: number | undefined;
  let isCached = false;
  let spendNote: string | undefined;
  let rateLimitNote: string | undefined;

  if (snap.provider === 'codex' || snap.provider === 'antigravity') {
    for (const cat of sub.categories ?? []) {
      const catAlertKey = snap.provider === 'antigravity' ? (cat.limitName ?? cat.categoryKey) : cat.categoryKey;
      for (const w of cat.windows) {
        if (w.lastObservedAtMs !== undefined && (lastObservedAtMs === undefined || w.lastObservedAtMs > lastObservedAtMs)) {
          lastObservedAtMs = w.lastObservedAtMs;
          ageMs = w.ageMs;
        }
        const winLabel =
          w.windowMinutes === 300 || w.windowId === '5h'
            ? '5H'
            : w.windowMinutes === 10080 || w.windowId === 'weekly'
              ? 'WEEKLY'
              : w.windowId.toUpperCase();
        const label =
          snap.provider === 'antigravity'
            ? `${cat.limitName ?? cat.categoryKey} · ${winLabel}`
            : cat.limitName && (sub.categories?.length ?? 0) > 1
              ? `${cat.limitName} · ${winLabel}`
              : w.windowMinutes === 300
                ? '5 hours'
                : w.windowMinutes === 10080
                  ? '7 days'
                  : w.windowId.toUpperCase();
        const qAlert = quotaAlertFor(alerts, catAlertKey, w.windowId);
        const alertSeverity = qAlert?.state === 'active' ? qAlert.severity : undefined;
        windows.push({
          id: `${cat.categoryKey}:${w.windowId}`,
          label,
          category: cat.categoryKey,
          usedPercent: w.usedPercent ?? null,
          remainingPercent: w.remainingPercent ?? null,
          ...(w.resetsAtMs !== undefined ? { resetsAtMs: w.resetsAtMs } : {}),
          resetPassed: w.resetPassedWithoutNewObservation,
          isStale: w.ageMs !== undefined && w.ageMs > 15 * 60 * 1000,
          isCached: false,
          ...(w.ageMs !== undefined ? { ageMs: w.ageMs } : {}),
          ...(qAlert !== undefined ? { alertState: qAlert.state, alertSummary: qAlert.summary } : {}),
          ...(alertSeverity !== undefined ? { alertSeverity } : {}),
        });
      }
    }
  } else {
    const cached = sub.cached;
    if (cached) {
      isCached = true;
      lastObservedAtMs = cached.fetchedAtMs;
      ageMs = cached.ageMs;
      for (const w of cached.windows) {
        const label = w.windowId
          .replace('five_hour', '5H')
          .replace('seven_day_sonnet', '7D SONNET')
          .replace('seven_day_opus', '7D OPUS')
          .replace('seven_day', '7D')
          .toUpperCase();
        const qAlert = quotaAlertFor(alerts, 'claude:cached_utilization', w.windowId);
        const alertSeverity = qAlert?.state === 'active' ? qAlert.severity : undefined;
        windows.push({
          id: w.windowId,
          label,
          category: 'claude:cached_utilization',
          usedPercent: w.usedPercent ?? null,
          remainingPercent: w.remainingPercent ?? null,
          ...(w.resetsAtMs !== undefined ? { resetsAtMs: w.resetsAtMs } : {}),
          resetPassed: w.resetPassedWithoutNewObservation,
          isStale: cached.isStale,
          isCached: true,
          ...(cached.ageMs !== undefined ? { ageMs: cached.ageMs } : {}),
          ...(w.severity !== undefined ? { severity: w.severity } : {}),
          ...(qAlert !== undefined ? { alertState: qAlert.state, alertSummary: qAlert.summary } : {}),
          ...(alertSeverity !== undefined ? { alertSeverity } : {}),
        });
      }
      if (cached.spend?.percent !== undefined) {
        spendNote = `SPEND ${cached.spend.percent.toFixed(1)}%${cached.spend.severity ? ` (${cached.spend.severity})` : ''}`;
      }
      if (cached.extraUsage?.isEnabled) {
        const extra = `EXTRA USAGE ENABLED${cached.extraUsage.spendLimitReached ? ' · LIMIT REACHED' : ''}`;
        spendNote = spendNote ? `${spendNote} · ${extra}` : extra;
      }
    }
    if (sub.rateLimitStatus) {
      const rls = sub.rateLimitStatus;
      rateLimitNote = [
        rls.status ? `RATE LIMIT: ${rls.status}` : undefined,
        rls.rateLimitType,
        rls.isUsingOverage ? 'OVERAGE ACTIVE' : undefined,
        rls.resetPassedWithoutNewObservation ? 'RESET PASSED' : undefined,
      ]
        .filter(Boolean)
        .join(' · ');
    }
  }

  return {
    freshness: sub.freshness,
    freshnessLabel: FRESHNESS_LABELS[sub.freshness],
    ...(sub.disabled ? { disabled: true } : {}),
    ...(lastObservedAtMs !== undefined ? { lastObservedAtMs } : {}),
    ...(ageMs !== undefined ? { ageMs } : {}),
    isCached,
    windows,
    ...(spendNote ? { spendNote } : {}),
    ...(rateLimitNote ? { rateLimitNote } : {}),
  };
}

/**
 * Deterministic min/max + event-preserving decimation for chart rendering only (never alters canonical metrics).
 * Preserves: temporal extremes, local min/max peaks per bucket, compaction boundaries, model changes, and discontinuities.
 * If mandatory events exceed `targetPoints`, all mandatory events are preserved and `exceededTargetForEvents` is set true.
 */
export function downsampleContextSeries(
  series: readonly ContextPoint[],
  compactions: readonly CompactionMarker[],
  targetPoints: number = DEFAULT_CHART_TARGET_POINTS
): DownsampledSeriesVM {
  const cacheKey = `${targetPoints}:${compactions.length}:${compactions[compactions.length - 1]?.eventId ?? ''}`;
  let byKey = downsampleCache.get(series);
  const cached = byKey?.get(cacheKey);
  if (cached) return cached;

  const n = series.length;
  const mappedCompactions = compactions.map((c) => ({
    afterInferenceIndex: c.afterInferenceIndex,
    ...(c.timestampMs !== undefined ? { timestampMs: c.timestampMs } : {}),
    ...(c.preTokens !== undefined ? { preTokens: c.preTokens } : {}),
    ...(c.postTokens !== undefined ? { postTokens: c.postTokens } : {}),
    ...(c.trigger !== undefined ? { trigger: c.trigger } : {}),
  }));

  const isDiscontinuityAt = (i: number): boolean => {
    const p = series[i]!;
    return p.totalInputTokens === undefined || p.isAggregatedServerSide === true;
  };
  const isModelChangeAt = (i: number): boolean => {
    if (i <= 0) return false;
    const cur = series[i]!.model;
    const prev = series[i - 1]!.model;
    return cur !== undefined && prev !== undefined && cur !== prev;
  };

  const toChartPoint = (i: number): ChartPointVM => {
    const p = series[i]!;
    const discont = isDiscontinuityAt(i);
    return {
      index: i,
      ...(p.timestampMs !== undefined ? { timestampMs: p.timestampMs } : {}),
      totalInputTokens: discont ? null : (p.totalInputTokens ?? null),
      cacheReadTokens: discont ? null : (p.cacheReadTokens ?? null),
      cumulativeTotalTokens: p.cumulativeTotalTokens ?? null,
      ...(p.model !== undefined ? { model: p.model } : {}),
      isDiscontinuity: discont,
      isAggregatedServerSide: p.isAggregatedServerSide === true,
      isModelChange: isModelChangeAt(i),
    };
  };

  let indices: number[];
  let wasDownsampled = false;
  let exceededTargetForEvents = false;

  if (n <= targetPoints || targetPoints < 4) {
    indices = Array.from({ length: n }, (_, i) => i);
  } else {
    wasDownsampled = true;
    const selected = new Set<number>();
    // 1. Temporal extremes.
    selected.add(0);
    selected.add(n - 1);

    // 2. Compaction boundaries.
    for (const c of compactions) {
      if (c.afterInferenceIndex >= 0 && c.afterInferenceIndex < n) selected.add(c.afterInferenceIndex);
      if (c.afterInferenceIndex + 1 >= 0 && c.afterInferenceIndex + 1 < n) selected.add(c.afterInferenceIndex + 1);
    }

    // 3. Model changes and discontinuities (preserve exact break edges).
    for (let i = 0; i < n; i += 1) {
      if (isModelChangeAt(i)) {
        selected.add(i - 1);
        selected.add(i);
      }
      if (isDiscontinuityAt(i)) {
        selected.add(i);
        if (i > 0) selected.add(i - 1);
        if (i + 1 < n) selected.add(i + 1);
      }
    }

    if (selected.size > targetPoints) {
      exceededTargetForEvents = true;
    }

    // 4. Bucketed min/max extrema across the full span (even if events exceeded target, still keep peaks if budget remains).
    const remainingBudget = Math.max(20, targetPoints - Math.min(selected.size, Math.floor(targetPoints * 0.5)));
    const buckets = Math.max(1, Math.floor(remainingBudget / 2));
    for (let b = 0; b < buckets; b += 1) {
      const start = Math.floor((b * n) / buckets);
      const end = Math.min(n, Math.floor(((b + 1) * n) / buckets));
      let minIdx = -1;
      let maxIdx = -1;
      let minVal = Infinity;
      let maxVal = -Infinity;
      let firstCumIdx = -1;
      for (let i = start; i < end; i += 1) {
        const p = series[i]!;
        if (firstCumIdx === -1 && p.cumulativeTotalTokens !== undefined) firstCumIdx = i;
        if (isDiscontinuityAt(i)) continue;
        const v = p.totalInputTokens!;
        if (v < minVal) {
          minVal = v;
          minIdx = i;
        }
        if (v > maxVal) {
          maxVal = v;
          maxIdx = i;
        }
      }
      if (minIdx !== -1) selected.add(minIdx);
      if (maxIdx !== -1) selected.add(maxIdx);
      if (minIdx === -1 && maxIdx === -1 && firstCumIdx !== -1) selected.add(firstCumIdx);
    }

    indices = [...selected].sort((a, b) => a - b);
    if (indices.length > targetPoints && !exceededTargetForEvents) {
      // Only set flag if mandatory events pushed count above target.
      exceededTargetForEvents = true;
    }
  }

  const points = indices.map(toChartPoint);
  let hasValidContextPoints = false;
  let hasValidCumulativePoints = false;
  let hasCacheReadPoints = false;
  for (const pt of points) {
    if (pt.totalInputTokens !== null) hasValidContextPoints = true;
    if (pt.cumulativeTotalTokens !== null) hasValidCumulativePoints = true;
    if (pt.cacheReadTokens !== null) hasCacheReadPoints = true;
  }

  const result: DownsampledSeriesVM = {
    rawPointCount: n,
    renderedPointCount: points.length,
    wasDownsampled,
    exceededTargetForEvents,
    points,
    compactions: mappedCompactions,
    hasValidContextPoints,
    hasValidCumulativePoints,
    hasCacheReadPoints,
  };

  if (!byKey) {
    byKey = new Map();
    downsampleCache.set(series, byKey);
  }
  byKey.set(cacheKey, result);
  return result;
}

function projectAgenticActivity(
  snap: ProviderObservatorySnapshot,
  alerts: readonly PreventiveAlert[]
): AgenticActivityVM {
  const ag = snap.agentic;
  const br = snap.burnRate;
  const turnPhase: TurnPhase =
    ag.latestTurnStatus === 'started'
      ? 'current'
      : ag.latestTurnStatus === 'completed'
        ? 'completed'
        : ag.latestTurnStatus === 'aborted'
          ? 'aborted'
          : 'latest_observed';

  const brAvailable = br.windowCoverage !== 'unavailable';
  const cacheReadTokens5m =
    brAvailable && br.cacheReadTokensPerMin !== undefined
      ? Math.round(br.cacheReadTokensPerMin * br.windowMinutes)
      : null;
  const hasInputInWindow = brAvailable && br.inputTokensPerMin !== undefined && br.inputTokensPerMin > 0;
  const cacheReadSharePercent =
    hasInputInWindow && br.cacheReadTokensPerMin !== undefined
      ? Number(Math.min(100, Math.max(0, (br.cacheReadTokensPerMin / br.inputTokensPerMin!) * 100)).toFixed(1))
      : null;

  return {
    inferencesInCurrentTurn: ag.inferencesInLatestTurn ?? null,
    userTurnCount: ag.userTurnCount ?? null,
    ...(ag.latestTurnStatus !== undefined ? { latestTurnStatus: ag.latestTurnStatus } : {}),
    turnPhase,
    turnPhaseLabel: TURN_PHASE_LABELS[turnPhase],
    cacheReadTokens5m,
    cacheReadSharePercent,
    cacheReadWindowCoverage: br.windowCoverage,
    hasInputInWindow,
    agenticIntensity: projectContextualRule(alerts.find((a) => a.ruleId === 'agentic_intensity')),
    repeatedContext: projectContextualRule(alerts.find((a) => a.ruleId === 'repeated_context_processing')),
  };
}

export function buildSidebarViewModel(
  obs: ObservatorySnapshot,
  mon: MonitoringSnapshot,
  selectedProvider: UiProviderId | null,
  contextBudgetTokens?: number | null
): SidebarViewModel {
  const detected = [...obs.detectedProviders];
  const initializing = isObservatoryInitializing(obs);
  const effectiveSelected =
    selectedProvider && detected.includes(selectedProvider) ? selectedProvider : (detected[0] ?? null);

  if (!effectiveSelected) {
    return {
      updatedAtMs: Math.max(obs.updatedAtMs, mon.updatedAtMs),
      initializing,
      detectedProviders: detected,
      selectedProvider: null,
      otherProviderAlerts: null,
      identity: null,
      coverage: null,
      context: null,
      burnRate: null,
      subscription: null,
      series: null,
      agenticActivity: null,
    };
  }

  const otherProvider = nextProviderInCycle(effectiveSelected, detected);
  const snap = obs.providers[effectiveSelected];
  const provMon = mon.providers[effectiveSelected];

  return {
    updatedAtMs: Math.max(snap.updatedAtMs, provMon.updatedAtMs),
    initializing: false,
    detectedProviders: detected,
    selectedProvider: effectiveSelected,
    otherProviderAlerts: otherProvider ? summarizeProviderAlerts(otherProvider, mon.providers[otherProvider]) : null,
    identity: projectIdentity(snap, obs.workspace),
    coverage: projectCoverage(snap),
    context: projectContext(snap, provMon.alerts, contextBudgetTokens),
    burnRate: projectBurnRate(snap),
    subscription: projectSubscription(snap, provMon.alerts),
    // Sidebar shows recent behaviour only; compactions and model changes live in the dashboard.
    series: (() => {
      let cached = sidebarTailCache.get(snap.context.series);
      if (!cached) {
        cached = downsampleContextSeries(snap.context.series.slice(-SIDEBAR_RECENT_INFERENCES), []);
        sidebarTailCache.set(snap.context.series, cached);
      }
      return cached;
    })(),
    agenticActivity: projectAgenticActivity(snap, provMon.alerts),
  };
}

export function buildDashboardViewModel(
  obs: ObservatorySnapshot,
  mon: MonitoringSnapshot,
  selectedProvider: UiProviderId | null,
  activeView: DashboardViewId,
  auditState: AuditUiState,
  contextBudgetTokens?: number | null
): DashboardViewModel {
  const detected = [...obs.detectedProviders];
  const initializing = isObservatoryInitializing(obs);
  const effectiveSelected =
    selectedProvider && detected.includes(selectedProvider) ? selectedProvider : (detected[0] ?? null);

  if (!effectiveSelected) {
    return {
      updatedAtMs: Math.max(obs.updatedAtMs, mon.updatedAtMs),
      initializing,
      activeView,
      detectedProviders: detected,
      selectedProvider: null,
      otherProviderAlerts: null,
      identity: null,
      coverage: null,
      alerts: [],
      context: null,
      series: null,
      audit: auditState,
    };
  }

  const otherProvider = nextProviderInCycle(effectiveSelected, detected);
  const snap = obs.providers[effectiveSelected];
  const provMon = mon.providers[effectiveSelected];
  const alerts = sortAlerts(provMon.alerts.map(projectAlert));

  return {
    updatedAtMs: Math.max(snap.updatedAtMs, provMon.updatedAtMs),
    initializing: false,
    activeView,
    detectedProviders: detected,
    selectedProvider: effectiveSelected,
    otherProviderAlerts: otherProvider ? summarizeProviderAlerts(otherProvider, mon.providers[otherProvider]) : null,
    identity: projectIdentity(snap, obs.workspace),
    coverage: projectCoverage(snap),
    alerts,
    context: projectContext(snap, provMon.alerts, contextBudgetTokens),
    series: downsampleContextSeries(snap.context.series, snap.context.compactions),
    audit: auditState,
  };
}

function projectAuditProviderSection(section: ProviderAuditSection): AuditProviderSummaryVM {
  const sourcesRead = section.sources.filter((s) => s.status === 'read').length;
  const externalBoundaryCount = section.sources.filter((s) => s.status === 'external_boundary').length;
  const blockedSensitiveCount = section.sources.filter((s) => s.status === 'blocked_sensitive').length;

  const dc = section.footprint.declaredConfiguration;
  const sf = section.footprint.staticFilesystem;
  const rt = section.footprint.observedRuntime;

  const componentsByCategory = Object.entries(dc.byCategory)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, count]) => ({ category, count }));

  const overlapCounts = new Map<string, number>();
  for (const o of section.overlaps) {
    overlapCounts.set(o.kind, (overlapCounts.get(o.kind) ?? 0) + 1);
  }
  const overlapsByKind = [...overlapCounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => ({ kind, count }));

  const diagCounts = new Map<string, { code: string; severity: string; count: number }>();
  for (const d of section.diagnostics) {
    const k = `${d.severity}:${d.code}`;
    const existing = diagCounts.get(k);
    if (existing) existing.count += 1;
    else diagCounts.set(k, { code: d.code, severity: d.severity, count: 1 });
  }
  const diagnosticsByCode = [...diagCounts.values()].sort(
    (a, b) => a.code.localeCompare(b.code) || a.severity.localeCompare(b.severity)
  );

  return {
    provider: section.provider,
    providerLabel: PROVIDER_META[section.provider].label,
    ...(section.harnessVersion !== undefined ? { harnessVersion: section.harnessVersion } : {}),
    harnessTrustStatus: section.harnessTrust.status,
    staticCoverage: section.coverage.staticStatus,
    runtimeCoverage: section.coverage.runtimeStatus,
    sourcesTotal: section.sources.length,
    sourcesRead,
    externalBoundaryCount,
    blockedSensitiveCount,
    componentsTotal: dc.totalComponents,
    componentsByCategory,
    enabledSummary: { ...dc.byEnabledState },
    staticFootprint: {
      provenance: sf.provenance,
      uniqueFilesCount: sf.uniqueFilesCount,
      uniqueFileBytes: sf.uniqueFileBytes,
      uniqueUtf8Bytes: sf.uniqueUtf8Bytes,
      skillMainBytes: sf.skillMainDefinitionBytes,
      skillCompanionBytes: sf.skillCompanionFilesBytes,
      symlinkCount: sf.symlinkEntriesCount,
      externalSymlinkCount: sf.externalSymlinkCount,
    },
    declaredFootprint: {
      provenance: dc.provenance,
      totalComponents: dc.totalComponents,
      standalone: dc.standaloneComponents,
      pluginProvided: dc.pluginProvidedComponents,
      instructionBytesByScope: Object.entries(dc.instructionFilesUtf8BytesByScope)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([scope, bytes]) => ({ scope, bytes })),
      skillDefsBytes: dc.skillDefinitionsUtf8Bytes,
      agentDefsBytes: dc.agentDefinitionsUtf8Bytes,
    },
    runtimeFootprint: {
      provenance: rt.provenance,
      ...(rt.distinctShapesCount !== undefined ? { distinctShapesCount: rt.distinctShapesCount } : {}),
      ...(rt.totalApiRequestsObserved !== undefined ? { totalApiRequestsObserved: rt.totalApiRequestsObserved } : {}),
      ...(rt.exposedToolsLatestCount !== undefined ? { exposedToolsLatestCount: rt.exposedToolsLatestCount } : {}),
      ...(rt.exposedToolsEagerCount !== undefined ? { exposedEager: rt.exposedToolsEagerCount } : {}),
      ...(rt.exposedToolsDeferredCount !== undefined ? { exposedDeferred: rt.exposedToolsDeferredCount } : {}),
      ...(rt.exposedToolsPlaceholderCount !== undefined ? { exposedPlaceholder: rt.exposedToolsPlaceholderCount } : {}),
      ...(rt.exposedToolsUnknownModeCount !== undefined ? { exposedUnknown: rt.exposedToolsUnknownModeCount } : {}),
      ...(rt.singleShapeToolsBytes ? { singleShapeToolsBytes: { ...rt.singleShapeToolsBytes } } : {}),
      ...(rt.derivedCumulativeToolsExposureBytes
        ? {
            derivedCumulativeToolsBytes: {
              value: rt.derivedCumulativeToolsExposureBytes.value,
              matchedRequestsCount: rt.derivedCumulativeToolsExposureBytes.matchedRequestsCount,
            },
          }
        : {}),
      ...(rt.systemBlocksLatestBytes
        ? {
            systemBlocksLatestBytes: {
              total: rt.systemBlocksLatestBytes.total,
              blockCount: rt.systemBlocksLatestBytes.blockCount,
            },
          }
        : {}),
      ...(rt.codexAdditionalToolsCount !== undefined ? { codexAdditionalToolsCount: rt.codexAdditionalToolsCount } : {}),
      ...(rt.codexAdditionalToolsSchemaBytes !== undefined
        ? { codexAdditionalToolsSchemaBytes: rt.codexAdditionalToolsSchemaBytes }
        : {}),
      ...(rt.codexBaseInstructionsBytes !== undefined ? { codexBaseInstructionsBytes: rt.codexBaseInstructionsBytes } : {}),
      tokenAttributionNote: `Token attribution: ${rt.tokenAttribution.status.toUpperCase()} (${rt.tokenAttribution.reason})`,
    },
    overlapsTotal: section.overlaps.length,
    overlapsByKind,
    runtimeEvidence: {
      status: section.runtime.status,
      ...(section.runtime.sessionId !== undefined ? { sessionId: section.runtime.sessionId } : {}),
      selectionReason: section.runtime.selectionReason,
      workspaceMatch: section.runtime.workspaceMatch,
      ambiguous: section.runtime.ambiguous,
      filesRead: section.runtime.filesRead,
      exposedToolsCount: section.runtime.exposedTools.length,
      invokedToolsCount: section.runtime.invokedTools.length,
      hookExecutionsCount: section.runtime.hookExecutions.length,
      executedSubagentsCount: section.runtime.executedSubagents.length,
      configModifiedAfterSession: section.runtime.configModifiedAfterSession,
      ...(section.runtime.configModifiedAfterSessionNote
        ? { configModifiedAfterSessionNote: section.runtime.configModifiedAfterSessionNote }
        : {}),
    },
    limitations: [...section.coverage.limitations, ...section.runtime.coverageNotes].slice(0, 12),
    diagnosticsCount: section.diagnostics.length,
    diagnosticsByCode,
  };
}

/** Projects canonical `HarnessAuditReport` + host-measured `durationMs` without mutating the canonical report. */
export function buildAuditSummaryViewModel(report: HarnessAuditReport, durationMs: number): AuditSummaryVM {
  const sections: AuditProviderSummaryVM[] = [];
  for (const p of report.scopeSummary.providers) {
    const sec = report.providers[p];
    if (sec) sections.push(projectAuditProviderSection(sec));
  }
  return {
    schemaVersion: report.schemaVersion,
    auditedAt: report.auditedAt,
    durationMs: Math.max(0, Math.round(durationMs)),
    workspaceStatus: report.workspace.status,
    ...(report.workspace.path !== undefined ? { workspacePath: report.workspace.path } : {}),
    vscodeWorkspaceTrusted: report.workspace.vscodeWorkspaceTrusted,
    providersAudited: [...report.scopeSummary.providers],
    sections,
  };
}

export interface StatusBarState {
  text: string;
  tooltip: string;
  isCritical: boolean;
}

/**
 * Aggregates preventive alerts across BOTH providers (`codex` & `claude`) regardless of active UI provider.
 * Strictly distinguishes init, unavailable, error, idle/no-session, partial/not-evaluable, and 0-active evaluable.
 * Never claims unverified runtime activity and never uses color for warnings.
 */
export function buildStatusBarState(obs: ObservatorySnapshot, mon: MonitoringSnapshot): StatusBarState {
  if (isObservatoryInitializing(obs)) {
    return {
      text: 'SENTRA · INIT',
      tooltip: 'Sentra — Initializing local provider discovery (Click to open Sidebar)',
      isCritical: false,
    };
  }

  const providers: readonly UiProviderId[] = obs.detectedProviders;
  if (providers.length === 0) {
    return {
      text: 'SENTRA · — NO PROVIDERS',
      tooltip: 'Sentra — No supported AI providers detected on this machine (Click to open Sidebar)',
      isCritical: false,
    };
  }

  let totalCrit = 0;
  let totalWarn = 0;
  let totalNotEval = 0;
  let totalEvaluable = 0;
  let anyInit = false;
  let allInit = true;
  let anyError = false;
  let allUnavailable = true;
  let allNoSessionOrUnavailable = true;
  let anyPartialCoverage = false;

  const tooltipLines: string[] = ['Sentra — Preventive Monitoring (Click to open Sidebar)'];

  for (const p of providers) {
    const ps = obs.providers[p];
    const pm = mon.providers[p];
    const meta = PROVIDER_META[p];
    const st = STATUS_DISPLAY[ps.identity.status];

    if (ps.identity.status === 'initializing') anyInit = true;
    else allInit = false;
    if (ps.identity.status === 'error') anyError = true;
    if (ps.identity.status !== 'unavailable') allUnavailable = false;
    if (ps.identity.status !== 'unavailable' && ps.identity.status !== 'no_session') {
      allNoSessionOrUnavailable = false;
    }
    if (ps.coverage.level === 'partial' || ps.coverage.level === 'snapshot_only') {
      anyPartialCoverage = true;
    }

    let pCrit = 0;
    let pWarn = 0;
    const activeNotes: string[] = [];
    for (const a of pm.alerts) {
      if (a.state === 'active') {
        totalEvaluable += 1;
        if (a.severity === 'critical') {
          totalCrit += 1;
          pCrit += 1;
          activeNotes.push(`× CRIT ${a.ruleId}`);
        } else if (a.severity === 'warning') {
          totalWarn += 1;
          pWarn += 1;
          const phase = a.ruleId === 'agentic_intensity' && a.evidence.turnPhase ? ` [${String(a.evidence.turnPhase)}]` : '';
          activeNotes.push(`▲ WARN ${a.ruleId}${phase}`);
        }
      } else if (a.state === 'resolved') {
        totalEvaluable += 1;
      } else {
        totalNotEval += 1;
      }
    }

    const alertText =
      activeNotes.length > 0
        ? activeNotes.join(', ')
        : pCrit === 0 && pWarn === 0
          ? '0 active alerts'
          : '';
    tooltipLines.push(
      `${meta.short}: ${st.code} (${ps.coverage.level}) · ${alertText}`
    );
  }

  let text: string;
  let isCritical = false;

  if (totalCrit > 0) {
    isCritical = true;
    text = totalWarn > 0 ? `SENTRA · × ${totalCrit} CRIT ▲ ${totalWarn}` : `SENTRA · × ${totalCrit} CRIT`;
  } else if (totalWarn > 0) {
    text = `SENTRA · ▲ ${totalWarn} WARN`;
  } else if (allInit || (anyInit && allNoSessionOrUnavailable)) {
    text = 'SENTRA · INIT';
  } else if (anyError) {
    text = 'SENTRA · × ERR';
  } else if (allUnavailable) {
    text = 'SENTRA · — UNAVAIL';
  } else if (allNoSessionOrUnavailable) {
    text = 'SENTRA · ○ NO SESS';
  } else if (anyPartialCoverage || totalNotEval > 0 || totalEvaluable === 0) {
    // Never represent incomplete coverage or non-evaluable rules as verified nominal state.
    text = 'SENTRA · □ 0 ACT (PARTIAL)';
  } else {
    text = 'SENTRA · ■ 0 ALERTS';
  }

  return { text, tooltip: tooltipLines.join('\n'), isCritical };
}

/** Compact signature for Sidebar IPC deduplication (ignores pure wall-clock `updatedAtMs`/`ageMs`). */
export function sidebarViewModelSignature(vm: SidebarViewModel): string {
  return JSON.stringify({
    init: vm.initializing,
    det: vm.detectedProviders,
    p: vm.selectedProvider,
    o: vm.otherProviderAlerts,
    id: vm.identity
      ? [
          vm.identity.status,
          vm.identity.sessionId,
          vm.identity.nativeSessionId,
          vm.identity.currentModel,
          vm.identity.ambiguous,
          vm.identity.candidateCount,
          vm.identity.lastError,
          vm.identity.workspace,
          vm.identity.workspaceMatch,
          vm.identity.isHistoricalSession,
        ]
      : null,
    cov: vm.coverage ? [vm.coverage.level, vm.coverage.inferencesTotal, vm.coverage.notes.length] : null,
    ctx: vm.context
      ? [
          vm.context.currentTokens,
          vm.context.windowTokens,
          vm.context.occupancyPercent,
          vm.context.budget.budgetTokens,
          vm.context.budget.overBudget,
          vm.context.budget.cumulativeExcessTokens,
          vm.context.budget.theoreticalInputReductionPercent,
          vm.context.budget.coverage,
          vm.context.isFromLatestInference,
          vm.context.pressureAlert?.state,
          vm.context.pressureAlert?.severity,
          vm.context.pressureAlert?.observedDisplay,
        ]
      : null,
    ser: vm.series ? [vm.series.rawPointCount, vm.series.renderedPointCount, vm.series.compactions.length] : null,
    br: vm.burnRate
      ? [vm.burnRate.coverage, vm.burnRate.inputPerMin, vm.burnRate.cacheReadPerMin, vm.burnRate.inferencesPerMin, vm.burnRate.previous.inputPerMin, vm.burnRate.ratio]
      : null,
    sub: vm.subscription
      ? [
          vm.subscription.freshness,
          vm.subscription.disabled,
          vm.subscription.lastObservedAtMs,
          vm.subscription.windows.map((w) => [w.id, w.usedPercent, w.resetPassed, w.isStale, w.alertState, w.alertSeverity]),
        ]
      : null,
    ag: vm.agenticActivity,
  });
}

/** Compact signature for Dashboard IPC deduplication (avoids serializing raw canonical collections). */
export function dashboardViewModelSignature(vm: DashboardViewModel): string {
  return JSON.stringify({
    init: vm.initializing,
    det: vm.detectedProviders,
    v: vm.activeView,
    p: vm.selectedProvider,
    o: vm.otherProviderAlerts,
    id: vm.identity
      ? [
          vm.identity.status,
          vm.identity.sessionId,
          vm.identity.currentModel,
          vm.identity.runtimePid,
          vm.identity.runtimeStatus,
          vm.identity.ambiguous,
          vm.identity.candidateCount,
          vm.identity.lastError,
          vm.identity.workspace,
          vm.identity.workspaceMatch,
          vm.identity.isHistoricalSession,
        ]
      : null,
    cov: vm.coverage
      ? [vm.coverage.level, vm.coverage.inferencesTotal, vm.coverage.inferencesWithConflicts, vm.coverage.hasSnapshotDiscrepancy]
      : null,
    al: vm.alerts.map((a) => [a.id, a.state, a.severity, a.observedDisplay, a.turnPhase, a.coverageStatus, a.coverageReason]),
    ctx: vm.context
      ? [
          vm.context.currentTokens,
          vm.context.windowTokens,
          vm.context.occupancyPercent,
          vm.context.budget.budgetTokens,
          vm.context.budget.overBudget,
          vm.context.budget.cumulativeExcessTokens,
          vm.context.budget.theoreticalInputReductionPercent,
          vm.context.budget.coverage,
          vm.context.isFromLatestInference,
        ]
      : null,
    ser: vm.series ? [vm.series.rawPointCount, vm.series.renderedPointCount, vm.series.compactions.length] : null,
    aud:
      vm.audit.status === 'completed'
        ? ['completed', vm.audit.summary.auditedAt, vm.audit.summary.durationMs]
        : vm.audit.status === 'error'
          ? ['error', vm.audit.message]
          : [vm.audit.status, vm.audit.workspacePath],
  });
}
