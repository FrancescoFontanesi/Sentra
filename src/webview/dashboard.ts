// Streamlined Analytical Dashboard:
// - 01 / OBSERVATORY: Header -> Panel 01 Context Analysis (full-width chart + integrated Context Budget Analysis)
//                     -> Diagnostic 01 Preventive Rules Ledger (compact expandable table)
// - 02 / HARNESS AUDITOR: Provider inventory and observed startup context.

import type {
  AlertItemVM,
  AuditProviderSummaryVM,
  AuditUiState,
  ContextBudgetVM,
  DashboardViewId,
  DashboardViewModel,
  UiProviderId,
  WebviewToHostMessage,
} from '../ui/protocol.js';
import { ContextEvolutionChartWidget } from './charts.js';
import {
  createButton,
  createMark,
  createRule,
  el,
  fmtBytes,
  fmtClock,
  fmtTokens,
  shortId,
} from './components.js';
import { decodeElement, triggerPulseClass } from './motion.js';

export type AuditScopeChoice = 'all' | 'codex' | 'claude' | 'antigravity';

export class DashboardView {
  private readonly obsTab: HTMLButtonElement;
  private readonly audTab: HTMLButtonElement;
  private readonly provBar: HTMLDivElement;
  private readonly provCodeEl: HTMLSpanElement;
  private readonly provNameEl: HTMLSpanElement;
  private readonly provOtherEl: HTMLSpanElement;
  private readonly obsContainer: HTMLDivElement;
  private readonly audContainer: HTMLDivElement;

  // Observatory Header Session Reference & State Banner
  private readonly idLine: HTMLDivElement;
  private readonly stateBannerSlot: HTMLDivElement;

  // Panel 01: Context Analysis (Chart + Integrated Context Budget Analysis)
  private readonly evoChart: ContextEvolutionChartWidget;
  private readonly budgetAnalysisHost: HTMLDivElement;

  // Diagnostic 01: Preventive Rules Ledger (Compact Expandable Table)
  private readonly ledgerSection: HTMLElement;
  private readonly ledgerMetaEl: HTMLSpanElement;
  private readonly ledgerTableHost: HTMLDivElement;
  private readonly ledgerPersonalNote: HTMLDivElement;

  private activeView: DashboardViewId = 'observatory';
  private lastProvider: UiProviderId | null | undefined;
  private auditScope: AuditScopeChoice = 'all';
  private readonly expandedEvidence = new Set<string>();
  private lastVm: DashboardViewModel | undefined;
  private lastAuditSig = '';

  constructor(root: HTMLElement, private readonly post: (msg: WebviewToHostMessage) => void) {
    const shell = el('main', 'shell shell--dashboard');
    shell.setAttribute('aria-label', 'Sentra Telemetry Dashboard');

    // ── Top Bar (Single-source-of-truth read-only provider indicator synced from Sidebar) ──
    const top = el('header', 'top-bar anim-shutter');
    const left = el('div', 'row-inline');
    left.style.gap = '24px';
    const wm = el('div', 'wordmark');
    wm.append(el('span', 'wordmark__name', 'SENTRA'));

    const nav = el('nav', 'nav-tabs');
    nav.setAttribute('role', 'tablist');
    nav.setAttribute('aria-label', 'Dashboard views');

    this.obsTab = el('button', 'nav-tab', '01 / OBSERVATORY');
    this.obsTab.type = 'button';
    this.obsTab.setAttribute('role', 'tab');
    this.obsTab.addEventListener('click', () => post({ type: 'switchDashboardView', view: 'observatory' }));

    this.audTab = el('button', 'nav-tab', '02 / HARNESS AUDITOR');
    this.audTab.type = 'button';
    this.audTab.setAttribute('role', 'tab');
    this.audTab.addEventListener('click', () => post({ type: 'switchDashboardView', view: 'auditor' }));

    nav.append(this.obsTab, this.audTab);
    left.append(wm, nav);

    this.provBar = el('div', 'dash-prov-bar');
    const provPill = el('div', 'dash-prov-pill');
    provPill.title = 'Active provider (synced from Sentra Sidebar)';
    this.provCodeEl = el('span', 'dash-prov-pill__code', 'CDX');
    this.provNameEl = el('span', 'dash-prov-pill__name', 'CODEX');
    provPill.append(this.provCodeEl, this.provNameEl);
    this.provOtherEl = el('span', 'mark', '');
    this.provBar.append(
      provPill,
      this.provOtherEl,
      createButton('REFRESH', () => post({ type: 'refreshObservatory' }), {
        variant: 'bare',
        ariaLabel: 'Refresh observatory snapshot',
      }),
      createButton('SETTINGS', () => post({ type: 'openSettings' }), {
        variant: 'bare',
        ariaLabel: 'Open Sentra settings',
      })
    );

    top.append(left, this.provBar);
    shell.append(top, createRule(true));

    // ── View 01: Observatory (Context Analysis + Preventive Rules Ledger) ──
    this.obsContainer = el('div');
    this.obsContainer.style.display = 'flex';
    this.obsContainer.style.flexDirection = 'column';
    this.obsContainer.style.gap = '14px';

    this.idLine = el('div', 'row-between');
    this.stateBannerSlot = el('div');

    // Panel 01: Central Context Analysis Stage (full width immediately after header)
    this.evoChart = new ContextEvolutionChartWidget(() => post({ type: 'promptContextBudget' }));
    this.budgetAnalysisHost = el('div', 'ctx-budget-panel');
    this.budgetAnalysisHost.style.display = 'none';
    this.evoChart.element.append(this.budgetAnalysisHost);

    // Diagnostic 01: Preventive Rules Ledger (sole diagnostic section below Context Analysis)
    this.ledgerSection = el('section', 'ledger-section');
    this.ledgerSection.setAttribute('aria-label', 'Preventive rules ledger');
    const ledgerHead = el('div', 'row-between');
    ledgerHead.append(el('span', 't-label', '01 / PREVENTIVE RULES LEDGER'));
    this.ledgerMetaEl = el('span', 't-micro', '');
    ledgerHead.append(this.ledgerMetaEl);
    this.ledgerTableHost = el('div');
    this.ledgerPersonalNote = el('div', 'ledger-personal-note');
    this.ledgerPersonalNote.style.display = 'none';
    this.ledgerSection.append(ledgerHead, this.ledgerTableHost, this.ledgerPersonalNote);

    this.obsContainer.append(
      this.idLine,
      this.stateBannerSlot,
      this.evoChart.element,
      this.ledgerSection
    );

    // ── View 02: Harness Auditor ──
    this.audContainer = el('div');
    this.audContainer.style.display = 'none';
    this.audContainer.style.flexDirection = 'column';
    this.audContainer.style.gap = '16px';

    shell.append(this.obsContainer, this.audContainer);
    root.replaceChildren(shell);
  }

  update(vm: DashboardViewModel): void {
    this.lastVm = vm;
    const viewChanged = vm.activeView !== this.activeView;
    const providerChanged = this.lastProvider !== undefined && vm.selectedProvider !== this.lastProvider;
    this.activeView = vm.activeView;
    this.lastProvider = vm.selectedProvider;

    this.obsTab.setAttribute('aria-selected', String(vm.activeView === 'observatory'));
    this.audTab.setAttribute('aria-selected', String(vm.activeView === 'auditor'));
    this.provBar.style.display = vm.activeView === 'observatory' ? 'inline-flex' : 'none';
    this.obsContainer.style.display = vm.activeView === 'observatory' ? 'flex' : 'none';
    this.audContainer.style.display = vm.activeView === 'auditor' ? 'flex' : 'none';

    // Update single-source-of-truth provider readout (controlled from Sidebar)
    const CODES: Record<UiProviderId, string> = { codex: 'CDX', claude: 'CLD', antigravity: 'AGY' };
    const NAMES: Record<UiProviderId, string> = { codex: 'CODEX', claude: 'CLAUDE CODE', antigravity: 'ANTIGRAVITY' };
    if (vm.selectedProvider !== null) {
      this.provCodeEl.textContent = CODES[vm.selectedProvider];
      decodeElement(this.provNameEl, NAMES[vm.selectedProvider], providerChanged);
    } else {
      this.provCodeEl.textContent = vm.initializing ? 'INIT' : '—';
      this.provNameEl.textContent = vm.initializing ? 'DETECTING' : 'NO PROVIDERS';
    }

    const other = vm.otherProviderAlerts;
    if (other && other.activeCritical > 0) {
      this.provOtherEl.className = 'mark mark--attn';
      this.provOtherEl.textContent = `${CODES[other.provider]} ×${other.activeCritical} CRIT`;
      this.provOtherEl.style.display = '';
    } else if (other && other.activeWarning > 0) {
      this.provOtherEl.className = 'mark mark--outline';
      this.provOtherEl.textContent = `${CODES[other.provider]} ▲${other.activeWarning}`;
      this.provOtherEl.style.display = '';
    } else {
      this.provOtherEl.style.display = 'none';
      this.provOtherEl.textContent = '';
    }

    if (viewChanged) {
      const target = vm.activeView === 'observatory' ? this.obsContainer : this.audContainer;
      triggerPulseClass(target, 'anim-view', 200);
    } else if (providerChanged && vm.activeView === 'observatory') {
      triggerPulseClass(this.obsContainer, 'anim-view', 180);
    }

    if (vm.activeView === 'observatory') {
      this.updateObservatory(vm);
    } else {
      this.updateAuditor(vm.audit, vm.detectedProviders, vm.initializing);
    }
  }

  private updateObservatory(vm: DashboardViewModel): void {
    this.idLine.replaceChildren();
    this.stateBannerSlot.replaceChildren();

    if (
      vm.selectedProvider === null ||
      vm.identity === null ||
      vm.coverage === null ||
      vm.context === null ||
      vm.series === null
    ) {
      this.evoChart.element.style.display = 'none';
      this.ledgerSection.style.display = 'none';
      const b = el('div', 'state-strip');
      b.append(
        createMark(vm.initializing ? '□ INITIALIZING' : '— NO PROVIDERS DETECTED', 'muted'),
        el(
          'span',
          't-data mut',
          vm.initializing
            ? 'Detecting local Codex, Claude Code, and Antigravity environments...'
            : 'No supported AI providers were detected on this machine. Install or start Codex, Claude Code, or Antigravity to enable passive monitoring.'
        )
      );
      this.stateBannerSlot.append(b);
      return;
    }

    this.evoChart.element.style.display = '';
    this.ledgerSection.style.display = '';

    // Compact session reference & essential observation validity indicators
    const idLeft = el('div', 'row-inline');
    idLeft.append(
      createMark(
        `${vm.identity.statusGlyph} ${vm.identity.statusCode}`,
        vm.identity.status === 'error' ? 'crit' : vm.identity.status === 'active' ? 'ink' : 'muted'
      ),
      el('span', 't-micro', `MODEL ${vm.identity.currentModel ?? '—'}`),
      el('span', 't-micro dim', `SESS ${shortId(vm.identity.nativeSessionId, 14)}`)
    );
    if (vm.coverage.level !== 'complete') {
      idLeft.append(createMark(vm.coverage.levelLabel, 'outline'));
    }

    const idRight = el('div', 'row-inline');
    if (vm.identity.workspaceMatch === 'mismatched') {
      idRight.append(createMark(`▲ OTHER WS (${vm.identity.workspace ?? 'unknown'})`, 'attn'));
    } else if (vm.identity.workspace) {
      idRight.append(el('span', 't-micro', `WS ${vm.identity.workspace}`));
    }
    if (vm.identity.isHistoricalSession) {
      idRight.append(createMark('LATEST OBSERVED SESSION', 'outline'));
    }
    if (vm.identity.ambiguous) {
      idRight.append(createMark(`▲ AMBIG (${vm.identity.candidateCount})`, 'attn'));
    }
    this.idLine.append(idLeft, idRight);

    // Explicit error / unavailable / no_session state strip
    this.stateBannerSlot.replaceChildren();
    if (vm.identity.status === 'error') {
      const b = el('div', 'state-strip state-strip--err');
      b.append(
        createMark('× ACQUISITION ERROR', 'invert'),
        el('span', 't-data', vm.identity.lastError ?? 'Provider acquisition error.'),
        createButton('RETRY', () => this.post({ type: 'refreshObservatory' }), { variant: 'outline' })
      );
      this.stateBannerSlot.append(b);
    } else if (vm.identity.status === 'unavailable' || vm.identity.status === 'no_session') {
      const b = el('div', 'state-strip');
      b.append(
        createMark(vm.identity.status === 'unavailable' ? '— PROVIDER UNAVAILABLE' : '○ NO SESSION OBSERVED', 'muted')
      );
      this.stateBannerSlot.append(b);
    }

    // ── Panel 01: Central Context Analysis (Chart + Integrated Context Budget Simulation) ──
    this.evoChart.update(vm.series, vm.context.windowTokens, vm.context.budget.budgetTokens);
    this.renderBudgetAnalysisStrip(vm.context.budget);

    // ── Diagnostic 01: Preventive Rules Ledger ──
    this.renderLedgerTable(vm.alerts, vm.context.budget);
  }

  private renderBudgetAnalysisStrip(b: ContextBudgetVM): void {
    this.budgetAnalysisHost.replaceChildren();
    if (!b.enabled || b.budgetTokens === null) {
      this.budgetAnalysisHost.style.display = 'none';
      return;
    }
    this.budgetAnalysisHost.style.display = 'flex';

    if (b.coverage === 'unavailable') {
      this.budgetAnalysisHost.append(
        el(
          'div',
          't-micro dim',
          `PERSONAL LIMIT SIMULATION (${fmtTokens(b.budgetTokens)}) · INSUFFICIENT DATA (NO VALID SINGLE-CONTEXT INFERENCES)`
        )
      );
      return;
    }

    const grid = el('div', 'ctx-budget-grid');
    const mkCol = (label: string, val: string, valCls = 't-num-md') => {
      const c = el('div', 'ctx-budget-metric');
      c.append(el('span', 't-micro', label), el('span', valCls, val));
      return c;
    };

    const cumPos = b.cumulativeExcessTokens !== null && b.cumulativeExcessTokens > 0;
    grid.append(
      mkCol('OBSERVED INPUT', fmtTokens(b.observedInputTokens)),
      mkCol(
        'TOTAL INPUT ABOVE LIMIT',
        b.cumulativeExcessTokens !== null ? (cumPos ? `+${fmtTokens(b.cumulativeExcessTokens)}` : '0') : '—',
        cumPos ? 't-num-md attn-ink' : 't-num-md'
      ),
      mkCol('INPUT IF CAPPED AT LIMIT', fmtTokens(b.hypotheticalCappedInputTokens)),
      mkCol(
        'THEORETICAL INPUT REDUCTION',
        b.theoreticalInputReductionPercent !== null ? `-${b.theoreticalInputReductionPercent.toFixed(1)}%` : '—',
        cumPos ? 't-num-md' : 't-num-md mut'
      )
    );

    const foot = el('div', 'row-between');
    const scopeText =
      `SCOPE: PRIMARY DIRECT (${b.includedInferenceCount.toLocaleString('en-US')} INF` +
      `${b.overBudgetInferenceCount > 0 ? ` · ${b.overBudgetInferenceCount} ABOVE LIMIT` : ''}` +
      `${b.excludedInferenceCount > 0 ? ` · ${b.excludedInferenceCount} EXCLUDED` : ''})` +
      ` · ASSUMES SAME INFERENCE COUNT — THEORETICAL INPUT BOUND, NOT GUARANTEED USAGE/QUOTA SAVINGS`;
    foot.append(el('span', 't-micro dim', scopeText));
    if (b.coverage === 'partial') {
      foot.append(createMark('□ PARTIAL COVERAGE', 'outline'));
    }

    this.budgetAnalysisHost.append(grid, foot);
  }

  private renderLedgerTable(alerts: readonly AlertItemVM[], budget: ContextBudgetVM): void {
    const activeCnt = alerts.filter((a) => a.state === 'active').length;
    const neCnt = alerts.filter((a) => a.state === 'not_evaluable').length;
    this.ledgerMetaEl.textContent = `${activeCnt} ACTIVE · ${neCnt} INSUFFICIENT DATA · ${alerts.length} RULES`;
    this.ledgerTableHost.replaceChildren();

    const tbl = el('table', 'hud-table ledger-table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['RULE', 'OBSERVED', 'THRESHOLD', 'STATE']) {
      hr.append(el('th', h === 'OBSERVED' || h === 'THRESHOLD' ? 'num' : undefined, h));
    }
    thead.append(hr);
    const tbody = el('tbody');

    for (const a of alerts) {
      const isCrit = a.state === 'active' && a.severity === 'critical';
      const isWarn = a.state === 'active' && a.severity === 'warning';
      const expanded = this.expandedEvidence.has(a.id);

      const tr = el(
        'tr',
        isCrit
          ? 'ledger-tr ledger-tr--crit'
          : isWarn
            ? 'ledger-tr ledger-tr--warn'
            : 'ledger-tr'
      );
      tr.tabIndex = 0;
      tr.setAttribute('aria-expanded', String(expanded));
      const toggle = () => {
        if (this.expandedEvidence.has(a.id)) this.expandedEvidence.delete(a.id);
        else this.expandedEvidence.add(a.id);
        if (this.lastVm && this.lastVm.context) this.renderLedgerTable(this.lastVm.alerts, this.lastVm.context.budget);
      };
      tr.addEventListener('click', toggle);
      tr.addEventListener('keydown', (ev: KeyboardEvent) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          toggle();
        }
      });

      const tdRule = el('td');
      const ruleWrap = el('span', 'row-inline');
      ruleWrap.append(
        el('span', 'ledger-chev', expanded ? '▾' : '▸'),
        el('span', undefined, a.label),
        createMark(a.scope.toUpperCase(), 'muted')
      );
      if (a.turnPhaseLabel) ruleWrap.append(createMark(a.turnPhaseLabel, 'outline'));
      tdRule.append(ruleWrap);

      const tdObs = el(
        'td',
        isCrit ? 'num crit-ink' : a.state === 'not_evaluable' ? 'num dim' : 'num',
        a.state === 'not_evaluable' ? '—' : a.observedDisplay
      );
      const tdThr = el('td', 'num mut', a.state === 'not_evaluable' ? '—' : a.thresholdDisplay);
      const tdState = el('td');
      tdState.append(
        isCrit
          ? createMark('× CRIT', 'crit')
          : isWarn
            ? createMark('▲ WARN', 'invert')
            : a.state === 'resolved'
              ? createMark('■ RESOLVED', 'muted')
              : createMark('— INSUFFICIENT DATA', 'muted')
      );

      tr.append(tdRule, tdObs, tdThr, tdState);
      tbody.append(tr);

      if (expanded) {
        const detTr = el('tr', 'ledger-detail-row');
        const detTd = el('td');
        detTd.colSpan = 4;
        detTd.append(el('div', 't-micro', a.summary));
        const dl = el('dl', 'ledger-ev');
        const add = (k: string, v: string) => dl.append(el('dt', undefined, k), el('dd', undefined, v));
        add('RULE', a.ruleId);
        add('COVERAGE', `${a.coverageStatus.toUpperCase()}${a.coverageReason ? ` · ${a.coverageReason}` : ''}`);
        if (a.activatedAtMs !== undefined) add('ACTIVATED', fmtClock(a.activatedAtMs));
        if (a.resolvedAtMs !== undefined) add('RESOLVED', fmtClock(a.resolvedAtMs));
        for (const ev of a.evidence) add(ev.key, ev.value);
        detTd.append(dl);
        detTr.append(detTd);
        tbody.append(detTr);
      }
    }

    tbl.append(thead, tbody);
    this.ledgerTableHost.append(tbl);

    // Personal Context Budget condition shown separately (NEVER as a 7th PreventiveMonitor rule)
    this.ledgerPersonalNote.replaceChildren();
    if (budget.enabled && budget.overBudget && budget.currentExcessTokens !== null && budget.budgetTokens !== null) {
      this.ledgerPersonalNote.style.display = 'flex';
      this.ledgerPersonalNote.append(
        createMark('▲ ABOVE PERSONAL LIMIT', 'attn'),
        el(
          'span',
          't-micro',
          `CONTEXT IS ${fmtTokens(budget.currentExcessTokens)} ABOVE YOUR LIMIT OF ${fmtTokens(budget.budgetTokens)} · NOT A PREVENTIVE RULE`
        )
      );
    } else {
      this.ledgerPersonalNote.style.display = 'none';
    }
  }

  // ── View 02: Compact Harness Auditor Diagnostic Summary (scoped to detected providers) ──
  private updateAuditor(
    audit: AuditUiState,
    detectedProviders: readonly UiProviderId[],
    initializing: boolean
  ): void {
    if (detectedProviders.length === 1) {
      this.auditScope = detectedProviders[0]!;
    } else if (this.auditScope !== 'all' && !detectedProviders.includes(this.auditScope)) {
      this.auditScope = 'all';
    }

    const sig = JSON.stringify([
      initializing,
      detectedProviders,
      this.auditScope,
      audit.status,
      audit.status === 'completed'
        ? [audit.summary.auditedAt, audit.summary.durationMs]
        : audit.status === 'error'
          ? audit.message
          : audit.workspacePath,
    ]);
    if (sig === this.lastAuditSig) return;
    this.lastAuditSig = sig;
    this.audContainer.replaceChildren();

    const isRunning = audit.status === 'running';
    const hasDetected = detectedProviders.length > 0;
    const targetProviders = (): UiProviderId[] =>
      !hasDetected
        ? []
        : detectedProviders.length === 1
          ? [detectedProviders[0]!]
          : this.auditScope === 'all'
            ? [...detectedProviders]
            : [this.auditScope];

    const actionBar = el('div', 'aud-bar');
    const leftActs = el('div', 'row-inline');
    leftActs.append(el('span', 't-label', '02 / HARNESS AUDITOR · READ-ONLY ON DEMAND'));

    const controls = el('div', 'aud-bar__controls');
    const SCOPE_LABELS: Record<UiProviderId, string> = {
      codex: 'CODEX',
      claude: 'CLAUDE',
      antigravity: 'AGY',
    };

    if (detectedProviders.length >= 2) {
      const scopeGrp = el('div', 'aud-scope-grp');
      scopeGrp.setAttribute('role', 'radiogroup');
      scopeGrp.setAttribute('aria-label', 'Audit provider scope');
      const choices: Array<{ id: AuditScopeChoice; label: string }> = [
        { id: 'all', label: 'ALL' },
        ...detectedProviders.map((id) => ({ id, label: SCOPE_LABELS[id] })),
      ];
      for (const s of choices) {
        const b = createButton(s.label, () => {
          this.auditScope = s.id;
          this.lastAuditSig = '';
          if (this.lastVm) this.updateAuditor(this.lastVm.audit, this.lastVm.detectedProviders, this.lastVm.initializing);
        }, { variant: this.auditScope === s.id ? 'primary' : 'outline', disabled: isRunning });
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(this.auditScope === s.id));
        scopeGrp.append(b);
      }
      controls.append(scopeGrp, el('span', 'aud-act-sep'));
    } else if (detectedProviders.length === 1) {
      controls.append(createMark(SCOPE_LABELS[detectedProviders[0]!], 'outline'), el('span', 'aud-act-sep'));
    }

    const runBtn = createButton(
      isRunning ? 'AUDITING...' : 'RUN AUDIT',
      () => this.post({ type: 'runAudit', providers: targetProviders() }),
      { variant: 'primary', disabled: isRunning || !hasDetected }
    );
    runBtn.classList.add('aud-run-btn');

    const exportsGrp = el('div', 'aud-exports');
    exportsGrp.append(
      createButton('OPEN MARKDOWN ↗', () => this.post({ type: 'openAuditReport', format: 'markdown' }), {
        variant: 'outline',
        disabled: audit.status !== 'completed',
      }),
      createButton('OPEN JSON ↗', () => this.post({ type: 'openAuditReport', format: 'json' }), {
        variant: 'outline',
        disabled: audit.status !== 'completed',
      })
    );

    controls.append(runBtn, el('span', 'aud-act-sep'), exportsGrp);
    actionBar.append(leftActs, controls);
    this.audContainer.append(actionBar);

    if (!hasDetected && audit.status !== 'completed') {
      const st = el('div', 'state-strip');
      st.append(
        createMark(initializing ? '□ INITIALIZING' : '— NO PROVIDERS DETECTED', 'muted'),
        el(
          'span',
          't-data mut',
          initializing
            ? 'Detecting local Codex, Claude Code, and Antigravity environments...'
            : 'No supported AI providers detected on this machine. Harness auditing is unavailable until a provider is detected.'
        )
      );
      this.audContainer.append(st);
      return;
    }

    if (audit.status === 'idle' || audit.status === 'cleared') {
      const st = el('div', 'state-strip');
      st.append(
        createMark(audit.status === 'cleared' ? '○ PREVIOUS AUDIT CLEARED (WORKSPACE CHANGED)' : '○ AUDITOR INACTIVE', 'muted'),
        el(
          'span',
          't-data mut',
          audit.status === 'cleared'
            ? 'Workspace changed: previous results were discarded. Run a new audit to inspect the current workspace.'
            : 'No report in memory. Audits execute strictly on demand, read-only, without modifying local harness files.'
        )
      );
      this.audContainer.append(st);
      return;
    }

    if (audit.status === 'running') {
      const st = el('div', 'state-strip');
      const row = el('div', 'row-inline');
      const prog = el('span', 'step-prog');
      prog.setAttribute('role', 'progressbar');
      prog.setAttribute('aria-label', 'Audit running');
      for (let i = 0; i < 10; i += 1) prog.append(el('i', 'on'));
      row.append(
        createMark(`SCANNING ${audit.providers.map((p) => p.toUpperCase()).join(' + ')}`, 'invert'),
        prog
      );
      st.append(row, el('span', 't-micro', 'COLLECTING STATIC CONFIGURATIONS & CURRENT SESSION EVIDENCE...'));
      this.audContainer.append(st);
      return;
    }

    if (audit.status === 'error') {
      const st = el('div', 'state-strip state-strip--err');
      st.append(
        createMark('× AUDIT FAILED', 'invert'),
        el('span', 't-data', audit.message),
        createButton('RETRY', () => this.post({ type: 'runAudit', providers: targetProviders() }), { variant: 'outline' })
      );
      this.audContainer.append(st);
      return;
    }

    const sum = audit.summary;
    const totalComponents = sum.sections.reduce((acc, s) => acc + s.componentsTotal, 0);
    const totalOverlaps = sum.sections.reduce((acc, s) => acc + s.overlapsTotal, 0);
    const matches = sum.sections.map((s) => s.runtimeEvidence.workspaceMatch);
    const anyMismatch = matches.some((m) => m === 'mismatched');
    const allMatched = matches.length > 0 && matches.every((m) => m === 'matched');
    const noFilter =
      sum.workspaceStatus === 'none' || (matches.length > 0 && matches.every((m) => m === 'no_workspace_filter'));
    const wsKpiValue = anyMismatch ? 'MISMATCH' : allMatched ? 'ALIGNED' : noFilter ? 'NO FILTER' : 'UNVERIFIED';

    const kpi = el('section', 'aud-kpi-strip');
    const mkKpi = (
      label: string,
      val: string,
      sub: string,
      opts: { attnTop?: boolean; attnVal?: boolean; subMark?: 'attn' | 'outline' } = {}
    ) => {
      const c = el('div', opts.attnTop ? 'ov-cell ov-cell--attn' : 'ov-cell');
      c.append(
        el('span', 't-hud-tag', label),
        el('span', opts.attnVal ? 't-num-lg attn-ink' : 't-num-lg', val),
        opts.subMark ? createMark(sub, opts.subMark) : el('span', 't-micro', sub)
      );
      return c;
    };
    kpi.append(
      mkKpi('COMPONENTS', String(totalComponents), `${sum.sections.length} PROVIDER${sum.sections.length > 1 ? 'S' : ''}`),
      mkKpi('OVERLAPS', String(totalOverlaps), totalOverlaps > 0 ? 'STRUCTURAL · INSPECT' : 'NONE DETECTED'),
      mkKpi('DURATION', `${sum.durationMs} ms`, `AT ${sum.auditedAt.slice(11, 19)}Z`),
      mkKpi('WORKSPACE', wsKpiValue, sum.workspacePath ?? 'NONE', {
        attnTop: anyMismatch,
        attnVal: anyMismatch,
        subMark: anyMismatch ? 'attn' : undefined,
      })
    );
    this.audContainer.append(kpi);

    const isSingle = sum.sections.length === 1;
    const colsClass =
      isSingle
        ? 'aud-cols aud-cols--single'
        : sum.sections.length >= 3
          ? 'aud-cols aud-cols--three'
          : 'aud-cols';
    const cols = el('div', colsClass);
    for (const sec of sum.sections) {
      cols.append(this.renderCompactProviderAudit(sec, isSingle));
    }
    this.audContainer.append(cols);
  }

  private renderCompactProviderAudit(sec: AuditProviderSummaryVM, isSingle: boolean): HTMLElement {
    const col = el('section', 'aud-col');
    const head = el('div', 'row-between');
    head.append(
      el('span', 'aud-col__title', `${sec.providerLabel}${sec.harnessVersion ? ` · v${sec.harnessVersion}` : ''}`),
      createMark(
        `WS: ${sec.runtimeEvidence.workspaceMatch.toUpperCase()}`,
        sec.runtimeEvidence.workspaceMatch === 'mismatched' ? 'attn' : 'outline'
      )
    );
    col.append(head, createRule());

    const barsWrap = el('div', 'aud-fp-grid');
    const startup = sec.startup;
    if (startup) {
      barsWrap.append(
        el('span', 't-hud-tag', sec.providerLabel.toUpperCase() + ' STARTUP / CURRENT CONFIG'),
        el('span', 't-num-lg', startup.input === null ? 'N/A' : '~' + startup.input.toLocaleString('en-US')),
        el('span', 't-micro', startup.model ? 'TOKENS / PARTIAL / ' + startup.model : 'TOKENS / PARTIAL'),
        el('span', 't-data mut', startup.method === 'claude_context_estimate'
          ? 'Current native Claude context estimate. Zero-turn report with model generation blocked.'
          : startup.source === 'native_prompt'
            ? 'Estimate of the model-visible input rendered by the Codex CLI, without a model call.'
            : startup.source === 'native_session'
              ? 'System prompt and tools come from a recorded Antigravity session; skills and rules are current.'
              : startup.source === 'native_catalog'
            ? 'Partial estimate from the native catalog and global files. Native context total is unavailable.'
            : 'Partial estimate from current global settings and local files. Native context total is unavailable.'),
        createRule()
      );
      const max = Math.max(0, ...startup.rows.map(r => r.tokens ?? 0));
      if (max > 0) {
        barsWrap.append(el('span', 't-hud-tag', 'ESTIMATED TEXT / TOKENS'));
        for (const { label, tokens } of startup.rows) {
          if (tokens === null) continue;
          const row = el('div', 'aud-impact');
          const track = el('div', 'cat-bar-track');
          track.setAttribute('aria-hidden', 'true');
          const fill = el('div', 'cat-bar-fill');
          fill.style.width = (100 * tokens / max).toFixed(2) + '%';
          track.append(fill);
          row.append(el('span', undefined, label), el('span', 't-data', tokens.toLocaleString('en-US')), track);
          barsWrap.append(row);
        }
        barsWrap.append(el('span', 't-data mut', startup.method === 'claude_context_estimate'
          ? 'Relative to the largest category. Native values are rounded estimates.'
          : startup.method === 'utf8_bytes_div_3'
            ? 'Relative to the largest block. Native bytes / 3 unit, above billed tokens.'
            : 'Relative to the largest block. Unicode / 4 estimates of the surfaces listed below.'));
      }
      if (startup.deferredToolTokens !== undefined) barsWrap.append(el('span', 't-data mut',
        '~' + startup.deferredToolTokens.toLocaleString('en-US') + ' tokens of deferred tool definitions / excluded from startup subtotal.'));
      const unknown = startup.rows.filter(row => row.tokens === null).map(row => row.label);
      if (unknown.length) barsWrap.append(el('span', 't-data mut', 'Unmeasured / ' + unknown.join(', ')));
      const limitations = el('details');
      limitations.append(el('summary', 't-data', 'Coverage and limitations'));
      for (const note of startup.limitations) limitations.append(el('p', 't-data mut', note));
      barsWrap.append(limitations);
      const catalog = startup.appCatalog;
      if (catalog && !catalog.apps.length) {
        barsWrap.append(createRule(), el('span', 't-hud-tag', 'APP SCHEMAS / LOCAL CACHE'),
          el('span', 't-data', '0 enabled apps in cache / 0 tools / 0 tokens'));
      } else if (catalog) {
        barsWrap.append(createRule(), el('span', 't-hud-tag', 'APP SCHEMAS / LOCAL CACHE'),
          el('span', 't-data', fmtBytes(catalog.bytes) + ' / ~' + catalog.estimatedTokens.toLocaleString('en-US') + ' tokens'));
        const bar = el('div', 'aud-app-bar');
        bar.setAttribute('aria-hidden', 'true');
        const legend = el('div', 'aud-app-legend');
        const groups = catalog.apps.slice(0, 3).map(({ name, schemaBytes }) => ({ name, schemaBytes }));
        if (catalog.apps.length > 3) {
          groups.push({ name: 'Other apps', schemaBytes: catalog.bytes - groups.reduce((sum, app) => sum + app.schemaBytes, 0) });
        }
        for (const group of groups) {
          const share = 100 * group.schemaBytes / catalog.bytes;
          const part = el('span');
          part.style.width = share + '%';
          bar.append(part);
          legend.append(el('span', 't-data', group.name + ' ' + share.toFixed(1) + '%'));
        }
        if (groups.length) barsWrap.append(bar, legend);
        const details = el('details', 'aud-apps');
        details.append(
          el('summary', 't-data', catalog.apps.length + ' enabled apps / ' + catalog.tools + ' cached tools / usage'),
          el('p', 't-data mut', 'Projected definitions only. Exposure at startup is unknown. ' + catalog.sessions +
            ' recent sessions across workspaces. Coverage: ' + catalog.coverage + '. Zero matches do not prove disuse.')
        );
        for (const app of catalog.apps) {
          const row = el('div', 'aud-impact');
          row.append(
            el('span', undefined, app.name + ' / ' + (100 * app.schemaBytes / catalog.bytes).toFixed(1) + '%'),
            el('span', 't-data', '~' + app.estimatedTokens.toLocaleString('en-US') + ' tokens'),
            el('span', 'mut', app.tools + ' tools / ' + (app.directCalls ?? 'N/A') + ' calls / ' +
              (app.indirectRequests ?? 'N/A') + ' indirect requests')
          );
          details.append(row);
        }
        barsWrap.append(el('span', 't-data mut', 'Share of cached schema bytes after config.toml filtering. Actual startup exposure is unknown.'), details);
      } else if (startup.appCacheReason) {
        barsWrap.append(el('span', 't-data mut', 'App cache unavailable / ' + startup.appCacheReason));
      }
      const review = startup.review;
      barsWrap.append(createRule(), el('span', 't-hud-tag', 'CURRENT SKILLS / RECENT USAGE'));
      if (review) {
        barsWrap.append(
          el('span', 't-num-lg', '~' + review.tokens.toLocaleString('en-US') + ' tokens'),
          el('span', 't-data', review.count + ' catalog entries with no usage observed in ' + review.sessions +
            ' sessions across workspaces. Coverage: ' + review.coverage + '.'),
          el('span', 't-data mut', 'Estimated metadata for flagged skills. Check usage and dependencies before archiving.')
        );
      } else {
        barsWrap.append(el('span', 't-data mut', 'N/A / Insufficient metadata or usage evidence.'));
      }
    } else {
      const maxCat = Math.max(1, ...sec.componentsByCategory.map((c) => c.count));
      barsWrap.style.gap = '5px';
      barsWrap.append(
        el('span', 't-hud-tag', `CATEGORIES (${sec.componentsTotal} TOTAL · ${sec.enabledSummary.enabled} EN / ${sec.enabledSummary.disabled} DIS)`)
      );
      for (const c of sec.componentsByCategory) {
        const r = el('div', 'cat-bar-row');
        r.append(el('span', 'mut', c.category.toUpperCase()));
        const tr = el('div', 'cat-bar-track');
        const fl = el('div', 'cat-bar-fill');
        fl.style.width = `${Math.max(2, (c.count / maxCat) * 100).toFixed(1)}%`;
        tr.append(fl);
        r.append(tr, el('span', 't-data', String(c.count)));
        barsWrap.append(r);
      }
    }

    const diagWrap = el('div');
    diagWrap.style.display = 'flex';
    diagWrap.style.flexDirection = 'column';
    diagWrap.style.gap = '10px';

    const rtSummary =
      sec.runtimeFootprint.provenance === 'unavailable'
        ? 'UNAVAILABLE'
        : [
            sec.runtimeFootprint.distinctShapesCount !== undefined ? `${sec.runtimeFootprint.distinctShapesCount} shapes` : undefined,
            sec.runtimeFootprint.totalApiRequestsObserved !== undefined ? `${sec.runtimeFootprint.totalApiRequestsObserved.toLocaleString('en-US')} req` : undefined,
            sec.runtimeFootprint.exposedToolsLatestCount !== undefined ? `${sec.runtimeFootprint.exposedToolsLatestCount} tools` : undefined,
            sec.runtimeFootprint.codexAdditionalToolsCount !== undefined ? `${sec.runtimeFootprint.codexAdditionalToolsCount} add-tools (${fmtBytes(sec.runtimeFootprint.codexAdditionalToolsSchemaBytes)})` : undefined,
          ]
            .filter(Boolean)
            .join(' · ') || 'OBSERVED';

    diagWrap.append(el('span', 't-hud-tag', startup ? 'INVENTORY / FOOTPRINT' : 'FOOTPRINT (3 SEPARATED AXES · TOKENS N/A)'));
    const fpGrid = el('div', 'aud-fp-grid');
    const addFp = (axis: string, val: string, dim = false) => {
      const r = el('div', dim ? 'aud-fp-row aud-fp-row--dim' : 'aud-fp-row');
      r.append(el('span', 't-micro', axis), el('span', dim ? 't-data mut' : 't-data', val));
      fpGrid.append(r);
    };
    addFp('01 STATIC FS', `${sec.staticFootprint.uniqueFilesCount} files · ${fmtBytes(sec.staticFootprint.uniqueFileBytes)} (comp ${fmtBytes(sec.staticFootprint.skillCompanionBytes)})`);
    addFp('02 DECLARED', `${sec.declaredFootprint.totalComponents} comp (${sec.declaredFootprint.standalone} stand / ${sec.declaredFootprint.pluginProvided} plug)`);
    addFp('03 RUNTIME', rtSummary, sec.runtimeFootprint.provenance === 'unavailable');
    diagWrap.append(fpGrid);

    const metaSpec = el('div', 'spec');
    const ovRow = el('div', 'spec__row');
    ovRow.append(
      el('span', 'spec__k', 'OVERLAPS'),
      el(
        'span',
        sec.overlapsTotal > 0 ? 'spec__v' : 'spec__v mut',
        sec.overlapsTotal > 0 ? sec.overlapsByKind.map((o) => `${o.kind}: ${o.count}`).join(' · ') : '0 detected'
      )
    );
    const srcRow = el('div', 'spec__row');
    srcRow.append(
      el('span', 'spec__k', 'SOURCES'),
      el('span', 'spec__v', `${sec.sourcesRead}/${sec.sourcesTotal} read · ${sec.externalBoundaryCount} ext symlink`)
    );
    metaSpec.append(ovRow, srcRow);
    diagWrap.append(metaSpec);

    if (sec.runtimeEvidence.configModifiedAfterSession) {
      const callout = el('div', 'aud-callout');
      callout.append(createMark('▲ CONFIG MTIME > SESSION LAST ACTIVITY', 'attn-ink'));
      diagWrap.append(callout);
    }

    if (sec.limitations.length > 0 || sec.diagnosticsCount > 0) {
      const ul = el('ul', 'diag-list');
      for (const d of sec.diagnosticsByCode.slice(0, 2)) {
        ul.append(el('li', undefined, `${d.code} ×${d.count}`));
      }
      for (const lim of sec.limitations.slice(0, 2)) {
        ul.append(el('li', undefined, lim));
      }
      diagWrap.append(ul);
    }

    if (isSingle) {
      const split = el('div', 'aud-col__split');
      split.append(barsWrap, diagWrap);
      col.append(split);
    } else {
      col.append(barsWrap, createRule(), diagWrap);
    }

    return col;
  }
}
