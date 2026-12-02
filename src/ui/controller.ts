// Thin VS Code integration shell wiring `SentraUiCore` to StatusBar, Sidebar WebviewView, and singleton Dashboard WebviewPanel.

import * as vscode from 'vscode';
import { normalizeContextCapacity } from '../observatory/metrics';
import { formatAuditReportJson, formatAuditReportMarkdown } from '../auditor/report.js';
import type { AuditOptions, HarnessAuditReport } from '../auditor/types.js';
import type { MonitoringListener } from '../monitoring/monitoring.js';
import type { MonitoringSnapshot } from '../monitoring/rules.js';
import type { ObservatoryHandle } from '../observatory/observatory.js';
import { SentraUiCore, type StatusBarSink, type WebviewSink } from './core.js';
import { createNonce, renderWebviewHtml } from './html.js';
import type { DashboardViewId, UiProviderId, UiSurface } from './protocol.js';

export const SIDEBAR_VIEW_ID = 'sentra.sidebarView';
export const DASHBOARD_VIEW_TYPE = 'sentra.dashboardPanel';

export class SentraUiController implements vscode.Disposable {
  private readonly core: SentraUiCore;
  private readonly statusBarItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private dashboardPanel: vscode.WebviewPanel | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    deps: {
      observatory: Pick<ObservatoryHandle, 'getSnapshot' | 'onDidUpdate' | 'refresh'>;
      monitor: {
        getSnapshot(): MonitoringSnapshot;
        onDidUpdate(listener: MonitoringListener): () => void;
      };
      runAudit: (options?: AuditOptions) => Promise<HarnessAuditReport>;
      getWorkspacePath: () => string | undefined;
    }
  ) {
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBarItem.command = 'workbench.view.extension.sentra';
    this.statusBarItem.name = 'Sentra Telemetry';
    this.statusBarItem.show();

    const statusBarSink: StatusBarSink = {
      apply: (state) => {
        this.statusBarItem.text = state.text;
        this.statusBarItem.tooltip = state.tooltip;
        this.statusBarItem.backgroundColor = state.isCritical
          ? new vscode.ThemeColor('statusBarItem.errorBackground')
          : undefined;
        this.statusBarItem.color = state.isCritical
          ? new vscode.ThemeColor('statusBarItem.errorForeground')
          : undefined;
      },
    };

    const PROVIDER_LABELS: Record<UiProviderId, string> = {
      codex: 'Codex',
      claude: 'Claude Code',
      antigravity: 'Antigravity',
    };

    const readBudget = (provider: UiProviderId): number | null => {
      const v = vscode.workspace.getConfiguration('sentra').get<number | null>(`contextBudget.${provider}`, null);
      return typeof v === 'number' && Number.isFinite(v) && v >= 1000 ? Math.round(v) : null;
    };

    const readCapacity = (provider: UiProviderId): number | undefined => {
      const v = vscode.workspace.getConfiguration('sentra').get<unknown>(`contextCapacity.${provider}`, null);
      return normalizeContextCapacity(v);
    };

    const promptBudget = async (provider: UiProviderId): Promise<void> => {
      const label = PROVIDER_LABELS[provider];
      const current = readBudget(provider);
      const cap = readCapacity(provider);
      const maxTokens = cap ?? 10_000_000;
      const raw = await vscode.window.showInputBox({
        title: `Sentra — Context Budget (${label})`,
        prompt:
          cap !== undefined
            ? `Set a personal per-inference context token ceiling (max ${cap.toLocaleString('en-US')} tokens, configured capacity). Leave empty or enter off to disable.`
            : 'Set a personal per-inference context token ceiling (e.g. 120k, 150000). Leave empty or enter off to disable.',
        placeHolder: '120k',
        value: current !== null ? `${Math.round(current / 1000)}k` : '',
        validateInput: (val) => {
          const t = val.trim().toLowerCase();
          if (!t || t === 'off' || t === 'none' || t === '0') return undefined;
          const m = /^(\d+(?:\.\d+)?)\s*(k|m)?$/.exec(t);
          if (!m) return 'Enter a token count like 120k, 150000, or leave empty to disable.';
          const mult = m[2] === 'm' ? 1_000_000 : m[2] === 'k' ? 1_000 : 1;
          const n = Math.round(Number(m[1]) * mult);
          if (!Number.isFinite(n) || n < 1000) return 'Budget must be at least 1,000 tokens.';
          if (n > maxTokens) {
            return cap !== undefined
              ? `Budget cannot exceed configured context capacity (${cap.toLocaleString('en-US')} tokens).`
              : 'Budget cannot exceed 10,000,000 tokens.';
          }
          return undefined;
        },
      });
      if (raw === undefined) return;
      const t = raw.trim().toLowerCase();
      let next: number | null = null;
      if (t && t !== 'off' && t !== 'none' && t !== '0') {
        const m = /^(\d+(?:\.\d+)?)\s*(k|m)?$/.exec(t);
        if (m) {
          const mult = m[2] === 'm' ? 1_000_000 : m[2] === 'k' ? 1_000 : 1;
          next = Math.min(maxTokens, Math.round(Number(m[1]) * mult));
        }
      }
      await writeBudget(provider, next);
    };

    const writeBudget = async (provider: UiProviderId, next: number | null): Promise<void> => {
      try {
        const cap = readCapacity(provider);
        const clamped = next !== null && cap !== undefined ? Math.min(next, cap) : next;
        await vscode.workspace
          .getConfiguration('sentra')
          .update(`contextBudget.${provider}`, clamped, vscode.ConfigurationTarget.Global);
        this.core.onConfigChanged();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Sentra: failed to update Context Budget (${msg}).`);
      }
    };

    this.core = new SentraUiCore({
      observatory: deps.observatory,
      monitor: deps.monitor,
      runAudit: deps.runAudit,
      openFormattedReport: async (content, format) => {
        const doc = await vscode.workspace.openTextDocument({ content, language: format });
        await vscode.window.showTextDocument(doc, { preview: false });
      },
      openDashboardSurface: (view) => this.openDashboard(view),
      openSettings: () => {
        void vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${this.context.extension.id}`);
      },
      statusBar: statusBarSink,
      getWorkspacePath: deps.getWorkspacePath,
      getContextBudgetTokens: readBudget,
      promptContextBudget: promptBudget,
      setContextBudget: writeBudget,
    });

    const sidebarProvider: vscode.WebviewViewProvider = {
      resolveWebviewView: (webviewView) => {
        this.configureWebview(webviewView.webview, 'sidebar', 'Sentra HUD');
        const sink: WebviewSink = {
          get visible() {
            return webviewView.visible;
          },
          postMessage: (msg) => webviewView.webview.postMessage(msg),
        };
        this.core.attachSidebar(sink);

        const viewDisposables: vscode.Disposable[] = [
          webviewView.webview.onDidReceiveMessage((raw: unknown) => {
            void this.core.handleRawMessage(raw, 'sidebar');
          }),
          webviewView.onDidChangeVisibility(() => {
            this.core.onSidebarVisibilityChanged();
          }),
          webviewView.onDidDispose(() => {
            this.core.detachSidebar(sink);
            for (const d of viewDisposables) d.dispose();
          }),
        ];
      },
    };

    this.disposables.push(
      this.statusBarItem,
      vscode.workspace.onDidChangeConfiguration((ev) => {
        if (ev.affectsConfiguration('sentra.contextBudget')) {
          this.core.onConfigChanged();
        }
      }),
      vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, sidebarProvider, {
        webviewOptions: { retainContextWhenHidden: false },
      })
    );
  }

  openDashboard(view?: DashboardViewId): void {
    if (this.dashboardPanel) {
      if (view) this.core.setDashboardView(view);
      this.dashboardPanel.reveal(vscode.ViewColumn.Active);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      DASHBOARD_VIEW_TYPE,
      'Sentra',
      vscode.ViewColumn.Active,
      {
        ...this.localWebviewOptions(),
        retainContextWhenHidden: false,
      }
    );
    this.dashboardPanel = panel;
    this.configureWebview(panel.webview, 'dashboard', 'Sentra — Telemetry Dashboard');

    const sink: WebviewSink = {
      get visible() {
        return panel.visible;
      },
      postMessage: (msg) => panel.webview.postMessage(msg),
    };
    this.core.attachDashboard(sink, view);

    const panelDisposables: vscode.Disposable[] = [
      panel.webview.onDidReceiveMessage((raw: unknown) => {
        void this.core.handleRawMessage(raw, 'dashboard');
      }),
      panel.onDidChangeViewState(() => {
        this.core.onDashboardVisibilityChanged();
      }),
      panel.onDidDispose(() => {
        if (this.dashboardPanel === panel) this.dashboardPanel = undefined;
        this.core.detachDashboard(sink);
        for (const d of panelDisposables) d.dispose();
      }),
    ];
  }

  onWorkspaceChanged(): void {
    this.core.onWorkspaceChanged();
  }

  async runAuditCommand(format: 'markdown' | 'json'): Promise<boolean> {
    if (this.core.getDetectedProviders().length === 0) {
      void vscode.window.showInformationMessage('Sentra: no supported AI providers detected on this machine.');
      return false;
    }
    const report = await this.core.triggerAudit();
    if (!report) return false;
    const content = format === 'json' ? formatAuditReportJson(report) : formatAuditReportMarkdown(report);
    const doc = await vscode.workspace.openTextDocument({ content, language: format });
    await vscode.window.showTextDocument(doc, { preview: false });
    return true;
  }

  private localWebviewOptions(): vscode.WebviewOptions {
    const webviewRoot = vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview');
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    return {
      enableScripts: true,
      enableForms: false,
      enableCommandUris: false,
      localResourceRoots: [webviewRoot, mediaRoot],
    };
  }

  private configureWebview(webview: vscode.Webview, surface: UiSurface, title: string): void {
    webview.options = this.localWebviewOptions();
    const webviewScriptDir = vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview', 'webview');
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewScriptDir, 'main.js')).toString();
    const styleUris = ['tokens.css', 'hud.css'].map((file) =>
      webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, file)).toString()
    );
    webview.html = renderWebviewHtml({
      cspSource: webview.cspSource,
      nonce: createNonce(),
      scriptUri,
      styleUris,
      title,
      surface,
    });
  }

  dispose(): void {
    this.dashboardPanel?.dispose();
    this.dashboardPanel = undefined;
    this.core.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}
