// Persistent Cyber Nihilism HUD widgets & safe DOM helpers (strictly `textContent`/`createElement`, zero `innerHTML`).

import type { ProviderAlertSummary, UiProviderId } from '../ui/protocol.js';
import { reducedMotion } from './motion.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PROVIDER_BY_ID: Record<UiProviderId, { id: UiProviderId; name: string; label: string }> = {
  codex: { id: 'codex', name: 'CODEX', label: 'Codex' },
  claude: { id: 'claude', name: 'CLAUDE CODE', label: 'Claude Code' },
  antigravity: { id: 'antigravity', name: 'ANTIGRAVITY', label: 'Antigravity' },
};

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

export function fmtTokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString('en-US');
}

export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(2)} MB`;
  if (n >= 1_024) return `${(n / 1_024).toFixed(1)} KB`;
  return `${Math.round(n).toLocaleString('en-US')} B`;
}

export function fmtClock(ms: number | undefined): string {
  if (ms === undefined) return '—';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function shortId(id: string | undefined, max = 14): string {
  if (!id) return '—';
  return id.length <= max ? id : `${id.slice(0, 6)}..${id.slice(-6)}`;
}

export function workspaceLabel(workspace: string | undefined): string {
  const trimmed = workspace?.trim();
  if (!trimmed) return 'Unknown workspace';
  const cleaned = trimmed.replace(/[\\/]+$/, '');
  if (!cleaned) return trimmed;
  const parts = cleaned.split(/[\\/]+/);
  return parts[parts.length - 1] || trimmed;
}

export function createRule(strong = false): HTMLDivElement {
  const r = el('div', strong ? 'hud-rule hud-rule--strong' : 'hud-rule');
  r.setAttribute('aria-hidden', 'true');
  return r;
}

export function createMark(
  text: string,
  variant: 'muted' | 'ink' | 'invert' | 'crit' | 'crit-ink' | 'attn' | 'attn-ink' | 'outline' = 'muted'
): HTMLSpanElement {
  return el('span', variant === 'muted' ? 'mark' : `mark mark--${variant}`, text);
}

export function createButton(
  label: string,
  onClick: () => void,
  opts: { variant?: 'outline' | 'primary' | 'bare'; disabled?: boolean; ariaLabel?: string; title?: string } = {}
): HTMLButtonElement {
  const cls =
    opts.variant === 'primary'
      ? 'cn-btn cn-btn--primary'
      : opts.variant === 'bare'
        ? 'cn-btn cn-btn--bare'
        : 'cn-btn';
  const btn = el('button', cls, label);
  btn.type = 'button';
  if (opts.disabled) btn.disabled = true;
  if (opts.ariaLabel) btn.setAttribute('aria-label', opts.ariaLabel);
  if (opts.title) btn.title = opts.title;
  btn.addEventListener('click', onClick);
  return btn;
}

/**
 * Provider selector — Swiss Index: `SELECTED PROVIDER` · `01 / 02` over the provider name set large and
 * flush left with a double chevron at the right, a two-position linear indicator, and `SCROLL TO SWITCH` ·
 * `NEXT / CLD` underneath. One provider visible at a time; the name slides out and in along the
 * direction of travel while the indicator moves (Only One Chat timing: 220 ms, cubic-bezier(0.2, 0.8, 0.2, 1)).
 */
const SI_CODES: Record<UiProviderId, string> = { codex: 'CDX', claude: 'CLD', antigravity: 'AGY' };
const SI_SLIDE = { ms: 220, easing: 'cubic-bezier(0.2, 0, 0, 1)' } as const;

export class ProviderSelectorWidget {
  readonly element: HTMLElement;
  private readonly indexEl: HTMLSpanElement;
  private readonly nameBox: HTMLDivElement;
  private nameEl: HTMLSpanElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly track: HTMLDivElement;
  private readonly bar: HTMLElement;
  private readonly foot: HTMLDivElement;
  private readonly nextEl: HTMLSpanElement;
  private detected: UiProviderId[] = [];
  private selected: UiProviderId | null = null;
  private pendingDir: 1 | -1 = 1;

  constructor(onSelect: (provider: UiProviderId) => void) {
    this.element = el('section', 'si');
    this.element.tabIndex = 0;

    const top = el('div', 'si__row');
    this.indexEl = el('span', 'si__meta si__index');
    top.append(el('span', 'si__meta', 'Selected provider'), this.indexEl);

    const main = el('div', 'si__main');
    this.nameBox = el('div', 'si__namebox');
    this.nameEl = el('span', 'si__name', 'DETECTING');
    this.nameBox.append(this.nameEl);
    this.nextBtn = el('button', 'si__next');
    this.nextBtn.type = 'button';
    this.nextBtn.setAttribute('aria-label', 'Next provider');
    const chev = svgEl('svg', { viewBox: '0 0 32 24', width: 32, height: 24, 'aria-hidden': 'true' });
    chev.append(svgEl('path', { d: 'M4 4L12 12L4 20M18 4L26 12L18 20', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5 }));
    this.nextBtn.append(chev);
    main.append(this.nameBox, this.nextBtn);

    this.track = el('div', 'si__track');
    this.track.setAttribute('aria-hidden', 'true');
    this.bar = el('i', 'si__bar');
    this.track.append(this.bar);

    this.foot = el('div', 'si__row');
    this.nextEl = el('span', 'si__meta');
    this.foot.append(el('span', 'si__meta', 'Scroll to switch'), this.nextEl);

    this.element.append(top, main, this.track, this.foot);

    const cycle = (dir: 1 | -1) => {
      if (this.detected.length < 2) return;
      const idx = Math.max(0, this.detected.findIndex((id) => id === this.selected));
      this.pendingDir = dir;
      onSelect(this.detected[(idx + dir + this.detected.length) % this.detected.length]!);
    };
    this.nextBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      cycle(1);
    });
    this.nameBox.addEventListener('click', () => cycle(1));
    this.element.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (this.detected.length < 2) return;
      const dir = ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' ? -1 : 0;
      if (!dir) return;
      ev.preventDefault();
      cycle(dir);
    });
    // Wheel only over the selector (12px threshold, 300ms debounce); the rest of the panel is untouched.
    let lastWheelAt = 0;
    this.element.addEventListener(
      'wheel',
      (ev: WheelEvent) => {
        if (this.detected.length < 2) return;
        const d = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
        if (Math.abs(d) < 12) return;
        ev.preventDefault();
        if (Date.now() - lastWheelAt < 300) return;
        lastWheelAt = Date.now();
        cycle(d > 0 ? 1 : -1);
      },
      { passive: false }
    );
  }

  /** Swap the name with a directional slide: the old one leaves, the new one enters from the other side. */
  private slideTo(name: string, dir: 1 | -1): void {
    for (const stale of this.nameBox.querySelectorAll('.si__name--out')) stale.remove();
    const incoming = el('span', 'si__name', name);
    if (reducedMotion() || document.hidden || typeof incoming.animate !== 'function') {
      this.nameEl.replaceWith(incoming);
      this.nameEl = incoming;
      return;
    }
    const outgoing = this.nameEl;
    outgoing.classList.add('si__name--out');
    this.nameBox.append(incoming);
    this.nameEl = incoming;
    const opts = { duration: SI_SLIDE.ms, easing: SI_SLIDE.easing };
    const outAnim = outgoing.animate([{ transform: 'translateX(0)' }, { transform: `translateX(${-dir * 100}%)` }], opts);
    outAnim.onfinish = () => outgoing.remove();
    outAnim.oncancel = () => outgoing.remove();
    incoming.animate([{ transform: `translateX(${dir * 100}%)` }, { transform: 'translateX(0)' }], opts);
  }

  /** First appearance: the name enters from the right. */
  intro(): void {
    if (reducedMotion() || document.hidden || typeof this.nameEl.animate !== 'function') return;
    this.nameEl.animate([{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], {
      duration: SI_SLIDE.ms,
      easing: SI_SLIDE.easing,
    });
  }

  update(
    selected: UiProviderId | null,
    detected: readonly UiProviderId[],
    otherAlerts: ProviderAlertSummary | null,
    initializing = false
  ): void {
    this.detected = [...detected];
    const pad = (n: number) => String(n).padStart(2, '0');

    if (detected.length === 0 || selected === null) {
      for (const stale of this.nameBox.querySelectorAll('.si__name--out')) stale.remove();
      this.element.tabIndex = -1;
      this.element.classList.add('si--static');
      this.indexEl.textContent = initializing ? 'INIT' : '00 / 00';
      this.nameEl.textContent = initializing ? 'DETECTING' : 'NO PROVIDERS';
      this.nextBtn.hidden = true;
      this.track.hidden = true;
      this.foot.hidden = true;
      this.selected = null;
      this.pendingDir = 1;
      this.element.setAttribute(
        'aria-label',
        initializing ? 'Detecting local AI providers' : 'No supported AI providers detected on this machine'
      );
      return;
    }

    const idx = Math.max(0, detected.indexOf(selected));
    const cur = PROVIDER_BY_ID[detected[idx]!]!;

    if (this.selected === null) {
      this.nameEl.textContent = cur.name;
    } else if (selected !== this.selected) {
      this.slideTo(cur.name, this.pendingDir);
    }
    this.pendingDir = 1;
    this.selected = selected;

    if (detected.length === 1) {
      this.element.tabIndex = -1;
      this.element.classList.add('si--static');
      this.indexEl.textContent = '01 / 01';
      this.nextBtn.hidden = true;
      this.track.hidden = true;
      this.foot.hidden = true;
      this.element.setAttribute('aria-label', `Selected provider: ${cur.label}, 1 of 1.`);
      return;
    }

    this.element.tabIndex = 0;
    this.element.classList.remove('si--static');
    this.element.style.setProperty('--si-count', String(detected.length));
    this.nextBtn.hidden = false;
    this.track.hidden = false;
    this.foot.hidden = false;

    const other = PROVIDER_BY_ID[detected[(idx + 1) % detected.length]!]!;
    this.indexEl.textContent = `${pad(idx + 1)} / ${pad(detected.length)}`;
    this.bar.style.transform = `translateX(${idx * 100}%)`;
    const n = otherAlerts ? otherAlerts.activeCritical + otherAlerts.activeWarning : 0;
    const crit = (otherAlerts?.activeCritical ?? 0) > 0;
    this.nextEl.className = crit ? 'si__meta crit-ink' : 'si__meta';
    this.nextEl.textContent = `Next / ${SI_CODES[other.id]}${n > 0 ? ` ${crit ? '×' : '▲'}${n}` : ''}`;
    this.element.setAttribute(
      'aria-label',
      `Selected provider: ${cur.label}, ${idx + 1} of ${detected.length}. Arrow keys or scroll switch to ${other.label}` +
        (n > 0 ? `, which has ${n} condition${n === 1 ? '' : 's'} to review` : '')
    );
  }
}

/**
 * Persistent Nihil Quickshell Vertical-Tick Segmented Meter (`battery-telemetry.png` CPU/RAM grammar).
 * Animates segment activation/deactivation sequentially without recreating DOM nodes.
 */
export class NihilTickMeterWidget {
  readonly element: HTMLDivElement;
  private readonly cells: HTMLElement[] = [];
  private lastLit = 0;
  private lastKey: string | undefined;
  private snapFrame = 0;

  constructor(private readonly count: number, ariaLabel: string) {
    this.element = el('div', 'nticks');
    this.element.style.setProperty('--nt-count', String(count));
    this.element.setAttribute('role', 'progressbar');
    this.element.setAttribute('aria-label', ariaLabel);
    this.element.setAttribute('aria-valuemin', '0');
    this.element.setAttribute('aria-valuemax', '100');
    for (let i = 0; i < count; i += 1) {
      const c = el('i');
      this.cells.push(c);
      this.element.append(c);
    }
  }

  update(percent: number | null, isCritical = false, isStale = false, contextKey?: string): void {
    const switched = contextKey !== undefined && this.lastKey !== undefined && contextKey !== this.lastKey;
    this.lastKey = contextKey;

    if (switched) {
      cancelAnimationFrame(this.snapFrame);
      this.element.classList.add('is-snap');
      this.snapFrame = requestAnimationFrame(() => this.element.classList.remove('is-snap'));
    }

    if (percent === null) {
      this.element.removeAttribute('aria-valuenow');
      for (const c of this.cells) {
        c.style.transitionDelay = '0ms';
        c.className = '';
      }
      this.lastLit = 0;
      return;
    }

    const clamped = Math.max(0, Math.min(100, percent));
    this.element.setAttribute('aria-valuenow', String(Math.round(clamped)));
    const lit = Math.round((clamped / 100) * this.count);
    const rising = !switched && lit > this.lastLit;
    const base = this.lastLit;
    this.lastLit = lit;

    for (let i = 0; i < this.count; i += 1) {
      const c = this.cells[i]!;
      c.style.transitionDelay = rising && i >= base && i < lit ? `${(i - base) * 4}ms` : '0ms';
      if (i < lit) {
        c.className = isStale ? 'stale' : isCritical ? 'crit' : 'on';
      } else {
        c.className = '';
      }
    }
  }
}
