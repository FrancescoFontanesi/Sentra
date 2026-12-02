// Kinetic motion primitives derived directly from Only-One-Chat (`webview/motion.tsx` & `webview/Hud.tsx`):
// stepped Decode, 16-step Counter, and brief polarity flash.
// Zero external libraries, zero permanent loops, cancels cleanly when hidden or under `prefers-reduced-motion`.

const TEMPO = { frame: 83, tick: 55, step: 60 } as const;
const GLYPHS = '#%&$@/\\|<>=+-_01';

const activeCancels = new Set<() => void>();

export function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function cancelAllMotion(): void {
  for (const stop of [...activeCancels]) {
    stop();
  }
  activeCancels.clear();
}

// Automatically freeze/settle running animations when the webview tab/sidebar is hidden.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelAllMotion();
});
window.addEventListener('pagehide', cancelAllMotion);

/**
 * Stepped progress driver (`Only One Chat/webview/motion.tsx` `steps`):
 * calls `fn(p)` from 0..1 over `count * ms`, capped at `every` ms between frames, always landing on `p = 1`.
 */
export function runSteps(
  count: number,
  ms: number,
  fn: (p: number) => void,
  done?: () => void,
  every = 0
): () => void {
  if (reducedMotion() || document.hidden) {
    fn(1);
    done?.();
    return () => {};
  }

  fn(0);
  const duration = count * ms;
  const start = performance.now();
  let last = start;
  let frame = 0;
  let ended = false;

  const stop = () => {
    if (ended) return;
    ended = true;
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    activeCancels.delete(stop);
    fn(1);
    done?.();
  };

  const tick = (now: number) => {
    if (ended) return;
    const p = Math.min(1, (now - start) / duration);
    if (p >= 1) {
      stop();
      return;
    }
    if (now - last >= every) {
      last = now;
      fn(p);
    }
    frame = requestAnimationFrame(tick);
  };

  activeCancels.add(stop);
  frame = requestAnimationFrame(tick);
  const timer = window.setTimeout(stop, duration + 60);
  return stop;
}

const decodeHandles = new WeakMap<HTMLElement, { stop: () => void; target: string }>();

function decodeFrame(text: string, p: number): string {
  if (p >= 1) return text;
  const settled = Math.floor(text.length * p);
  let out = text.slice(0, settled);
  for (let i = settled; i < text.length; i += 1) {
    const ch = text[i]!;
    out += ch === ' ' ? ' ' : GLYPHS[(i * 7 + Math.floor(p * 31)) % GLYPHS.length]!;
  }
  return out;
}

/**
 * Text Decode (`Only One Chat/webview/motion.tsx` `Decode`):
 * settles left-to-right through 1-bit technical glyphs ONLY when `text` actually changes.
 * Always writes final exact text via `textContent`.
 */
export function decodeElement(element: HTMLElement, nextText: string, animate = true, stepCount = 10): void {
  const prev = decodeHandles.get(element);
  if (prev?.target === nextText) return;
  prev?.stop();

  element.setAttribute('aria-label', nextText);
  if (!animate || !prev || reducedMotion() || document.hidden) {
    element.textContent = nextText;
    decodeHandles.set(element, { stop: () => {}, target: nextText });
    return;
  }

  const stop = runSteps(
    stepCount,
    TEMPO.tick,
    (p) => {
      element.textContent = decodeFrame(nextText, p);
    },
    undefined,
    33
  );
  decodeHandles.set(element, { stop, target: nextText });
}

const counterState = new WeakMap<HTMLElement, { current: number; target: number; key: string | undefined; stop: () => void }>();

/**
 * Numeric Counter (`Only One Chat/webview/motion.tsx` `Counter`):
 * steps from the previous numeric value to `nextValue` (never resetting to 0),
 * landing cleanly on the exact observed value.
 * When `contextKey` changes (provider or session switch), cancels any in-flight animation
 * and snaps immediately without interpolating across different sessions.
 */
export function animateCounter(
  element: HTMLElement,
  nextValue: number | null,
  format: (v: number) => string,
  emptyText = '—',
  contextKey?: string
): void {
  const prev = counterState.get(element);
  if (nextValue === null) {
    prev?.stop();
    counterState.delete(element);
    element.textContent = emptyText;
    return;
  }

  if (!prev || prev.key !== contextKey) {
    prev?.stop();
    element.textContent = format(nextValue);
    counterState.set(element, { current: nextValue, target: nextValue, key: contextKey, stop: () => {} });
    return;
  }

  if (prev.target === nextValue) return;
  prev.stop();
  const from = prev.current;
  const entry = { current: from, target: nextValue, key: contextKey, stop: () => {} };
  counterState.set(element, entry);

  // Short, fluid ease-out counter on live updates (never resets to 0, lands on exact observed value).
  entry.stop = runSteps(1, 200, (p) => {
    const eased = p >= 1 ? 1 : 1 - (1 - p) ** 3;
    entry.current = p >= 1 ? nextValue : from + (nextValue - from) * eased;
    element.textContent = format(entry.current);
  });
}

const pulseTimers = new WeakMap<HTMLElement, number>();

/** Brief 1-shot stepped polarity pulse on alert activation/escalation or burn-rate jump (never loops). */
export function triggerPulseClass(element: HTMLElement, className: string, durationMs = 420): void {
  if (reducedMotion() || document.hidden) return;
  const prev = pulseTimers.get(element);
  if (prev !== undefined) window.clearTimeout(prev);
  element.classList.remove(className);
  // Force reflow once so re-triggering restarts cleanly.
  void element.offsetWidth;
  element.classList.add(className);
  const tid = window.setTimeout(() => {
    element.classList.remove(className);
    if (pulseTimers.get(element) === tid) pulseTimers.delete(element);
  }, durationMs);
  pulseTimers.set(element, tid);
}
