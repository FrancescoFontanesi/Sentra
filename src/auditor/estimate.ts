import type { CollectedProviderData } from './collect.js';
import type { InstructionFileDetails, SkillDetails, ConfiguredStartup } from './types.js';

export type EstimateCategory = 'system_prompt' | 'system_tools' | 'mcp_tools' | 'skills' | 'instructions_rules_memory' | 'other';
export interface InitialContextEstimate {
  method: 'unicode_codepoints_div_4';
  calibration: 'not_empirically_validated';
  categories: Record<EstimateCategory, { estimatedTokens: number | null; partial: boolean; basis: 'potential_including_conditional' | 'session_observed_alternative' | 'local_cache_alternative' | 'unavailable' }>;
  components: Array<{ componentId: string; category: EstimateCategory; initialTokens: number | null; onInvocationTokens: number | null; inclusion: 'potential' | 'conditional' | 'excluded' | 'unknown'; counted: boolean; uncertainties: string[]; basis: string }>;
  runtimeToolSurface?: { estimatedTokens: number; provenance: 'session_observed'; partial: boolean };
  subtotalTokens: number | null;
  coverage: 'partial' | 'unavailable';
}

// ponytail: fixed character heuristic is approximate; replace with a provider tokenizer if locally available.
const tokens = (n: number | undefined): number | null => n === undefined ? null : Math.ceil(n / 4);

export function estimateInitialContext(data: CollectedProviderData): InitialContextEstimate {
  const categories: InitialContextEstimate['categories'] = {
    system_prompt: { estimatedTokens: null, partial: true, basis: 'unavailable' }, system_tools: { estimatedTokens: null, partial: true, basis: 'unavailable' },
    mcp_tools: { estimatedTokens: null, partial: true, basis: 'unavailable' }, skills: { estimatedTokens: null, partial: true, basis: 'unavailable' },
    instructions_rules_memory: { estimatedTokens: null, partial: true, basis: 'unavailable' }, other: { estimatedTokens: null, partial: true, basis: 'unavailable' },
  };
  const components: InitialContextEstimate['components'] = [];
  const seen = new Set<string>();
  const countedPaths = new Set<string>();
  const categoryValues = new Map<string, number>();
  let subtotal = 0;
  let anyCounted = false;
  for (const component of data.inventory) {
    const category: EstimateCategory = component.category === 'skill' ? 'skills' : component.category === 'instruction_file' ? 'instructions_rules_memory' : component.category === 'mcp_server' ? 'mcp_tools' : 'other';
    const meta = data.internalMeta.get(component.id);
    const details = component.details as SkillDetails & InstructionFileDetails;
    const excluded = component.lifecycle.enabled === 'disabled' || component.lifecycle.applicableToWorkspace === 'no' || (component.category === 'skill' && details.disableModelInvocation === true);
    const conditional = component.lifecycle.applicableToWorkspace === 'conditional' || details.applicability === 'conditional_paths';
    const unknown = component.lifecycle.enabled === 'unknown' || component.lifecycle.applicableToWorkspace === 'unknown';
    const inclusion = excluded ? 'excluded' : conditional ? 'conditional' : unknown ? 'unknown' : 'potential';
    const canonical = component.canonicalPath;
    const key = canonical && `${component.category}:${process.platform === 'win32' ? canonical.toLowerCase() : canonical}`;
    const duplicate = Boolean(key && seen.has(key));
    if (key) seen.add(key);
    const applicable = component.category === 'skill' || component.category === 'instruction_file';
    const initialTokens = excluded && applicable ? 0 : component.category === 'skill' ? tokens(meta?.skillMetadataCodePoints) : component.category === 'instruction_file' ? tokens(meta?.textCodePoints) : component.category === 'mcp_server' ? tokens(meta?.runtimeMcpCodePoints) : null;
    // Locally cached MCP schemas are loaded on demand (lazy), so they are not an initial cost.
    const invocation = component.category === 'skill' ? tokens(meta?.textCodePoints) : component.category === 'mcp_server' && initialTokens === null ? tokens(meta?.localMcpCodePoints) : null;
    const counted = applicable && !excluded && !conditional && !unknown && (!key || !countedPaths.has(key)) && initialTokens !== null;
    if (counted && key) countedPaths.add(key);
    const uncertainties: string[] = [];
    if (duplicate) uncertainties.push('duplicate_canonical_path');
    if (initialTokens === null && applicable) uncertainties.push(component.category === 'skill' ? 'skill_metadata_unavailable' : 'text_unavailable');
    if (component.category === 'mcp_server') uncertainties.push(initialTokens === null && invocation === null ? 'tool_definitions_unavailable' : initialTokens !== null ? 'session_observed_partial_tool_definitions' : 'local_cached_partial_tool_definitions');
    if (conditional) uncertainties.push('conditional_applicability');
    if (unknown) uncertainties.push('applicability_or_enabled_unknown');
    components.push({ componentId: component.id, category, initialTokens, onInvocationTokens: invocation, inclusion, counted, uncertainties, basis: component.category === 'skill' ? 'skill_name_and_description; full_definition_on_invocation' : component.category === 'instruction_file' ? 'instruction_file_text' : component.category === 'mcp_server' ? (initialTokens !== null ? 'session_observed_tool_definitions_alternative' : invocation !== null ? 'local_cached_tool_definitions_alternative' : 'tool_definitions_not_available') : 'not_a_known_initial_text_surface' });
    if (counted) { subtotal += initialTokens; anyCounted = true; }
    if (applicable && initialTokens !== null) {
      const valueKey = key ?? `${category}:${component.id}`;
      const previous = categoryValues.get(valueKey);
      const value = Math.max(previous ?? 0, initialTokens);
      categoryValues.set(valueKey, value);
      categories[category].estimatedTokens = (categories[category].estimatedTokens ?? 0) + value - (previous ?? 0);
      categories[category].basis = 'potential_including_conditional';
    }
  }
  const system = tokens(data.internalMeta.get('__runtime_estimate__')?.runtimeSystemCodePoints);
  const tools = tokens(data.internalMeta.get('__runtime_estimate__')?.runtimeToolsCodePoints);
  categories.system_prompt.estimatedTokens = system;
  if (system !== null) categories.system_prompt.basis = 'session_observed_alternative';
  categories.system_tools.estimatedTokens = tokens(data.internalMeta.get('__runtime_estimate__')?.runtimeSystemToolsCodePoints);
  if (categories.system_tools.estimatedTokens !== null) categories.system_tools.basis = 'session_observed_alternative';
  const runtimeMcp = data.internalMeta.get('__runtime_estimate__')?.runtimeMcpCodePoints;
  categories.mcp_tools.estimatedTokens = tokens(runtimeMcp ?? data.internalMeta.get('__local_mcp_estimate__')?.localMcpCodePoints);
  if (categories.mcp_tools.estimatedTokens !== null) categories.mcp_tools.basis = runtimeMcp !== undefined ? 'session_observed_alternative' : 'local_cache_alternative';
  // Runtime surfaces are alternatives: they may overlap static instructions and MCP definitions.
  return { method: 'unicode_codepoints_div_4', calibration: 'not_empirically_validated', categories, components, ...(tools !== null ? { runtimeToolSurface: { estimatedTokens: tools, provenance: 'session_observed' as const, partial: true } } : {}), subtotalTokens: anyCounted ? subtotal : null, coverage: Object.values(categories).some(category => category.estimatedTokens !== null) || tools !== null ? 'partial' : 'unavailable' };
}

// Shared current-state projection. Session counters and project files never enter this subtotal.
export function configuredStartup(data: CollectedProviderData, appSchemas: number | null, unmatched: Set<string>): ConfiguredStartup {
  const rows: ConfiguredStartup['rows'] = [];
  const review = { componentIds: [] as string[], estimatedTokens: 0 };
  const global = data.inventory.filter(c => {
    if (c.scope === 'workspace' || c.scope === 'workspace_local') return false;
    if (c.originPluginId) return data.globalPlugins?.has(c.originPluginId);
    return c.scope === 'user' || c.scope === 'managed';
  });
  const add = (category: string, label: string, components: typeof global, points: (id: string) => number | undefined) => {
    const seen = new Set<string>();
    const entries: ConfiguredStartup['rows'][number]['components'] = [];
    const unquantifiedComponentIds: string[] = [];
    for (const component of components) {
      const key = component.canonicalPath ?? component.id;
      const canonical = process.platform === 'win32' ? key.toLowerCase() : key;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      const cost = tokens(points(component.id));
      if (cost === null) { unquantifiedComponentIds.push(component.id); continue; }
      entries.push({ componentId: component.id, estimatedTokens: cost });
      if (category === 'skills' && unmatched.has(component.id)) {
        review.componentIds.push(component.id);
        review.estimatedTokens += cost;
      }
    }
    const value = entries.length ? entries.reduce((sum, entry) => sum + entry.estimatedTokens, 0) : null;
    rows.push({ category, label, tokens: value, components: entries, unquantifiedComponentIds });
    if (unquantifiedComponentIds.length) limitations.push(label + ': some component metadata could not be measured.');
  };
  const scalar = (category: string, label: string, value: number | null) =>
    rows.push({ category, label, tokens: value, components: [], unquantifiedComponentIds: [] });
  const limitations = [
    'Uncalibrated estimates of local configuration, not the native context total.',
    'Project instructions, user prompts, hidden framing and hook output are excluded.',
    'Native tool schemas are unavailable. Conditional rules and disabled plugins are excluded.',
  ];
  const instructions = global.filter(c => c.category === 'instruction_file' &&
    (c.details as InstructionFileDetails).applicability !== 'conditional_paths');
  if (data.provider === 'codex') {
    scalar('system_prompt', 'Model template', tokens(data.codexTemplatePoints));
    const selected = instructions.find(c => c.scope === 'user' && c.name === 'AGENTS.override.md' && data.internalMeta.get(c.id)?.textCodePoints) ??
      instructions.find(c => c.scope === 'user' && c.name === 'AGENTS.md');
    add('instructions', 'Global instructions', selected ? [selected] : [], id => data.internalMeta.get(id)?.textCodePoints);
  } else {
    scalar('system_prompt', 'System prompt', null);
    add('instructions', 'Memory files / global rules', instructions, id => data.internalMeta.get(id)?.textCodePoints);
  }
  add('skills', 'Skill metadata', global.filter(c => c.category === 'skill' && !(c.details as SkillDetails).disableModelInvocation),
    id => data.internalMeta.get(id)?.skillMetadataCodePoints);
  if (data.provider === 'claude' || data.provider === 'antigravity') {
    add('agents', 'Custom agent metadata', global.filter(c => c.category === 'agent'), id => data.internalMeta.get(id)?.agentMetadataCodePoints);
    limitations.push(data.provider === 'claude'
      ? 'MCP schemas, built-in skills and agent bodies loaded on invocation are not included.'
      : 'MCP schemas and agent bodies loaded on invocation are not included.');
  }
  scalar('system_tools', 'Native tool schemas', null);
  // Cached app schemas have unknown exposure: they stay in the app catalog, never in the subtotal.
  if (data.provider === 'codex') {
    scalar('apps', 'Enabled app schemas', appSchemas ? null : appSchemas);
    if (appSchemas) limitations.push('Cached app schemas (~' + appSchemas + ' tokens) have unknown exposure and are excluded.');
  }
  else scalar('mcp_tools', 'MCP tool schemas', null);
  const known = rows.map(row => row.tokens).filter((value): value is number => value !== null);
  return {
    provider: data.provider, scope: 'global_configuration', source: 'local_files', model: data.configuredModel,
    method: 'unicode_codepoints_div_4', coverage: known.length ? 'partial' : 'unavailable',
    subtotalTokens: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
    rows, limitations, ...(review.componentIds.length ? { review } : {}),
  };
}

// Every provider shows the same macro rows in the same order; only the detail below them differs.
const MACRO_ROWS: Array<[string, string]> = [
  ['system_prompt', 'System prompt'], ['system_tools', 'System tools'], ['mcp_tools', 'MCP / app tools'],
  ['agents', 'Agents'], ['skills', 'Skills'], ['instructions', 'Instructions / rules / memory'], ['other', 'Other harness text'],
];
const MACRO_ALIAS: Record<string, string> = { apps: 'mcp_tools', messages: 'other' };

export function macroRows(rows: ConfiguredStartup['rows']): ConfiguredStartup['rows'] {
  return MACRO_ROWS.map(([category, label]) => {
    const found = rows.filter(row => (MACRO_ALIAS[row.category] ?? row.category) === category);
    const known = found.flatMap(row => row.tokens === null ? [] : [row.tokens]);
    const nativeEntries = found.flatMap(row => row.nativeEntries ?? []);
    return {
      category, label,
      tokens: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
      components: found.flatMap(row => row.components),
      unquantifiedComponentIds: found.flatMap(row => row.unquantifiedComponentIds),
      ...(nativeEntries.length ? { nativeEntries } : {}),
    };
  });
}

/** One cost per component: the current configuration wins; the inventory heuristic only fills its gaps. */
export function componentCosts(
  inventory: Array<[string, number | null | undefined]>, current: ConfiguredStartup | undefined,
): Map<string, number | null | undefined> {
  const costs = new Map(inventory);
  // A native catalog is exhaustive: a skill it does not list is not in the initial context.
  if (current && current.source !== 'local_files') {
    for (const id of costs.keys()) if (id.includes(':skill:')) costs.set(id, undefined);
  }
  for (const row of current?.rows ?? []) {
    for (const entry of row.components) costs.set(entry.componentId, entry.estimatedTokens);
  }
  return costs;
}
