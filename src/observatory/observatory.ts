import fs from 'node:fs';
import { ALL_PROVIDERS, type ObservationEnvelope, type JsonObject, type ProviderId } from '../acquisition/types.js';
import {
  ProviderSessionMonitor,
  type SessionRefreshResult,
  type SessionSelection,
} from '../core/session-monitor.js';
import {
  resolveAntigravityPaths,
  type AntigravityDiscoveryOptions,
} from '../providers/antigravity/discovery.js';
import {
  AntigravityQuotaPoller,
  buildAntigravityQuotaWindowsPayload,
  type AntigravityQuotaCliOptions,
  type AntigravityQuotaReadResult,
} from '../providers/antigravity/quota-cli.js';
import { resolveClaudePaths, type ClaudeDiscoveryOptions } from '../providers/claude/discovery.js';
import { resolveCodexHome, type CodexDiscoveryOptions } from '../providers/codex/discovery.js';
import {
  computeProviderMetrics,
  createInitialProviderSnapshot,
  DEFAULT_CLAUDE_QUOTA_STALE_MS,
  normalizeContextCapacity,
  snapshotChangeSignature,
  updateTimeDependentMetrics,
  type ObservatorySnapshot,
  type ProviderObservatorySnapshot,
} from './metrics.js';

export const DEFAULT_REFRESH_INTERVAL_MS = 3_000;
export const PROVIDER_ABSENCE_HYSTERESIS_CYCLES = 3;

export type ProviderPresenceProbe = 'present' | 'absent' | 'error';

export type ObservatoryListener = (snapshot: ObservatorySnapshot) => void;

export interface ObservatoryHandle {
  getSnapshot(): ObservatorySnapshot;
  getProviderSnapshot(provider: ProviderId): ProviderObservatorySnapshot;
  onDidUpdate(listener: ObservatoryListener): () => void;
  refresh(): Promise<ObservatorySnapshot>;
}

export interface UsageObservatoryOptions {
  workspace?: string;
  refreshIntervalMs?: number;
  claudeQuotaStaleMs?: number;
  subscriptionQuotaEnabled?: boolean;
  contextCapacity?: Partial<Record<ProviderId, number | null>>;
  nowMs?: () => number;
  codex?: CodexDiscoveryOptions;
  claude?: ClaudeDiscoveryOptions & { checkPidLiveness?: boolean };
  antigravity?: AntigravityDiscoveryOptions & { quota?: AntigravityQuotaCliOptions };
  /** Test seam to inject custom monitors without mocking filesystem/OS state. */
  monitors?: Partial<Record<ProviderId, ProviderSessionMonitor>>;
  /** Test seam to simulate async filesystem probe results (including transient I/O errors). */
  probePresence?: (provider: ProviderId) => Promise<ProviderPresenceProbe>;
}

async function probePath(targetPath: string): Promise<ProviderPresenceProbe> {
  try {
    await fs.promises.stat(targetPath);
    return 'present';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    return 'error';
  }
}

function sameSelectionMeta(a?: SessionSelection, b?: SessionSelection): boolean {
  if (!a || !b) return false;
  if (
    a.sessionId !== b.sessionId ||
    a.reason !== b.reason ||
    a.workspace !== b.workspace ||
    a.ambiguous !== b.ambiguous ||
    a.candidates.length !== b.candidates.length
  ) {
    return false;
  }
  for (let i = 0; i < a.candidates.length; i += 1) {
    if (a.candidates[i]!.sessionId !== b.candidates[i]!.sessionId) return false;
  }
  return true;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Strip Windows, UNC, and POSIX file paths to avoid leaking local user paths in status snapshots.
  return raw.replace(/(?:[A-Za-z]:\\|\\\\|\/(?:Users|home|var|tmp))[^\s'"]*/g, '<path>').slice(0, 200);
}

/**
 * Session-centric Usage Observatory coordinating one independent monitor per provider (`codex`, `claude`)
 * with a single periodic timer, per-provider concurrency guards, error isolation, and zero state duplication.
 */
export class UsageObservatory {
  private readonly monitors: Record<ProviderId, ProviderSessionMonitor>;
  private readonly snapshots: Record<ProviderId, ProviderObservatorySnapshot>;
  private readonly signatures: Record<ProviderId, string>;
  private readonly lastSelections: Partial<Record<ProviderId, SessionSelection>> = {};
  private readonly inFlight: Partial<Record<ProviderId, Promise<void>>> = {};
  private readonly detectedState: Record<ProviderId, boolean> = {
    codex: false,
    claude: false,
    antigravity: false,
  };
  private readonly consecutiveAbsences: Record<ProviderId, number> = {
    codex: 0,
    claude: 0,
    antigravity: 0,
  };
  private readonly hasCustomMonitor: Record<ProviderId, boolean>;
  private readonly customProbe?: (provider: ProviderId) => Promise<ProviderPresenceProbe>;
  private lastDetectedKey = '';
  private readonly listeners = new Set<ObservatoryListener>();
  private readonly nowMs: () => number;
  private readonly refreshIntervalMs: number;
  private readonly claudeQuotaStaleMs: number;
  private readonly codexOpts: CodexDiscoveryOptions;
  private readonly claudeOpts: ClaudeDiscoveryOptions & { checkPidLiveness?: boolean };
  private readonly agyOpts: AntigravityDiscoveryOptions & { quota?: AntigravityQuotaCliOptions };
  private readonly agyQuotaPoller: AntigravityQuotaPoller;
  private lastIngestedAgyQuotaAtMs = -Infinity;
  private subscriptionQuotaEnabled: boolean;
  private readonly contextCapacity: Record<ProviderId, number | undefined>;

  private workspace?: string;
  private workspaceVersion = 0;
  private updatedAtMs: number;
  private timer?: NodeJS.Timeout;
  private started = false;
  private disposed = false;

  constructor(options: UsageObservatoryOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.claudeQuotaStaleMs = options.claudeQuotaStaleMs ?? DEFAULT_CLAUDE_QUOTA_STALE_MS;
    this.workspace = options.workspace;
    this.codexOpts = options.codex ?? {};
    this.claudeOpts = options.claude ?? {};
    this.agyOpts = options.antigravity ?? {};
    this.customProbe = options.probePresence;
    this.hasCustomMonitor = {
      codex: options.monitors?.codex !== undefined,
      claude: options.monitors?.claude !== undefined,
      antigravity: options.monitors?.antigravity !== undefined,
    };
    this.subscriptionQuotaEnabled = options.subscriptionQuotaEnabled ?? true;
    this.contextCapacity = {
      codex: normalizeContextCapacity(options.contextCapacity?.codex),
      claude: normalizeContextCapacity(options.contextCapacity?.claude),
      antigravity: normalizeContextCapacity(options.contextCapacity?.antigravity),
    };
    this.agyQuotaPoller = new AntigravityQuotaPoller({
      ...this.agyOpts.quota,
      enabled: (this.agyOpts.quota?.enabled ?? true) && this.subscriptionQuotaEnabled,
      nowMs: this.nowMs,
    });

    this.monitors = {
      codex:
        options.monitors?.codex ??
        new ProviderSessionMonitor('codex', {
          ...this.codexOpts,
          workspace: this.workspace,
          selectionPolicy: 'activity_first',
          nowMs: this.nowMs,
        }),
      claude:
        options.monitors?.claude ??
        new ProviderSessionMonitor('claude', {
          ...this.claudeOpts,
          workspace: this.workspace,
          selectionPolicy: 'activity_first',
          nowMs: this.nowMs,
        }),
      antigravity:
        options.monitors?.antigravity ??
        new ProviderSessionMonitor('antigravity', {
          ...this.agyOpts,
          workspace: this.workspace,
          selectionPolicy: 'activity_first',
          nowMs: this.nowMs,
        }),
    };

    const initTs = this.nowMs();
    this.updatedAtMs = initTs;
    this.snapshots = {
      codex: createInitialProviderSnapshot('codex', initTs),
      claude: createInitialProviderSnapshot('claude', initTs),
      antigravity: createInitialProviderSnapshot('antigravity', initTs),
    };
    this.signatures = {
      codex: snapshotChangeSignature(this.snapshots.codex, this.claudeQuotaStaleMs),
      claude: snapshotChangeSignature(this.snapshots.claude, this.claudeQuotaStaleMs),
      antigravity: snapshotChangeSignature(this.snapshots.antigravity, this.claudeQuotaStaleMs),
    };
  }

  /** Starts non-blocking initial refresh and the single periodic refresh timer. */
  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    void this.refreshAll();
    if (this.refreshIntervalMs > 0) {
      this.timer = setInterval(() => {
        if (!this.disposed) void this.refreshAll();
      }, this.refreshIntervalMs);
      this.timer.unref();
    }
  }

  getSnapshot(): ObservatorySnapshot {
    return {
      updatedAtMs: this.updatedAtMs,
      ...(this.workspace !== undefined ? { workspace: this.workspace } : {}),
      detectedProviders: this.detectedProviders(),
      providers: {
        codex: this.snapshots.codex,
        claude: this.snapshots.claude,
        antigravity: this.snapshots.antigravity,
      },
    };
  }

  private detectedProviders(): ProviderId[] {
    return ALL_PROVIDERS.filter((p) => this.detectedState[p]);
  }

  getProviderSnapshot(provider: ProviderId): ProviderObservatorySnapshot {
    return this.snapshots[provider];
  }

  onDidUpdate(listener: ObservatoryListener): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setWorkspace(workspace?: string): void {
    if (this.disposed || workspace === this.workspace) return;
    this.workspace = workspace;
    this.workspaceVersion += 1;
    for (const p of ALL_PROVIDERS) this.monitors[p].setWorkspace(workspace);
    if (this.started) void this.refreshAll();
  }

  /** Enables or disables Subscription Quota monitoring live across all providers. */
  setSubscriptionQuotaEnabled(enabled: boolean): void {
    if (this.disposed || enabled === this.subscriptionQuotaEnabled) return;
    this.subscriptionQuotaEnabled = enabled;
    this.agyQuotaPoller.setEnabled((this.agyOpts.quota?.enabled ?? true) && enabled);
    if (this.started) void this.refreshAll();
  }

  /** Updates manual context window capacity live without restart or transcript re-reads. */
  setContextCapacity(next: Partial<Record<ProviderId, number | null>>): void {
    if (this.disposed) return;
    for (const provider of ALL_PROVIDERS) {
      if (!Object.prototype.hasOwnProperty.call(next, provider)) continue;
      const cap = normalizeContextCapacity(next[provider]);
      if (cap === this.contextCapacity[provider]) continue;
      this.contextCapacity[provider] = cap;
      const pending = this.inFlight[provider];
      if (pending) {
        void pending.finally(() => {
          if (!this.disposed && this.snapshots[provider].context.contextWindowTokens !== this.contextCapacity[provider]) {
            this.republishContextCapacity(provider);
          }
        });
      } else {
        this.republishContextCapacity(provider);
      }
    }
  }

  private republishContextCapacity(provider: ProviderId): void {
    const prev = this.snapshots[provider];
    if (!this.detectedState[provider] || prev.identity.status === 'initializing') return;
    const now = this.nowMs();
    const sel = this.lastSelections[provider] ?? this.emptySelection(provider);
    const recomputed = computeProviderMetrics(provider, this.monitors[provider].currentState, sel, now, {
      providerAvailable: true,
      claudeQuotaStaleMs: this.claudeQuotaStaleMs,
      subscriptionQuotaEnabled: this.subscriptionQuotaEnabled,
      contextWindowTokens: this.contextCapacity[provider],
      ...(prev.identity.status === 'error' && prev.identity.lastError ? { lastError: prev.identity.lastError } : {}),
    });
    this.publishIfChanged(provider, recomputed, now);
  }

  async refreshAll(): Promise<ObservatorySnapshot> {
    if (this.disposed) return this.getSnapshot();
    await Promise.all(ALL_PROVIDERS.map((p) => this.refreshProvider(p)));
    return this.getSnapshot();
  }

  async refreshProvider(provider: ProviderId): Promise<ProviderObservatorySnapshot> {
    if (this.disposed) return this.snapshots[provider];
    const existing = this.inFlight[provider];
    if (existing) {
      // Never overlap refreshes of the same provider; coalesce callers onto the in-flight run.
      await existing;
      return this.snapshots[provider];
    }

    const run = this.executeProviderRefresh(provider).finally(() => {
      delete this.inFlight[provider];
    });
    this.inFlight[provider] = run;
    await run;
    return this.snapshots[provider];
  }

  /** Minimal read-only facade exported from `activate()` without exposing internal mutable state. */
  createHandle(): ObservatoryHandle {
    return {
      getSnapshot: () => this.getSnapshot(),
      getProviderSnapshot: (provider: ProviderId) => this.getProviderSnapshot(provider),
      onDidUpdate: (listener: ObservatoryListener) => this.onDidUpdate(listener),
      refresh: () => this.refreshAll(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.agyQuotaPoller.dispose();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.listeners.clear();
  }

  private async probeProviderPresence(provider: ProviderId): Promise<ProviderPresenceProbe> {
    if (this.customProbe) return this.customProbe(provider);
    const paths =
      provider === 'codex'
        ? [resolveCodexHome(this.codexOpts)]
        : provider === 'antigravity'
          // OQ1: Exclude shared ~/.gemini/config from Antigravity detection to prevent false positives.
          ? resolveAntigravityPaths(this.agyOpts).roots
          : (() => {
              const { configDir, claudeJsonPath } = resolveClaudePaths(this.claudeOpts);
              return [configDir, claudeJsonPath];
            })();
    const results = await Promise.all(paths.map((p) => probePath(p)));
    if (results.includes('present')) return 'present';
    if (results.includes('error')) return 'error';
    return 'absent';
  }

  private ingestAntigravityQuotaIfNew(res: AntigravityQuotaReadResult | undefined): boolean {
    if (!res || res.observedAtMs <= this.lastIngestedAgyQuotaAtMs) return false;
    this.lastIngestedAgyQuotaAtMs = res.observedAtMs;
    const obs: Array<ObservationEnvelope<JsonObject>> = res.groups.map((g) => ({
      provider: 'antigravity',
      category: 'usage_snapshot',
      eventType: 'antigravity_quota_group',
      nativeIds: {},
      timestamp: res.observedAtMs,
      source: {
        path: 'agy:/quota',
        logicalKey: `antigravity:quota:${g.groupKey}`,
        kind: 'cli_quota',
        compressed: false,
        generation: 1,
      },
      position: { kind: 'document', fieldPath: `command.data.groups.${g.groupKey}` },
      payload: {
        groupKey: g.groupKey,
        groupName: g.name,
        windows: buildAntigravityQuotaWindowsPayload(g),
      },
    }));
    this.monitors.antigravity.reconcileExternalObservations(obs);
    return true;
  }

  private emptySelection(provider: ProviderId): SessionSelection {
    return { provider, reason: 'none', ambiguous: false, candidates: [], sources: [] };
  }

  private publishUnavailable(provider: ProviderId, nowMs: number): void {
    const unavailSnap = computeProviderMetrics(
      provider,
      this.monitors[provider].currentState,
      this.emptySelection(provider),
      nowMs,
      {
        providerAvailable: false,
        claudeQuotaStaleMs: this.claudeQuotaStaleMs,
        subscriptionQuotaEnabled: this.subscriptionQuotaEnabled,
        contextWindowTokens: this.contextCapacity[provider],
      }
    );
    this.publishIfChanged(provider, unavailSnap, nowMs);
  }

  /**
   * Records a confirmed absence (`ENOENT`/`ENOTDIR`). Returns `false` while inside the 3-cycle
   * hysteresis window for a previously detected provider; returns `true` once absence is confirmed
   * (resetting monitor state on removal so no stale metrics/quota survive re-appearance).
   */
  private confirmAbsence(provider: ProviderId): boolean {
    if (!this.detectedState[provider]) return true;
    this.consecutiveAbsences[provider] += 1;
    if (this.consecutiveAbsences[provider] < PROVIDER_ABSENCE_HYSTERESIS_CYCLES) {
      return false;
    }
    this.detectedState[provider] = false;
    this.consecutiveAbsences[provider] = 0;
    delete this.lastSelections[provider];
    this.monitors[provider].reset();
    if (provider === 'antigravity') this.lastIngestedAgyQuotaAtMs = -Infinity;
    return true;
  }

  private async executeProviderRefresh(provider: ProviderId): Promise<void> {
    const monitor = this.monitors[provider];
    // Re-run cleanly inside the same in-flight promise if workspace changes mid-refresh.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.disposed) return;
      const startWsVersion = this.workspaceVersion;
      const probe = await this.probeProviderPresence(provider);
      if (this.disposed) return;
      if (this.workspaceVersion !== startWsVersion) continue;

      // Transient filesystem/permission error: never add an undetected provider, never drop a detected one.
      if (probe === 'error') {
        this.consecutiveAbsences[provider] = 0;
        const now = this.nowMs();
        if (this.detectedState[provider]) {
          const prevSel = this.lastSelections[provider] ?? this.emptySelection(provider);
          const errSnap = computeProviderMetrics(provider, monitor.currentState, prevSel, now, {
            providerAvailable: true,
            claudeQuotaStaleMs: this.claudeQuotaStaleMs,
            subscriptionQuotaEnabled: this.subscriptionQuotaEnabled,
            contextWindowTokens: this.contextCapacity[provider],
            lastError: 'Provider directory temporarily inaccessible.',
          });
          this.publishIfChanged(provider, errSnap, now);
        } else {
          this.publishUnavailable(provider, now);
        }
        return;
      }

      // Confirmed absence on all roots (and no injected custom monitor): apply 3-cycle hysteresis if previously detected.
      if (probe === 'absent' && !this.hasCustomMonitor[provider]) {
        if (!this.confirmAbsence(provider)) return;
        this.publishUnavailable(provider, this.nowMs());
        return;
      }

      if (probe === 'present') {
        this.consecutiveAbsences[provider] = 0;
        this.detectedState[provider] = true;
      }

      let res: SessionRefreshResult;

      try {
        res = await monitor.refresh();
      } catch (err) {
        if (this.disposed) return;
        if (this.workspaceVersion !== startWsVersion) continue;
        this.consecutiveAbsences[provider] = 0;
        const now = this.nowMs();
        const prevSel = this.lastSelections[provider] ?? this.emptySelection(provider);
        const errSnap = computeProviderMetrics(provider, monitor.currentState, prevSel, now, {
          providerAvailable: this.detectedState[provider],
          claudeQuotaStaleMs: this.claudeQuotaStaleMs,
          subscriptionQuotaEnabled: this.subscriptionQuotaEnabled,
          contextWindowTokens: this.contextCapacity[provider],
          lastError: sanitizeErrorMessage(err),
        });
        this.publishIfChanged(provider, errSnap, now);
        return;
      }

      if (this.disposed) return;
      if (this.workspaceVersion !== startWsVersion) continue;

      const now = this.nowMs();
      if (res.selection.sessionId !== undefined) {
        this.consecutiveAbsences[provider] = 0;
        this.detectedState[provider] = true;
      } else if (probe === 'absent') {
        if (!this.confirmAbsence(provider)) return;
      }
      const providerAvailable = this.detectedState[provider];
      let quotaIngested = false;
      if (provider === 'antigravity' && providerAvailable && this.subscriptionQuotaEnabled) {
        quotaIngested = this.ingestAntigravityQuotaIfNew(this.agyQuotaPoller.getLatest());
        // Non-blocking background CLI poll gated by 5-minute TTL + error backoff.
        void this.agyQuotaPoller.maybePoll(() => {
          if (this.disposed || !this.subscriptionQuotaEnabled || !this.detectedState.antigravity) return;
          if (this.ingestAntigravityQuotaIfNew(this.agyQuotaPoller.getLatest())) {
            const qNow = this.nowMs();
            const sel = this.lastSelections.antigravity ?? res.selection;
            const qSnap = computeProviderMetrics('antigravity', monitor.currentState, sel, qNow, {
              providerAvailable: true,
              claudeQuotaStaleMs: this.claudeQuotaStaleMs,
              subscriptionQuotaEnabled: this.subscriptionQuotaEnabled,
              contextWindowTokens: this.contextCapacity.antigravity,
            });
            this.publishIfChanged('antigravity', qSnap, qNow);
          }
        });
      }
      const prev = this.snapshots[provider];
      const prevSel = this.lastSelections[provider];
      const isUnchangedIdle =
        !quotaIngested &&
        prev.identity.status !== 'initializing' &&
        prev.identity.status !== 'error' &&
        !res.switched &&
        res.filesRead === 0 &&
        prev.context.contextWindowTokens === this.contextCapacity[provider] &&
        sameSelectionMeta(prevSel, res.selection) &&
        (providerAvailable ? prev.identity.status !== 'unavailable' : prev.identity.status === 'unavailable');

      const nextSnap = isUnchangedIdle
        ? updateTimeDependentMetrics(prev, monitor.currentState, res.selection, now, {
            providerAvailable,
            claudeQuotaStaleMs: this.claudeQuotaStaleMs,
            subscriptionQuotaEnabled: this.subscriptionQuotaEnabled,
          })
        : computeProviderMetrics(provider, monitor.currentState, res.selection, now, {
            providerAvailable,
            claudeQuotaStaleMs: this.claudeQuotaStaleMs,
            subscriptionQuotaEnabled: this.subscriptionQuotaEnabled,
            contextWindowTokens: this.contextCapacity[provider],
          });

      this.lastSelections[provider] = res.selection;
      this.publishIfChanged(provider, nextSnap, now);
      return;
    }
  }

  private publishIfChanged(
    provider: ProviderId,
    nextSnap: ProviderObservatorySnapshot,
    nowMs: number
  ): void {
    const nextSig = snapshotChangeSignature(nextSnap, this.claudeQuotaStaleMs);
    const nextDetectedKey = this.detectedProviders().join(',');
    const changed = nextSig !== this.signatures[provider] || nextDetectedKey !== this.lastDetectedKey;
    this.snapshots[provider] = nextSnap;
    this.signatures[provider] = nextSig;
    this.lastDetectedKey = nextDetectedKey;

    if (!changed) return;
    this.updatedAtMs = nowMs;
    if (this.listeners.size === 0) return;

    const snapshot = this.getSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors so Observatory ticks continue uninterrupted.
      }
    }
  }
}
