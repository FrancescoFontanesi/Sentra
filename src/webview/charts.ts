// Bespoke Cyber Nihilism SVG Context Evolution Chart with over-budget highlight and interactive crosshair
// (zero charting libraries; strictly renders represented points without fabricating interpolated inferences).

import type { ChartPointVM, DownsampledSeriesVM } from '../ui/protocol.js';
import { createButton, el, fmtClock, fmtTokens, svgEl } from './components.js';

function niceMax(val: number): number {
  if (val <= 0) return 1000;
  const pow = Math.pow(10, Math.floor(Math.log10(val)));
  const norm = val / pow;
  const step = norm <= 1.2 ? 1.2 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return step * pow;
}

/**
 * Builds closed SVG fill paths strictly for contiguous observed segments where `totalInputTokens > budgetTokens`.
 * Strictly breaks at every discontinuity/gap (never bridges across missing or server-side aggregated points).
 * Uses exact linear segment boundary clipping only to close the visual area against `y = yBudget`.
 */
function buildOverBudgetFillPath(
  points: readonly ChartPointVM[],
  budgetTokens: number,
  xAt: (idx: number) => number,
  yAt: (val: number) => number
): string {
  const yB = yAt(budgetTokens);
  let d = '';
  let poly: Array<[number, number]> = [];

  const flush = () => {
    if (poly.length >= 2) {
      const firstX = poly[0]![0];
      const lastX = poly[poly.length - 1]![0];
      d += `M${firstX.toFixed(1)} ${yB.toFixed(1)}`;
      for (const [px, py] of poly) {
        d += `L${px.toFixed(1)} ${py.toFixed(1)}`;
      }
      d += `L${lastX.toFixed(1)} ${yB.toFixed(1)}Z`;
    }
    poly = [];
  };

  let prev: { x: number; v: number } | undefined;
  for (const p of points) {
    if (p.isDiscontinuity || p.totalInputTokens === null) {
      flush();
      prev = undefined;
      continue;
    }
    const x = xAt(p.index);
    const v = p.totalInputTokens;

    if (prev) {
      const prevOver = prev.v > budgetTokens;
      const curOver = v > budgetTokens;
      if (!prevOver && curOver) {
        // Segment crosses upward through budget -> start clip at exact boundary crossing.
        const t = (budgetTokens - prev.v) / (v - prev.v);
        const crossX = prev.x + t * (x - prev.x);
        poly.push([crossX, yB], [x, yAt(v)]);
      } else if (prevOver && curOver) {
        poly.push([x, yAt(v)]);
      } else if (prevOver && !curOver) {
        // Segment crosses downward through budget -> close clip at exact boundary crossing.
        const t = (prev.v - budgetTokens) / (prev.v - v);
        const crossX = prev.x + t * (x - prev.x);
        poly.push([crossX, yB]);
        flush();
      }
    } else if (v > budgetTokens) {
      poly.push([x, yAt(v)]);
    }

    prev = { x, v };
  }
  flush();
  return d;
}

// 1-bit hatch for the area above the limit: solid hairlines, no alpha (Cyber Nihilism §0).
function overHatch(svg: SVGSVGElement, id: string): string {
  const pat = svgEl('pattern', { id, width: 4, height: 4, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  pat.append(svgEl('line', { x1: 0, y1: 0, x2: 0, y2: 4, stroke: 'var(--critical)', 'stroke-width': 1 }));
  const defs = svgEl('defs');
  defs.append(pat);
  svg.append(defs);
  return `url(#${id})`;
}

// Short axis labels that fit a 36px gutter: 250K, 1.2M.
function fmtAxis(v: number): string {
  return v >= 1_000_000 ? `${+(v / 1_000_000).toFixed(1)}M` : `${Math.round(v / 1_000)}K`;
}

/**
 * Sidebar trace of recent context per inference: ink line, red dashed personal limit, red area above it.
 * Fills whatever height its host gets (the host is the flexible part of the sidebar column).
 */
export class RecentContextChart {
  readonly element: HTMLDivElement;
  private last?: { series: DownsampledSeriesVM; limit: number | null; windowTokens: number | null };

  constructor() {
    this.element = el('div', 'sb-chart');
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        if (this.last) this.update(this.last.series, this.last.limit, this.last.windowTokens);
      }).observe(this.element);
    }
  }

  update(series: DownsampledSeriesVM, limit: number | null, windowTokens: number | null = null): void {
    this.last = { series, limit, windowTokens };
    const rect = this.element.getBoundingClientRect();
    const W = Math.round(rect.width);
    const H = Math.round(rect.height);
    if (W < 80 || H < 24) return;
    const pts = series.points;
    const firstPt = pts[0];
    const lastPt = pts[pts.length - 1];
    const sig = `${W}x${H}:${series.rawPointCount}:${firstPt?.timestampMs ?? ''}:${lastPt?.timestampMs ?? ''}:${lastPt?.totalInputTokens ?? ''}:${limit ?? ''}:${windowTokens ?? ''}`;
    if (this.element.dataset.sig === sig) return;
    this.element.dataset.sig = sig;

    if (!series.hasValidContextPoints) {
      this.element.replaceChildren(el('p', 'sb-text', 'No inferences observed yet'));
      return;
    }

    let maxObs = 0;
    for (const p of pts) if (p.totalInputTokens !== null && p.totalInputTokens > maxObs) maxObs = p.totalInputTokens;
    const validWindow = windowTokens !== null && windowTokens > 0 ? windowTokens : null;
    const yMax = niceMax(Math.max(maxObs, limit ?? 0, validWindow ?? 0));
    const padL = 36;
    const padR = 4;
    const padT = validWindow !== null && validWindow >= yMax * 0.8 ? 14 : H < 48 ? 6 : 8;
    const padB = H < 48 ? 6 : 8;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxIdx = Math.max(1, series.rawPointCount - 1);
    const xAt = (idx: number) => padL + (series.rawPointCount <= 1 ? plotW : (idx / maxIdx) * plotW);
    const yAt = (v: number) => padT + plotH - (Math.max(0, v) / yMax) * plotH;

    const svg = svgEl('svg', {
      class: 'sb-chart__svg',
      viewBox: `0 0 ${W} ${H}`,
      width: W,
      height: H,
      role: 'img',
      'aria-label': `Context per inference over the last ${series.rawPointCount} inferences`,
    });

    for (const frac of H >= 72 ? [0, 0.5, 1] : [0, 1]) {
      const y = yAt(yMax * frac);
      svg.append(
        svgEl('line', { x1: padL, x2: W - padR, y1: y, y2: y, stroke: frac === 0 ? 'var(--line)' : 'var(--grid)', 'stroke-width': 1 })
      );
      const lbl = svgEl('text', { x: padL - 8, y: y + 4, class: 'sb-chart__tick', 'text-anchor': 'end' });
      lbl.textContent = frac === 0 ? '0' : fmtAxis(yMax * frac);
      svg.append(lbl);
    }

    if (validWindow !== null) {
      const wy = yAt(validWindow);
      svg.append(
        svgEl('line', {
          x1: padL,
          x2: W - padR,
          y1: wy.toFixed(1),
          y2: wy.toFixed(1),
          stroke: 'var(--line-strong)',
          'stroke-width': 1,
          'stroke-dasharray': '4 3',
        })
      );
      const wl = svgEl('text', {
        x: W - padR,
        y: Math.max(10, wy - 4).toFixed(1),
        class: 'sb-chart__tick',
        'text-anchor': 'end',
      });
      wl.textContent = `WINDOW ${fmtTokens(validWindow)}`;
      svg.append(wl);
    }

    if (limit !== null) {
      const fill = buildOverBudgetFillPath(pts, limit, xAt, yAt);
      if (fill) svg.append(svgEl('path', { d: fill, fill: overHatch(svg, 'sb-over'), stroke: 'none' }));
      const ly = yAt(limit);
      svg.append(
        svgEl('line', { x1: padL, x2: W - padR, y1: ly, y2: ly, stroke: 'var(--critical)', 'stroke-width': 1, 'stroke-dasharray': '4 4' })
      );
    }

    let d = '';
    let open = false;
    for (const p of pts) {
      if (p.isDiscontinuity || p.totalInputTokens === null) {
        open = false;
        continue;
      }
      d += `${open ? 'L' : 'M'}${xAt(p.index).toFixed(1)} ${yAt(p.totalInputTokens).toFixed(1)}`;
      open = true;
    }
    svg.append(
      svgEl('path', { d, class: 'sb-chart__line', pathLength: 1, fill: 'none', stroke: 'var(--ink)', 'stroke-width': 1.5, 'stroke-linejoin': 'round' })
    );

    const lastValid = [...pts].reverse().find((p) => !p.isDiscontinuity && p.totalInputTokens !== null);
    if (lastValid?.totalInputTokens != null) {
      const over = limit !== null && lastValid.totalInputTokens > limit;
      svg.append(
        svgEl('rect', {
          x: xAt(lastValid.index) - 3,
          y: yAt(lastValid.totalInputTokens) - 3,
          width: 6,
          height: 6,
          fill: over ? 'var(--critical)' : 'var(--ink)',
        })
      );
    }

    this.element.replaceChildren(svg);
  }
}

/**
 * Persistent Context Evolution SVG Instrument (Dashboard `01 / CONTEXT ANALYSIS`):
 * - Solid `--ink` trace (`totalInputTokens`), dashed `--ink-muted` secondary trace (`cacheReadTokens`)
 * - Red dashed Context Budget line + discrete red shaded area strictly above budget (never across gaps)
 * - Strict broken path on discontinuities/server-side aggregated points (zero interpolation)
 * - Vertical compaction (`C`) & model-change (`M`) calibration lines
 * - Minimal interactive crosshair inspecting ONLY actually represented points (mouse + Left/Right keys)
 */
export class ContextEvolutionChartWidget {
  readonly element: HTMLElement;
  private readonly headMeta: HTMLSpanElement;
  private readonly budgetBtn?: HTMLButtonElement;
  private readonly inspectEl: HTMLDivElement;
  private readonly svgHost: HTMLDivElement;
  private readonly legendEl: HTMLDivElement;
  private lastSig = '';

  constructor(onEditBudget?: () => void) {
    this.element = el('section', 'hud-stage anim-build');
    this.element.setAttribute('aria-label', 'Context evolution telemetry chart');

    const head = el('div', 'chart-head');
    const left = el('div', 'row-inline');
    left.append(el('span', 't-label', '01 / CONTEXT ANALYSIS · PRIMARY DIRECT'));
    this.headMeta = el('span', 't-micro', '');
    left.append(this.headMeta);

    const right = el('div', 'row-inline');
    this.inspectEl = el('div', 'chart-inspect mut', 'HOVER OR FOCUS PLOT TO INSPECT');
    right.append(this.inspectEl);

    if (onEditBudget) {
      this.budgetBtn = createButton('+ Set limit', onEditBudget, {
        variant: 'outline',
        ariaLabel: 'Set personal context limit',
        title: 'Personal limit on input tokens per inference',
      });
      right.append(this.budgetBtn);
    }

    head.append(left, right);

    this.svgHost = el('div');
    this.legendEl = el('div', 'chart-legend');
    this.element.append(head, this.svgHost, this.legendEl);
  }

  update(series: DownsampledSeriesVM, contextWindowTokens: number | null, budgetTokens?: number | null): void {
    const validBudget = typeof budgetTokens === 'number' && budgetTokens > 0 ? budgetTokens : null;

    if (this.budgetBtn) {
      this.budgetBtn.textContent = validBudget !== null ? `Limit ${fmtTokens(validBudget)}` : '+ Set limit';
    }

    const lastPt = series.points[series.points.length - 1];
    const sig = `${series.rawPointCount}:${series.renderedPointCount}:${series.compactions.length}:${contextWindowTokens ?? 'null'}:${validBudget ?? 'null'}:${lastPt?.index ?? -1}:${lastPt?.totalInputTokens ?? 'null'}`;
    if (sig === this.lastSig) return;
    this.lastSig = sig;

    this.headMeta.textContent = series.wasDownsampled
      ? `${series.rawPointCount.toLocaleString('en-US')} INF → ${series.renderedPointCount} PTS`
      : `${series.rawPointCount.toLocaleString('en-US')} INF`;

    this.svgHost.replaceChildren();
    this.legendEl.replaceChildren();

    if (series.rawPointCount === 0 || !series.hasValidContextPoints) {
      this.inspectEl.textContent = '';
      this.svgHost.append(
        el(
          'div',
          't-micro',
          series.rawPointCount === 0
            ? 'NO PRIMARY-SESSION INFERENCES OBSERVED'
            : 'NO VALID SINGLE-CONTEXT OBSERVATIONS (DISCONTINUITIES / SERVER-SIDE AGGREGATED)'
        )
      );
      return;
    }

    const W = 920;
    const H = 256;
    const padL = 58;
    const padR = 20;
    const padT = 24;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    let maxObs = 0;
    for (const p of series.points) {
      if (p.totalInputTokens !== null && p.totalInputTokens > maxObs) maxObs = p.totalInputTokens;
      if (p.cacheReadTokens !== null && p.cacheReadTokens > maxObs) maxObs = p.cacheReadTokens;
    }
    const yMax = niceMax(Math.max(maxObs, contextWindowTokens ?? 0, validBudget ?? 0));
    const maxIdx = Math.max(1, series.rawPointCount - 1);
    const xAt = (idx: number) => padL + (series.rawPointCount <= 1 ? plotW / 2 : (idx / maxIdx) * plotW);
    const yAt = (val: number) => padT + plotH - (Math.max(0, val) / yMax) * plotH;

    const svg = svgEl('svg', {
      class: 'chart-svg',
      viewBox: `0 0 ${W} ${H}`,
      role: 'img',
      ...({ tabindex: '0' }),
      'aria-label': `Context evolution across ${series.rawPointCount} primary-session inferences.${' Use left and right arrows to inspect points.'}`,
    });

    // Horizontal calibration grid (0, 25%, 50%, 75%, 100%)
    for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
      const y = padT + plotH * (1 - frac);
      svg.append(
        svgEl('line', {
          x1: padL,
          x2: W - padR,
          y1: y.toFixed(1),
          y2: y.toFixed(1),
          stroke: frac === 0 ? 'var(--line-strong)' : 'var(--grid)',
          'stroke-width': 1,
        })
      );
      if (frac === 0 || frac === 0.5 || frac === 1) {
        const lbl = svgEl('text', {
          x: padL - (9),
          y: (y + 3).toFixed(1),
          fill: 'var(--ink-muted)',
          'font-family': 'var(--font-mono)',
          'font-size': 11,
          'text-anchor': 'end',
        });
        lbl.textContent = frac === 0 ? '0' : fmtTokens(yMax * frac);
        svg.append(lbl);
      }
    }

    // Y-axis hairline
    svg.append(
      svgEl('line', { x1: padL, x2: padL, y1: padT, y2: padT + plotH, stroke: 'var(--line)', 'stroke-width': 1 })
    );

    // Observed context window ceiling (Codex only; never drawn when null)
    if (contextWindowTokens !== null && contextWindowTokens > 0) {
      const wy = yAt(contextWindowTokens);
      svg.append(
        svgEl('line', {
          x1: padL,
          x2: W - padR,
          y1: wy.toFixed(1),
          y2: wy.toFixed(1),
          stroke: 'var(--line-strong)',
          'stroke-width': 1,
          'stroke-dasharray': '4 3',
        })
      );
      const wl = svgEl('text', {
        x: W - padR,
        y: Math.max(12, wy - 5).toFixed(1),
        fill: 'var(--ink-muted)',
        'font-family': 'var(--font-mono)',
        'font-size': 11,
        'text-anchor': 'end',
      });
      wl.textContent = `WINDOW ${fmtTokens(contextWindowTokens)}`;
      svg.append(wl);
    }

    // Discrete red over-budget shaded area (strictly on valid contiguous segments above budget, never across gaps)
    if (validBudget !== null) {
      const fillD = buildOverBudgetFillPath(series.points, validBudget, xAt, yAt);
      if (fillD) {
        svg.append(
          svgEl('path', {
            d: fillD,
            fill: overHatch(svg, 'dash-over'),
            stroke: 'none',
          })
        );
      }
      const by = yAt(validBudget);
      svg.append(
        svgEl('line', {
          x1: padL,
          x2: W - padR,
          y1: by.toFixed(1),
          y2: by.toFixed(1),
          stroke: 'var(--attention)',
          'stroke-width': 1.15,
          'stroke-dasharray': '4 3',
        })
      );
    }

    // Model-change markers
    let modelChanges = 0;
    for (const p of series.points) {
      if (!p.isModelChange) continue;
      modelChanges += 1;
      const x = xAt(p.index);
      svg.append(
        svgEl('line', {
          x1: x.toFixed(1),
          x2: x.toFixed(1),
          y1: padT,
          y2: padT + plotH,
          stroke: 'var(--line-strong)',
          'stroke-width': 1,
          'stroke-dasharray': '1 3',
        })
      );
      const ml = svgEl('text', {
        x: x.toFixed(1),
        y: padT - 7,
        fill: 'var(--ink-muted)',
        'font-family': 'var(--font-mono)',
        'font-size': 11,
        'text-anchor': 'middle',
      });
      ml.textContent = 'M';
      svg.append(ml);
    }

    // Compaction markers
    for (const c of series.compactions) {
      const idx = Math.max(0, Math.min(maxIdx, c.afterInferenceIndex + 0.5));
      const x = padL + (idx / maxIdx) * plotW;
      svg.append(
        svgEl('line', {
          x1: x.toFixed(1),
          x2: x.toFixed(1),
          y1: padT,
          y2: padT + plotH,
          stroke: 'var(--ink)',
          'stroke-width': 1,
          'stroke-dasharray': '3 2',
        })
      );
      const cl = svgEl('text', {
        x: x.toFixed(1),
        y: padT - (7),
        fill: 'var(--ink)',
        'font-family': 'var(--font-mono)',
        'font-size': 11,
        'text-anchor': 'middle',
      });
      cl.textContent = 'C';
      svg.append(cl);
    }

    // Broken paths (strictly break on discontinuity, zero interpolation, zero smoothing)
    let inputPath = '';
    let inputOpen = false;
    let cachePath = '';
    let cacheOpen = false;
    let gapCount = 0;

    for (const p of series.points) {
      const x = xAt(p.index);
      if (p.isDiscontinuity || p.totalInputTokens === null) {
        inputOpen = false;
        cacheOpen = false;
        gapCount += 1;
        svg.append(
          svgEl('rect', {
            x: (x - 2.5).toFixed(1),
            y: (padT + plotH - 2.5).toFixed(1),
            width: 5,
            height: 5,
            fill: 'var(--ground)',
            stroke: 'var(--ink-muted)',
            'stroke-width': 1,
          })
        );
        continue;
      }
      const yi = yAt(p.totalInputTokens);
      inputPath += `${inputOpen ? 'L' : 'M'}${x.toFixed(1)} ${yi.toFixed(1)}`;
      inputOpen = true;

      if (p.cacheReadTokens !== null) {
        const yc = yAt(p.cacheReadTokens);
        cachePath += `${cacheOpen ? 'L' : 'M'}${x.toFixed(1)} ${yc.toFixed(1)}`;
        cacheOpen = true;
      } else {
        cacheOpen = false;
      }
    }

    if (cachePath) {
      svg.append(
        svgEl('path', {
          d: cachePath,
          fill: 'none',
          stroke: 'var(--ink-muted)',
          'stroke-width': 1,
          'stroke-dasharray': '3 3',
        })
      );
    }
    if (inputPath) {
      svg.append(
        svgEl('path', {
          d: inputPath,
          fill: 'none',
          stroke: 'var(--ink)',
          'stroke-width': 1.5,
          'stroke-linejoin': 'miter',
        })
      );
    }

    // Latest valid point marker
    const lastValid = [...series.points].reverse().find((p) => !p.isDiscontinuity && p.totalInputTokens !== null);
    if (lastValid && lastValid.totalInputTokens !== null) {
      const dot = 5;
      svg.append(
        svgEl('rect', {
          x: (xAt(lastValid.index) - dot / 2).toFixed(1),
          y: (yAt(lastValid.totalInputTokens) - dot / 2).toFixed(1),
          width: dot,
          height: dot,
          fill: validBudget !== null && lastValid.totalInputTokens > validBudget ? 'var(--attention)' : 'var(--ink)',
        })
      );
    }

    // X-axis labels
    const xStart = svgEl('text', {
      x: padL,
      y: H - (6),
      fill: 'var(--ink-muted)',
      'font-family': 'var(--font-mono)',
      'font-size': 11,
    });
    xStart.textContent = '#1';
    const xEnd = svgEl('text', {
      x: W - padR,
      y: H - (6),
      fill: 'var(--ink-muted)',
      'font-family': 'var(--font-mono)',
      'font-size': 11,
      'text-anchor': 'end',
    });
    xEnd.textContent = `#${series.rawPointCount}`;
    svg.append(xStart, xEnd);
    const xMid = svgEl('text', {
      x: padL + plotW / 2,
      y: H - 6,
      fill: 'var(--ink-disabled)',
      'font-family': 'var(--font-mono)',
      'font-size': 11,
      'text-anchor': 'middle',
    });
    xMid.textContent = `INFERENCE INDEX (1..${series.rawPointCount})`;
    svg.append(xMid);

    // Interactive inspection crosshair (Dashboard only — inspects strictly represented points, never interpolated)
    const crossLine = svgEl('line', {
      x1: 0,
      x2: 0,
      y1: padT,
      y2: padT + plotH,
      stroke: 'var(--ink)',
      'stroke-width': 1,
      'stroke-dasharray': '2 2',
      visibility: 'hidden',
    });
    const crossDot = svgEl('rect', {
      width: 7,
      height: 7,
      fill: 'var(--ground)',
      stroke: 'var(--ink)',
      'stroke-width': 1.5,
      visibility: 'hidden',
    });
    svg.append(crossLine, crossDot);

    let activePointIdx = series.points.length - 1;
    const formatReadout = (pt: ChartPointVM, prefix = ''): string => {
      if (pt.isDiscontinuity || pt.totalInputTokens === null) {
        return pt.isAggregatedServerSide
          ? `#${pt.index + 1} · DISCONTINUITY (SERVER-SIDE MULTI-ITERATION)`
          : `#${pt.index + 1} · DISCONTINUITY (MISSING INPUT)`;
      }
      const parts = [
        `${prefix}#${pt.index + 1}`,
        pt.timestampMs !== undefined ? fmtClock(pt.timestampMs) : undefined,
        `IN ${fmtTokens(pt.totalInputTokens)}`,
        pt.cacheReadTokens !== null ? `CACHE ${fmtTokens(pt.cacheReadTokens)}` : undefined,
        validBudget !== null
          ? `ABOVE LIMIT ${pt.totalInputTokens > validBudget ? `+${fmtTokens(pt.totalInputTokens - validBudget)}` : '0'}`
          : undefined,
        pt.model,
      ].filter(Boolean);
      return parts.join(' · ');
    };

    const defaultReadout = lastValid ? formatReadout(lastValid, 'LATEST ') : 'HOVER OR FOCUS PLOT TO INSPECT';
    this.inspectEl.textContent = defaultReadout;

    const showPoint = (pt: ChartPointVM) => {
      const x = xAt(pt.index);
      crossLine.setAttribute('x1', x.toFixed(1));
      crossLine.setAttribute('x2', x.toFixed(1));
      crossLine.setAttribute('visibility', 'visible');

      if (!pt.isDiscontinuity && pt.totalInputTokens !== null) {
        const isOver = validBudget !== null && pt.totalInputTokens > validBudget;
        crossDot.setAttribute('x', (x - 3.5).toFixed(1));
        crossDot.setAttribute('y', (yAt(pt.totalInputTokens) - 3.5).toFixed(1));
        crossDot.setAttribute('stroke', isOver ? 'var(--attention)' : 'var(--ink)');
        crossDot.setAttribute('visibility', 'visible');
        this.inspectEl.className = isOver ? 'chart-inspect attn-ink' : 'chart-inspect';
        this.inspectEl.textContent = formatReadout(pt);
      } else {
        crossDot.setAttribute('visibility', 'hidden');
        this.inspectEl.className = 'chart-inspect mut';
        this.inspectEl.textContent = formatReadout(pt);
      }
    };

    const clearCursor = () => {
      crossLine.setAttribute('visibility', 'hidden');
      crossDot.setAttribute('visibility', 'hidden');
      this.inspectEl.className = 'chart-inspect mut';
      this.inspectEl.textContent = defaultReadout;
    };

    svg.addEventListener('mousemove', (ev: MouseEvent) => {
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0) return;
      const svgX = ((ev.clientX - rect.left) / rect.width) * W;
      if (svgX < padL || svgX > W - padR) {
        clearCursor();
        return;
      }
      const targetIdx = ((svgX - padL) / plotW) * maxIdx;
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < series.points.length; i += 1) {
        const d = Math.abs(series.points[i]!.index - targetIdx);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      activePointIdx = best;
      showPoint(series.points[best]!);
    });
    svg.addEventListener('mouseleave', clearCursor);
    svg.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        activePointIdx = Math.min(series.points.length - 1, activePointIdx + 1);
        showPoint(series.points[activePointIdx]!);
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        activePointIdx = Math.max(0, activePointIdx - 1);
        showPoint(series.points[activePointIdx]!);
      } else if (ev.key === 'Escape') {
        clearCursor();
      }
    });

    this.svgHost.append(svg);

    this.legendEl.append(el('span', undefined, '— TOTAL INPUT'));
    if (series.hasCacheReadPoints) {
      this.legendEl.append(el('span', undefined, '-- CACHE READ'));
    }
    if (validBudget !== null) {
      this.legendEl.append(el('span', 'attn-ink', `-- PERSONAL LIMIT ${fmtTokens(validBudget)}`));
    }
    if (series.compactions.length > 0) {
      this.legendEl.append(el('span', undefined, `| C COMPACTION (${series.compactions.length})`));
    }
    if (modelChanges > 0) this.legendEl.append(el('span', undefined, `| M MODEL CHANGE (${modelChanges})`));
    if (gapCount > 0) this.legendEl.append(el('span', undefined, `□ GAPS (${gapCount})`));
    if (series.wasDownsampled) {
      this.legendEl.append(
        el(
          'span',
          'dim',
          series.exceededTargetForEvents
            ? `DECIMATED (${series.renderedPointCount} PTS · EVENTS EXCEEDED TARGET)`
            : `DECIMATED (${series.renderedPointCount} PTS · PEAKS & EVENTS PRESERVED)`
        )
      );
    }
  }
}
