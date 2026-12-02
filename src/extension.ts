import * as vscode from 'vscode';
import type { ProviderId } from './acquisition/types.js';
import { runHarnessAudit } from './auditor/report.js';
import type { AuditOptions, HarnessAuditReport } from './auditor/types.js';
import { PreventiveMonitor, type MonitoringListener } from './monitoring/monitoring.js';
import type { MonitoringSnapshot } from './monitoring/rules.js';
import { UsageObservatory, type ObservatoryHandle } from './observatory/observatory.js';
import { SentraUiController } from './ui/controller.js';

export interface SentraExtensionHandle extends ObservatoryHandle {
  getMonitoringSnapshot(): MonitoringSnapshot;
  onDidUpdateMonitoring(listener: MonitoringListener): () => void;
  runAudit(options?: AuditOptions): Promise<HarnessAuditReport>;
}

let activeObservatory: UsageObservatory | undefined;
let activeMonitor: PreventiveMonitor | undefined;
let activeUi: SentraUiController | undefined;

function currentWorkspacePath(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export function activate(context: vscode.ExtensionContext): SentraExtensionHandle {
  const verifyCmd = vscode.commands.registerCommand(
    'sentra.verifyInstallation',
    () => {
      void vscode.window.showInformationMessage('Sentra is installed and active.');
    }
  );

  // Coalesce concurrent audits only when effective target options are identical (workspace, trust, providers).
  const inFlightAudits = new Map<string, Promise<HarnessAuditReport>>();
  const runAudit = (options?: AuditOptions): Promise<HarnessAuditReport> => {
    const merged: AuditOptions = {
      workspace: currentWorkspacePath(),
      vscodeWorkspaceTrusted: vscode.workspace.isTrusted,
      ...options,
    };
    const canCoalesce =
      !options?.nowMs &&
      !options?.env &&
      !options?.codexHome &&
      !options?.claudeConfigDir &&
      !options?.claudeJsonPath &&
      !options?.antigravityDir &&
      !options?.antigravityCliDir &&
      !options?.antigravityConfigDir &&
      !options?.homeDir &&
      !options?.managedCodexDirs &&
      !options?.managedClaudeDirs;
    const key = canCoalesce
      ? JSON.stringify({
          w: merged.workspace ?? null,
          t: merged.vscodeWorkspaceTrusted ?? null,
          p: merged.providers ? [...new Set(merged.providers)].sort() : null,
        })
      : undefined;
    if (key && inFlightAudits.has(key)) return inFlightAudits.get(key)!;
    const promise = runHarnessAudit(merged).finally(() => {
      if (key && inFlightAudits.get(key) === promise) inFlightAudits.delete(key);
    });
    if (key) inFlightAudits.set(key, promise);
    return promise;
  };

  const readSubscriptionQuotaEnabled = (): boolean =>
    vscode.workspace.getConfiguration('sentra').get<boolean>('subscriptionQuota.enabled', true);

  const readContextCapacity = (): Record<ProviderId, number | null> => {
    const cfg = vscode.workspace.getConfiguration('sentra');
    return {
      codex: cfg.get<number | null>('contextCapacity.codex', null),
      claude: cfg.get<number | null>('contextCapacity.claude', null),
      antigravity: cfg.get<number | null>('contextCapacity.antigravity', null),
    };
  };

  const observatory = new UsageObservatory({
    workspace: currentWorkspacePath(),
    subscriptionQuotaEnabled: readSubscriptionQuotaEnabled(),
    contextCapacity: readContextCapacity(),
  });
  const monitor = new PreventiveMonitor(observatory);
  const ui = new SentraUiController(context, {
    observatory: observatory.createHandle(),
    monitor: {
      getSnapshot: () => monitor.getSnapshot(),
      onDidUpdate: (listener) => monitor.onDidUpdate(listener),
    },
    runAudit,
    getWorkspacePath: currentWorkspacePath,
  });

  activeObservatory = observatory;
  activeMonitor = monitor;
  activeUi = ui;

  const auditCmd = vscode.commands.registerCommand('sentra.runHarnessAudit', async () => {
    if (observatory.getSnapshot().detectedProviders.length === 0) {
      void vscode.window.showInformationMessage('Sentra: no supported AI providers detected on this machine.');
      return;
    }
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Markdown', description: 'Readable report formatted for review or coding-agent context', format: 'markdown' as const },
        { label: 'JSON', description: 'Machine-readable structured HarnessAuditReport', format: 'json' as const },
      ],
      { placeHolder: 'Select Harness Audit output format (read-only, on demand)' }
    );
    if (!pick) return;

    try {
      await ui.runAuditCommand(pick.format);
    } catch {
      void vscode.window.showErrorMessage('Sentra: Harness Audit failed to complete.');
    }
  });

  const openDashboardCmd = vscode.commands.registerCommand('sentra.openDashboard', () => {
    ui.openDashboard('observatory');
  });

  const openAuditorCmd = vscode.commands.registerCommand('sentra.openAuditor', () => {
    ui.openDashboard('auditor');
  });

  const wsListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    observatory.setWorkspace(currentWorkspacePath());
    ui.onWorkspaceChanged();
  });

  const cfgListener = vscode.workspace.onDidChangeConfiguration((ev) => {
    if (ev.affectsConfiguration('sentra.subscriptionQuota.enabled')) {
      observatory.setSubscriptionQuotaEnabled(readSubscriptionQuotaEnabled());
    }
    if (ev.affectsConfiguration('sentra.contextCapacity')) {
      observatory.setContextCapacity(readContextCapacity());
    }
  });

  context.subscriptions.push(
    verifyCmd,
    auditCmd,
    openDashboardCmd,
    openAuditorCmd,
    wsListener,
    cfgListener,
    {
      dispose: () => {
        inFlightAudits.clear();
        ui.dispose();
        monitor.dispose();
        observatory.dispose();
        if (activeUi === ui) activeUi = undefined;
        if (activeMonitor === monitor) activeMonitor = undefined;
        if (activeObservatory === observatory) activeObservatory = undefined;
      },
    }
  );

  // Non-blocking startup: initial refresh runs asynchronously after activate() returns.
  // Never auto-opens the Dashboard panel.
  observatory.start();
  return {
    ...observatory.createHandle(),
    getMonitoringSnapshot: () => monitor.getSnapshot(),
    onDidUpdateMonitoring: (listener: MonitoringListener) => monitor.onDidUpdate(listener),
    runAudit,
  };
}

export function deactivate(): void {
  activeUi?.dispose();
  activeMonitor?.dispose();
  activeObservatory?.dispose();
  activeUi = undefined;
  activeMonitor = undefined;
  activeObservatory = undefined;
}
