import type { HarnessAuditReport, ComponentLifecycleState, AuditComponent, PluginDetails, ProviderAuditSection, CodexStartup, McpServerDetails } from './types.js';
import type { InitialContextEstimate } from './estimate.js';
import type { RecentUtilizationReport } from './recent.js';
import { componentCosts } from './estimate.js';
import { matchesSkill } from './codex-startup.js';
import { sanitizeUntrustedScalar } from './readers.js';

type LogicalUsage = RecentUtilizationReport['items'][number] & {
  id: string;
  componentCandidates: string[];
  entryAttribution: 'not_observable';
};

export interface CompactAuditReport {
  schemaVersion: 'sentra.compact-audit.v1';
  auditedAt: string;
  workspace: HarnessAuditReport['workspace'];
  semantics: {
    estimates: 'potential_initial_exposure_not_observed_occupancy';
    recent: 'logical_invocations_not_physical_entry_usage';
    absence: 'not_observed_is_not_unused';
  };
  providers: Array<{
    provider: AuditComponent['provider'];
    configuredStartup?: ProviderAuditSection['configuredStartup'];
    codexApps?: ProviderAuditSection['codexApps'];
    codexStartup?: ProviderAuditSection['runtime']['codexStartup'];
    currentContext: NonNullable<HarnessAuditReport['providers']['codex']>['runtime']['context'] | null;
    initialContext: Omit<InitialContextEstimate, 'components' | 'runtimeToolSurface'> | null;
    runtimeToolAlternative?: InitialContextEstimate['runtimeToolSurface'];
    coverage: { static: string; runtime: string };
    recent: { selection: RecentUtilizationReport['selection']; coverage: RecentUtilizationReport['coverage']; items: LogicalUsage[]; unmatchedComponentIds: string[] | null; unmatchedExposedTools: string[] | null } | null;
    components: Array<{
      id: string;
      name: string;
      category: AuditComponent['category'];
      scope: AuditComponent['scope'];
      plugin?: string;
      state: Pick<ComponentLifecycleState, 'installed' | 'enabled' | 'applicableToWorkspace' | 'exposedToModel' | 'invokedInRuntime'>;
      footprint: { fileBytes?: number; schemaBytes?: number };
      estimate: Pick<InitialContextEstimate['components'][number], 'initialTokens' | 'onInvocationTokens' | 'inclusion' | 'counted' | 'basis'> | null;
      dependencies?: string[];
      uncertainties?: string[];
    }>;
    overlaps: Array<{ id: string; kind: string; criterion: string; projection: string; componentIds: string[] }>;
    limitations: string[];
  }>;
}

function logicalCandidates(component: AuditComponent, usage: RecentUtilizationReport['items'][number]): boolean {
  if (component.category === 'mcp_server' && usage.kind === 'mcp_tool') {
    const server = (component.details as McpServerDetails).serverName;
    if (usage.server) return usage.server === server;
    if (usage.name.startsWith('mcp__')) return usage.name.startsWith('mcp__' + server + '__');
    if (component.provider !== 'antigravity') return false;
    const normalized = server.toLowerCase().replace(/[^a-z0-9]/g, '_');
    const name = usage.name.toLowerCase();
    return name.startsWith('mcp_' + normalized + '_') || name.startsWith(normalized + '__') || name.startsWith(server.toLowerCase() + '__');
  }
  return usage.kind === 'skill' && matchesSkill(component, usage.name);
}

export function projectRecent(section: ProviderAuditSection): CompactAuditReport['providers'][number]['recent'] {
  const recent = section.recentUtilization;
  if (!recent) return null;
  const items = recent.items.map((usage): LogicalUsage => ({
    ...usage, id: usage.kind + ':' + usage.basis + ':' + usage.name,
    componentCandidates: usage.kind === 'tool' ? [] : section.inventory.filter(component => logicalCandidates(component, usage)).map(component => component.id),
    entryAttribution: 'not_observable',
  }));
  const matched = new Set(items.flatMap(item => item.componentCandidates));
  const unmatchedComponentIds = recent.selection.scannedSessions ? section.inventory
    .filter(c => (c.category === 'skill' || c.category === 'mcp_server') && !matched.has(c.id))
    .map(c => c.id) : null;
  const toolNames = new Set(items.filter(item => item.kind !== 'skill').map(item => item.name));
  if (items.some(item => item.kind === 'skill' && item.basis === 'explicit_invocation')) toolNames.add('Skill');
  const unmatchedExposedTools = recent.selection.scannedSessions ? section.runtime.exposedTools
    .filter(tool => !tool.loadingModes.includes('placeholder'))
    .map(tool => tool.namespace ? tool.namespace + '::' + tool.name : tool.name)
    .filter(name => !toolNames.has(name)) : null;
  return { selection: recent.selection, coverage: recent.coverage, items, unmatchedComponentIds, unmatchedExposedTools };
}

/** Small WS2 input projection. Definitions, transcript content, raw sources, hashes and performance are omitted. */
export function buildCompactAuditReport(report: HarnessAuditReport): CompactAuditReport {
  const providers: CompactAuditReport['providers'] = [];
  for (const provider of report.scopeSummary.providers) {
    const section = report.providers[provider];
    if (!section) continue;
    const initial = section.initialContext;
    const estimates = new Map(initial?.components.map((entry) => [entry.componentId, entry]));
    providers.push({
      provider,
      ...(section.configuredStartup ? { configuredStartup: section.configuredStartup } : {}),
      ...(section.codexApps ? { codexApps: section.codexApps } : {}),
      ...(section.runtime.codexStartup ? { codexStartup: section.runtime.codexStartup } : {}),
      currentContext: section.runtime.context ?? null,
      initialContext: initial ? {
        method: initial.method, calibration: initial.calibration, categories: initial.categories, subtotalTokens: initial.subtotalTokens, coverage: initial.coverage,
      } : null,
      ...(initial?.runtimeToolSurface ? { runtimeToolAlternative: initial.runtimeToolSurface } : {}),
      coverage: { static: section.coverage.staticStatus, runtime: section.coverage.runtimeStatus },
      recent: projectRecent(section),
      components: section.inventory.map((component) => {
        const estimate = estimates.get(component.id);
        const uncertainties = [...new Set([...(component.uncertainties ?? []), ...(estimate?.uncertainties ?? [])])];
        const dependencies = component.category === 'plugin'
          ? [...new Set(Object.values((component.details as PluginDetails).providedComponentIds).flat())]
          : component.originPluginId ? [component.originPluginId] : [];
        return {
          id: component.id, name: component.name, category: component.category, scope: component.scope,
          ...(component.originPluginId ? { plugin: component.originPluginId } : {}),
          state: {
            installed: component.lifecycle.installed, enabled: component.lifecycle.enabled,
            applicableToWorkspace: component.lifecycle.applicableToWorkspace, exposedToModel: component.lifecycle.exposedToModel,
            invokedInRuntime: component.lifecycle.invokedInRuntime,
          },
          footprint: {
            ...(component.footprint.staticFileBytes === undefined ? {} : { fileBytes: component.footprint.staticFileBytes }),
            ...(component.footprint.runtimeSchemaBytes === undefined ? {} : { schemaBytes: component.footprint.runtimeSchemaBytes }),
          },
          estimate: estimate ? {
            initialTokens: estimate.initialTokens, onInvocationTokens: estimate.onInvocationTokens,
            inclusion: estimate.inclusion, counted: estimate.counted, basis: estimate.basis,
          } : null,
          ...(dependencies.length ? { dependencies } : {}),
          ...(uncertainties.length ? { uncertainties } : {}),
        };
      }),
      overlaps: section.overlaps.map((finding) => ({
        id: finding.id, kind: finding.kind, criterion: finding.criterion,
        projection: finding.projectionScope, componentIds: finding.componentIds,
      })),
      limitations: [...new Set([...section.coverage.limitations, ...(section.recentUtilization?.coverage.reasons ?? [])])],
    });
  }
  return {
    schemaVersion: 'sentra.compact-audit.v1', auditedAt: report.auditedAt, workspace: report.workspace,
    semantics: { estimates: 'potential_initial_exposure_not_observed_occupancy', recent: 'logical_invocations_not_physical_entry_usage', absence: 'not_observed_is_not_unused' },
    providers,
  };
}

function code(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'N/A';
  return '`' + sanitizeUntrustedScalar(String(value), 500).replace(/`/g, "'").replace(/\|/g, '\\|') + '`';
}

export function formatCompactAuditReportMarkdown(report: CompactAuditReport): string {
  const lines = ['# Sentra Compact Harness Audit', '',
    '> Current global configuration estimates and historical session metrics have separate provenance. Recent counts describe logical events. Absence of observations requires verification.',
    `Audit ${code(report.auditedAt)} · Workspace ${code(report.workspace.path)}`, ''];
  for (const provider of report.providers) {
    const initial = provider.initialContext;
    const baseline = provider.codexStartup;
    lines.push(`## ${code(provider.provider)}`, '',
      ...(provider.configuredStartup ? [...configuredMarkdown(provider.configuredStartup), '### Historical observations', ''] : []),
      `CURRENT INPUT ${code(provider.currentContext?.currentInputTokens)} tokens · Capacity ${code(provider.currentContext?.capacityTokens)} · Observed at ${code(provider.currentContext?.observedAt)} · Session ${code(provider.currentContext?.sessionId)} · Scope ${code(provider.currentContext?.workspaceMatch)}`,
      baseline ? 'FIRST OBSERVED INPUT across workspaces ' + code(baseline.inputTokens) + ' tokens / ' + code(baseline.sessionId) :
        provider.provider === 'codex' ? 'FIRST OBSERVED INPUT across workspaces N/A' : `FIRST OBSERVED INPUT ${code(provider.currentContext?.firstObservedInput?.tokens?.input)} tokens · Candidate only; initial context is not verified · Observed at ${code(provider.currentContext?.firstObservedInput?.observedAt)}`,
      '', '### POTENTIAL INVENTORY — ESTIMATED', '',
      `Method ${code(initial?.method)} · Counted partial subtotal ${code(initial?.subtotalTokens)} tokens · Coverage ${code(initial?.coverage)} · Not empirically calibrated`,
      'Category scenarios include conditional/unknown applicability. The counted subtotal excludes them and overlapping recorded/local alternatives; category rows must not be added together.',
      '| Category | Approx. tokens | Partial | Basis |', '|---|---:|---|---|');
    for (const [category, estimate] of Object.entries(initial?.categories ?? {})) {
      lines.push(`| ${code(category)} | ${code(estimate.estimatedTokens)} | ${estimate.partial} | ${code(estimate.basis)} |`);
    }
    lines.push('', '### COMPONENTS', '',
      'State = installed / enabled / workspace applicability / exposure / invocation. Initial tokens exclude on-invocation bodies; counted identifies subtotal membership.',
      '| Component / scope | State | Footprint B | Initial / on invocation | Counted / inclusion | Relations / uncertainty |',
      '|---|---|---:|---|---|---|');
    for (const component of provider.components) {
      const state = component.state;
      const overlaps = provider.overlaps.filter((o) => o.componentIds.includes(component.id)).map((o) => o.id);
      lines.push(`| ${code(component.id)} (${code(component.scope)}) | ${code([state.installed, state.enabled, state.applicableToWorkspace, state.exposedToModel, state.invokedInRuntime].join('/'))} | ${code(component.footprint.fileBytes ?? component.footprint.schemaBytes)} | ${code(component.estimate?.initialTokens)} / ${code(component.estimate?.onInvocationTokens)} | ${code(component.estimate?.counted)} / ${code(component.estimate?.inclusion)} | ${code([...overlaps, ...(component.dependencies ?? []), ...(component.uncertainties ?? [])].join('; '))} |`);
    }
    if (provider.codexApps) lines.push(...appsMarkdown(provider.codexApps));
    if (provider.codexStartup) lines.push(...startupMarkdown(provider.codexStartup));
    lines.push(...recentMarkdown(provider.recent, componentCosts(provider.components.map(c => [c.id, c.estimate?.initialTokens]), provider.configuredStartup)));
    lines.push('', '### OVERLAPS', '');
    for (const finding of provider.overlaps) lines.push(`- ${code(finding.id)} ${code(finding.kind)} · ${code(finding.criterion)} (${code(finding.projection)})`);
    if (provider.limitations.length) lines.push('', 'Limits: ' + provider.limitations.map(code).join('; '));
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

export function recentMarkdown(recent: CompactAuditReport['providers'][number]['recent'], estimates: Map<string, number | null | undefined>): string[] {
  if (!recent) return [];
  const { selection, coverage, items, unmatchedComponentIds } = recent;
  const lines = ['', '#### RECENT UTILIZATION across workspaces', '',
    `Scanned ${selection.scannedSessions} of ${selection.selectedSessions} selected sessions (limit ${selection.limit}). Coverage ${code(coverage.status)} ${coverage.reasons.map(code).join(', ')}`,
    'Logical matches only. Read and indirect requests do not prove execution. Evidence types can overlap. No match does not imply unused.',
    'Initial estimates are uncalibrated, non-additive and may differ from the recorded session.',
    '', '| Identifier / evidence | Events | Sessions | Last observed | Candidate component / static estimate (tokens) |',
    '|---|---:|---:|---|---|'];
  const candidate = (id: string) => code(id) + ' / ' + code(estimates.get(id));
  for (const item of items) {
    lines.push(`| ${code(item.id)} | ${item.calls} | ${item.sessions} | ${code(item.lastObservedAt)} | ${item.componentCandidates.map(candidate).join(', ') || 'N/A'} |`);
  }
  for (const id of unmatchedComponentIds ?? []) lines.push(`| No observed match | N/A | N/A | N/A | ${candidate(id)} |`);
  if (recent.unmatchedExposedTools?.length) {
    lines.push('', 'Exposed in audited session without an exact recent name match: ' + recent.unmatchedExposedTools.map(code).join(', '));
  }
  return [...lines, ''];
}

export function startupMarkdown(startup: CodexStartup): string[] {
  const { estimatedTokens: t, baseInstructionsAlternative, catalogEntries, linked, reviewScenario } = startup;
  const candidates = new Set(reviewScenario?.componentIds);
  return ['', '#### Recorded startup text (partial estimates)', '',
    'Unicode code points / 4, uncalibrated. Actual tool exposure and hidden context are unknown. Do not add these estimates to observed input or inventory estimates.',
    '', '| Surface | Approx. tokens |', '|---|---:|',
    '| Skill catalog | ' + (t.skillCatalog ?? 'N/A') + ' |',
    '| AGENTS.md instructions | ' + (t.instructions ?? 'N/A') + ' |',
    '| Other developer text | ' + (t.developerOther ?? 'N/A') + ' |',
    '| Other user text | ' + (t.userOther ?? 'N/A') + ' |', '',
    'Base instructions (may overlap developer text): ' + (baseInstructionsAlternative ?? 'N/A') + ' tokens.',
    'Catalog matches: ' + linked.length + ' of ' + catalogEntries + ' parsed entries.',
    reviewScenario ? 'Historical scenario: omitting the catalog lines below with no observed usage would remove approximately ' +
      reviewScenario.estimatedTokens + ' tokens of text. Verify dependencies and usage before archiving. Savings are unverified.' : 'Review scenario: N/A.',
    ...linked.filter(entry => candidates.has(entry.componentId))
      .map(entry => '- ' + code(entry.componentId) + ' (~' + Math.ceil(entry.codePoints / 4) + ' tokens)')];
}

export function appsMarkdown(cache: NonNullable<ProviderAuditSection['codexApps']>): string[] {
  const lines = ['', '#### Codex app schemas (local cache)', ''];
  if (cache.status === 'unavailable') return [...lines, 'N/A / ' + cache.reason, ''];
  if (cache.disabled) return [...lines, 'Apps disabled in config.toml. 0 apps / 0 tools / 0 tokens.', ''];
  return [...lines,
    cache.apps.length + ' apps enabled by config.toml / ' + cache.tools + ' cached tools / ' + cache.schemaBytes + ' projected bytes / ~' + cache.estimatedTokens + ' tokens.',
    'Cache modified ' + code(cache.modifiedAt) + '. Compact function definitions with descriptions and input schemas, estimated at Unicode code points / 4.',
    'Actual first-request exposure and savings are unknown. Do not add to observed input. Zero matches in the recent window do not prove disuse.',
    '', '| App | Tools | Schema bytes | Est. tokens | Direct calls | Indirect requests | Last observed |',
    '|---|---:|---:|---:|---:|---:|---|',
    ...cache.apps.map(app => '| ' + [code(app.name), app.tools, app.schemaBytes, app.estimatedTokens,
      app.directCalls ?? 'N/A', app.indirectRequests ?? 'N/A', code(app.lastObservedAt)].join(' | ') + ' |'), ''];
}

const EVIDENCE: Record<string, string> = {
  explicit_invocation: 'explicit', skill_read_request: 'read', attributed_tool_call: 'attributed', indirect_call_request: 'indirect',
};

export interface StartupDetail {
  inventory: AuditComponent[];
  recent: CompactAuditReport['providers'][number]['recent'];
}

/** One row per initial-context item, so an optimizer finds cost, recent use and origin in one place. */
export function configuredMarkdown(current: NonNullable<ProviderAuditSection['configuredStartup']>, detail?: StartupDetail): string[] {
  const components = new Map(detail?.inventory.map(c => [c.id, c]));
  const usage = detail?.recent?.items ?? [];
  const skillUsage = usage.some(item => item.kind === 'skill');
  // Evidence types stay separate: they overlap, so adding them up would invent a figure.
  const recentUse = (category: string, name: string, ids: string[]) => {
    const found = usage.filter(item => item.kind === 'skill' && category === 'skills' &&
      (item.name === name || item.componentCandidates.some(id => ids.includes(id))));
    if (!found.length) return category !== 'skills' ? '—' : skillUsage ? 'none observed' : 'N/A';
    const last = found.map(item => item.lastObservedAt ?? '').sort().pop();
    return found.map(item => (EVIDENCE[item.basis] ?? item.basis) + ' ' + item.calls).join(' · ') + (last ? ' (' + last.slice(0, 10) + ')' : '');
  };
  // The plugin is what gets disabled, not one of its cached files.
  const origin = (id: string | undefined, fallback: string) => {
    const component = id ? components.get(id) : undefined;
    if (component?.originPluginId) return 'plugin ' + component.originPluginId.replace(/^.*:/, '');
    return component?.sourcePath ?? fallback;
  };
  const items: Array<{ name: string; surface: string; tokens: number | null; use: string; origin: string }> = [];
  const tools: string[] = [];
  for (const row of current.rows) {
    const covered = new Set<string>();
    for (const entry of row.nativeEntries ?? []) {
      const single = entry.componentIds.length === 1 ? entry.componentIds[0] : undefined;
      if (single) covered.add(single);
      // Harness internals cannot be edited one by one: tools go on one line, prompt sections stay in the total.
      if (row.category === 'system_tools') { tools.push(entry.name + ' ' + entry.estimatedTokens); continue; }
      if (row.category === 'system_prompt') continue;
      items.push({ name: entry.name, surface: row.label, tokens: entry.estimatedTokens,
        use: recentUse(row.category, entry.name, entry.componentIds), origin: origin(single, entry.path ?? entry.source) });
    }
    const rest = [...row.components.filter(c => !covered.has(c.componentId)),
      ...row.unquantifiedComponentIds.map(componentId => ({ componentId, estimatedTokens: null }))];
    for (const entry of rest) {
      const name = components.get(entry.componentId)?.name ?? entry.componentId;
      items.push({ name, surface: row.label, tokens: entry.estimatedTokens,
        use: recentUse(row.category, name, [entry.componentId]), origin: origin(entry.componentId, 'N/A') });
    }
  }
  items.sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1) || a.name.localeCompare(b.name));
  return ['#### ' + code(current.provider) + ' startup / current global configuration', '',
    'Estimated partial subtotal: ' + code(current.subtotalTokens) + ' tokens / configured model ' + code(current.model),
    ...(current.deferredToolTokens === undefined ? [] : ['Deferred tool definitions: ~' + current.deferredToolTokens + ' tokens / excluded from startup subtotal.']),
    'Source ' + code(current.source) + ' / method ' + code(current.method) + ' / coverage ' + code(current.coverage),
    ...(current.cli ? ['CLI ' + code(current.cli.version) + ' at ' + code(current.cli.path)] : []),
    ...(current.session ? ['Recorded session ' + code(current.session.id) + ' / last modified ' + code(current.session.recordedAt) + ' / workspace ' + code(current.session.workspace)] : []),
    ...current.limitations.map(note => '- ' + note),
    '', '| Surface | Est. tokens |', '|---|---:|',
    ...current.rows.map(row => '| ' + code(row.label + (row.unquantifiedComponentIds.length ? ' (partial)' : '')) + ' | ' + code(row.tokens) + ' |'), '',
    ...(items.length ? ['| Name | Surface | Est. tokens | Recent use | Origin |', '|---|---|---:|---|---|',
      ...items.map(item => '| ' + [code(item.name), item.surface, item.tokens ?? 'N/A', item.use, code(item.origin)].join(' | ') + ' |'), ''] : []),
    ...(tools.length ? ['System tools (tokens): ' + code(tools.join(', ')), ''] : []),
    ...(current.review ? ['Skill metadata with no recent match: ~' + current.review.estimatedTokens + ' tokens. Verify before archiving.', ''] : [])];
}

/** Usage that the startup table cannot carry: MCP calls and skills outside the initial context. */
export function usageSummaryMarkdown(current: ProviderAuditSection['configuredStartup'], recent: StartupDetail['recent']): string[] {
  if (!recent) return [];
  const listed = new Set(current?.rows.flatMap(row => [...(row.nativeEntries ?? []).map(e => e.name)]));
  const listedIds = new Set(current?.rows.flatMap(row => row.components.map(c => c.componentId)));
  const elsewhere = new Set(recent.items.filter(item => item.kind === 'skill' && !listed.has(item.name) &&
    !item.componentCandidates.some(id => listedIds.has(id))).map(item => item.name));
  // Per server: that is the unit one can disable. Evidence types stay separate.
  const mcp = new Map<string, { calls: number; tools: number; last: string }>();
  for (const item of recent.items) {
    if (item.kind !== 'mcp_tool') continue;
    const key = (item.server ?? item.name.split('__')[1] ?? item.name) + ' / ' + (EVIDENCE[item.basis] ?? item.basis);
    const sum = mcp.get(key) ?? { calls: 0, tools: 0, last: '' };
    const last = item.lastObservedAt?.slice(0, 10) ?? '';
    mcp.set(key, { calls: sum.calls + item.calls, tools: sum.tools + 1, last: last > sum.last ? last : sum.last });
  }
  return ['', '#### RECENT UTILIZATION across workspaces', '',
    `Scanned ${recent.selection.scannedSessions} of ${recent.selection.selectedSessions} selected sessions. Coverage ${code(recent.coverage.status)} ${recent.coverage.reasons.map(code).join(', ')}`,
    'No observed match does not imply unused. Skill use is in the table above.',
    ...(elsewhere.size ? [`Skills used but not in the initial context: ${elsewhere.size}.`] : []),
    ...(mcp.size ? ['', '| MCP server / evidence | Calls | Tools | Last observed |', '|---|---:|---:|---|',
      ...[...mcp].map(([key, sum]) => `| ${code(key)} | ${sum.calls} | ${sum.tools} | ${code(sum.last)} |`)] : []), ''];
}
