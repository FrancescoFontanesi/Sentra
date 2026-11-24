import * as vscode from 'vscode';
import {
  formatAuditReportJson,
  formatAuditReportMarkdown,
  runHarnessAudit,
} from './auditor/report.js';
import type { AuditOptions, HarnessAuditReport } from './auditor/types.js';
import { PreventiveMonitor, type MonitoringListener } from './monitoring/monitoring.js';
import type { MonitoringSnapshot } from './monitoring/rules.js';
import { UsageObservatory, type ObservatoryHandle } from './observatory/observatory.js';

export interface SentraExtensionHandle extends ObservatoryHandle {
  getMonitoringSnapshot(): MonitoringSnapshot;
  onDidUpdateMonitoring(listener: MonitoringListener): () => void;
  runAudit(options?: AuditOptions): Promise<HarnessAuditReport>;
}

let activeObservatory: UsageObservatory | undefined;
let activeMonitor: PreventiveMonitor | undefined;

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

  const auditCmd = vscode.commands.registerCommand('sentra.runHarnessAudit', async () => {
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Markdown', description: 'Readable report formatted for review or coding-agent context', format: 'markdown' as const },
        { label: 'JSON', description: 'Machine-readable structured HarnessAuditReport', format: 'json' as const },
      ],
      { placeHolder: 'Select Harness Audit output format (read-only, on demand)' }
    );
    if (!pick) return;

    try {
      const report = await runAudit();
      const content = pick.format === 'json' ? formatAuditReportJson(report) : formatAuditReportMarkdown(report);
      const doc = await vscode.workspace.openTextDocument({ content, language: pick.format });
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch {
      void vscode.window.showErrorMessage('Sentra: Harness Audit failed to complete.');
    }
  });

  const observatory = new UsageObservatory({ workspace: currentWorkspacePath() });
  const monitor = new PreventiveMonitor(observatory);
  activeObservatory = observatory;
  activeMonitor = monitor;

  const wsListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    observatory.setWorkspace(currentWorkspacePath());
  });

  context.subscriptions.push(
    verifyCmd,
    auditCmd,
    wsListener,
    {
      dispose: () => {
        inFlightAudits.clear();
        monitor.dispose();
        observatory.dispose();
        if (activeMonitor === monitor) activeMonitor = undefined;
        if (activeObservatory === observatory) activeObservatory = undefined;
      },
    }
  );

  // Non-blocking startup: initial refresh runs asynchronously after activate() returns.
  observatory.start();
  return {
    ...observatory.createHandle(),
    getMonitoringSnapshot: () => monitor.getSnapshot(),
    onDidUpdateMonitoring: (listener: MonitoringListener) => monitor.onDidUpdate(listener),
    runAudit,
  };
}

export function deactivate(): void {
  activeMonitor?.dispose();
  activeObservatory?.dispose();
  activeMonitor = undefined;
  activeObservatory = undefined;
}
