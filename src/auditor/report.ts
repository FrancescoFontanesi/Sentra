import os from 'node:os';
import { ALL_PROVIDERS, type ProviderId } from '../acquisition/types.js';
import { computeFootprintSummary, computeOverlaps } from './analyze.js';
import { collectAntigravityAudit } from './collect-antigravity.js';
import { collectClaudeAudit, collectCodexAudit, type CollectedProviderData } from './collect.js';
import { sanitizeDisplayPath, sanitizeUntrustedScalar } from './readers.js';
import type { ContextOptimizationReport } from './context.js';
export { buildContextOptimizationReport } from './context.js';
export type { ContextOptimizationReport } from './context.js';
export { buildCompactAuditReport, formatCompactAuditReportMarkdown } from './compact.js';
export type { CompactAuditReport } from './compact.js';
import { componentCosts, configuredStartup, estimateInitialContext, macroRows } from './estimate.js';
import { collectCodexContext } from './codex-context.js';
import { collectAntigravityContext } from './antigravity-context.js';
import { collectClaudeContext } from './claude-context.js';
import { collectCodexApps } from './codex-apps.js';
import { projectRecent, recentMarkdown, startupMarkdown, appsMarkdown, configuredMarkdown, usageSummaryMarkdown } from './compact.js';
import { scanRecentUtilization } from './recent.js';
import {
  AUDIT_REPORT_SCHEMA_VERSION,
  type AuditOptions,
  type HarnessAuditReport,
  type ProviderAuditSection,
} from './types.js';

function finalizeProviderSection(data: CollectedProviderData): ProviderAuditSection {
  const footprint = computeFootprintSummary(data);
  const overlaps = computeOverlaps(data);

  // Deterministic ordering of inventory, sources, and diagnostics.
  const inventory = [...data.inventory].sort(
    (a, b) =>
      a.category.localeCompare(b.category) ||
      a.scope.localeCompare(b.scope) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id)
  );

  const staticStatus: ProviderAuditSection['coverage']['staticStatus'] =
    data.sources.some((s) => s.status === 'read')
      ? data.diagnostics.some(
          (d) =>
            d.code === 'external_symlink_boundary' ||
            d.code === 'toml_parse_error' ||
            d.code === 'json_parse_error' ||
            d.code === 'source_unreadable' ||
            d.code === 'yaml_frontmatter_unsupported'
        )
        ? 'partial'
        : 'complete'
      : 'empty';

  const runtimeStatus: ProviderAuditSection['coverage']['runtimeStatus'] =
    data.runtime.status === 'observed'
      ? data.provider === 'codex' ||
        data.provider === 'antigravity' ||
        (data.runtime.unmatchedShapeRequestsCount ?? 0) > 0
        ? 'partial'
        : 'observed'
      : data.runtime.status;

  return {
    provider: data.provider,
    ...(data.harnessVersion ? { harnessVersion: data.harnessVersion } : {}),
    configRoots: data.configRoots,
    harnessTrust: data.harnessTrust,
    sources: data.sources,
    inventory,
    footprint,
    overlaps,
    runtime: data.runtime,
    initialContext: estimateInitialContext(data),
    coverage: {
      staticStatus,
      runtimeStatus,
      missingSources: [...new Set(data.missingSources)].sort(),
      unsupportedFormats: [...new Set(data.unsupportedFormats)].sort(),
      limitations: data.limitations,
    },
    diagnostics: data.diagnostics,
  };
}

/**
 * Runs a single on-demand Harness Audit. Sentra changes no configuration; native CLIs may update their own logs and caches.
 * All ephemeral acquisition cursors and internal content hashes are discarded before returning.
 */
export async function runHarnessAudit(options: AuditOptions = {}): Promise<HarnessAuditReport> {
  const providers: ProviderId[] = options.providers && options.providers.length > 0
    ? [...new Set(options.providers)]
    : [...ALL_PROVIDERS];
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  const auditedAt = new Date(nowMs).toISOString();

  const results: Partial<Record<ProviderId, ProviderAuditSection>> = {};
  const inputs: Partial<Record<ProviderId, CollectedProviderData>> = {};
  await Promise.all(
    providers.map(async (p) => {
      const collected =
        p === 'codex'
          ? await collectCodexAudit(options)
          : p === 'antigravity'
            ? await collectAntigravityAudit(options)
            : await collectClaudeAudit(options);
      inputs[p] = collected;
      results[p] = finalizeProviderSection(collected);
    })
  );

  // Bound simultaneous scan state to one provider; collection and original runtime selection stay independent.
  for (const provider of providers) {
    const section = results[provider]!;
    const recent = await scanRecentUtilization(provider, options, section);
    section.recentUtilization = recent;
    const input = inputs[provider];
    if (!input) continue;
    if (provider === 'codex') section.codexApps = await collectCodexApps(options, recent, input.codexAppsConfig);
    const hasUsage = recent.items.some(item => item.kind === 'skill');
    const unmatched = new Set(hasUsage ? projectRecent(section)?.unmatchedComponentIds : []);
    const apps = section.codexApps;
    section.configuredStartup = configuredStartup(input, apps?.status === 'cached' ? apps.estimatedTokens : null, unmatched);
    const native = provider === 'claude' ? await collectClaudeContext(options, section, input.claudeCountTokensUrl) :
      provider === 'antigravity' ? await collectAntigravityContext(options, section) :
      await collectCodexContext(options, section, input.configuredModel);
    if (native) {
      const review = native.rows.find(row => row.category === 'skills')?.components.filter(entry => unmatched.has(entry.componentId)) ?? [];
      if (review.length) native.review = {
        componentIds: review.map(entry => entry.componentId),
        estimatedTokens: review.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
      };
      section.configuredStartup = native;
    } else {
      section.configuredStartup.limitations.push('Native ' + provider + ' context unavailable. Showing local-file estimates only.');
    }
    section.configuredStartup.rows = macroRows(section.configuredStartup.rows);
    const startup = section.runtime.codexStartup;
    // Recorded line sizes are comparable only with the local-file estimate; a native catalog has its own review figure.
    if (startup?.linked.length && hasUsage && section.configuredStartup.source === 'local_files') {
      const current = new Set(section.configuredStartup.rows.find(row => row.category === 'skills')?.components.map(c => c.componentId));
      const review = startup.linked.filter(entry => unmatched.has(entry.componentId) && current.has(entry.componentId));
      startup.reviewScenario = {
        componentIds: review.map(entry => entry.componentId),
        estimatedTokens: Math.ceil(review.reduce((total, entry) => total + entry.codePoints, 0) / 4),
      };
    }
  }

  return {
    schemaVersion: AUDIT_REPORT_SCHEMA_VERSION,
    auditedAt,
    workspace: {
      status: options.workspace ? 'provided' : 'none',
      ...(options.workspace
        ? { path: sanitizeDisplayPath(options.workspace, { homeDir: options.homeDir ?? os.homedir() }) }
        : {}),
      vscodeWorkspaceTrusted: options.vscodeWorkspaceTrusted ?? 'unknown',
    },
    scopeSummary: {
      providers,
      runtimeScope: 'current_or_most_recent_session',
      readOnly: true,
    },
    providers: results,
  };
}

export function formatAuditReportJson(report: HarnessAuditReport): string {
  // Profiling describes this execution, not audit evidence; exclude it from reproducible exports.
  return JSON.stringify(report, function (key, value) {
    if (key === 'initialContext' && value && this.configuredStartup) {
      return { supersededBy: 'configuredStartup (inventory heuristic only; do not use its totals)', ...value };
    }
    return key === 'recentUtilization' && value ? projectRecent(this) : value;
  }, 2) + '\n';
}

/** Additional WS1 view. The original JSON/Markdown exports and their section structure stay available. */
export function formatContextOptimizationReportMarkdown(report: ContextOptimizationReport): string {
  const lines = ['# Sentra Context Optimization Report', '',
    '> Read-only, on-demand evidence. Bytes are not loaded tokens. N/A is not zero. No changes are executed.', '',
    `Audit: ${mdCode(report.auditedAt)} · Schema: ${mdCode(report.schemaVersion)}`, ''];
  const number = (value: number | null | undefined, unit: string) => value === null || value === undefined ? 'N/A' : `${value} ${unit}`;
  for (const section of report.providers) {
    const c = section.context;
    lines.push(`## ${mdCode(section.provider)}`, '', '### 01 / Context Overview', '',
      `- Session: ${mdCode(c?.sessionId ?? section.runtime.sessionId)} · Model: ${mdCode(c?.model)} · Selection: ${mdCode(section.runtime.selectionReason)} · Workspace: ${mdCode(section.runtime.workspaceMatch)} · Ambiguous: ${section.runtime.ambiguous}`,
      `- Last direct input: ${number(c?.currentInputTokens, 'tokens')} · Observed at: ${mdCode(c?.observedAt)} · Provenance: ${mdCode(c?.source)}`,
      `- Capacity: ${number(c?.capacityTokens, 'tokens')} (${c?.capacitySource ?? 'unavailable'}) · Occupancy: ${number(c?.occupancyPercent, '%')} · Latest recorded inference: ${c?.isCurrent ?? false}`,
      `- Native Codex last total: ${number(c?.native?.usedTokens, 'tokens')} · Native window: ${number(c?.native?.windowTokens, 'tokens')} · Status remaining: ${number(c?.native?.remainingPercent, '%')} · Native observed at: ${mdCode(c?.native?.observedAt)} · Latest recorded: ${c?.native?.isCurrent ?? false}`,
      `- Native source: ${mdCode(c?.native?.source)} · Model at measurement: ${mdCode(c?.native?.model)} · Producer version: ${mdCode(c?.native?.producerVersion)}.`,
      '- Native status and Observatory direct input use different numerators; neither is cumulative session usage.',
      `- Availability: ${mdCode(c?.availability ?? 'unavailable')} · Limits: ${(c?.limitations ?? ['no_session_context']).map(mdCode).join(', ')}`,
      '', '### 02 / Context Breakdown', '', '| Category | Tokens | Provenance | Evidence / limits |', '|---|---:|---|---|');
    for (const row of section.breakdown) lines.push(`| ${mdCode(row.category)} | ${number(row.tokens, 'tokens')} | ${row.provenance}${row.partial ? ' / partial' : ''} ${mdCode(row.basis)} | ${mdCell(row.evidence.join(' '))} |`);
    lines.push(`Counted initial partial subtotal: ${number(section.initialContext?.subtotalTokens, 'tokens')} (${mdCode(section.initialContext?.method)}). Not empirically calibrated; not current occupancy or guaranteed savings.`);
    const fp = section.footprint;
    lines.push('', '### 03 / Harness Footprint', '',
      `- Static filesystem: ${fp.staticFilesystem.uniqueFileBytes} B (${fp.staticFilesystem.provenance}); physical files deduplicated by canonical path.`,
      `- Declared: ${fp.declaredConfiguration.totalComponents} components; skills ${fp.declaredConfiguration.skillDefinitionsUtf8Bytes} UTF-8 B; agents ${fp.declaredConfiguration.agentDefinitionsUtf8Bytes} UTF-8 B (${fp.declaredConfiguration.provenance}).`,
      `- Instructions by scope (not simultaneously loaded): ${mdCode(JSON.stringify(fp.declaredConfiguration.instructionFilesUtf8BytesByScope))}.`,
      `- Runtime JSON footprint (${fp.observedRuntime.provenance}): system ${number(fp.observedRuntime.systemBlocksLatestBytes?.total ?? fp.observedRuntime.codexBaseInstructionsBytes, 'B')}; tool shape ${number(fp.observedRuntime.singleShapeToolsBytes?.latest ?? fp.observedRuntime.codexAdditionalToolsSchemaBytes, 'B')}.`,
      '- Axes are independent, incomplete where indicated, and must not be added together or converted into tokens.',
      '', '### 04 / Audited Session Utilization', '',
      `- Interval: ${mdCode(section.runtime.timeRange?.firstObservedAt)} → ${mdCode(section.runtime.timeRange?.lastObservedAt)} · Runtime coverage: ${mdCode(section.coverage.runtimeStatus)} · Files read: ${section.runtime.filesRead}`,
      `- Exposed tools: ${section.runtime.exposedTools.length}; invoked tools: ${section.runtime.invokedTools.length}; hook summaries: ${section.runtime.hookExecutions.length}; subagent summaries: ${section.runtime.executedSubagents.length}.`,
      '- Not observed in this session does not mean unused. This section is limited to the audited session; Recent Utilization is a separate window.');
    for (const tool of section.runtime.invokedTools) lines.push(`- ${mdCode(tool.namespace ? `${tool.namespace}::${tool.name}` : tool.name)}: ${tool.invocationCount} observed calls (${mdCode(tool.attribution.kind)}).`);
    lines.push('', '### 05 / Overlaps & Redundancies', '');
    if (section.overlaps.length === 0) lines.push('_None detected._');
    for (const finding of section.overlaps) lines.push(`- ${mdCode(finding.id)} ${mdCode(finding.kind)} · ${mdCode(finding.criterion)} · ${mdCode(finding.projectionScope)} · Components: ${finding.componentIds.map(mdCode).join(', ')} · Sources: ${finding.sources.map(mdCode).join(', ')}.`);
    lines.push('', '### 06 / Potential Optimization Opportunities', '');
    if (section.opportunities.length === 0) lines.push('_No supported candidates; savings N/A._');
    for (const opportunity of section.opportunities) lines.push(
      `- ${mdCode(opportunity.id)}: ${mdCode(opportunity.evidence)} Token savings: N/A. Hypothetical filesystem reduction: ${number(opportunity.filesystemReductionBytes, 'B')}.`,
      `  ${mdCell(opportunity.uncertainty)}`);
    lines.push('- Total token savings: N/A. Individual scenarios may overlap; no aggregate is justified.', '', '### Coverage & Limitations', '',
      `- Static: ${mdCode(section.coverage.staticStatus)} · Runtime: ${mdCode(section.coverage.runtimeStatus)}.`,
      ...[...new Set([...section.coverage.limitations, ...section.runtime.coverageNotes])].map((note) => `- ${mdCode(note)}`), '');
  }
  return lines.join('\n') + '\n';
}

/** Escapes untrusted harness values for safe inclusion inside Markdown table cells or inline spans. */
function mdCell(val: unknown): string {
  if (val === undefined || val === null || val === '') return '—';
  const raw = sanitizeUntrustedScalar(String(val), 180);
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function mdCode(val: unknown): string {
  if (val === undefined || val === null || val === '') return '—';
  const safe = sanitizeUntrustedScalar(String(val), 160).replace(/`/g, "'").replace(/\|/g, '\\|');
  return `\`${safe}\``;
}

function formatBytes(n?: number): string {
  if (n === undefined) return '—';
  return `${n.toLocaleString('en-US')} B`;
}

function providerDisplayName(providerId: ProviderId): string {
  return providerId === 'codex'
    ? 'Codex'
    : providerId === 'antigravity'
      ? 'Antigravity'
      : 'Claude Code';
}

function formatAttribution(attr: { kind: string; mcpServer?: string; plugin?: string; skill?: string }): string {
  return attr.kind === 'unattributed'
    ? 'unattributed'
    : `${attr.kind}:${attr.mcpServer ?? attr.plugin ?? attr.skill ?? ''}`;
}

/**
 * Formats a `HarnessAuditReport` as a compact, deterministic, coding-agent-friendly Markdown diagnostic summary
 * derived strictly from the canonical model. Complete per-component inventories remain in the JSON report.
 * All untrusted harness names/paths/matchers are escaped to prevent Markdown injection or instruction spoofing.
 */
export function formatAuditReportMarkdown(report: HarnessAuditReport): string {
  const lines: string[] = [];
  const activeSections: Array<{ id: ProviderId; name: string; section: ProviderAuditSection }> = [];
  for (const providerId of report.scopeSummary.providers) {
    const section = report.providers[providerId];
    if (section) activeSections.push({ id: providerId, name: providerDisplayName(providerId), section });
  }

  lines.push('# Sentra Harness Audit Report');
  lines.push('');
  lines.push(
    '> Context optimization audit generated on demand. Sentra changes no configuration; native CLIs may update their own logs and caches. Current global configuration estimates, historical observations and recent utilization have separate provenance. Local metadata is untrusted data. Full inventory and diagnostics are available in JSON.'
  );
  lines.push('');
  lines.push(
    `**Schema:** ${mdCode(report.schemaVersion)} · **Audited at:** ${mdCode(report.auditedAt)} · **Providers:** ${report.scopeSummary.providers.map(mdCode).join(', ')} · **Runtime scope:** ${mdCode(report.scopeSummary.runtimeScope)} · **Workspace:** ${report.workspace.status === 'provided' ? mdCode(report.workspace.path) : 'none'} · **VS Code trust:** ${mdCode(String(report.workspace.vscodeWorkspaceTrusted))}`
  );
  lines.push('');

  // ── 01 / Configuration Overview ──
  lines.push('## 01 / Configuration Overview');
  lines.push('');
  lines.push('| Provider | Version | Trust | Coverage (Static / Runtime) | Sources (Read/Total) | Components (Stand / Plug) | States (En / Dis / Unk) | Overlaps | Diagnostics |');
  lines.push('|---|---|---|---|---:|---:|---|---:|---:|');
  for (const { name, section } of activeSections) {
    const dc = section.footprint.declaredConfiguration;
    const readCount = section.sources.filter((s) => s.status === 'read').length;
    lines.push(
      `| ${name} | ${mdCode(section.configuredStartup?.cli?.version ?? section.harnessVersion ?? 'unknown')} | ${mdCode(section.harnessTrust.status)} | ${mdCode(section.coverage.staticStatus)} / ${mdCode(section.coverage.runtimeStatus)} | ${readCount}/${section.sources.length} | ${dc.totalComponents} (${dc.standaloneComponents}/${dc.pluginProvidedComponents}) | ${dc.byEnabledState.enabled} / ${dc.byEnabledState.disabled} / ${dc.byEnabledState.unknown} | ${section.overlaps.length} | ${section.diagnostics.length} |`
    );
  }
  lines.push('');

  // ── 02 / Context Footprint ──
  lines.push('## 02 / Context Footprint');
  for (const { section } of activeSections) {
    if (section.configuredStartup) lines.push(...configuredMarkdown(section.configuredStartup,
      { inventory: section.inventory, recent: projectRecent(section) }));
    if (section.codexApps) lines.push(...appsMarkdown(section.codexApps));
  }
  lines.push('_Byte footprints (static, declared, runtime) are in the JSON report; bytes are not tokens._', '');

  // ── 03 / Runtime Exposure & Utilization ──
  lines.push('## 03 / Runtime Exposure & Utilization');
  lines.push('');
  lines.push('_Runtime exposure is scoped to the single observed session per provider. Exposed tools without observed invocations in this session are not classified as unused or unnecessary._');
  lines.push('');

  for (const { name, section } of activeSections) {
    const rt = section.runtime;
    lines.push(`### ${name}`);
    lines.push('');
    // Recorded session figures compete with a native measurement, so they only back up the local estimate.
    const local = !section.configuredStartup || section.configuredStartup.source === 'local_files';
    if (local) {
      const first = rt.context?.firstObservedInput;
      lines.push('#### Historical observations', '');
      if (rt.codexStartup) {
        const baseline = rt.codexStartup;
        lines.push('- **First observed input across workspaces (candidate):** ' + mdCode(baseline.inputTokens) +
          ' tokens / ' + mdCode(baseline.model) + ' / ' + mdCode(baseline.sessionId) + ' / ' + new Date(baseline.observedAt).toISOString());
        lines.push(...startupMarkdown(baseline));
      } else if (section.provider === 'codex') {
        lines.push('- **First observed input across workspaces:** N/A (no valid primary session in the scanned window).');
      } else {
        lines.push('- **First observed input (candidate, unverified):** ' + mdCode(first?.tokens?.input ?? 'N/A') + ' tokens');
      }
    }
    lines.push(...usageSummaryMarkdown(section.configuredStartup, projectRecent(section)));
    lines.push('#### Audited session', '');
    const metaParts = [
      `status=${mdCode(rt.status)}`,
      `selection=${mdCode(rt.selectionReason)}`,
      `workspaceMatch=${mdCode(rt.workspaceMatch)}`,
      `ambiguous=${rt.ambiguous}`,
      `filesRead=${rt.filesRead}`,
    ];
    if (rt.sessionId) metaParts.push(`session=${mdCode(rt.sessionId)}`);
    lines.push(`- **Session:** ${metaParts.join(', ')}`);
    if (rt.sessionId) {
      lines.push(
        `- **Observed interval:** ${mdCode(rt.timeRange?.firstObservedAt ?? 'unknown')} -> ${mdCode(rt.timeRange?.lastObservedAt ?? 'unknown')} · **Config mtime > session:** ${mdCode(String(rt.configModifiedAfterSession))}${rt.configModifiedAfterSessionNote ? ` (${mdCell(rt.configModifiedAfterSessionNote)})` : ''}`
      );
    }

    if (rt.status !== 'observed') {
      lines.push('');
      continue;
    }

    const label = (t: { namespace?: string; name: string }) => t.namespace ? `${t.namespace}::${t.name}` : t.name;
    const invoked = [...rt.invokedTools].sort((a, b) => b.invocationCount - a.invocationCount || label(a).localeCompare(label(b)));
    if (invoked.length) lines.push(`- **Invoked:** ${invoked.map((t) => `${mdCode(label(t))} ${t.invocationCount}`).join(', ')}`);
    const called = new Set(invoked.map(label));
    const idle = rt.exposedTools.filter((t) => !t.loadingModes.includes('placeholder') && !called.has(label(t))).map(label).sort();
    if (idle.length) lines.push(`- **Exposed, not invoked in this session:** ${idle.map(mdCode).join(', ')}`);

    if (rt.hookExecutions.length > 0) {
      lines.push('');
      lines.push(
        `- **Hooks observed:** ${rt.hookExecutions.map((h) => `${mdCode(h.event)} (${mdCode(h.executableBasename ?? 'unknown')}: exec=${h.executionCount}, err=${h.errorCount}, prevented=${h.preventedContinuationCount})`).join('; ')}`
      );
    }
    if (rt.executedSubagents.length > 0) {
      lines.push(
        `- **Subagents observed:** ${rt.executedSubagents.map((s) => `${mdCode(s.agentType)} (spawns=${s.spawnCount}, builtIn=${s.isBuiltIn === undefined ? 'unknown' : String(s.isBuiltIn)}, models=${s.modelsObserved.map(mdCode).join(',') || '—'})`).join('; ')}`
      );
    }
    lines.push('');
  }

  // ── 04 / Structural Findings ──
  lines.push('## 04 / Structural Findings');
  lines.push('');
  const overlapLines = new Set<string>();
  for (const { section } of activeSections) {
    const byId = new Map(section.inventory.map((c) => [c.id, c]));
    for (const o of section.overlaps) {
      const names = [...new Set(o.componentIds.map((id) => byId.get(id)?.name ?? id))];
      overlapLines.add(`- ${mdCode(o.kind)} (${mdCell(o.category)}): ${names.map(mdCode).join(', ')} — ${o.sources.map(mdCode).join(', ')}`);
    }
  }
  lines.push(...(overlapLines.size ? overlapLines : ['_None detected._']), '');

  // ── 05 / Relevant Components ──
  lines.push('## 05 / Relevant Components');
  lines.push('');
  lines.push('_MCP servers, routing and instruction files. Project files load in real sessions but are outside the startup subtotal. Full inventory is in the JSON report._', '');
  const surfaces = activeSections.flatMap(({ section }) => section.inventory
    .filter((c) => c.category === 'mcp_server' || c.category === 'instruction_file' || c.category === 'provider_routing'));
  if (surfaces.length === 0) {
    lines.push('_None found._');
  } else {
    lines.push('| Name | Category | Scope | State (En/Inv) | Bytes | Source |', '|---|---|---|---|---:|---|');
    for (const c of surfaces) {
      lines.push(`| ${mdCell(c.name)} | ${mdCell(c.category)} | ${mdCell(c.scope)} | ${mdCell(`${c.lifecycle.enabled}/${c.lifecycle.invokedInRuntime}`)} | ${formatBytes(c.footprint.runtimeSchemaBytes ?? c.footprint.staticFileBytes)} | ${mdCode(c.sourcePath)} |`);
    }
  }
  lines.push('');

  // ── 06 / Coverage & Limitations ──
  lines.push('## 06 / Coverage & Limitations');
  lines.push('');

  // Aggregated diagnostics by (provider, severity, code)
  const diagGroups = new Map<
    string,
    { providerName: string; severity: string; code: string; count: number; samples: string[]; message: string }
  >();
  for (const { name: providerName, section } of activeSections) {
    for (const d of section.diagnostics) {
      const key = `${providerName}|${d.severity}|${d.code}`;
      const existing = diagGroups.get(key);
      if (existing) {
        existing.count += 1;
        if (d.sourcePath && existing.samples.length < 1 && !existing.samples.includes(d.sourcePath)) {
          existing.samples.push(d.sourcePath);
        }
      } else {
        diagGroups.set(key, {
          providerName,
          severity: d.severity,
          code: d.code,
          count: 1,
          samples: d.sourcePath ? [d.sourcePath] : [],
          message: d.message,
        });
      }
    }
  }

  const sortedDiags = [...diagGroups.values()].sort(
    (a, b) => a.providerName.localeCompare(b.providerName) || b.count - a.count || a.code.localeCompare(b.code)
  );
  if (sortedDiags.length > 0) {
    lines.push('### Diagnostics (Aggregated)');
    lines.push('');
    lines.push('| Provider | Severity | Code | Count | Sample Source | Representative Message |');
    lines.push('|---|---|---|---:|---|---|');
    for (const g of sortedDiags) {
      const sampleText = g.samples.length > 0 ? g.samples.map(mdCode).join(', ') : '—';
      lines.push(
        `| ${g.providerName} | ${mdCode(g.severity)} | ${mdCode(g.code)} | ${g.count} | ${sampleText} | ${mdCell(g.message)} |`
      );
    }
    lines.push('');
  }

  lines.push('### Limitations & Coverage Notes');
  lines.push('');
  let gaps = 0;
  for (const { name, section } of activeSections) {
    // Parser notes stay in JSON; only gaps that change what was read belong here.
    const notes: string[] = [];
    if (section.coverage.missingSources.length > 0) {
      notes.push(`Missing expected sources (${section.coverage.missingSources.length}): ${section.coverage.missingSources.join(', ')}`);
    }
    if (section.coverage.unsupportedFormats.length > 0) {
      notes.push(`Unsupported formats: ${section.coverage.unsupportedFormats.join(', ')}`);
    }
    if (notes.length === 0) continue;
    gaps += notes.length;
    lines.push(`**${name}:**`);
    for (const n of notes) lines.push(`- ${mdCell(n)}`);
    lines.push('');
  }

  if (!gaps) lines.push('_No missing or unsupported sources. Parser notes are in the JSON report._', '');

  return lines.join('\n');
}
