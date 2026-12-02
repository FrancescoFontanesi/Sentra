// Pure UI coordination core (zero `vscode` imports) managing authoritative provider selection,
// single backend subscriptions, visibility-gated deduplicated IPC, and volatile in-memory Audit state.

import { formatAuditReportJson, formatAuditReportMarkdown } from '../auditor/report.js';
import type { AuditOptions, HarnessAuditReport } from '../auditor/types.js';
import type { MonitoringListener } from '../monitoring/monitoring.js';
import type { MonitoringSnapshot } from '../monitoring/rules.js';
import type { ObservatoryHandle } from '../observatory/observatory.js';
import {
  MIN_CONTEXT_BUDGET,
  parseWebviewMessage,
  type AuditUiState,
  type DashboardViewId,
  type HostToWebviewMessage,
  type UiProviderId,
  type UiSurface,
  type WebviewToHostMessage,
} from './protocol.js';
import {
  buildAuditSummaryViewModel,
  buildDashboardViewModel,
  buildSidebarViewModel,
  buildStatusBarState,
  dashboardViewModelSignature,
  sidebarViewModelSignature,
  type StatusBarState,
} from './viewmodel.js';

export interface WebviewSink {
  readonly visible: boolean;
  postMessage(message: HostToWebviewMessage): PromiseLike<boolean> | void;
}

export interface StatusBarSink {
  apply(state: StatusBarState): void;
}

export interface UiCoreDeps {
  observatory: Pick<ObservatoryHandle, 'getSnapshot' | 'onDidUpdate' | 'refresh'>;
  monitor: {
    getSnapshot(): MonitoringSnapshot;
    onDidUpdate(listener: MonitoringListener): () => void;
  };
  runAudit: (options?: AuditOptions) => Promise<HarnessAuditReport>;
  openFormattedReport: (content: string, format: 'markdown' | 'json') => Promise<void>;
  openDashboardSurface: (view?: DashboardViewId) => void;
  openSettings?: () => void;
  statusBar: StatusBarSink;
  getWorkspacePath: () => string | undefined;
  getContextBudgetTokens?: (provider: UiProviderId) => number | null;
  /** `maxTokens`: the provider's context window when observed, the highest limit that can be set. */
  promptContextBudget?: (provider: UiProviderId, maxTokens: number | null) => Promise<void> | void;
  setContextBudget?: (provider: UiProviderId, tokens: number) => Promise<void> | void;
  nowMs?: () => number;
}

export class SentraUiCore {
  private selectedProvider: UiProviderId | null = null;
  private dashboardView: DashboardViewId = 'observatory';
  private workspaceVersion = 0;
  private auditSeq = 0;
  private auditState: AuditUiState;
  private lastAuditReport: HarnessAuditReport | undefined;

  private sidebarSink: WebviewSink | undefined;
  private sidebarReady = false;
  private lastSidebarSig: string | undefined;

  private dashboardSink: WebviewSink | undefined;
  private dashboardReady = false;
  private lastDashboardSig: string | undefined;

  private readonly unsubObs: () => void;
  private readonly unsubMon: () => void;
  private readonly nowMs: () => number;
  private disposed = false;

  constructor(private readonly deps: UiCoreDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.auditState = { status: 'idle', ...this.wsField() };

    this.unsubObs = deps.observatory.onDidUpdate(() => {
      if (!this.disposed) this.onBackendUpdate();
    });
    this.unsubMon = deps.monitor.onDidUpdate(() => {
      if (!this.disposed) this.onBackendUpdate();
    });

    this.reconcileSelectedProvider();
    this.syncStatusBar();
  }

  getDetectedProviders(): readonly UiProviderId[] {
    return this.deps.observatory.getSnapshot().detectedProviders;
  }

  getSelectedProvider(): UiProviderId | null {
    return this.selectedProvider;
  }

  getDashboardView(): DashboardViewId {
    return this.dashboardView;
  }

  getAuditState(): AuditUiState {
    return this.auditState;
  }

  attachSidebar(sink: WebviewSink): void {
    if (this.disposed) return;
    this.sidebarSink = sink;
    this.sidebarReady = false;
    this.lastSidebarSig = undefined;
  }

  detachSidebar(sink?: WebviewSink): void {
    if (sink && this.sidebarSink !== sink) return;
    this.sidebarSink = undefined;
    this.sidebarReady = false;
    this.lastSidebarSig = undefined;
  }

  onSidebarVisibilityChanged(): void {
    if (this.disposed || !this.sidebarSink?.visible || !this.sidebarReady) return;
    this.lastSidebarSig = undefined;
    this.pushSidebar();
  }

  attachDashboard(sink: WebviewSink, initialView?: DashboardViewId): void {
    if (this.disposed) return;
    if (initialView) this.dashboardView = initialView;
    this.dashboardSink = sink;
    this.dashboardReady = false;
    this.lastDashboardSig = undefined;
  }

  detachDashboard(sink?: WebviewSink): void {
    if (sink && this.dashboardSink !== sink) return;
    this.dashboardSink = undefined;
    this.dashboardReady = false;
    this.lastDashboardSig = undefined;
  }

  onDashboardVisibilityChanged(): void {
    if (this.disposed || !this.dashboardSink?.visible || !this.dashboardReady) return;
    this.lastDashboardSig = undefined;
    this.pushDashboard();
  }

  setDashboardView(view: DashboardViewId): void {
    if (this.disposed) return;
    this.dashboardView = view;
    this.lastDashboardSig = undefined;
    this.pushDashboard();
  }

  /** Re-pushes active surfaces when user configuration (e.g. context budget) changes. */
  onConfigChanged(): void {
    if (this.disposed) return;
    this.lastSidebarSig = undefined;
    this.lastDashboardSig = undefined;
    this.pushSidebar();
    this.pushDashboard();
  }

  /** Invalidates any cached or in-flight Audit result when VS Code workspace folders change. */
  onWorkspaceChanged(): void {
    if (this.disposed) return;
    this.workspaceVersion += 1;
    this.auditSeq += 1;
    const hadPrevious = this.auditState.status !== 'idle';
    this.lastAuditReport = undefined;
    this.auditState = hadPrevious
      ? { status: 'cleared', reason: 'workspace_changed', ...this.wsField() }
      : { status: 'idle', ...this.wsField() };
    this.pushSidebar();
    this.pushDashboard();
  }

  /** Executes an on-demand Harness Audit scoped to detected providers and updates UI state only if valid. */
  async triggerAudit(providers?: UiProviderId[]): Promise<HarnessAuditReport | undefined> {
    if (this.disposed) return undefined;
    const detected = this.getDetectedProviders();
    const targetProviders: UiProviderId[] =
      providers && providers.length > 0
        ? [...new Set(providers)].filter((p) => detected.includes(p))
        : [...detected];
    if (targetProviders.length === 0) return undefined;
    const runWsVersion = this.workspaceVersion;
    const runSeq = ++this.auditSeq;
    const startedAtMs = this.nowMs();

    this.auditState = {
      status: 'running',
      startedAtMs,
      providers: targetProviders,
      ...this.wsField(),
    };
    this.pushSidebar();
    this.pushDashboard();

    try {
      const report = await this.deps.runAudit({ providers: targetProviders });
      // Discard async completion if controller was disposed, workspace changed, a newer run superseded it,
      // or a targeted provider disappeared while the audit was running.
      if (this.disposed || this.workspaceVersion !== runWsVersion || this.auditSeq !== runSeq) {
        return undefined;
      }
      const currentDetected = this.getDetectedProviders();
      if (!targetProviders.every((p) => currentDetected.includes(p))) {
        this.lastAuditReport = undefined;
        this.auditState = { status: 'idle', ...this.wsField() };
        this.pushSidebar();
        this.pushDashboard();
        return undefined;
      }
      const durationMs = Math.max(0, this.nowMs() - startedAtMs);
      this.lastAuditReport = report;
      this.auditState = {
        status: 'completed',
        summary: buildAuditSummaryViewModel(report, durationMs),
      };
      this.pushSidebar();
      this.pushDashboard();
      return report;
    } catch (err) {
      if (this.disposed || this.workspaceVersion !== runWsVersion || this.auditSeq !== runSeq) {
        return undefined;
      }
      const raw = err instanceof Error ? err.message : String(err);
      const safeMsg = raw.replace(/(?:[A-Za-z]:\\|\\\\|\/(?:Users|home|var|tmp))[^\s'"]*/g, '<path>').slice(0, 180);
      this.auditState = {
        status: 'error',
        message: safeMsg || 'Harness Audit failed to complete.',
        ...this.wsField(),
      };
      this.pushSidebar();
      this.pushDashboard();
      return undefined;
    }
  }

  async openCachedAuditReport(format: 'markdown' | 'json'): Promise<boolean> {
    if (this.disposed || !this.lastAuditReport || this.auditState.status !== 'completed') return false;
    const content =
      format === 'json'
        ? formatAuditReportJson(this.lastAuditReport)
        : formatAuditReportMarkdown(this.lastAuditReport);
    await this.deps.openFormattedReport(content, format);
    return true;
  }

  async handleRawMessage(raw: unknown, source: UiSurface): Promise<void> {
    if (this.disposed) return;
    const msg = parseWebviewMessage(raw);
    if (!msg) return;
    await this.handleMessage(msg, source);
  }

  private async handleMessage(msg: WebviewToHostMessage, source: UiSurface): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        if (source === 'sidebar' && msg.surface === 'sidebar') {
          this.sidebarReady = true;
          this.lastSidebarSig = undefined;
          this.pushSidebar();
        } else if (source === 'dashboard' && msg.surface === 'dashboard') {
          this.dashboardReady = true;
          this.lastDashboardSig = undefined;
          this.pushDashboard();
        }
        break;
      }
      case 'selectProvider': {
        const detected = this.getDetectedProviders();
        if (detected.includes(msg.provider) && msg.provider !== this.selectedProvider) {
          this.selectedProvider = msg.provider;
          this.lastSidebarSig = undefined;
          this.lastDashboardSig = undefined;
          this.pushSidebar();
          this.pushDashboard();
        }
        break;
      }
      case 'switchDashboardView': {
        this.setDashboardView(msg.view);
        break;
      }
      case 'openDashboard': {
        this.deps.openDashboardSurface(msg.view);
        break;
      }
      case 'refreshObservatory': {
        await this.deps.observatory.refresh();
        break;
      }
      case 'openSettings': {
        this.deps.openSettings?.();
        break;
      }
      case 'promptContextBudget': {
        if (this.selectedProvider !== null) {
          await this.deps.promptContextBudget?.(this.selectedProvider, this.contextWindowCap(this.selectedProvider));
        }
        break;
      }
      case 'setContextBudget': {
        // The webview already caps the wheel; the host enforces it again and targets the explicit provider if sent.
        const target = msg.provider ?? this.selectedProvider;
        if (!target || !this.getDetectedProviders().includes(target)) break;
        const cap = this.contextWindowCap(target);
        await this.deps.setContextBudget?.(target, cap !== null ? Math.min(msg.tokens, cap) : msg.tokens);
        break;
      }
      case 'runAudit': {
        await this.triggerAudit(msg.providers);
        break;
      }
      case 'openAuditReport': {
        await this.openCachedAuditReport(msg.format);
        break;
      }
    }
  }

  private wsField(): { workspacePath?: string } {
    const ws = this.deps.getWorkspacePath();
    return ws ? { workspacePath: ws } : {};
  }

  private reconcileSelectedProvider(): void {
    const detected = this.getDetectedProviders();
    if (
      this.auditState.status === 'completed' &&
      this.auditState.summary.providersAudited.some((p) => !detected.includes(p))
    ) {
      this.lastAuditReport = undefined;
      this.auditState = { status: 'idle', ...this.wsField() };
    }
    if (this.selectedProvider !== null && detected.includes(this.selectedProvider)) return;
    this.selectedProvider = detected[0] ?? null;
  }

  private onBackendUpdate(): void {
    this.reconcileSelectedProvider();
    this.syncStatusBar();
    this.pushSidebar();
    this.pushDashboard();
  }

  private syncStatusBar(): void {
    if (this.disposed) return;
    const state = buildStatusBarState(
      this.deps.observatory.getSnapshot(),
      this.deps.monitor.getSnapshot()
    );
    this.deps.statusBar.apply(state);
  }

  private pushSidebar(): void {
    if (this.disposed || !this.sidebarSink || !this.sidebarReady || !this.sidebarSink.visible) return;
    this.reconcileSelectedProvider();
    const vm = buildSidebarViewModel(
      this.deps.observatory.getSnapshot(),
      this.deps.monitor.getSnapshot(),
      this.selectedProvider,
      this.selectedProvider ? (this.deps.getContextBudgetTokens?.(this.selectedProvider) ?? null) : null
    );
    const sig = sidebarViewModelSignature(vm);
    if (sig === this.lastSidebarSig) return;
    this.lastSidebarSig = sig;
    void this.sidebarSink.postMessage({ type: 'sidebarState', payload: vm });
  }

  private pushDashboard(): void {
    if (this.disposed || !this.dashboardSink || !this.dashboardReady || !this.dashboardSink.visible) return;
    this.reconcileSelectedProvider();
    const vm = buildDashboardViewModel(
      this.deps.observatory.getSnapshot(),
      this.deps.monitor.getSnapshot(),
      this.selectedProvider,
      this.dashboardView,
      this.auditState,
      this.selectedProvider ? (this.deps.getContextBudgetTokens?.(this.selectedProvider) ?? null) : null
    );
    const sig = dashboardViewModelSignature(vm);
    if (sig === this.lastDashboardSig) return;
    this.lastDashboardSig = sig;
    void this.dashboardSink.postMessage({ type: 'dashboardState', payload: vm });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.auditSeq += 1;
    this.unsubObs();
    this.unsubMon();
    this.sidebarSink = undefined;
    this.dashboardSink = undefined;
    this.lastAuditReport = undefined;
  }

  /** The target provider's observed context window (Codex), or null when unknown. */
  private contextWindowCap(provider: UiProviderId | null = this.selectedProvider): number | null {
    if (!provider) return null;
    const w = this.deps.observatory.getSnapshot().providers[provider].context.contextWindowTokens;
    return typeof w === 'number' && w >= MIN_CONTEXT_BUDGET ? Math.round(w) : null;
  }
}
