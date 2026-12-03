import assert from 'node:assert/strict';
import test from 'node:test';
import { AUDIT_REPORT_SCHEMA_VERSION, type HarnessAuditReport } from '../src/auditor/types.js';
import type { MonitoringSnapshot, PreventiveAlert, ProviderMonitoringSnapshot } from '../src/monitoring/rules.js';
import {
  computeContextBudgetMetrics,
  createInitialProviderSnapshot,
  type CompactionMarker,
  type ContextEvolution,
  type ContextPoint,
  type ObservatorySnapshot,
  type ProviderObservatorySnapshot,
} from '../src/observatory/metrics.js';
import { SentraUiCore, type StatusBarSink, type WebviewSink } from '../src/ui/core.js';
import { buildContentSecurityPolicy, createNonce, renderWebviewHtml } from '../src/ui/html.js';
import { parseWebviewMessage, stepContextBudget, type HostToWebviewMessage } from '../src/ui/protocol.js';
import {
  buildAuditSummaryViewModel,
  buildDashboardViewModel,
  buildSidebarViewModel,
  buildStatusBarState,
  downsampleContextSeries,
  sidebarViewModelSignature,
  type StatusBarState,
} from '../src/ui/viewmodel.js';

function makeObsSnapshot(
  codexOverrides?: Partial<ProviderObservatorySnapshot>,
  claudeOverrides?: Partial<ProviderObservatorySnapshot>,
  nowMs = 1_700_000_000_000,
  antigravityOverrides?: Partial<ProviderObservatorySnapshot>,
  detectedProviders?: Array<'codex' | 'claude' | 'antigravity'>
): ObservatorySnapshot {
  const providers = {
    codex: { ...createInitialProviderSnapshot('codex', nowMs), ...codexOverrides },
    claude: { ...createInitialProviderSnapshot('claude', nowMs), ...claudeOverrides },
    antigravity: { ...createInitialProviderSnapshot('antigravity', nowMs), ...antigravityOverrides },
  };
  const noOverrides = !codexOverrides && !claudeOverrides && !antigravityOverrides;
  const resolvedDetected =
    detectedProviders ??
    (noOverrides
      ? []
      : (['codex', 'claude', 'antigravity'] as const).filter(
          (p) => providers[p].identity.status !== 'unavailable'
        ));
  return {
    updatedAtMs: nowMs,
    workspace: 'f:\\Sentra',
    detectedProviders: resolvedDetected,
    providers,
  };
}

function makeMonSnapshot(
  codexAlerts: PreventiveAlert[] = [],
  claudeAlerts: PreventiveAlert[] = [],
  nowMs = 1_700_000_000_000,
  antigravityAlerts: PreventiveAlert[] = []
): MonitoringSnapshot {
  const mk = (provider: 'codex' | 'claude' | 'antigravity', alerts: PreventiveAlert[]): ProviderMonitoringSnapshot => ({
    provider,
    updatedAtMs: nowMs,
    alerts,
  });
  return {
    updatedAtMs: nowMs,
    providers: {
      codex: mk('codex', codexAlerts),
      claude: mk('claude', claudeAlerts),
      antigravity: mk('antigravity', antigravityAlerts),
    },
  };
}

function makeFakeAuditReport(workspacePath = 'f:\\Sentra'): HarnessAuditReport {
  return {
    schemaVersion: AUDIT_REPORT_SCHEMA_VERSION,
    auditedAt: '2026-11-25T10:00:00.000Z',
    workspace: { status: 'provided', path: workspacePath, vscodeWorkspaceTrusted: true },
    scopeSummary: { providers: ['codex'], runtimeScope: 'current_or_most_recent_session', readOnly: true },
    providers: {
      codex: {
        provider: 'codex',
        harnessVersion: '0.169.0',
        configRoots: ['~/.codex'],
        harnessTrust: { status: 'trusted' },
        sources: [
          { path: '~/.codex/config.toml', scope: 'user', kind: 'config', format: 'toml', status: 'read', fileBytes: 512 },
          { path: '~/.codex/skills/ext', scope: 'user', kind: 'skill', format: 'directory', status: 'external_boundary' },
        ],
        inventory: [],
        footprint: {
          staticFilesystem: {
            unit: 'bytes',
            provenance: 'observed',
            uniqueFilesCount: 2,
            symlinkEntriesCount: 1,
            externalSymlinkCount: 1,
            uniqueFileBytes: 1024,
            uniqueUtf8Bytes: 1024,
            skillMainDefinitionBytes: 512,
            skillCompanionFilesBytes: 256,
            byCategory: {},
            byScope: {},
          },
          declaredConfiguration: {
            unit: 'count_and_utf8_bytes',
            provenance: 'observed',
            totalComponents: 3,
            standaloneComponents: 2,
            pluginProvidedComponents: 1,
            byCategory: { mcp_server: 1, skill: 2 },
            byScope: { user: 3 },
            byEnabledState: { enabled: 2, disabled: 1, unknown: 0 },
            instructionFilesUtf8BytesByScope: { user: 200 },
            skillDefinitionsUtf8Bytes: 512,
            agentDefinitionsUtf8Bytes: 0,
          },
          observedRuntime: {
            unit: 'serialized_json_utf8_bytes',
            provenance: 'partial',
            codexAdditionalToolsCount: 2,
            codexAdditionalToolsSchemaBytes: 400,
            tokenAttribution: { status: 'unavailable', reason: 'Exact API byte-to-token attribution unavailable.' },
          },
        },
        overlaps: [
          {
            id: 'ov-1',
            kind: 'identifier_collision',
            criterion: 'same_name',
            projectionScope: 'identifier_only',
            category: 'skill',
            componentIds: ['a', 'b'],
            sources: ['s1', 's2'],
            note: 'Collision note',
          },
        ],
        runtime: {
          status: 'observed',
          sessionId: 'codex:s1',
          selectionReason: 'workspace_recent',
          workspaceMatch: 'matched',
          ambiguous: false,
          filesRead: 2,
          configModifiedAfterSession: true,
          configModifiedAfterSessionNote: 'Static mtime exceeds session last activity.',
          exposedTools: [],
          invokedTools: [],
          hookExecutions: [],
          executedSubagents: [],
          coverageNotes: ['Runtime note'],
        },
        coverage: {
          staticStatus: 'partial',
          runtimeStatus: 'partial',
          missingSources: [],
          unsupportedFormats: [],
          limitations: ['Static limitation'],
        },
        diagnostics: [
          { severity: 'info', code: 'external_symlink_boundary', provider: 'codex', message: 'Skipped external symlink' },
        ],
      },
    },
  };
}

test('parseWebviewMessage enforces strict allowlist and rejects malformed/untrusted messages', () => {
  assert.deepEqual(parseWebviewMessage({ type: 'ready', surface: 'sidebar' }), { type: 'ready', surface: 'sidebar' });
  assert.deepEqual(parseWebviewMessage({ type: 'selectProvider', provider: 'claude' }), {
    type: 'selectProvider',
    provider: 'claude',
  });
  assert.deepEqual(parseWebviewMessage({ type: 'switchDashboardView', view: 'auditor' }), {
    type: 'switchDashboardView',
    view: 'auditor',
  });
  assert.deepEqual(parseWebviewMessage({ type: 'openDashboard', view: 'observatory' }), {
    type: 'openDashboard',
    view: 'observatory',
  });
  assert.deepEqual(parseWebviewMessage({ type: 'runAudit', providers: ['codex', 'codex'] }), {
    type: 'runAudit',
    providers: ['codex'],
  });
  assert.deepEqual(parseWebviewMessage({ type: 'openAuditReport', format: 'markdown' }), {
    type: 'openAuditReport',
    format: 'markdown',
  });
  assert.deepEqual(parseWebviewMessage({ type: 'openSettings' }), { type: 'openSettings' });
  // 32K wheel grid: on-grid moves one step, off-grid snaps first, floor at 32K, unset starts from context
  assert.equal(stepContextBudget(256_000, null, 1), 288_000);
  assert.equal(stepContextBudget(256_000, null, -1), 224_000);
  assert.equal(stepContextBudget(120_000, null, 1), 128_000);
  assert.equal(stepContextBudget(120_000, null, -1), 96_000);
  assert.equal(stepContextBudget(32_000, null, -1), 32_000);
  assert.equal(stepContextBudget(null, 399_700, 1), 416_000);
  assert.equal(stepContextBudget(null, null, 1), 32_000);
  assert.equal(stepContextBudget(9_984_000, null, 1), 9_984_000);
  assert.equal(stepContextBudget(192_000, null, 1, 200_000), 200_000);
  assert.equal(stepContextBudget(200_000, null, 1, 200_000), 200_000);
  assert.equal(stepContextBudget(200_000, null, -1, 200_000), 192_000);
  assert.deepEqual(parseWebviewMessage({ type: 'setContextBudget', tokens: 288_000 }), { type: 'setContextBudget', tokens: 288_000 });
  assert.equal(parseWebviewMessage({ type: 'setContextBudget', tokens: 999 }), undefined);
  assert.equal(parseWebviewMessage({ type: 'setContextBudget', tokens: 1.5e3 + 0.5 }), undefined);
  assert.equal(parseWebviewMessage({ type: 'setContextBudget', tokens: '64000' }), undefined);
  assert.equal(parseWebviewMessage({ type: 'setContextBudget', tokens: 1e9 }), undefined);
  assert.deepEqual(parseWebviewMessage({ type: 'promptContextBudget' }), {
    type: 'promptContextBudget',
  });

  // Invalid / hostile payloads must be rejected
  assert.equal(parseWebviewMessage(null), undefined);
  assert.equal(parseWebviewMessage([]), undefined);
  assert.equal(parseWebviewMessage({ type: 'execCommand', cmd: 'rm -rf' }), undefined);
  assert.deepEqual(parseWebviewMessage({ type: 'selectProvider', provider: 'antigravity' }), {
    type: 'selectProvider',
    provider: 'antigravity',
  });
  assert.equal(parseWebviewMessage({ type: 'selectProvider', provider: 'unknown_provider' }), undefined);
  assert.equal(parseWebviewMessage({ type: 'ready', surface: 'other' }), undefined);
  assert.equal(parseWebviewMessage({ type: 'runAudit', providers: [] }), undefined);
  assert.equal(parseWebviewMessage({ type: 'runAudit', providers: ['codex', 'claude', 'extra'] }), undefined);
  assert.equal(parseWebviewMessage({ type: 'openAuditReport', format: 'html' }), undefined);
});

test('CSP and webview HTML builder enforce strict zero-network, nonced ES module policy and escaping', () => {
  const nonce = createNonce();
  assert.ok(nonce.length >= 16);
  const csp = buildContentSecurityPolicy('vscode-webview://test', nonce);
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("connect-src 'none'"));
  assert.ok(csp.includes("base-uri 'none'"));
  assert.ok(csp.includes("form-action 'none'"));
  assert.ok(csp.includes(`script-src 'nonce-${nonce}' vscode-webview://test`));
  assert.equal(csp.includes('unsafe-inline'), false);
  assert.equal(csp.includes('unsafe-eval'), false);

  const html = renderWebviewHtml({
    cspSource: 'vscode-webview://test',
    nonce,
    scriptUri: 'vscode-webview://test/out/webview/webview/main.js',
    styleUris: ['vscode-webview://test/media/tokens.css'],
    title: 'Sentra <"HUD">',
    surface: 'dashboard',
  });
  assert.ok(html.includes('<script type="module" nonce='));
  assert.ok(html.includes('data-surface="dashboard"'));
  assert.ok(html.includes('Sentra &lt;&quot;HUD&quot;&gt;'));
});

test('viewmodel projections distinguish zero, unavailable, partial, stale, Claude window N/A, and agentic turnPhase', () => {
  const nowMs = 1_700_000_000_000;
  const claudeBase = createInitialProviderSnapshot('claude', nowMs);
  const claudeSnap: ProviderObservatorySnapshot = {
    ...claudeBase,
    identity: {
      ...claudeBase.identity,
      status: 'runtime_idle',
      activityEvidence: 'runtime_process',
      runtimePresent: true,
      runtimePid: 4242,
      runtimeStatus: 'idle',
      sessionId: 'claude:s-1',
      nativeSessionId: 's-1',
      currentModel: 'claude-sonnet',
      selectionReason: 'runtime_workspace',
      ambiguous: true,
      candidateCount: 2,
    },
    coverage: {
      ...claudeBase.coverage,
      level: 'partial',
      sourceKind: 'inferences',
      inferencesTotal: 10,
      inferencesWithPartialTokens: 1,
      notes: ['context_window_unavailable'],
    },
    usage: {
      ...claudeBase.usage,
      total: {
        totalInputTokens: 10_000,
        cacheReadTokens: 7_000,
        // cacheWriteTokens omitted (undefined) -> must stay null, NEVER 0, and trigger partial partition
        uncachedInputTokens: 2_000,
        outputTokens: 0, // explicit observed zero
        inferenceCount: 10,
        partialCount: 1,
        isPartial: true,
      },
    },
    context: {
      series: [],
      compactions: [],
      currentContextTokens: 45_000,
      isCurrentContextFromLatestInference: true,
      // contextWindowTokens intentionally undefined for Claude
    },
    burnRate: {
      windowMinutes: 5,
      evaluatedAtMs: nowMs,
      scope: 'session_total',
      inputTokensPerMin: 0, // explicit observed zero
      inferencesPerMin: 0,
      inferencesInWindow: 0,
      windowCoverage: 'full',
      missingTimestampCount: 0,
      previousWindow: { inferencesInWindow: 0, windowCoverage: 'unavailable' },
    },
    subscription: {
      provider: 'claude',
      scope: 'provider_account',
      freshness: 'stale',
      cached: {
        isCached: true,
        isVerifiedRealTime: false,
        fetchedAtMs: nowMs - 20 * 60_000,
        ageMs: 20 * 60_000,
        staleThresholdMs: 15 * 60_000,
        isStale: true,
        windows: [{ windowId: 'five_hour', usedPercent: 85, remainingPercent: 15, resetPassedWithoutNewObservation: false }],
      },
    },
  };

  const alerts: PreventiveAlert[] = [
    {
      id: 'claude:session:agentic_intensity',
      ruleId: 'agentic_intensity',
      provider: 'claude',
      scope: 'session',
      state: 'active',
      severity: 'warning',
      observedValue: 36,
      threshold: 30,
      unit: 'inferences',
      updatedAtMs: nowMs,
      evidence: { inferencesInTurn: 36, turnPhase: 'completed', turnStatus: 'completed' },
      coverage: { evaluable: true, status: 'partial' },
      summary: 'Observed 36 direct primary-session inferences in the last completed user turn.',
    },
    {
      id: 'claude:session:context_pressure',
      ruleId: 'context_pressure',
      provider: 'claude',
      scope: 'session',
      state: 'not_evaluable',
      updatedAtMs: nowMs,
      evidence: {},
      coverage: { evaluable: false, status: 'unavailable', reason: 'context_window_unavailable' },
      summary: 'Context window capacity is not observed for this session.',
    },
  ];

  const obs = makeObsSnapshot(undefined, claudeSnap, nowMs);
  const mon = makeMonSnapshot([], alerts, nowMs);
  const dash = buildDashboardViewModel(obs, mon, 'claude', 'observatory', { status: 'idle' });

  // Claude window capacity MUST stay null (never invented)
  assert.ok(dash.context && dash.identity);
  assert.equal(dash.context.windowTokens, null);
  assert.equal(dash.context.occupancyPercent, null);
  assert.equal(dash.context.windowUnavailableReason, 'WINDOW N/A · NOT CONFIGURED');

  // Ambiguous selection & runtime_idle surfaced explicitly on Dashboard
  assert.equal(dash.identity.ambiguous, true);
  assert.equal(dash.identity.status, 'runtime_idle');
  assert.equal('burnRate' in dash, false);
  assert.equal('subscription' in dash, false);
  assert.equal('inputDistribution' in dash, false);

  // Agentic intensity on completed turn carries explicit 'last completed turn' label
  const agAlert = dash.alerts.find((a) => a.ruleId === 'agentic_intensity');
  assert.equal(agAlert?.turnPhase, 'completed');
  assert.equal(agAlert?.turnPhaseLabel, 'last completed turn');

  // Sidebar focuses on operational monitoring: context, burn rate, stale quota, agentic activity (zero ATTENTION REQUIRED / Auditor bloat)
  const sb = buildSidebarViewModel(obs, mon, 'claude', 40_000);
  assert.ok(sb.series && sb.context && sb.burnRate && sb.subscription && sb.agenticActivity && sb.identity);
  assert.equal(sb.series.rawPointCount, 0);
  assert.equal(sb.context.budgetTokens, 40_000);
  assert.equal(sb.context.budgetPercent, 112.5);
  assert.equal(sb.context.overBudget, true);
  assert.equal(sb.context.pressureAlert?.state, 'not_evaluable');
  assert.equal(sb.context.pressureAlert?.reason, 'context_window_unavailable');
  assert.equal(sb.burnRate.inputPerMin, 0);
  assert.equal(sb.burnRate.previous.inputPerMin, null);
  assert.equal(sb.subscription.freshness, 'stale');
  assert.equal(sb.subscription.windows[0]?.isStale, true);
  assert.equal('activeAlerts' in sb, false);
  assert.equal('notEvaluableCount' in sb, false);
  assert.equal('lastTurn' in sb, false);
  assert.equal(sb.agenticActivity.agenticIntensity?.state, 'active');
  assert.equal(sb.agenticActivity.agenticIntensity?.severity, 'warning');
  assert.equal(sb.agenticActivity.turnPhaseLabel, 'latest observed turn');
  assert.equal(sb.agenticActivity.cacheReadTokens5m, null);
  assert.equal(sb.agenticActivity.cacheReadSharePercent, null);
  assert.equal(sb.agenticActivity.hasInputInWindow, false);
  assert.equal(sb.identity.workspaceMatch, 'unknown');
  assert.equal('auditStatus' in sb, false);

  // Verify explicit workspace mismatch and historical fallback detection
  const mismatchedCodex = createInitialProviderSnapshot('codex', nowMs);
  mismatchedCodex.identity.workspace = 'f:\\OtherProject';
  mismatchedCodex.identity.selectionReason = 'most_recent';
  mismatchedCodex.identity.status = 'idle';
  const sbMismatch = buildSidebarViewModel(
    makeObsSnapshot(mismatchedCodex, claudeSnap, nowMs),
    mon,
    'codex'
  );
  assert.ok(sbMismatch.identity);
  assert.equal(sbMismatch.identity.workspaceMatch, 'mismatched');
  assert.equal(sbMismatch.identity.isHistoricalSession, true);

  // Sidebar series is the raw tail of the last 100 inferences: undecimated, re-indexed, no compaction markers
  const longCodex = createInitialProviderSnapshot('codex', nowMs);
  longCodex.context = {
    ...longCodex.context,
    series: Array.from({ length: 250 }, (_, i) => ({ inferenceId: `i${i}`, totalInputTokens: 1_000 + i })),
    compactions: [{ eventId: 'c1', afterInferenceIndex: 200 }],
  };
  const sbLong = buildSidebarViewModel(makeObsSnapshot(longCodex, claudeSnap, nowMs), mon, 'codex');
  assert.ok(sbLong.series);
  assert.equal(sbLong.series.rawPointCount, 100);
  assert.equal(sbLong.series.wasDownsampled, false);
  assert.equal(sbLong.series.compactions.length, 0);
  assert.equal(sbLong.series.points[0]?.totalInputTokens, 1_150);
  assert.equal(sbLong.series.points[99]?.index, 99);
});

test('PF-006: Agentic Activity and contextual alerting isolate Dashboard-only rules and distinguish zero vs absent vs not_evaluable', () => {
  const nowMs = 1_700_000_000_000;
  const base = createInitialProviderSnapshot('codex', nowMs);
  const snap: ProviderObservatorySnapshot = {
    ...base,
    identity: { ...base.identity, status: 'active', sessionId: 'codex:s-pf006', nativeSessionId: 's-pf006' },
    agentic: {
      directInferenceCount: 34,
      totalInferenceCount: 34,
      userTurnCount: 2,
      latestTurnId: 't-2',
      latestTurnStatus: 'completed',
      inferencesInLatestTurn: 34,
      subagentCount: 0,
      subagents: [],
    },
    context: {
      series: [],
      compactions: [],
      currentContextTokens: 215_000,
      isCurrentContextFromLatestInference: true,
      contextWindowTokens: 256_000,
      contextOccupancyPercent: 84.0,
    },
    burnRate: {
      windowMinutes: 5,
      evaluatedAtMs: nowMs,
      scope: 'session_total',
      inputTokensPerMin: 1_200_000,
      cacheReadTokensPerMin: 1_020_000,
      inferencesPerMin: 6,
      inferencesInWindow: 30,
      windowCoverage: 'full',
      missingTimestampCount: 0,
      previousWindow: { inputTokensPerMin: 200_000, inferencesPerMin: 2, inferencesInWindow: 10, windowCoverage: 'full' },
    },
    subscription: {
      provider: 'codex',
      scope: 'provider_account',
      freshness: 'observed',
      categories: [
        {
          categoryKey: 'codex',
          windows: [
            { windowId: '5h', usedPercent: 96, remainingPercent: 4, windowMinutes: 300, lastObservedAtMs: nowMs - 10_000, ageMs: 10_000, resetPassedWithoutNewObservation: false },
            { windowId: '7d', usedPercent: 82, remainingPercent: 18, windowMinutes: 10080, lastObservedAtMs: nowMs - 10_000, ageMs: 10_000, resetPassedWithoutNewObservation: false },
          ],
          recentTrend: [],
        },
      ],
    },
  };

  const alerts: PreventiveAlert[] = [
    { id: 'c:cp', ruleId: 'context_pressure', provider: 'codex', scope: 'session', state: 'resolved', updatedAtMs: nowMs, evidence: {}, coverage: { evaluable: true, status: 'complete' }, summary: 'Below threshold' },
    { id: 'c:cg', ruleId: 'context_growth', provider: 'codex', scope: 'session', state: 'active', severity: 'critical', observedValue: 90_000, threshold: 80_000, unit: 'tokens', updatedAtMs: nowMs, evidence: {}, coverage: { evaluable: true, status: 'complete' }, summary: 'Fast growth' },
    { id: 'c:ca', ruleId: 'consumption_acceleration', provider: 'codex', scope: 'session', state: 'active', severity: 'critical', observedValue: 6.0, threshold: 4.0, unit: 'ratio', updatedAtMs: nowMs, evidence: {}, coverage: { evaluable: true, status: 'full' }, summary: 'Rate spike' },
    { id: 'c:ai', ruleId: 'agentic_intensity', provider: 'codex', scope: 'session', state: 'active', severity: 'warning', observedValue: 34, threshold: 30, unit: 'inferences', updatedAtMs: nowMs, evidence: { turnPhase: 'completed' }, coverage: { evaluable: true, status: 'complete' }, summary: '34 inf in last completed turn' },
    { id: 'c:rcp', ruleId: 'repeated_context_processing', provider: 'codex', scope: 'session', state: 'active', severity: 'critical', observedValue: 5_100_000, threshold: 5_000_000, unit: 'tokens', updatedAtMs: nowMs, evidence: {}, coverage: { evaluable: true, status: 'full' }, summary: '5.1M cache read' },
    { id: 'c:q5', ruleId: 'quota_pressure', provider: 'codex', scope: 'account', quotaCategory: 'codex', quotaWindowId: '5h', state: 'active', severity: 'critical', observedValue: 96, threshold: 95, unit: 'percent', updatedAtMs: nowMs, evidence: {}, coverage: { evaluable: true, status: 'observed' }, summary: '5h at 96%' },
    { id: 'c:q7', ruleId: 'quota_pressure', provider: 'codex', scope: 'account', quotaCategory: 'codex', quotaWindowId: '7d', state: 'active', severity: 'warning', observedValue: 82, threshold: 80, unit: 'percent', updatedAtMs: nowMs, evidence: {}, coverage: { evaluable: true, status: 'observed' }, summary: '7d at 82%' },
  ];

  const obs = makeObsSnapshot(snap, undefined, nowMs, undefined, ['codex']);
  const mon = makeMonSnapshot(alerts, [], nowMs);
  const sb = buildSidebarViewModel(obs, mon, 'codex', 256_000);
  const dash = buildDashboardViewModel(obs, mon, 'codex', 'observatory', { status: 'idle' }, 256_000);
  const bar = buildStatusBarState(obs, mon);

  // context_growth does NOT bleed into context.pressureAlert (stays resolved!)
  assert.equal(sb.context?.pressureAlert?.state, 'resolved');
  assert.equal(sb.context?.pressureAlert?.severity, undefined);
  // consumption_acceleration does NOT bleed into burnRate, while ratio stays intact
  assert.equal(sb.burnRate?.ratio, 6);
  assert.equal('alertSeverity' in (sb.burnRate ?? {}), false);
  // quota_pressure attached per window
  assert.equal(sb.subscription?.windows[0]?.alertSeverity, 'critical');
  assert.equal(sb.subscription?.windows[1]?.alertSeverity, 'warning');
  // agenticActivity canonical 5m volume, share, and both rules
  assert.equal(sb.agenticActivity?.inferencesInCurrentTurn, 34);
  assert.equal(sb.agenticActivity?.turnPhase, 'completed');
  assert.equal(sb.agenticActivity?.cacheReadTokens5m, 5_100_000);
  assert.equal(sb.agenticActivity?.cacheReadSharePercent, 85);
  assert.equal(sb.agenticActivity?.agenticIntensity?.severity, 'warning');
  assert.equal(sb.agenticActivity?.repeatedContext?.severity, 'critical');
  // Dashboard ledger and Status Bar retain ALL rules intact
  assert.equal(dash.alerts.length, 7);
  assert.ok(bar.text.includes('4 CRIT'));
  assert.ok(bar.text.includes('2'));

  // Observed zero vs no-input share vs unavailable
  const idleZero: ProviderObservatorySnapshot = {
    ...snap,
    agentic: { ...snap.agentic, latestTurnStatus: 'started', inferencesInLatestTurn: 0 },
    burnRate: { ...snap.burnRate, inputTokensPerMin: 0, cacheReadTokensPerMin: 0, inferencesPerMin: 0, inferencesInWindow: 0 },
  };
  const sbZero = buildSidebarViewModel(makeObsSnapshot(idleZero, undefined, nowMs, undefined, ['codex']), makeMonSnapshot([], [], nowMs), 'codex');
  assert.equal(sbZero.agenticActivity?.inferencesInCurrentTurn, 0);
  assert.equal(sbZero.agenticActivity?.cacheReadTokens5m, 0);
  assert.equal(sbZero.agenticActivity?.cacheReadSharePercent, null);
  assert.equal(sbZero.agenticActivity?.hasInputInWindow, false);

  // Active traffic with 0% cache read -> observed 0% share (NOT null)
  const zeroCacheActive: ProviderObservatorySnapshot = {
    ...snap,
    burnRate: { ...snap.burnRate, inputTokensPerMin: 100_000, cacheReadTokensPerMin: 0 },
  };
  const sbZeroShare = buildSidebarViewModel(makeObsSnapshot(zeroCacheActive, undefined, nowMs, undefined, ['codex']), makeMonSnapshot([], [], nowMs), 'codex');
  assert.equal(sbZeroShare.agenticActivity?.cacheReadTokens5m, 0);
  assert.equal(sbZeroShare.agenticActivity?.cacheReadSharePercent, 0);
  assert.equal(sbZeroShare.agenticActivity?.hasInputInWindow, true);

  // Signature changes when agenticActivity or pressureAlert changes
  const sig1 = sidebarViewModelSignature(sb);
  const sig2 = sidebarViewModelSignature(sbZero);
  assert.notEqual(sig1, sig2);
});

test('buildStatusBarState aggregates both providers, prioritizes Critical, and never marks partial/not-evaluable as nominal', () => {
  const nowMs = 1_700_000_000_000;
  // 1. Initializing
  assert.equal(buildStatusBarState(makeObsSnapshot(), makeMonSnapshot()).text, 'SENTRA · INIT');

  // 2. Partial coverage + 0 active alerts -> NEVER reports verified nominal
  const codexPartial = createInitialProviderSnapshot('codex', nowMs);
  codexPartial.identity.status = 'recent';
  codexPartial.coverage.level = 'partial';
  const claudeUnavailable = createInitialProviderSnapshot('claude', nowMs);
  claudeUnavailable.identity.status = 'unavailable';
  const sbPartial = buildStatusBarState(
    makeObsSnapshot(codexPartial, claudeUnavailable, nowMs),
    makeMonSnapshot(
      [
        {
          id: 'c:1',
          ruleId: 'context_pressure',
          provider: 'codex',
          scope: 'session',
          state: 'resolved',
          updatedAtMs: nowMs,
          evidence: {},
          coverage: { evaluable: true, status: 'partial' },
          summary: 'ok',
        },
      ],
      [],
      nowMs
    )
  );
  assert.equal(sbPartial.isCritical, false);
  assert.equal(sbPartial.text, 'SENTRA · □ 0 ACT (PARTIAL)');

  // 3. Warning on Claude + Critical on Codex -> Critical priority with isCritical=true
  const critAlert: PreventiveAlert = {
    id: 'codex:session:context_pressure',
    ruleId: 'context_pressure',
    provider: 'codex',
    scope: 'session',
    state: 'active',
    severity: 'critical',
    observedValue: 93,
    threshold: 90,
    unit: 'percent',
    updatedAtMs: nowMs,
    evidence: {},
    coverage: { evaluable: true, status: 'complete' },
    summary: 'high',
  };
  const warnAlert: PreventiveAlert = {
    id: 'claude:session:agentic_intensity',
    ruleId: 'agentic_intensity',
    provider: 'claude',
    scope: 'session',
    state: 'active',
    severity: 'warning',
    observedValue: 35,
    threshold: 30,
    unit: 'inferences',
    updatedAtMs: nowMs,
    evidence: { turnPhase: 'completed' },
    coverage: { evaluable: true, status: 'partial' },
    summary: 'warn',
  };
  const claudeActive = createInitialProviderSnapshot('claude', nowMs);
  claudeActive.identity.status = 'recent';
  const sbCrit = buildStatusBarState(
    makeObsSnapshot(codexPartial, claudeActive, nowMs, undefined, ['codex', 'claude']),
    makeMonSnapshot([critAlert], [warnAlert], nowMs)
  );
  assert.equal(sbCrit.isCritical, true);
  assert.equal(sbCrit.text, 'SENTRA · × 1 CRIT ▲ 1');

  // 4. Warning only -> monochrome (isCritical=false)
  const sbWarn = buildStatusBarState(
    makeObsSnapshot(codexPartial, claudeActive, nowMs, undefined, ['codex', 'claude']),
    makeMonSnapshot([], [warnAlert], nowMs)
  );
  assert.equal(sbWarn.isCritical, false);
  assert.equal(sbWarn.text, 'SENTRA · ▲ 1 WARN');
});

test('downsampleContextSeries handles 6,500+ points deterministically while preserving peaks, compactions, model changes, and discontinuities', () => {
  const N = 6_500;
  const series: ContextPoint[] = [];
  for (let i = 0; i < N; i += 1) {
    const model = i < 3_000 ? 'model-a' : 'model-b';
    if (i === 1_234) {
      // Discontinuity: missing input tokens
      series.push({ inferenceId: `inf-${i}`, model, cumulativeTotalTokens: i * 100 });
    } else if (i === 4_567) {
      // Discontinuity: server-side multi-iteration aggregated
      series.push({ inferenceId: `inf-${i}`, model, isAggregatedServerSide: true, cumulativeTotalTokens: i * 100 });
    } else {
      const val = i === 2_500 ? 198_500 : i === 5_000 ? 1_200 : 20_000 + (i % 50) * 1_000;
      series.push({
        inferenceId: `inf-${i}`,
        timestampMs: 1_700_000_000_000 + i * 1000,
        totalInputTokens: val,
        cacheReadTokens: Math.floor(val * 0.7),
        model,
        cumulativeTotalTokens: (i + 1) * 5_000,
      });
    }
  }
  const compactions: CompactionMarker[] = [
    { eventId: 'comp-1', afterInferenceIndex: 2_500, preTokens: 198_500, postTokens: 40_000, trigger: 'auto' },
  ];

  const dec1 = downsampleContextSeries(series, compactions, 400);
  const dec2 = downsampleContextSeries(series, compactions, 400);
  // Reference-cached O(1) hit returns exact same object
  assert.equal(dec1, dec2);
  assert.equal(dec1.rawPointCount, N);
  assert.equal(dec1.wasDownsampled, true);
  assert.ok(dec1.renderedPointCount <= 430 && dec1.renderedPointCount >= 100);

  const idxSet = new Set(dec1.points.map((p) => p.index));
  // Temporal extremes
  assert.equal(idxSet.has(0), true);
  assert.equal(idxSet.has(N - 1), true);
  // Peak and valley
  assert.equal(idxSet.has(2_500), true);
  assert.equal(idxSet.has(5_000), true);
  // Compaction boundary
  assert.equal(idxSet.has(2_501), true);
  // Model change boundary
  assert.equal(idxSet.has(2_999), true);
  assert.equal(idxSet.has(3_000), true);
  assert.equal(dec1.points.find((p) => p.index === 3_000)?.isModelChange, true);
  // Both discontinuities preserved with null totalInputTokens
  const d1 = dec1.points.find((p) => p.index === 1_234);
  assert.equal(d1?.isDiscontinuity, true);
  assert.equal(d1?.totalInputTokens, null);
  const d2 = dec1.points.find((p) => p.index === 4_567);
  assert.equal(d2?.isDiscontinuity, true);
  assert.equal(d2?.isAggregatedServerSide, true);
  assert.equal(d2?.totalInputTokens, null);
});

test('SentraUiCore synchronizes provider, suppresses hidden updates, rehydrates on reopen, and guards async audit on workspace change/dispose', async () => {
  let obsSnap = makeObsSnapshot(undefined, undefined, undefined, undefined, ['codex', 'claude', 'antigravity']);
  let monSnap = makeMonSnapshot();
  const obsListeners = new Set<() => void>();
  const monListeners = new Set<() => void>();
  let workspace: string | undefined = 'f:\\Sentra';
  let auditCalls = 0;
  let resolveAudit: ((r: HarnessAuditReport) => void) | undefined;
  const openedReports: Array<{ format: string; len: number }> = [];
  let lastStatusBar: StatusBarState | undefined;

  let clock = 1_700_000_000_000;
  const core = new SentraUiCore({
    observatory: {
      getSnapshot: () => obsSnap,
      onDidUpdate: (cb) => {
        obsListeners.add(() => cb(obsSnap));
        return () => obsListeners.clear();
      },
      refresh: async () => obsSnap,
    },
    monitor: {
      getSnapshot: () => monSnap,
      onDidUpdate: (cb) => {
        monListeners.add(() => cb(monSnap));
        return () => monListeners.clear();
      },
    },
    runAudit: () => {
      auditCalls += 1;
      return new Promise<HarnessAuditReport>((resolve) => {
        resolveAudit = resolve;
      });
    },
    openFormattedReport: async (content, format) => {
      openedReports.push({ format, len: content.length });
    },
    openDashboardSurface: () => {},
    statusBar: {
      apply: (s) => {
        lastStatusBar = s;
      },
    },
    getWorkspacePath: () => workspace,
    nowMs: () => clock,
  });

  // Deterministic initial provider = 'codex', Auditor strictly idle (never auto-runs)
  assert.equal(core.getSelectedProvider(), 'codex');
  assert.equal(auditCalls, 0);
  assert.equal(core.getAuditState().status, 'idle');
  assert.equal(lastStatusBar?.text, 'SENTRA · INIT');

  // Attach visible Sidebar & hidden Dashboard
  let sbVisible = true;
  let dashVisible = false;
  const sbMessages: HostToWebviewMessage[] = [];
  const dashMessages: HostToWebviewMessage[] = [];
  const sbSink: WebviewSink = {
    get visible() {
      return sbVisible;
    },
    postMessage: (m) => {
      sbMessages.push(m);
    },
  };
  const dashSink: WebviewSink = {
    get visible() {
      return dashVisible;
    },
    postMessage: (m) => {
      dashMessages.push(m);
    },
  };

  core.attachSidebar(sbSink);
  core.attachDashboard(dashSink, 'observatory');
  await core.handleRawMessage({ type: 'ready', surface: 'sidebar' }, 'sidebar');
  await core.handleRawMessage({ type: 'ready', surface: 'dashboard' }, 'dashboard');

  // Visible sidebar received 1 update; hidden dashboard received 0 updates
  assert.equal(sbMessages.length, 1);
  assert.equal(dashMessages.length, 0);

  // Provider switch from sidebar updates authoritative state; hidden dashboard still receives 0 messages
  await core.handleRawMessage({ type: 'selectProvider', provider: 'claude' }, 'sidebar');
  assert.equal(core.getSelectedProvider(), 'claude');
  assert.equal(sbMessages.length, 2);
  assert.equal(dashMessages.length, 0);

  // Reveal dashboard -> immediately hydrates with synchronized provider ('claude')
  dashVisible = true;
  core.onDashboardVisibilityChanged();
  assert.equal(dashMessages.length, 1);
  assert.equal(dashMessages[0]?.type, 'dashboardState');
  if (dashMessages[0]?.type === 'dashboardState') {
    assert.equal(dashMessages[0].payload.selectedProvider, 'claude');
  }

  // Switching to auditor view does NOT auto-run audit
  await core.handleRawMessage({ type: 'switchDashboardView', view: 'auditor' }, 'dashboard');
  assert.equal(auditCalls, 0);

  // Start audit, then change workspace BEFORE it completes -> async completion must be discarded!
  const p1 = core.triggerAudit(['codex']);
  assert.equal(auditCalls, 1);
  assert.equal(core.getAuditState().status, 'running');
  workspace = 'f:\\OtherWorkspace';
  core.onWorkspaceChanged();
  assert.equal(core.getAuditState().status, 'cleared');

  // Now resolve the stale audit -> must NOT repopulate completed state!
  clock += 500;
  resolveAudit!(makeFakeAuditReport('f:\\Sentra'));
  const res1 = await p1;
  assert.equal(res1, undefined);
  assert.equal(core.getAuditState().status, 'cleared');
  assert.equal(await core.openCachedAuditReport('markdown'), false);

  // Run fresh audit on current workspace -> completes and opens cached report without re-running
  const p2 = core.triggerAudit(['codex']);
  assert.equal(auditCalls, 2);
  clock += 350;
  resolveAudit!(makeFakeAuditReport('f:\\OtherWorkspace'));
  const res2 = await p2;
  assert.ok(res2);
  const st = core.getAuditState();
  assert.equal(st.status, 'completed');
  if (st.status === 'completed') {
    assert.equal(st.summary.durationMs, 350);
  }
  assert.equal(await core.openCachedAuditReport('markdown'), true);
  assert.equal(await core.openCachedAuditReport('json'), true);
  assert.equal(auditCalls, 2); // Zero re-runs!
  assert.equal(openedReports.length, 2);

  // Workspace change invalidates completed audit
  workspace = 'f:\\ThirdWorkspace';
  core.onWorkspaceChanged();
  assert.equal(core.getAuditState().status, 'cleared');
  assert.equal(await core.openCachedAuditReport('markdown'), false);

  // Async audit completing AFTER dispose() must be discarded
  const p3 = core.triggerAudit(['codex']);
  core.dispose();
  resolveAudit!(makeFakeAuditReport('f:\\ThirdWorkspace'));
  const res3 = await p3;
  assert.equal(res3, undefined);
  assert.notEqual(core.getAuditState().status, 'completed');
});

test('buildAuditSummaryViewModel preserves all 3 footprint axes and overlap classes without full inventory', () => {
  const report = makeFakeAuditReport();
  const vm = buildAuditSummaryViewModel(report, 1234.6);
  assert.equal(vm.durationMs, 1235);
  assert.equal(vm.sections.length, 1);
  const sec = vm.sections[0]!;
  assert.equal(sec.componentsTotal, 3);
  assert.equal(sec.staticFootprint.uniqueFileBytes, 1024);
  assert.equal(sec.declaredFootprint.standalone, 2);
  assert.equal(sec.runtimeFootprint.codexAdditionalToolsCount, 2);
  assert.equal(sec.overlapsTotal, 1);
  assert.equal(sec.overlapsByKind[0]?.kind, 'identifier_collision');
  assert.equal(sec.runtimeEvidence.workspaceMatch, 'matched');
  assert.equal(sec.runtimeEvidence.configModifiedAfterSession, true);
  assert.equal('inventory' in sec, false);
});

test('computeContextBudgetMetrics handles below/exact/above limit, retrospective changes, disabled budget, unknown window, partial/aggregated exclusions, and WeakMap cache', () => {
  const mkCtx = (points: ContextPoint[], currentContextTokens?: number, isLatest = true): ContextEvolution => ({
    series: points,
    compactions: [],
    ...(currentContextTokens !== undefined ? { currentContextTokens } : {}),
    isCurrentContextFromLatestInference: isLatest,
    // Intentionally undefined contextWindowTokens (Claude Code scenario)
  });

  // 1. Disabled budget (null / < 1000)
  const basePoints: ContextPoint[] = [
    { inferenceId: 'i1', totalInputTokens: 80_000 },   // below 100K
    { inferenceId: 'i2', totalInputTokens: 100_000 },  // exact at 100K -> 0 excess, NOT overBudget
    { inferenceId: 'i3', totalInputTokens: 150_000 },  // above 100K -> +50K excess
    { inferenceId: 'i4', totalInputTokens: 170_000 },  // above 100K -> +70K excess
  ];
  const ctx = mkCtx(basePoints, 170_000);
  const disabled = computeContextBudgetMetrics(ctx, null);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.coverage, 'disabled');
  assert.equal(disabled.cumulativeExcessTokens, null);
  assert.equal(disabled.theoreticalInputReductionPercent, null);

  // 2. Enabled budget = 100_000: observed = 500K, cumExcess = 120K, capped = 380K, theoretical reduction = 24.0%
  const m100 = computeContextBudgetMetrics(ctx, 100_000);
  assert.equal(m100.enabled, true);
  assert.equal(m100.budgetTokens, 100_000);
  assert.equal(m100.currentContextTokens, 170_000);
  assert.equal(m100.currentExcessTokens, 70_000);
  assert.equal(m100.overBudget, true);
  assert.equal(m100.observedInputTokens, 500_000);
  assert.equal(m100.cumulativeExcessTokens, 120_000);
  assert.equal(m100.hypotheticalCappedInputTokens, 380_000);
  assert.equal(m100.theoreticalInputReductionPercent, 24.0);
  assert.equal(m100.includedInferenceCount, 4);
  assert.equal(m100.excludedInferenceCount, 0);
  assert.equal(m100.overBudgetInferenceCount, 2);
  assert.equal(m100.coverage, 'complete');

  // Cache hit: identical (series, budget) returns exact same object reference (zero recomputation on idle ticks)
  assert.equal(computeContextBudgetMetrics(ctx, 100_000), m100);

  // 3. Retrospective budget change on same session: 170_000 -> exact at limit for current (excess = 0, overBudget = false)
  const m170 = computeContextBudgetMetrics(ctx, 170_000);
  assert.equal(m170.currentExcessTokens, 0);
  assert.equal(m170.overBudget, false);
  assert.equal(m170.cumulativeExcessTokens, 0);
  assert.equal(m170.hypotheticalCappedInputTokens, 500_000);
  assert.equal(m170.theoreticalInputReductionPercent, 0);

  // 4. Full un-decimated series (> 500 points, exceeding chart decimation target) computed exactly
  const bigSeries: ContextPoint[] = [];
  for (let i = 0; i < 600; i += 1) {
    bigSeries.push({ inferenceId: `b-${i}`, totalInputTokens: 120_000 });
  }
  const mBig = computeContextBudgetMetrics(mkCtx(bigSeries, 120_000), 100_000);
  assert.equal(mBig.includedInferenceCount, 600);
  assert.equal(mBig.observedInputTokens, 72_000_000);
  assert.equal(mBig.cumulativeExcessTokens, 12_000_000);
  assert.equal(mBig.hypotheticalCappedInputTokens, 60_000_000);
  assert.equal(mBig.theoreticalInputReductionPercent, 16.7);

  // 5. Partial / missing / server-side aggregated points excluded cleanly with explicit `partial` coverage
  const partialPts: ContextPoint[] = [
    { inferenceId: 'p1', totalInputTokens: 150_000 },
    { inferenceId: 'p2', isAggregatedServerSide: true },
    { inferenceId: 'p3' }, // missing totalInputTokens
    { inferenceId: 'p4', totalInputTokens: 50_000 },
  ];
  const mPartial = computeContextBudgetMetrics(mkCtx(partialPts, 50_000), 100_000);
  assert.equal(mPartial.includedInferenceCount, 2);
  assert.equal(mPartial.excludedInferenceCount, 2);
  assert.equal(mPartial.observedInputTokens, 200_000);
  assert.equal(mPartial.cumulativeExcessTokens, 50_000);
  assert.equal(mPartial.theoreticalInputReductionPercent, 25.0);
  assert.equal(mPartial.coverage, 'partial');

  // 6. All observations missing/aggregated -> `unavailable`
  const mUnavail = computeContextBudgetMetrics(
    mkCtx([{ inferenceId: 'u1', isAggregatedServerSide: true }], undefined, false),
    100_000
  );
  assert.equal(mUnavail.coverage, 'unavailable');
  assert.equal(mUnavail.observedInputTokens, null);
  assert.equal(mUnavail.theoreticalInputReductionPercent, null);
});

test('SentraUiCore manages independent per-provider Context Budgets and updates UI immediately on config/session change without restart', async () => {
  const nowMs = 1_700_000_000_000;
  const codexSnap = createInitialProviderSnapshot('codex', nowMs);
  codexSnap.identity.status = 'recent';
  codexSnap.context = {
    series: [
      { inferenceId: 'c1', totalInputTokens: 120_000 },
      { inferenceId: 'c2', totalInputTokens: 240_000 },
    ],
    compactions: [],
    currentContextTokens: 240_000,
    isCurrentContextFromLatestInference: true,
    contextWindowTokens: 400_000,
    contextOccupancyPercent: 60,
  };
  const claudeSnap = createInitialProviderSnapshot('claude', nowMs);
  claudeSnap.identity.status = 'recent';
  claudeSnap.context = {
    series: [{ inferenceId: 'cl1', totalInputTokens: 110_000 }],
    compactions: [],
    currentContextTokens: 110_000,
    isCurrentContextFromLatestInference: true,
  };

  let obsSnap = makeObsSnapshot(codexSnap, claudeSnap, nowMs);
  const monSnap = makeMonSnapshot([], [], nowMs);
  const obsListeners = new Set<() => void>();
  const budgets: Record<'codex' | 'claude' | 'antigravity', number | null> = { codex: 200_000, claude: 80_000, antigravity: null };
  const promptProviders: string[] = [];
  const sbMessages: HostToWebviewMessage[] = [];

  const core = new SentraUiCore({
    observatory: {
      getSnapshot: () => obsSnap,
      onDidUpdate: (cb) => {
        const fn = () => cb(obsSnap);
        obsListeners.add(fn);
        return () => obsListeners.delete(fn);
      },
      refresh: async () => obsSnap,
    },
    monitor: {
      getSnapshot: () => monSnap,
      onDidUpdate: () => () => {},
    },
    runAudit: async () => makeFakeAuditReport(),
    openFormattedReport: async () => {},
    openDashboardSurface: () => {},
    statusBar: { apply: () => {} },
    getWorkspacePath: () => 'f:\\Sentra',
    getContextBudgetTokens: (p) => budgets[p],
    promptContextBudget: (p) => {
      promptProviders.push(p);
      budgets[p] = 100_000;
      core.onConfigChanged();
    },
    setContextBudget: (p, tokens) => {
      budgets[p] = tokens;
      core.onConfigChanged();
    },
  });

  core.attachSidebar({ visible: true, postMessage: (m) => { sbMessages.push(m); } });
  await core.handleRawMessage({ type: 'ready', surface: 'sidebar' }, 'sidebar');

  // Codex uses its own 200K budget (240K -> +40K current & cumulative excess out of 360K = 11.1%)
  const m1 = sbMessages.at(-1);
  assert.equal(m1?.type, 'sidebarState');
  if (m1?.type === 'sidebarState') {
    assert.ok(m1.payload.context);
    assert.equal(m1.payload.context.budget.budgetTokens, 200_000);
    assert.equal(m1.payload.context.budget.currentExcessTokens, 40_000);
    assert.equal(m1.payload.context.budget.theoreticalInputReductionPercent, 11.1);
  }

  // Trigger live budget edit from Sidebar without restart -> immediately recalculates Codex to 100K budget
  await core.handleRawMessage({ type: 'promptContextBudget' }, 'sidebar');
  const m2 = sbMessages.at(-1);
  assert.equal(m2?.type, 'sidebarState');
  if (m2?.type === 'sidebarState') {
    assert.ok(m2.payload.context);
    assert.equal(m2.payload.context.budget.budgetTokens, 100_000);
    assert.equal(m2.payload.context.budget.cumulativeExcessTokens, 160_000);
    assert.equal(m2.payload.context.budget.theoreticalInputReductionPercent, 44.4);
  }

  // Context Budget is capped to configured contextCapacity (400K) when set
  assert.deepEqual(promptProviders, ['codex']);
  await core.handleRawMessage({ type: 'setContextBudget', tokens: 640_000 }, 'sidebar');
  assert.equal(budgets.codex, 400_000);

  // Wheel step from the sidebar writes the exact value for the selected provider only
  await core.handleRawMessage({ type: 'setContextBudget', tokens: 128_000 }, 'sidebar');
  const mWheel = sbMessages.at(-1);
  if (mWheel?.type === 'sidebarState') assert.equal(mWheel.payload.context?.budget.budgetTokens, 128_000);
  await core.handleRawMessage({ type: 'setContextBudget', tokens: 100_000 }, 'sidebar');

  // Switch provider to Claude -> uses independent 80K budget (unchanged by Codex edit!)
  await core.handleRawMessage({ type: 'selectProvider', provider: 'claude' }, 'sidebar');
  const m3 = sbMessages.at(-1);
  assert.equal(m3?.type, 'sidebarState');
  if (m3?.type === 'sidebarState') {
    assert.ok(m3.payload.context);
    assert.equal(m3.payload.context.budget.budgetTokens, 80_000);
    assert.equal(m3.payload.context.budget.currentExcessTokens, 30_000);
    assert.equal(m3.payload.context.windowTokens, null);
  }

  // Automatic session switch on Claude resets budget metrics to the new session's observations
  const claudeNew = createInitialProviderSnapshot('claude', nowMs + 5_000);
  claudeNew.identity.status = 'recent';
  claudeNew.identity.sessionId = 'claude:new-sess';
  claudeNew.context = {
    series: [{ inferenceId: 'cl-new-1', totalInputTokens: 50_000 }],
    compactions: [],
    currentContextTokens: 50_000,
    isCurrentContextFromLatestInference: true,
  };
  obsSnap = makeObsSnapshot(codexSnap, claudeNew, nowMs + 5_000);
  for (const fn of obsListeners) fn();
  const m4 = sbMessages.at(-1);
  assert.equal(m4?.type, 'sidebarState');
  if (m4?.type === 'sidebarState') {
    assert.ok(m4.payload.context);
    assert.equal(m4.payload.context.budget.currentExcessTokens, 0);
    assert.equal(m4.payload.context.budget.cumulativeExcessTokens, 0);
    assert.equal(m4.payload.context.budget.overBudget, false);
  }

  core.dispose();
});

test('computeContextBudgetMetrics computes exact excess, cumulative excess, capped input, theoretical reduction, retrospective updates, partial/aggregated exclusions, and O(1) cache', () => {
  // 1. Mix of below, exact-at-limit, above-limit, missing input, and server-side aggregated points
  const series: ContextPoint[] = [
    { inferenceId: 'i1', totalInputTokens: 80_000 },  // below 100k -> excess 0
    { inferenceId: 'i2', totalInputTokens: 100_000 }, // exact at 100k -> excess 0, NOT overBudget
    { inferenceId: 'i3', totalInputTokens: 150_000 }, // above 100k -> excess 50k
    { inferenceId: 'i4', isAggregatedServerSide: true }, // excluded
    { inferenceId: 'i5' }, // missing totalInputTokens -> excluded
    { inferenceId: 'i6', totalInputTokens: 170_000 }, // above 100k -> excess 70k
  ];
  const ctx = {
    series,
    compactions: [],
    currentContextTokens: 170_000,
    isCurrentContextFromLatestInference: true,
    // Unknown context window (e.g. Claude Code)
  };

  // Disabled budget
  const off = computeContextBudgetMetrics(ctx, null);
  assert.equal(off.enabled, false);
  assert.equal(off.coverage, 'disabled');
  assert.equal(off.cumulativeExcessTokens, null);
  assert.equal(off.overBudget, false);

  // Active budget = 100,000
  // Observed valid input = 80k + 100k + 150k + 170k = 500,000
  // Cumulative excess = 0 + 0 + 50k + 70k = 120,000
  // Hypothetical capped = 500,000 - 120,000 = 380,000
  // Theoretical reduction = 120,000 / 500,000 = 24.0%
  const b100 = computeContextBudgetMetrics(ctx, 100_000);
  assert.equal(b100.enabled, true);
  assert.equal(b100.budgetTokens, 100_000);
  assert.equal(b100.currentContextTokens, 170_000);
  assert.equal(b100.currentExcessTokens, 70_000);
  assert.equal(b100.overBudget, true);
  assert.equal(b100.observedInputTokens, 500_000);
  assert.equal(b100.cumulativeExcessTokens, 120_000);
  assert.equal(b100.hypotheticalCappedInputTokens, 380_000);
  assert.equal(b100.theoreticalInputReductionPercent, 24.0);
  assert.equal(b100.includedInferenceCount, 4);
  assert.equal(b100.excludedInferenceCount, 2);
  assert.equal(b100.overBudgetInferenceCount, 2);
  assert.equal(b100.coverage, 'partial');

  // O(1) WeakMap cache hit on unchanged series reference + budget
  assert.equal(computeContextBudgetMetrics(ctx, 100_000), b100);

  // Exact at limit (budget = 170,000 -> currentExcess = 0, overBudget = false, reduction = 0.0%)
  const b170 = computeContextBudgetMetrics(ctx, 170_000);
  assert.equal(b170.currentExcessTokens, 0);
  assert.equal(b170.overBudget, false);
  assert.equal(b170.cumulativeExcessTokens, 0);
  assert.equal(b170.theoreticalInputReductionPercent, 0);

  // Retrospective budget change to 120,000 on same session
  // Excess: 0 + 0 + 30k + 50k = 80,000; 80,000 / 500,000 = 16.0%
  const b120 = computeContextBudgetMetrics(ctx, 120_000);
  assert.equal(b120.cumulativeExcessTokens, 80_000);
  assert.equal(b120.hypotheticalCappedInputTokens, 420_000);
  assert.equal(b120.theoreticalInputReductionPercent, 16.0);

  // Unavailable coverage when all points are aggregated/missing
  const unavail = computeContextBudgetMetrics(
    { series: [{ inferenceId: 'x', isAggregatedServerSide: true }], compactions: [], isCurrentContextFromLatestInference: false },
    100_000
  );
  assert.equal(unavail.coverage, 'unavailable');
  assert.equal(unavail.observedInputTokens, null);
  assert.equal(unavail.theoreticalInputReductionPercent, null);
});

test('SentraUiCore applies independent per-provider Context Budgets and updates UI live on config change without restart', async () => {
  const nowMs = 1_700_000_000_000;
  const codexSnap = createInitialProviderSnapshot('codex', nowMs);
  codexSnap.context = {
    series: [{ inferenceId: 'c1', totalInputTokens: 200_000 }],
    compactions: [],
    currentContextTokens: 200_000,
    contextWindowTokens: 400_000,
    contextOccupancyPercent: 50,
    isCurrentContextFromLatestInference: true,
  };
  const claudeSnap = createInitialProviderSnapshot('claude', nowMs);
  claudeSnap.context = {
    series: [{ inferenceId: 'l1', totalInputTokens: 150_000 }],
    compactions: [],
    currentContextTokens: 150_000,
    isCurrentContextFromLatestInference: true,
  };
  const obsSnap = makeObsSnapshot(codexSnap, claudeSnap, nowMs);
  const monSnap = makeMonSnapshot([], [], nowMs);
  const budgets: Record<'codex' | 'claude' | 'antigravity', number | null> = { codex: 120_000, claude: null, antigravity: null };
  let promptedFor: string | undefined;

  const core = new SentraUiCore({
    observatory: { getSnapshot: () => obsSnap, onDidUpdate: () => () => {}, refresh: async () => obsSnap },
    monitor: { getSnapshot: () => monSnap, onDidUpdate: () => () => {} },
    runAudit: async () => makeFakeAuditReport(),
    openFormattedReport: async () => {},
    openDashboardSurface: () => {},
    statusBar: { apply: () => {} },
    getWorkspacePath: () => 'f:\\Sentra',
    getContextBudgetTokens: (p) => budgets[p],
    promptContextBudget: (p) => {
      promptedFor = p;
    },
  });

  const sbMsgs: HostToWebviewMessage[] = [];
  core.attachSidebar({
    visible: true,
    postMessage: (m) => {
      sbMsgs.push(m);
    },
  });
  await core.handleRawMessage({ type: 'ready', surface: 'sidebar' }, 'sidebar');

  // Codex has 120k budget -> overBudget = true, excess = 80k
  const m1 = sbMsgs.at(-1);
  assert.equal(m1?.type, 'sidebarState');
  if (m1?.type === 'sidebarState') {
    assert.ok(m1.payload.context);
    assert.equal(m1.payload.context.budget.budgetTokens, 120_000);
    assert.equal(m1.payload.context.budget.currentExcessTokens, 80_000);
    assert.equal(m1.payload.context.budget.overBudget, true);
  }

  // Switch to Claude -> Claude budget is independent (null / disabled)
  await core.handleRawMessage({ type: 'selectProvider', provider: 'claude' }, 'sidebar');
  const m2 = sbMsgs.at(-1);
  if (m2?.type === 'sidebarState') {
    assert.equal(m2.payload.selectedProvider, 'claude');
    assert.equal(m2.payload.context?.budget.enabled, false);
  }

  // Prompt routes to active provider ('claude')
  await core.handleRawMessage({ type: 'promptContextBudget' }, 'sidebar');
  assert.equal(promptedFor, 'claude');

  // Live config update for Claude without restart -> immediately pushes updated budget metrics
  budgets.claude = 100_000;
  core.onConfigChanged();
  const m3 = sbMsgs.at(-1);
  if (m3?.type === 'sidebarState') {
    assert.ok(m3.payload.context);
    assert.equal(m3.payload.context.budget.enabled, true);
    assert.equal(m3.payload.context.budget.budgetTokens, 100_000);
    assert.equal(m3.payload.context.budget.currentExcessTokens, 50_000);
    assert.equal(m3.payload.context.budget.theoreticalInputReductionPercent, 33.3);
  }

  core.dispose();
});

test('setContextBudget pins writes to explicit provider and rejects malformed provider values', async () => {
  assert.deepEqual(parseWebviewMessage({ type: 'setContextBudget', tokens: 128_000, provider: 'codex' }), {
    type: 'setContextBudget',
    tokens: 128_000,
    provider: 'codex',
  });
  assert.equal(parseWebviewMessage({ type: 'setContextBudget', tokens: 128_000, provider: 'unknown' }), undefined);

  const obs = makeObsSnapshot(
    {
      context: {
        series: [{ inferenceId: 'c1', totalInputTokens: 150_000, timestampMs: 1000 }],
        compactions: [],
        currentContextTokens: 150_000,
        contextWindowTokens: 200_000,
        contextOccupancyPercent: 75,
        isCurrentContextFromLatestInference: true,
      },
    },
    {
      context: {
        series: [{ inferenceId: 'k1', totalInputTokens: 180_000, timestampMs: 1000 }],
        compactions: [],
        currentContextTokens: 180_000,
        isCurrentContextFromLatestInference: true,
      },
    }
  );
  const mon = makeMonSnapshot();
  const written: Array<{ provider: 'codex' | 'claude' | 'antigravity'; tokens: number | null }> = [];
  const core = new SentraUiCore({
    observatory: { getSnapshot: () => obs, onDidUpdate: () => () => {}, refresh: async () => obs },
    monitor: { getSnapshot: () => mon, onDidUpdate: () => () => {} },
    runAudit: async () => makeFakeAuditReport(),
    openFormattedReport: async () => {},
    openDashboardSurface: () => {},
    statusBar: { apply: () => {} },
    getWorkspacePath: () => 'f:\\Sentra',
    setContextBudget: async (provider, tokens) => {
      written.push({ provider, tokens });
    },
  });

  // Switch active provider to claude, then deliver a delayed debounced wheel save pinned to codex (clamped to codex's configured 200k capacity).
  await core.handleRawMessage({ type: 'selectProvider', provider: 'claude' }, 'sidebar');
  assert.equal(core.getSelectedProvider(), 'claude');
  await core.handleRawMessage({ type: 'setContextBudget', tokens: 300_000, provider: 'codex' }, 'sidebar');
  assert.deepEqual(written, [{ provider: 'codex', tokens: 200_000 }]);
  core.dispose();
});

test('buildSidebarViewModel caches tail series by reference and budget cache stays bounded', () => {
  const series: ContextPoint[] = Array.from({ length: 150 }, (_, i) => ({
    inferenceId: `i-${i}`,
    timestampMs: 1000 + i * 1000,
    totalInputTokens: 10_000 + i * 500,
  }));
  const obs = makeObsSnapshot({
    context: {
      series,
      compactions: [],
      currentContextTokens: 84_500,
      contextWindowTokens: 200_000,
      contextOccupancyPercent: 42.3,
      isCurrentContextFromLatestInference: true,
    },
  });
  const mon = makeMonSnapshot();

  const vm1 = buildSidebarViewModel(obs, mon, 'codex', 64_000);
  const vm2 = buildSidebarViewModel(obs, mon, 'codex', 96_000);
  assert.equal(vm1.series, vm2.series, 'Sidebar tail series must reuse cached projection for unchanged series');
  assert.equal(vm1.series?.rawPointCount, 100);

  // Cycling 20 distinct budgets over the same series must succeed deterministically without unbounded retention.
  for (let k = 1; k <= 20; k += 1) {
    const m = computeContextBudgetMetrics(obs.providers.codex.context, k * 10_000);
    assert.equal(m.enabled, true);
    assert.equal(m.budgetTokens, k * 10_000);
  }
});

test('PF-001: SentraUiCore, StatusBar, ViewModels, and Auditor scope adapt coherently across 0, 1, 2, and 3 detected providers while preserving personal budgets', async () => {
  const nowMs = 1_700_000_000_000;
  const mkNominal = (p: 'codex' | 'claude' | 'antigravity') => {
    const s = createInitialProviderSnapshot(p, nowMs);
    s.identity.status = 'active';
    s.coverage.level = 'complete';
    s.context = {
      series: [{ inferenceId: `${p}-1`, totalInputTokens: 60_000, timestampMs: nowMs }],
      compactions: [],
      currentContextTokens: 60_000,
      isCurrentContextFromLatestInference: true,
    };
    return s;
  };
  const mkUnavail = (p: 'codex' | 'claude' | 'antigravity') => {
    const s = createInitialProviderSnapshot(p, nowMs);
    s.identity.status = 'unavailable';
    return s;
  };
  const resolvedAlert = (p: 'codex' | 'claude' | 'antigravity'): PreventiveAlert => ({
    id: `${p}:session:context_pressure`,
    ruleId: 'context_pressure',
    provider: p,
    scope: 'session',
    state: 'resolved',
    updatedAtMs: nowMs,
    evidence: {},
    coverage: { evaluable: true, status: 'complete' },
    summary: 'ok',
  });

  // 0 providers (post-init, all unavailable)
  let obsSnap = makeObsSnapshot(mkUnavail('codex'), mkUnavail('claude'), nowMs, mkUnavail('antigravity'), []);
  let monSnap = makeMonSnapshot([], [], nowMs, []);
  const obsListeners = new Set<() => void>();
  let lastStatusBar: StatusBarState | undefined;
  const auditedScopes: Array<Array<'codex' | 'claude' | 'antigravity'> | undefined> = [];
  const budgets: Record<'codex' | 'claude' | 'antigravity', number | null> = {
    codex: 120_000,
    claude: 90_000,
    antigravity: 150_000,
  };

  const core = new SentraUiCore({
    observatory: {
      getSnapshot: () => obsSnap,
      onDidUpdate: (cb) => {
        const fn = () => cb(obsSnap);
        obsListeners.add(fn);
        return () => obsListeners.delete(fn);
      },
      refresh: async () => obsSnap,
    },
    monitor: {
      getSnapshot: () => monSnap,
      onDidUpdate: () => () => {},
    },
    runAudit: async (opts) => {
      auditedScopes.push(opts?.providers ? [...opts.providers] : undefined);
      return makeFakeAuditReport();
    },
    openFormattedReport: async () => {},
    openDashboardSurface: () => {},
    statusBar: { apply: (s) => { lastStatusBar = s; } },
    getWorkspacePath: () => 'f:\\Sentra',
    getContextBudgetTokens: (p) => budgets[p],
    nowMs: () => nowMs,
  });

  const sbMsgs: HostToWebviewMessage[] = [];
  core.attachSidebar({ visible: true, postMessage: (m) => { sbMsgs.push(m); } });
  await core.handleRawMessage({ type: 'ready', surface: 'sidebar' }, 'sidebar');

  // 0 providers: selectedProvider is null, StatusBar reports NO PROVIDERS, selectProvider ignored, triggerAudit no-ops.
  assert.equal(core.getSelectedProvider(), null);
  assert.equal(lastStatusBar?.text, 'SENTRA · — NO PROVIDERS');
  const m0 = sbMsgs.at(-1);
  assert.equal(m0?.type, 'sidebarState');
  if (m0?.type === 'sidebarState') {
    assert.deepEqual(m0.payload.detectedProviders, []);
    assert.equal(m0.payload.selectedProvider, null);
    assert.equal(m0.payload.otherProviderAlerts, null);
    assert.equal(m0.payload.initializing, false);
  }
  await core.handleRawMessage({ type: 'selectProvider', provider: 'codex' }, 'sidebar');
  assert.equal(core.getSelectedProvider(), null);
  assert.equal(await core.triggerAudit(), undefined);
  assert.equal(auditedScopes.length, 0);

  // 1 provider (Claude only): auto-selected, otherProviderAlerts is null, StatusBar nominal (no PARTIAL from absent Codex/AGY), audit scoped to ['claude'].
  obsSnap = makeObsSnapshot(mkUnavail('codex'), mkNominal('claude'), nowMs, mkUnavail('antigravity'), ['claude']);
  monSnap = makeMonSnapshot([], [resolvedAlert('claude')], nowMs, []);
  for (const fn of obsListeners) fn();
  assert.equal(core.getSelectedProvider(), 'claude');
  assert.equal(lastStatusBar?.text, 'SENTRA · ■ 0 ALERTS');
  assert.equal(lastStatusBar?.tooltip.includes('CDX:'), false);
  assert.equal(lastStatusBar?.tooltip.includes('CLD:'), true);
  const m1 = sbMsgs.at(-1);
  if (m1?.type === 'sidebarState') {
    assert.deepEqual(m1.payload.detectedProviders, ['claude']);
    assert.equal(m1.payload.selectedProvider, 'claude');
    assert.equal(m1.payload.otherProviderAlerts, null);
    assert.equal(m1.payload.context?.budget.budgetTokens, 90_000);
  }
  await core.triggerAudit();
  assert.deepEqual(auditedScopes.at(-1), ['claude']);

  // 2 providers (Codex + Claude): Codex appears, current selection ('claude') is preserved, otherProviderAlerts points to 'codex'.
  obsSnap = makeObsSnapshot(mkNominal('codex'), mkNominal('claude'), nowMs, mkUnavail('antigravity'), ['codex', 'claude']);
  monSnap = makeMonSnapshot([resolvedAlert('codex')], [resolvedAlert('claude')], nowMs, []);
  for (const fn of obsListeners) fn();
  assert.equal(core.getSelectedProvider(), 'claude');
  const m2 = sbMsgs.at(-1);
  if (m2?.type === 'sidebarState') {
    assert.deepEqual(m2.payload.detectedProviders, ['codex', 'claude']);
    assert.equal(m2.payload.otherProviderAlerts?.provider, 'codex');
  }
  await core.triggerAudit();
  assert.deepEqual(auditedScopes.at(-1), ['codex', 'claude']);

  // Removal of selected provider ('claude') -> falls back to 'codex' and preserves 'claude' personal budget if it returns later.
  obsSnap = makeObsSnapshot(mkNominal('codex'), mkUnavail('claude'), nowMs, mkUnavail('antigravity'), ['codex']);
  for (const fn of obsListeners) fn();
  assert.equal(core.getSelectedProvider(), 'codex');
  assert.equal(budgets.claude, 90_000);

  // Re-detecting Claude + Antigravity (3 providers) -> selection stays 'codex', personal budget for Claude still intact.
  obsSnap = makeObsSnapshot(mkNominal('codex'), mkNominal('claude'), nowMs, mkNominal('antigravity'), ['codex', 'claude', 'antigravity']);
  for (const fn of obsListeners) fn();
  assert.equal(core.getSelectedProvider(), 'codex');
  await core.handleRawMessage({ type: 'selectProvider', provider: 'claude' }, 'sidebar');
  const mRe = sbMsgs.at(-1);
  if (mRe?.type === 'sidebarState') {
    assert.equal(mRe.payload.selectedProvider, 'claude');
    assert.equal(mRe.payload.context?.budget.budgetTokens, 90_000);
    assert.equal(mRe.payload.otherProviderAlerts?.provider, 'antigravity');
  }

  // Partial startup init (codex already unavailable while claude/antigravity still initializing) MUST stay INIT, never flash NO PROVIDERS.
  const partialInitObs = makeObsSnapshot(mkUnavail('codex'), undefined, nowMs, undefined, []);
  assert.equal(buildStatusBarState(partialInitObs, monSnap).text, 'SENTRA · INIT');
  assert.equal(buildSidebarViewModel(partialInitObs, monSnap, null).initializing, true);

  // Mid-audit provider removal discards stale completion and resets auditState to idle.
  let resolveMidAudit!: (r: HarnessAuditReport) => void;
  let midAuditSnap = makeObsSnapshot(mkNominal('codex'), mkUnavail('claude'), nowMs, mkUnavail('antigravity'), ['codex']);
  const midCore = new SentraUiCore({
    observatory: { getSnapshot: () => midAuditSnap, onDidUpdate: () => () => {}, refresh: async () => midAuditSnap },
    monitor: { getSnapshot: () => monSnap, onDidUpdate: () => () => {} },
    runAudit: () => new Promise<HarnessAuditReport>((r) => { resolveMidAudit = r; }),
    openFormattedReport: async () => {},
    openDashboardSurface: () => {},
    statusBar: { apply: () => {} },
    getWorkspacePath: () => 'f:\\Sentra',
    nowMs: () => nowMs,
  });
  const pendingAudit = midCore.triggerAudit();
  assert.equal(midCore.getAuditState().status, 'running');
  midAuditSnap = makeObsSnapshot(mkUnavail('codex'), mkUnavail('claude'), nowMs, mkUnavail('antigravity'), []);
  resolveMidAudit(makeFakeAuditReport());
  assert.equal(await pendingAudit, undefined);
  assert.equal(midCore.getAuditState().status, 'idle');
  midCore.dispose();

  core.dispose();
});

test('PF-002: sidebarViewModelSignature detects session, workspace, model, status, and historical changes', () => {
  const nowMs = 1_700_000_000_000;
  const monSnap = makeMonSnapshot([], [], nowMs, []);
  const mkSnap = (identityOverrides: Partial<ProviderObservatorySnapshot['identity']>) => {
    const base = createInitialProviderSnapshot('codex', nowMs);
    return makeObsSnapshot(
      {
        ...base,
        identity: {
          ...base.identity,
          status: 'active',
          sessionId: 'codex:sess-aaa',
          nativeSessionId: '019d7e31-0000-0000-0000-00000000aaaa',
          workspace: 'f:\\Sentra',
          currentModel: 'gpt-5.4',
          selectionReason: 'workspace_recent',
          ...identityOverrides,
        },
      },
      undefined,
      nowMs,
      undefined,
      ['codex']
    );
  };

  const vmBase = buildSidebarViewModel(mkSnap({}), monSnap, 'codex');
  const sigBase = sidebarViewModelSignature(vmBase);
  assert.equal(vmBase.identity?.workspaceMatch, 'matched');
  assert.equal(vmBase.identity?.isHistoricalSession, false);

  // Same project, different nativeSessionId -> signature must change so Sidebar updates short ID.
  const vmSameProjNewSess = buildSidebarViewModel(
    mkSnap({ nativeSessionId: '019d7e31-0000-0000-0000-00000000bbbb' }),
    monSnap,
    'codex'
  );
  assert.notEqual(sidebarViewModelSignature(vmSameProjNewSess), sigBase);

  // Different workspace -> workspaceMatch flips to mismatched and signature changes.
  const vmOtherWs = buildSidebarViewModel(mkSnap({ workspace: 'f:\\OtherRepo' }), monSnap, 'codex');
  assert.equal(vmOtherWs.identity?.workspaceMatch, 'mismatched');
  assert.notEqual(sidebarViewModelSignature(vmOtherWs), sigBase);

  // Historical session -> isHistoricalSession flips to true and signature changes.
  const vmHist = buildSidebarViewModel(
    mkSnap({ status: 'recent', selectionReason: 'most_recent' }),
    monSnap,
    'codex'
  );
  assert.equal(vmHist.identity?.isHistoricalSession, true);
  assert.notEqual(sidebarViewModelSignature(vmHist), sigBase);

  // Model change -> signature changes.
  const vmModel = buildSidebarViewModel(mkSnap({ currentModel: 'gpt-5.4-mini' }), monSnap, 'codex');
  assert.notEqual(sidebarViewModelSignature(vmModel), sigBase);
});
