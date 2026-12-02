// Operational sidebar (ADR-007 §5): four sections that answer "when should I intervene?".
// The DOM is mounted once and updated in place; the Context chart takes whatever height is left.

import { stepContextBudget, type AlertItemVM, type IdentityVM, type SidebarViewModel, type UiProviderId, type WebviewToHostMessage } from '../ui/protocol.js';
import { RecentContextChart } from './charts.js';
import {
  createButton,
  createMark,
  createRule,
  el,
  fmtClock,
  fmtTokens,
  NihilTickMeterWidget,
  ProviderSelectorWidget,
  shortId,
  workspaceLabel,
} from './components.js';
import { animateCounter, decodeElement, reducedMotion, triggerPulseClass } from './motion.js';

// Plain-language consequence for each preventive rule; thresholds and evidence stay in the dashboard.
const ALERT_DETAIL: Record<string, (a: AlertItemVM) => string> = {
  context_pressure: () => 'The model context window is close to full',
  context_growth: () => 'Input per inference keeps growing',
  repeated_context_processing: () => 'The same large context is being read again and again',
  agentic_intensity: (a) => `${a.observedDisplay} in the ${a.turnPhaseLabel ?? 'latest turn'}`,
  consumption_acceleration: () => 'Input per minute rose sharply against the previous 5 min',
  quota_pressure: (a) => `${a.observedDisplay} of this window used`,
};

interface QuotaRow {
  root: HTMLDivElement;
  label: HTMLSpanElement;
  value: HTMLSpanElement;
  meter: NihilTickMeterWidget;
}

// Limits sit on a 32K grid, so whole thousands read better than 256.0K.
function fmtLimit(n: number): string {
  return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : `${Math.round(n / 1_000)}K`;
}

function section(tag: string): { root: HTMLElement; head: HTMLDivElement; aside: HTMLSpanElement } {
  const root = el('section', 'sb-sec');
  const head = el('div', 'sb-sec__head');
  const aside = el('span', 'sb-aside');
  // Tag: index in ink, name in ink-muted ("01 / CONTEXT").
  const h = el('h2', 'sb-tag');
  const [index, name] = tag.split(' / ');
  h.append(el('b', undefined, `${index} /`), ' ', el('span', 'sb-tag__name', name));
  head.append(h, aside);
  root.append(head);
  return { root, head, aside };
}

// Section separator: the + hairline inside a box that takes spare height (capped in CSS).
function divider(): HTMLDivElement {
  const d = el('div', 'sb-div');
  d.append(createRule());
  return d;
}

function kv(label: string): { row: HTMLDivElement; value: HTMLSpanElement } {
  const row = el('div', 'sb-kv');
  const value = el('span', 'sb-kv__v', '—');
  row.append(el('span', 'sb-kv__k', label), value);
  return { row, value };
}

const PROVIDER_PREFIX_RE: Record<UiProviderId, RegExp> = {
  codex: /^codex\s*·\s*/i,
  claude: /^claude(?:\s+code)?\s*·\s*/i,
  antigravity: /^antigravity\s*·\s*/i,
};

function stripProviderPrefix(label: string, provider: UiProviderId | null): string {
  if (!provider) return label;
  const stripped = label.replace(PROVIDER_PREFIX_RE[provider], '').trim();
  return stripped || label;
}

export class SidebarView {
  private readonly dial: ProviderSelectorWidget;
  private readonly identEl: HTMLDivElement;
  private readonly identWsGroup: HTMLDivElement;
  private readonly identOtherWsEl: HTMLSpanElement;
  private readonly identWsEl: HTMLSpanElement;
  private readonly identBadges: HTMLDivElement;
  private readonly identHistEl: HTMLSpanElement;
  private readonly identStatusEl: HTMLSpanElement;
  private readonly identModelEl: HTMLSpanElement;
  private readonly identSessEl: HTMLSpanElement;
  private readonly bannerSlot: HTMLDivElement;

  private readonly ctxAside: HTMLSpanElement;
  private readonly ctxValueEl: HTMLSpanElement;
  private readonly limitBtn: HTMLButtonElement;
  private readonly limitValEl: HTMLSpanElement;
  private readonly limitBar: HTMLDivElement;
  private readonly limitFill: HTMLDivElement;
  private readonly limitOver: HTMLDivElement;
  private readonly limitTick: HTMLDivElement;
  private readonly limitNoteEl: HTMLParagraphElement;
  private readonly chartCountEl: HTMLSpanElement;
  private readonly chart: RecentContextChart;

  private readonly rateAside: HTMLSpanElement;
  private readonly rateValueEl: HTMLSpanElement;
  private readonly rateSplitEl: HTMLParagraphElement;
  private readonly rateDeltaEl: HTMLParagraphElement;
  private readonly rateDeltaInline: HTMLSpanElement;
  private readonly cachedEl: HTMLSpanElement;

  private readonly quotaDiv: HTMLDivElement;
  private readonly quotaSec: HTMLElement;
  private readonly quotaAside: HTMLSpanElement;
  private readonly quotaHost: HTMLDivElement;
  private readonly quotaRows = new Map<string, QuotaRow>();

  private readonly attnTag: HTMLElement;
  private readonly attnIndexEl: HTMLElement | null;
  private readonly attnAside: HTMLSpanElement;
  private readonly attnList: HTMLUListElement;
  private readonly attnFoot: HTMLDivElement;
  private readonly attnLackEl: HTMLParagraphElement;
  private readonly attnFootBtn: HTMLButtonElement;
  private readonly telemetryNodes: HTMLElement[];
  private readonly shell: HTMLElement;
  private fitFrame = 0;
  private limitSnapFrame = 0;
  private lastAttnSig = '';
  private lastAttnDomSig = '';
  private lastContextKey?: string;
  private lastVm?: SidebarViewModel;
  private pendingLimit: number | null = null;
  private pendingProvider: UiProviderId | null = null;
  private pendingTimer = 0;
  private pendingPostedAt = 0;
  private lastWheelAt = 0;

  constructor(root: HTMLElement, private readonly post: (msg: WebviewToHostMessage) => void) {
    const shell = el('main', 'shell shell--sidebar');
    this.shell = shell;
    shell.dataset.fit = '0';
    shell.setAttribute('aria-label', 'Sentra session monitor');

    // Header: wordmark + dashboard, then the provider selector and compact tracked session identity.
    const top = el('header', 'top-bar anim-shutter');
    const wm = el('div', 'wordmark');
    wm.append(el('span', 'wordmark__name', 'SENTRA'));
    top.append(
      wm,
      createButton('Dashboard ↗', () => post({ type: 'openDashboard', view: 'observatory' }), {
        variant: 'bare',
        ariaLabel: 'Open Sentra dashboard',
      })
    );
    this.dial = new ProviderSelectorWidget((provider) => post({ type: 'selectProvider', provider }));

    this.identEl = el('div', 'sb-ident');
    this.identEl.setAttribute('aria-label', 'Tracked session identity');
    this.identEl.hidden = true;
    const identRow1 = el('div', 'sb-ident__row');
    this.identWsGroup = el('div', 'sb-ident__ws-group');
    this.identOtherWsEl = createMark('▲ OTHER WS', 'attn-ink');
    this.identOtherWsEl.hidden = true;
    this.identWsEl = el('span', 'sb-ident__ws');
    this.identWsGroup.append(this.identOtherWsEl, this.identWsEl);

    this.identBadges = el('div', 'sb-ident__badges');
    this.identHistEl = createMark('HIST', 'muted');
    this.identHistEl.hidden = true;
    this.identStatusEl = createMark('');
    this.identBadges.append(this.identHistEl, this.identStatusEl);
    identRow1.append(this.identWsGroup, this.identBadges);

    const identRow2 = el('div', 'sb-ident__row');
    this.identModelEl = el('span', 'sb-ident__model');
    this.identSessEl = el('span', 'sb-ident__sess');
    identRow2.append(this.identModelEl, this.identSessEl);
    this.identEl.append(identRow1, identRow2);

    this.bannerSlot = el('div', 'sb-banner');
    shell.append(top, this.dial.element, this.identEl, this.bannerSlot);

    // 01 / Context — current size, personal limit, recent trace (the flexible part of the column)
    const ctx = section('01 / CONTEXT');
    this.ctxAside = ctx.aside;
    const big = el('div', 'sb-big');
    this.ctxValueEl = el('span', 'sb-big__num', '—');
    big.append(this.ctxValueEl, el('span', 'sb-big__unit', 'tokens'));

    // Personal limit: click types a value, wheel or arrow keys move it by 32K.
    const limitBox = el('div', 'sb-limitbox');
    limitBox.title = 'Scroll or use ↑ ↓ to change by 32K · click the value to type it';
    const limitRow = el('div', 'sb-kv');
    this.limitValEl = el('span', undefined, 'Set limit');
    this.limitBtn = createButton('', () => post({ type: 'promptContextBudget' }), {
      variant: 'bare',
      ariaLabel: 'Personal context limit. Click to type a value, arrow up or down to change by 32K',
    });
    this.limitBtn.append('[ ', this.limitValEl, ' ]');
    limitRow.append(el('span', 'sb-kv__k', 'Personal limit'), this.limitBtn);

    this.limitBar = el('div', 'sb-limit');
    this.limitBar.setAttribute('aria-hidden', 'true');
    this.limitFill = el('div', 'sb-limit__fill');
    this.limitOver = el('div', 'sb-limit__over');
    this.limitTick = el('div', 'sb-limit__tick');
    this.limitBar.append(this.limitFill, this.limitOver, this.limitTick);
    limitBox.append(limitRow, this.limitBar);
    this.limitNoteEl = el('p', 'sb-text');

    limitBox.addEventListener(
      'wheel',
      (ev: WheelEvent) => {
        if (Math.abs(ev.deltaY) < 1) return;
        ev.preventDefault();
        const now = Date.now();
        if (now - this.lastWheelAt < 60) return;
        this.lastWheelAt = now;
        this.stepLimit(ev.deltaY < 0 ? 1 : -1);
      },
      { passive: false }
    );
    this.limitBtn.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
      ev.preventDefault();
      this.stepLimit(ev.key === 'ArrowUp' ? 1 : -1);
    });

    ctx.root.append(big, limitBox, this.limitNoteEl);

    // Direct child of the shell so it can take the leftover height, capped in CSS.
    const chartBox = el('div', 'sb-chartbox');
    const chartHead = el('div', 'sb-kv sb-kv--sm');
    this.chartCountEl = el('span', 'sb-aside');
    chartHead.append(el('span', 'sb-kv__k', 'Recent context'), this.chartCountEl);
    this.chart = new RecentContextChart();
    chartBox.append(chartHead, this.chart.element);

    // 02 / Processing rate — size × frequency ≈ input per minute
    const rate = section('02 / PROCESSING RATE');
    this.rateAside = rate.aside;
    const rateBig = el('div', 'sb-big sb-big--md');
    this.rateValueEl = el('span', 'sb-big__num', '—');
    this.rateDeltaInline = el('span', 'sb-big__delta');
    rateBig.append(this.rateValueEl, el('span', 'sb-big__unit', 'tokens / min'), this.rateDeltaInline);
    this.rateSplitEl = el('p', 'sb-split');
    this.rateDeltaEl = el('p', 'sb-note sb-rate-delta');
    const cached = kv('Cached input / min');
    cached.row.classList.add('sb-kv--sm');
    this.cachedEl = cached.value;
    rate.root.append(rateBig, this.rateSplitEl, this.rateDeltaEl, cached.row);

    // 03 / Subscription quota — what is left, and when it resets (hidden when disabled in settings)
    const quota = section('03 / SUBSCRIPTION QUOTA');
    this.quotaDiv = divider();
    this.quotaSec = quota.root;
    this.quotaAside = quota.aside;
    this.quotaHost = el('div', 'sb-quota');
    quota.root.append(this.quotaHost);

    // 04 / Attention required — named conditions, one line when there are none
    const attn = section('04 / ATTENTION REQUIRED');
    this.attnTag = attn.head.firstElementChild as HTMLElement;
    this.attnIndexEl = this.attnTag.querySelector('b');
    this.attnAside = attn.aside;
    this.attnList = el('ul', 'sb-attn');
    this.attnLackEl = el('p', 'sb-attn-note');
    attn.root.append(this.attnLackEl, this.attnList);

    this.attnFoot = el('div', 'sb-foot');
    this.attnFootBtn = createButton('Inspect session ↗', () => post({ type: 'openDashboard', view: 'observatory' }), {
      variant: 'bare',
      ariaLabel: 'Inspect this session in the dashboard',
    });
    this.attnFoot.append(this.attnFootBtn);

    const ctxDiv = divider();
    const rateDiv = divider();
    const attnDiv = divider();
    this.telemetryNodes = [
      ctxDiv,
      ctx.root,
      chartBox,
      rateDiv,
      rate.root,
      this.quotaDiv,
      quota.root,
      attnDiv,
      attn.root,
      this.attnFoot,
    ];

    shell.append(...this.telemetryNodes);
    root.replaceChildren(shell);

    window.addEventListener('resize', () => this.scheduleFit());
    void document.fonts?.ready.then(() => this.scheduleFit());
  }

  private scheduleFit(): void {
    cancelAnimationFrame(this.fitFrame);
    this.fitFrame = requestAnimationFrame(() => this.fit());
  }

  /**
   * Keeps the whole sidebar inside the view without scrolling. The chart gives way first (flex);
   * then fit levels 1–4 tighten the layout without dropping data (details move to tooltips);
   * level 5 shrinks the chart to a strip, level 6 hides it (the figures stay); then trailing
   * conditions fold into "+N more ↗".
   * Scrolling is the last resort for tiny views.
   */
  private fit(): void {
    const s = this.shell;
    const over = () => s.scrollHeight > s.clientHeight + 1;
    const items = [...this.attnList.children] as HTMLElement[];
    for (const li of items) li.hidden = false;
    s.dataset.fit = '0';
    for (let level = 1; level <= 6 && over(); level += 1) s.dataset.fit = String(level);
    let folded = 0;
    while (over() && folded < items.length - 1) {
      folded += 1;
      items[items.length - folded]!.hidden = true;
    }
    this.attnFootBtn.textContent = folded > 0 ? `+${folded} more ↗` : 'Inspect session ↗';
    this.attnFootBtn.setAttribute(
      'aria-label',
      folded > 0 ? `${folded} more condition${folded === 1 ? '' : 's'}: inspect in the dashboard` : 'Inspect this session in the dashboard'
    );
    if (over()) s.dataset.fit = 'overflow';
  }

  update(vm: SidebarViewModel): void {
    const first = this.lastVm === undefined;
    this.lastVm = vm;
    // Never bleed an optimistic limit from one provider onto another; drop once confirmed or after 3 s.
    if (this.pendingLimit !== null && this.pendingProvider !== vm.selectedProvider) {
      this.pendingLimit = null;
      this.pendingProvider = null;
    } else if (
      this.pendingLimit !== null &&
      !this.pendingTimer &&
      ((vm.context?.budgetTokens ?? null) === this.pendingLimit || Date.now() - this.pendingPostedAt > 3_000)
    ) {
      this.pendingLimit = null;
      this.pendingProvider = null;
    }

    const hasProvider =
      vm.selectedProvider !== null &&
      vm.identity !== null &&
      vm.context !== null &&
      vm.burnRate !== null &&
      vm.subscription !== null &&
      vm.series !== null;

    this.updateHeader(vm);
    for (const node of this.telemetryNodes) node.hidden = !hasProvider;
    if (hasProvider) {
      const ctxKey = `${vm.selectedProvider}:${vm.identity?.sessionId ?? ''}`;
      const switched = this.lastContextKey !== undefined && this.lastContextKey !== ctxKey;
      this.lastContextKey = ctxKey;
      if (switched) {
        cancelAnimationFrame(this.limitSnapFrame);
        this.limitBar.classList.add('is-snap');
        this.limitSnapFrame = requestAnimationFrame(() => this.limitBar.classList.remove('is-snap'));
      }
      this.updateContext(vm, ctxKey);
      this.updateRate(vm, ctxKey);
      this.updateQuota(vm, ctxKey);
      this.updateAttention(vm);
    }
    this.fit();
    if (hasProvider && vm.series && vm.context) {
      this.chart.update(vm.series, this.currentLimit(vm), vm.context.windowTokens);
    }
    if (first) this.intro();
  }

  /**
   * Opening sequence, once per load: animates the real sidebar structure (the provider name,
   * the four + hairline dividers, the four real sections with the context chart grouped under
   * 01 / CONTEXT, and the SVG trace itself) with a short, fluid stagger. No synthetic boxes.
   */
  private intro(): void {
    if (reducedMotion() || document.hidden) return;
    this.dial.intro();
    const divs = [...this.shell.querySelectorAll<HTMLElement>(':scope > .sb-div')];
    const secs = [...this.shell.querySelectorAll<HTMLElement>(':scope > .sb-sec')];
    const chartBox = this.shell.querySelector<HTMLElement>(':scope > .sb-chartbox');
    const animated: HTMLElement[] = [];

    const add = (node: HTMLElement | null | undefined, cls: string, delayMs: number) => {
      if (!node) return;
      node.style.setProperty('--sb-delay', `${delayMs}ms`);
      node.classList.add(cls);
      animated.push(node);
    };

    let step = 0;
    if (!this.identEl.hidden) add(this.identEl, 'sb-intro', 25);
    secs.forEach((sec, i) => {
      if (sec.hidden) return;
      const delay = 50 + step * 50;
      step += 1;
      add(divs[i], 'sb-intro-rule', Math.max(0, delay - 20));
      add(sec, 'sb-intro', delay);
      if (i === 0) add(chartBox, 'sb-intro', delay + 20);
      if (i === secs.length - 1) add(this.attnFoot, 'sb-intro', delay + 20);
    });

    this.chart.playIntroOnce();
    window.setTimeout(() => {
      for (const node of animated) {
        node.classList.remove('sb-intro', 'sb-intro-rule');
        node.style.removeProperty('--sb-delay');
      }
    }, 650);
  }

  private updateHeader(vm: SidebarViewModel): void {
    this.dial.update(vm.selectedProvider, vm.detectedProviders, vm.otherProviderAlerts, vm.initializing);
    this.updateIdentity(vm.identity);

    this.bannerSlot.replaceChildren();
    const id = vm.identity;
    if (!id) {
      const s = el('div', 'state-strip');
      if (vm.initializing) {
        s.append(el('span', 'sb-text', 'Detecting local AI providers...'));
      } else {
        s.append(
          el('span', 'sb-strong', 'No supported AI providers detected'),
          el('span', 'sb-text', 'Install or start Codex, Claude Code, or Antigravity to begin passive telemetry.'),
          createButton('Retry', () => this.post({ type: 'refreshObservatory' }), { variant: 'outline' })
        );
      }
      this.bannerSlot.append(s);
      return;
    }
    if (id.status === 'error') {
      const s = el('div', 'state-strip state-strip--err');
      s.append(
        el('span', 'sb-strong', 'Sentra could not read the session'),
        el('span', 'sb-text', id.lastError ?? 'Refresh failed'),
        createButton('Retry', () => this.post({ type: 'refreshObservatory' }), { variant: 'outline' })
      );
      this.bannerSlot.append(s);
    } else if (id.status === 'unavailable' || id.status === 'no_session') {
      const s = el('div', 'state-strip');
      s.append(
        el('span', 'sb-text', id.status === 'unavailable' ? `${id.providerLabel} not detected on this machine` : 'No session observed yet')
      );
      this.bannerSlot.append(s);
    }
  }

  private updateIdentity(id: IdentityVM | null): void {
    const fullSessId = id ? (id.nativeSessionId ?? id.sessionId) : undefined;
    const hasSession =
      id !== null &&
      id.status !== 'no_session' &&
      id.status !== 'unavailable' &&
      fullSessId !== undefined;
    this.identEl.hidden = !hasSession;
    if (!hasSession) return;

    const wsMatchNote =
      id.workspaceMatch === 'matched'
        ? 'Matches open VS Code workspace'
        : id.workspaceMatch === 'mismatched'
          ? 'Different from open VS Code workspace'
          : id.workspaceMatch === 'no_workspace'
            ? 'No VS Code workspace open'
            : 'Workspace match unknown';
    const ws = id.workspace?.trim();
    const wsTooltip = `${ws ? `Workspace: ${ws}` : 'Workspace: not reported'}\n${wsMatchNote}`;

    this.identOtherWsEl.hidden = id.workspaceMatch !== 'mismatched';
    this.identWsEl.textContent = workspaceLabel(ws);
    this.identWsEl.className = ws ? 'sb-ident__ws' : 'sb-ident__ws is-muted';
    this.identWsGroup.title = wsTooltip;

    this.identHistEl.hidden = !id.isHistoricalSession;
    const statusVariant = id.status === 'error' ? 'crit' : id.status === 'active' ? 'ink' : 'muted';
    this.identStatusEl.className = statusVariant === 'muted' ? 'mark' : `mark mark--${statusVariant}`;
    this.identStatusEl.textContent = `${id.statusGlyph} ${id.statusCode}`;
    const badgeNotes = [
      `Status: ${id.statusLabel}`,
      ...(id.isHistoricalSession ? ['Historical / latest observed session'] : []),
      ...(id.ambiguous ? [`Ambiguous (${id.candidateCount} candidates)`] : []),
    ];
    this.identBadges.title = badgeNotes.join('\n');

    this.identModelEl.textContent = id.currentModel ?? '—';
    this.identModelEl.title = `Model: ${id.currentModel ?? 'not observed'}`;

    this.identSessEl.textContent = shortId(fullSessId, 14);
    const sessLines = [`Session: ${fullSessId}`];
    if (id.sessionId && id.sessionId !== fullSessId) sessLines.push(`Canonical: ${id.sessionId}`);
    this.identSessEl.title = sessLines.join('\n');

    this.identEl.title = [wsTooltip, ...badgeNotes, `Model: ${id.currentModel ?? 'not observed'}`, ...sessLines].join('\n');
  }

  // Optimistic: the new limit shows at once and is saved once the wheel stops, pinned to its provider.
  private stepLimit(dir: 1 | -1): void {
    const vm = this.lastVm;
    if (!vm || !vm.selectedProvider || !vm.context) return;
    const targetProvider = vm.selectedProvider;
    const curLimit = this.currentLimit(vm);
    const next = stepContextBudget(curLimit, vm.context.currentTokens, dir, vm.context.windowTokens);
    if (next === curLimit) return;
    this.pendingLimit = next;
    this.pendingProvider = targetProvider;
    window.clearTimeout(this.pendingTimer);
    this.pendingTimer = window.setTimeout(() => {
      this.pendingTimer = 0;
      this.pendingPostedAt = Date.now();
      this.post({ type: 'setContextBudget', tokens: next, provider: targetProvider });
    }, 400);
    this.updateContext(vm, this.lastContextKey, true);
    this.updateAttention(vm);
    this.fit();
    if (vm.series && vm.context) {
      this.chart.update(vm.series, this.currentLimit(vm), vm.context.windowTokens);
    }
  }

  private currentLimit(vm: SidebarViewModel): number | null {
    if (this.pendingLimit !== null && this.pendingProvider === vm.selectedProvider) return this.pendingLimit;
    return vm.context && vm.context.budget.enabled && vm.context.budgetTokens ? vm.context.budgetTokens : null;
  }

  private updateContext(vm: SidebarViewModel, ctxKey = this.lastContextKey, animateLimit = false): void {
    const c = vm.context;
    const series = vm.series;
    if (!c || !series) return;
    const limit = this.currentLimit(vm);
    const cur = c.currentTokens;
    const over = limit !== null && cur !== null && cur > limit;

    this.ctxAside.textContent = cur !== null && !c.isFromLatestInference ? 'From an earlier inference' : '';
    this.ctxValueEl.classList.toggle('crit-ink', over);
    animateCounter(this.ctxValueEl, cur, (v) => fmtTokens(v), '—', ctxKey);

    const valText = limit !== null ? fmtLimit(limit) : 'Set limit';
    this.limitBtn.setAttribute('aria-label', limit !== null ? `Personal context limit: ${valText}` : 'Set personal context limit');
    this.limitValEl.classList.toggle('crit-ink', limit !== null);
    decodeElement(this.limitValEl, valText, animateLimit, 6);
    const cap = c.windowTokens !== null && c.windowTokens > 0 ? c.windowTokens : null;
    this.limitBar.hidden = cur === null || (limit === null && cap === null);
    if (cur !== null && (limit !== null || cap !== null)) {
      // Scale to configured contextCapacity when set; otherwise leave headroom past the personal limit.
      const scale =
        cap !== null
          ? Math.max(cap, cur, limit ?? 0)
          : Math.max((limit as number) * 1.25, cur * 1.05);
      const pct = (v: number) => `${Math.min(100, (v / scale) * 100).toFixed(2)}%`;
      if (limit !== null) {
        this.limitFill.style.width = pct(Math.min(cur, limit));
        this.limitOver.style.left = pct(limit);
        this.limitOver.style.width = over ? pct(cur - limit) : '0%';
        this.limitTick.hidden = false;
        this.limitTick.style.left = pct(limit);
      } else {
        this.limitFill.style.width = pct(cur);
        this.limitOver.style.left = '0%';
        this.limitOver.style.width = '0%';
        this.limitTick.hidden = true;
      }
    }
    this.limitNoteEl.className = over ? 'sb-limit-note crit-ink' : 'sb-limit-note';
    this.limitNoteEl.textContent =
      limit === null
        ? 'No personal limit set'
        : cur === null
          ? 'Context not observed yet'
          : over
            ? `+${fmtTokens(cur - limit)} tokens above your limit`
            : `${fmtTokens(limit - cur)} tokens below your limit`;

    const n = series.rawPointCount;
    this.chartCountEl.textContent = n > 0 ? `Last ${n}` : '';
    this.chartCountEl.title = `Last ${n} inference${n === 1 ? '' : 's'}`;
  }

  private updateRate(vm: SidebarViewModel, ctxKey = this.lastContextKey): void {
    const br = vm.burnRate;
    if (!br) return;
    this.rateAside.textContent = br.coverage === 'partial' ? 'Last 5 min · partial data' : 'Last 5 min';
    animateCounter(this.rateValueEl, br.inputPerMin, (v) => fmtTokens(v), '—', ctxKey);

    const ipm = br.inferencesPerMin;
    this.rateSplitEl.replaceChildren();
    if (br.inputPerMin !== null && ipm !== null && ipm > 0) {
      // Same window, same scope: input/min = (input/min ÷ inferences/min) × inferences/min.
      this.rateSplitEl.append(
        '≈ ',
        el('b', undefined, fmtTokens(br.inputPerMin / ipm)),
        '/inf × ',
        el('b', undefined, ipm.toFixed(1)),
        ' inf/min'
      );
    } else {
      this.rateSplitEl.textContent = br.coverage === 'unavailable' ? 'Insufficient data' : 'No inferences in the last 5 min';
    }

    const r = br.ratio;
    this.rateDeltaEl.hidden = r === null;
    this.rateDeltaInline.textContent = '';
    if (r !== null) {
      const d = Math.round((r - 1) * 100);
      this.rateDeltaEl.textContent = d === 0 ? 'Same as previous 5 min' : `${d > 0 ? '+' : '−'}${Math.abs(d)}% vs previous 5 min`;
      // Fit level 4 shows this short form beside the figure instead of the full line.
      this.rateDeltaInline.textContent = d === 0 ? '±0%' : `${d > 0 ? '+' : '−'}${Math.abs(d)}%`;
      this.rateDeltaInline.title = this.rateDeltaEl.textContent;
    }
    this.cachedEl.textContent = fmtTokens(br.cacheReadPerMin);
  }

  private updateQuota(vm: SidebarViewModel, ctxKey = this.lastContextKey): void {
    const sub = vm.subscription;
    if (!sub) return;
    const disabled = Boolean(sub.disabled);
    this.quotaDiv.hidden = disabled;
    this.quotaSec.hidden = disabled;
    if (this.attnIndexEl) this.attnIndexEl.textContent = disabled ? '03 /' : '04 /';
    if (disabled) {
      this.quotaRows.clear();
      this.quotaHost.replaceChildren();
      return;
    }

    // Fresh observations need no stamp; a cached one says so (time in the tooltip).
    this.quotaAside.textContent = sub.freshness === 'cached' ? 'Cached' : '';
    this.quotaAside.title = sub.lastObservedAtMs !== undefined ? `Last observed ${fmtClock(sub.lastObservedAtMs)}` : '';

    const wins = vm.selectedProvider === 'antigravity' ? sub.windows.slice(0, 6) : sub.windows.slice(0, 2);
    const message =
      sub.freshness === 'stale' || sub.freshness === 'expired_reset'
        ? 'Quota unavailable — last observation expired'
        : wins.length === 0
          ? 'Quota not observed yet'
          : null;
    if (message) {
      this.quotaRows.clear();
      this.quotaHost.replaceChildren(el('p', 'sb-text', message));
      return;
    }

    const keep = new Set(wins.map((w) => w.id));
    for (const [wid, row] of this.quotaRows) {
      if (!keep.has(wid)) {
        row.root.remove();
        this.quotaRows.delete(wid);
      }
    }
    for (const child of [...this.quotaHost.children]) if (!child.classList.contains('sb-qrow')) child.remove();

    for (const w of wins) {
      let row = this.quotaRows.get(w.id);
      if (!row) {
        const root = el('div', 'sb-qrow');
        const head = el('div', 'sb-kv');
        const label = el('span', 'sb-kv__k');
        const value = el('span', 'sb-kv__v');
        head.append(label, value);
        const meter = new NihilTickMeterWidget(20, `${w.label} quota remaining`);
        root.append(head, meter.element);
        row = { root, label, value, meter };
        this.quotaRows.set(w.id, row);
        this.quotaHost.append(root);
      }
      const unavailable = w.isStale || w.resetPassed;
      const left = w.remainingPercent ?? (w.usedPercent !== null ? 100 - w.usedPercent : null);
      const crit = w.alertSeverity === 'critical';
      const cleanLabel = stripProviderPrefix(w.label, vm.selectedProvider);
      row.label.textContent = w.resetsAtMs !== undefined && !unavailable ? `${cleanLabel} · resets ${fmtClock(w.resetsAtMs)}` : cleanLabel;
      row.value.className = crit ? 'sb-kv__v crit-ink' : 'sb-kv__v';
      row.value.textContent = unavailable ? 'Unavailable' : left !== null ? `${left.toFixed(0)}% left` : '—';
      row.meter.update(unavailable ? null : left, crit, false, ctxKey);
    }
  }

  private updateAttention(vm: SidebarViewModel): void {
    const items: Array<{ crit: boolean; title: string; detail: string }> = [];
    const limit = this.currentLimit(vm);
    if (limit !== null && vm.context && vm.context.currentTokens !== null && vm.context.currentTokens > limit) {
      items.push({ crit: false, title: 'Context above personal limit', detail: 'Consider reviewing the context' });
    }
    for (const a of vm.activeAlerts) {
      items.push({
        crit: a.severity === 'critical',
        title: a.label,
        detail: ALERT_DETAIL[a.ruleId]?.(a) ?? a.summary,
      });
    }

    // Critical first, so folding under "+N more" never hides one before a warning.
    items.sort((x, y) => Number(y.crit) - Number(x.crit));

    // Unevaluable checks are reported explicitly and never folded into "All clear".
    const lacking = vm.notEvaluableCount;
    const hasInspectableSession =
      vm.identity !== null &&
      vm.identity.status !== 'no_session' &&
      vm.identity.status !== 'unavailable' &&
      vm.identity.status !== 'initializing';

    if (items.length > 0) {
      this.attnAside.textContent = '';
      this.attnLackEl.hidden = lacking === 0;
      this.attnLackEl.textContent = `□ ${lacking} check${lacking === 1 ? ' has' : 's have'} insufficient data`;
    } else if (lacking > 0) {
      this.attnAside.textContent = `${lacking} not evaluable`;
      this.attnLackEl.hidden = false;
      this.attnLackEl.textContent = `□ ${lacking} check${lacking === 1 ? ' has' : 's have'} insufficient data`;
    } else {
      this.attnAside.textContent = 'All clear';
      this.attnLackEl.hidden = false;
      this.attnLackEl.textContent = '■ All checks nominal';
    }

    this.attnList.hidden = items.length === 0;
    this.attnFoot.hidden = !hasInspectableSession;
    const domSig = items.map((it) => `${it.crit ? 1 : 0}:${it.title}:${it.detail}`).join('|');
    if (domSig !== this.lastAttnDomSig) {
      this.lastAttnDomSig = domSig;
      this.attnList.replaceChildren(
        ...items.map((it) => {
          const li = el('li', it.crit ? 'sb-attn__item is-crit' : 'sb-attn__item');
          li.title = it.detail; // still readable when a fit level hides the detail line
          li.append(el('span', 'sb-attn__glyph', it.crit ? '×' : '▲'), el('span', 'sb-strong', it.title), el('span', 'sb-text', it.detail));
          return li;
        })
      );
    }

    const sig = items.map((it) => it.title).join('|');
    if (sig && sig !== this.lastAttnSig) {
      triggerPulseClass(this.attnTag, items.some((it) => it.crit) ? 'anim-crit-pulse' : 'anim-alert-pulse');
    }
    this.lastAttnSig = sig;
  }
}
