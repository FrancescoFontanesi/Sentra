// Dependency-free IPC contract and ViewModel types shared between Extension Host (`src/ui/`)
// and Webview browser code (`src/webview/`). Zero Node.js or `vscode` imports.

export type UiProviderId = 'codex' | 'claude' | 'antigravity';
export type UiSurface = 'sidebar' | 'dashboard';
export type DashboardViewId = 'observatory' | 'auditor';
export type AlertSeverity = 'warning' | 'critical';
export type AlertState = 'active' | 'resolved' | 'not_evaluable';
export type AlertScope = 'session' | 'account';
export type TurnPhase = 'current' | 'completed' | 'aborted' | 'latest_observed';

export interface ProviderAlertSummary {
  provider: UiProviderId;
  activeCritical: number;
  activeWarning: number;
  notEvaluable: number;
}

export interface AlertItemVM {
  id: string;
  ruleId: string;
  label: string;
  scope: AlertScope;
  state: AlertState;
  severity?: AlertSeverity;
  observedDisplay: string;
  thresholdDisplay: string;
  turnPhase?: TurnPhase;
  turnPhaseLabel?: string;
  summary: string;
  coverageStatus: string;
  coverageReason?: string;
  activatedAtMs?: number;
  resolvedAtMs?: number;
  updatedAtMs: number;
  evidence: Array<{ key: string; value: string }>;
}

export interface ContextualRuleVM {
  state: AlertState;
  severity?: AlertSeverity;
  observedDisplay?: string;
  summary?: string;
  reason?: string;
}

export interface QuotaWindowVM {
  id: string;
  label: string;
  category?: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAtMs?: number;
  resetPassed: boolean;
  isStale: boolean;
  isCached: boolean;
  ageMs?: number;
  severity?: string;
  alertState?: AlertState;
  alertSeverity?: AlertSeverity;
  alertSummary?: string;
}

export interface SubscriptionVM {
  freshness: 'observed' | 'cached' | 'stale' | 'expired_reset' | 'unavailable';
  freshnessLabel: string;
  disabled?: boolean;
  lastObservedAtMs?: number;
  ageMs?: number;
  isCached: boolean;
  windows: QuotaWindowVM[];
  spendNote?: string;
  rateLimitNote?: string;
}

export interface BurnRateVM {
  windowMinutes: 5;
  scopeLabel: string;
  coverage: 'full' | 'partial' | 'unavailable';
  inputPerMin: number | null;
  outputPerMin: number | null;
  cacheReadPerMin: number | null;
  cacheWritePerMin: number | null;
  inferencesPerMin: number | null;
  inferencesInWindow: number;
  missingTimestampCount: number;
  previous: {
    coverage: 'full' | 'partial' | 'unavailable';
    inputPerMin: number | null;
    outputPerMin: number | null;
    inferencesPerMin: number | null;
    inferencesInWindow: number;
  };
  ratio: number | null;
}

export interface ContextBudgetVM {
  enabled: boolean;
  budgetTokens: number | null;
  currentExcessTokens: number | null;
  overBudget: boolean;
  budgetOccupancyPercent: number | null;
  observedInputTokens: number | null;
  cumulativeExcessTokens: number | null;
  hypotheticalCappedInputTokens: number | null;
  theoreticalInputReductionPercent: number | null;
  includedInferenceCount: number;
  excludedInferenceCount: number;
  overBudgetInferenceCount: number;
  coverage: 'disabled' | 'complete' | 'partial' | 'unavailable';
}

export interface ContextMetricVM {
  currentTokens: number | null;
  windowTokens: number | null;
  occupancyPercent: number | null;
  budgetTokens?: number | null;
  budgetPercent?: number | null;
  overBudget?: boolean;
  budget: ContextBudgetVM;
  isFromLatestInference: boolean;
  timestampMs?: number;
  windowUnavailableReason?: string;
  pressureAlert?: ContextualRuleVM;
}

export interface IdentityVM {
  provider: UiProviderId;
  providerLabel: string;
  providerShort: string;
  status:
    | 'initializing'
    | 'active'
    | 'runtime_idle'
    | 'recent'
    | 'idle'
    | 'no_session'
    | 'unavailable'
    | 'error';
  statusCode: string;
  statusGlyph: string;
  statusLabel: string;
  activityEvidence: 'runtime_process' | 'recent_transcript' | 'historical_fallback' | 'none';
  runtimePresent: boolean;
  runtimePid?: number;
  runtimeStatus?: string;
  sessionId?: string;
  nativeSessionId?: string;
  workspace?: string;
  currentModel?: string;
  modelsObserved: string[];
  startedAtMs?: number;
  lastActivityAtMs?: number;
  selectionReason: string;
  workspaceMatch: 'matched' | 'mismatched' | 'no_workspace' | 'unknown';
  isHistoricalSession: boolean;
  ambiguous: boolean;
  candidateCount: number;
  lastError?: string;
}

export interface CoverageVM {
  level: 'complete' | 'partial' | 'snapshot_only' | 'unavailable';
  levelLabel: string;
  sourceKind: 'inferences' | 'usage_snapshot' | 'both' | 'none';
  inferencesTotal: number;
  inferencesWithPartialTokens: number;
  inferencesWithConflicts: number;
  inferencesWithApiError: number;
  inferencesMissingTimestamp: number;
  hasSnapshotDiscrepancy: boolean;
  notes: string[];
}

export interface ChartPointVM {
  index: number;
  timestampMs?: number;
  totalInputTokens: number | null;
  cacheReadTokens: number | null;
  cumulativeTotalTokens: number | null;
  model?: string;
  isDiscontinuity: boolean;
  isAggregatedServerSide: boolean;
  isModelChange: boolean;
}

export interface CompactionMarkerVM {
  afterInferenceIndex: number;
  timestampMs?: number;
  preTokens?: number;
  postTokens?: number;
  trigger?: string;
}

export interface DownsampledSeriesVM {
  rawPointCount: number;
  renderedPointCount: number;
  wasDownsampled: boolean;
  exceededTargetForEvents: boolean;
  points: ChartPointVM[];
  compactions: CompactionMarkerVM[];
  hasValidContextPoints: boolean;
  hasValidCumulativePoints: boolean;
  hasCacheReadPoints: boolean;
}

export interface AuditProviderSummaryVM {
  startup?: {
    input: number | null;
    model?: string;
    method: 'unicode_codepoints_div_4' | 'claude_context_estimate' | 'utf8_bytes_div_3';
    source: 'local_files' | 'native_context' | 'native_catalog' | 'native_prompt' | 'native_session';
    deferredToolTokens?: number;
    rows: Array<{ label: string; tokens: number | null }>;
    limitations: string[];
    appCacheReason?: string;
    appCatalog?: {
      tools: number;
      bytes: number;
      estimatedTokens: number;
      sessions: number;
      coverage: string;
      apps: Array<{ name: string; tools: number; schemaBytes: number; estimatedTokens: number; directCalls: number | null; indirectRequests: number | null }>;
    };
    review?: { count: number; tokens: number; sessions: number; coverage: string };
  };
  provider: UiProviderId;
  providerLabel: string;
  harnessVersion?: string;
  harnessTrustStatus: 'trusted' | 'untrusted' | 'unknown';
  staticCoverage: 'complete' | 'partial' | 'empty';
  runtimeCoverage: 'observed' | 'partial' | 'no_session' | 'unreadable';
  sourcesTotal: number;
  sourcesRead: number;
  externalBoundaryCount: number;
  blockedSensitiveCount: number;
  componentsTotal: number;
  componentsByCategory: Array<{ category: string; count: number }>;
  enabledSummary: { enabled: number; disabled: number; unknown: number };
  staticFootprint: {
    provenance: string;
    uniqueFilesCount: number;
    uniqueFileBytes: number;
    uniqueUtf8Bytes: number;
    skillMainBytes: number;
    skillCompanionBytes: number;
    symlinkCount: number;
    externalSymlinkCount: number;
  };
  declaredFootprint: {
    provenance: string;
    totalComponents: number;
    standalone: number;
    pluginProvided: number;
    instructionBytesByScope: Array<{ scope: string; bytes: number }>;
    skillDefsBytes: number;
    agentDefsBytes: number;
  };
  runtimeFootprint: {
    provenance: string;
    distinctShapesCount?: number;
    totalApiRequestsObserved?: number;
    exposedToolsLatestCount?: number;
    exposedEager?: number;
    exposedDeferred?: number;
    exposedPlaceholder?: number;
    exposedUnknown?: number;
    singleShapeToolsBytes?: { min: number; max: number; latest: number };
    derivedCumulativeToolsBytes?: { value: number; matchedRequestsCount: number };
    systemBlocksLatestBytes?: { total: number; blockCount: number };
    codexAdditionalToolsCount?: number;
    codexAdditionalToolsSchemaBytes?: number;
    codexBaseInstructionsBytes?: number;
    tokenAttributionNote: string;
  };
  overlapsTotal: number;
  overlapsByKind: Array<{ kind: string; count: number }>;
  runtimeEvidence: {
    status: 'observed' | 'no_session' | 'unreadable';
    sessionId?: string;
    selectionReason: string;
    workspaceMatch: 'matched' | 'mismatched' | 'no_workspace_filter' | 'unknown';
    ambiguous: boolean;
    filesRead: number;
    exposedToolsCount: number;
    invokedToolsCount: number;
    hookExecutionsCount: number;
    executedSubagentsCount: number;
    configModifiedAfterSession: boolean;
    configModifiedAfterSessionNote?: string;
  };
  limitations: string[];
  diagnosticsCount: number;
  diagnosticsByCode: Array<{ code: string; severity: string; count: number }>;
}

export interface AuditSummaryVM {
  schemaVersion: string;
  auditedAt: string;
  durationMs: number;
  workspaceStatus: 'provided' | 'none';
  workspacePath?: string;
  vscodeWorkspaceTrusted: boolean | 'unknown';
  providersAudited: UiProviderId[];
  sections: AuditProviderSummaryVM[];
}

export type AuditUiState =
  | { status: 'idle'; workspacePath?: string }
  | { status: 'cleared'; reason: 'workspace_changed'; workspacePath?: string }
  | { status: 'running'; startedAtMs: number; providers: UiProviderId[]; workspacePath?: string }
  | { status: 'error'; message: string; workspacePath?: string }
  | { status: 'completed'; summary: AuditSummaryVM };

export interface AgenticActivityVM {
  inferencesInCurrentTurn: number | null;
  userTurnCount: number | null;
  latestTurnStatus?: 'started' | 'completed' | 'aborted';
  turnPhase: TurnPhase;
  turnPhaseLabel: string;
  cacheReadTokens5m: number | null;
  cacheReadSharePercent: number | null;
  cacheReadWindowCoverage: 'full' | 'partial' | 'unavailable';
  hasInputInWindow: boolean;
  agenticIntensity: ContextualRuleVM | null;
  repeatedContext: ContextualRuleVM | null;
}

export interface SidebarViewModel {
  updatedAtMs: number;
  initializing: boolean;
  detectedProviders: UiProviderId[];
  selectedProvider: UiProviderId | null;
  otherProviderAlerts: ProviderAlertSummary | null;
  identity: IdentityVM | null;
  coverage: CoverageVM | null;
  context: ContextMetricVM | null;
  burnRate: BurnRateVM | null;
  subscription: SubscriptionVM | null;
  series: DownsampledSeriesVM | null;
  agenticActivity: AgenticActivityVM | null;
}

export interface DashboardViewModel {
  updatedAtMs: number;
  initializing: boolean;
  activeView: DashboardViewId;
  detectedProviders: UiProviderId[];
  selectedProvider: UiProviderId | null;
  otherProviderAlerts: ProviderAlertSummary | null;
  identity: IdentityVM | null;
  coverage: CoverageVM | null;
  alerts: AlertItemVM[];
  context: ContextMetricVM | null;
  series: DownsampledSeriesVM | null;
  audit: AuditUiState;
}

export type HostToWebviewMessage =
  | { type: 'sidebarState'; payload: SidebarViewModel }
  | { type: 'dashboardState'; payload: DashboardViewModel };

export type WebviewToHostMessage =
  | { type: 'ready'; surface: UiSurface }
  | { type: 'selectProvider'; provider: UiProviderId }
  | { type: 'switchDashboardView'; view: DashboardViewId }
  | { type: 'openDashboard'; view?: DashboardViewId }
  | { type: 'refreshObservatory' }
  | { type: 'openSettings' }
  | { type: 'promptContextBudget' }
  | { type: 'setContextBudget'; tokens: number; provider?: UiProviderId }
  | { type: 'runAudit'; providers?: UiProviderId[] }
  | { type: 'openAuditReport'; format: 'markdown' | 'json' };

export const CONTEXT_BUDGET_STEP = 32_000;
export const MIN_CONTEXT_BUDGET = 1_000;
export const MAX_CONTEXT_BUDGET = 10_000_000;

/**
 * Wheel/arrow step for the personal limit: snaps to the 32K grid, then moves one step.
 * With no limit set it starts from the current context (or 0).
 * When `cap` (manual context capacity) is configured, never exceeds `cap`.
 */
export function stepContextBudget(
  current: number | null,
  contextTokens: number | null,
  dir: 1 | -1,
  cap?: number | null
): number {
  const base = current ?? contextTokens ?? 0;
  const next =
    dir > 0
      ? Math.floor(base / CONTEXT_BUDGET_STEP) * CONTEXT_BUDGET_STEP + CONTEXT_BUDGET_STEP
      : Math.ceil(base / CONTEXT_BUDGET_STEP) * CONTEXT_BUDGET_STEP - CONTEXT_BUDGET_STEP;
  const gridTop = Math.floor(MAX_CONTEXT_BUDGET / CONTEXT_BUDGET_STEP) * CONTEXT_BUDGET_STEP;
  const upper =
    typeof cap === 'number' && Number.isFinite(cap) && cap >= 1_000
      ? Math.min(gridTop, Math.floor(cap))
      : gridTop;
  const lower = Math.min(CONTEXT_BUDGET_STEP, upper);
  return Math.min(upper, Math.max(lower, next));
}

const VALID_PROVIDERS = new Set<string>(['codex', 'claude', 'antigravity']);
const VALID_SURFACES = new Set<string>(['sidebar', 'dashboard']);
const VALID_VIEWS = new Set<string>(['observatory', 'auditor']);

/** Strict runtime validator for untrusted messages arriving from VS Code webviews. */
export function parseWebviewMessage(raw: unknown): WebviewToHostMessage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== 'string') return undefined;

  switch (type) {
    case 'ready': {
      const surface = obj.surface;
      if (typeof surface === 'string' && VALID_SURFACES.has(surface)) {
        return { type: 'ready', surface: surface as UiSurface };
      }
      return undefined;
    }
    case 'selectProvider': {
      const provider = obj.provider;
      if (typeof provider === 'string' && VALID_PROVIDERS.has(provider)) {
        return { type: 'selectProvider', provider: provider as UiProviderId };
      }
      return undefined;
    }
    case 'switchDashboardView': {
      const view = obj.view;
      if (typeof view === 'string' && VALID_VIEWS.has(view)) {
        return { type: 'switchDashboardView', view: view as DashboardViewId };
      }
      return undefined;
    }
    case 'openDashboard': {
      const view = obj.view;
      if (view === undefined) return { type: 'openDashboard' };
      if (typeof view === 'string' && VALID_VIEWS.has(view)) {
        return { type: 'openDashboard', view: view as DashboardViewId };
      }
      return undefined;
    }
    case 'refreshObservatory':
      return { type: 'refreshObservatory' };
    case 'openSettings':
      return { type: 'openSettings' };
    case 'promptContextBudget':
      return { type: 'promptContextBudget' };
    case 'setContextBudget': {
      const tokens = obj.tokens;
      const provider = obj.provider;
      if (provider !== undefined && (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider))) {
        return undefined;
      }
      if (typeof tokens === 'number' && Number.isInteger(tokens) && tokens >= MIN_CONTEXT_BUDGET && tokens <= MAX_CONTEXT_BUDGET) {
        return provider !== undefined
          ? { type: 'setContextBudget', tokens, provider: provider as UiProviderId }
          : { type: 'setContextBudget', tokens };
      }
      return undefined;
    }
    case 'runAudit': {
      const providers = obj.providers;
      if (providers === undefined) return { type: 'runAudit' };
      if (
        Array.isArray(providers) &&
        providers.length > 0 &&
        providers.length <= 3 &&
        providers.every((p) => typeof p === 'string' && VALID_PROVIDERS.has(p))
      ) {
        return { type: 'runAudit', providers: [...new Set(providers)] as UiProviderId[] };
      }
      return undefined;
    }
    case 'openAuditReport': {
      const format = obj.format;
      if (format === 'markdown' || format === 'json') {
        return { type: 'openAuditReport', format };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}
