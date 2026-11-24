import type { CollectedProviderData } from './collect.js';
import type {
  AuditComponent,
  AuditScope,
  DeclaredConfigurationFootprint,
  FootprintSummary,
  HookDetails,
  McpServerDetails,
  OverlapFinding,
  SkillDetails,
  StaticFilesystemFootprint,
} from './types.js';

const SCOPE_PRECEDENCE: Record<AuditScope, number> = {
  managed: 4,
  workspace_local: 3,
  workspace: 2,
  user: 1,
  plugin: 0,
};

function computeStaticFilesystemFootprint(data: CollectedProviderData): StaticFilesystemFootprint {
  const seenCanonical = new Set<string>();
  const seenSkillCompanionDir = new Set<string>();
  let uniqueFilesCount = 0;
  let symlinkEntriesCount = 0;
  let externalSymlinkCount = 0;
  let uniqueFileBytes = 0;
  let uniqueUtf8Bytes = 0;
  let skillMainDefinitionBytes = 0;
  let skillCompanionFilesBytes = 0;

  const byCategory: StaticFilesystemFootprint['byCategory'] = {};
  const byScope: StaticFilesystemFootprint['byScope'] = {};

  for (const comp of data.inventory) {
    const meta = data.internalMeta.get(comp.id);
    if (meta?.isSymlink) symlinkEntriesCount += 1;
    if (meta?.externalSymlinkTarget) externalSymlinkCount += 1;

    const fb = comp.footprint.staticFileBytes;
    const ub = comp.footprint.staticUtf8Bytes ?? fb;
    if (fb === undefined) continue;

    // Deduplicate physical disk bytes by canonical path so symlinks never inflate filesystem footprint.
    const dedupKey = comp.canonicalPath ?? comp.sourcePath;
    if (seenCanonical.has(dedupKey)) continue;
    seenCanonical.add(dedupKey);

    uniqueFilesCount += 1;
    uniqueFileBytes += fb;
    uniqueUtf8Bytes += ub ?? 0;

    const catBucket = byCategory[comp.category] ?? { uniqueFiles: 0, fileBytes: 0, utf8Bytes: 0 };
    catBucket.uniqueFiles += 1;
    catBucket.fileBytes += fb;
    catBucket.utf8Bytes += ub ?? 0;
    byCategory[comp.category] = catBucket;

    const scopeBucket = byScope[comp.scope] ?? { uniqueFiles: 0, fileBytes: 0, utf8Bytes: 0 };
    scopeBucket.uniqueFiles += 1;
    scopeBucket.fileBytes += fb;
    scopeBucket.utf8Bytes += ub ?? 0;
    byScope[comp.scope] = scopeBucket;

    if (comp.category === 'skill') {
      skillMainDefinitionBytes += fb;
      if (meta?.companionFilesBytes && !seenSkillCompanionDir.has(dedupKey)) {
        seenSkillCompanionDir.add(dedupKey);
        skillCompanionFilesBytes += meta.companionFilesBytes;
      }
    }
  }

  return {
    unit: 'bytes',
    provenance: externalSymlinkCount > 0 ? 'partial' : 'observed',
    uniqueFilesCount,
    symlinkEntriesCount,
    externalSymlinkCount,
    uniqueFileBytes,
    uniqueUtf8Bytes,
    skillMainDefinitionBytes,
    skillCompanionFilesBytes,
    byCategory,
    byScope,
  };
}

function computeDeclaredConfigurationFootprint(data: CollectedProviderData): DeclaredConfigurationFootprint {
  let standaloneComponents = 0;
  let pluginProvidedComponents = 0;
  const byCategory: Record<string, number> = {};
  const byScope: Record<string, number> = {};
  const byEnabledState = { enabled: 0, disabled: 0, unknown: 0 };
  const instructionFilesUtf8BytesByScope: Record<string, number> = {};
  let skillDefinitionsUtf8Bytes = 0;
  let agentDefinitionsUtf8Bytes = 0;

  for (const comp of data.inventory) {
    if (comp.originPluginId) pluginProvidedComponents += 1;
    else standaloneComponents += 1;

    byCategory[comp.category] = (byCategory[comp.category] ?? 0) + 1;
    byScope[comp.scope] = (byScope[comp.scope] ?? 0) + 1;
    byEnabledState[comp.lifecycle.enabled] += 1;

    const utf8 = comp.footprint.staticUtf8Bytes ?? 0;
    if (comp.category === 'instruction_file') {
      instructionFilesUtf8BytesByScope[comp.scope] = (instructionFilesUtf8BytesByScope[comp.scope] ?? 0) + utf8;
    } else if (comp.category === 'skill') {
      skillDefinitionsUtf8Bytes += utf8;
    } else if (comp.category === 'agent') {
      agentDefinitionsUtf8Bytes += utf8;
    }
  }

  return {
    unit: 'count_and_utf8_bytes',
    provenance: data.diagnostics.some((d) => d.code === 'external_symlink_boundary' || d.code === 'toml_parse_error' || d.code === 'json_parse_error')
      ? 'partial'
      : 'observed',
    totalComponents: data.inventory.length,
    standaloneComponents,
    pluginProvidedComponents,
    byCategory,
    byScope,
    byEnabledState,
    instructionFilesUtf8BytesByScope,
    skillDefinitionsUtf8Bytes,
    agentDefinitionsUtf8Bytes,
  };
}

export function computeFootprintSummary(data: CollectedProviderData): FootprintSummary {
  return {
    staticFilesystem: computeStaticFilesystemFootprint(data),
    declaredConfiguration: computeDeclaredConfigurationFootprint(data),
    observedRuntime: data.runtimeFootprint,
  };
}

/**
 * Deterministic overlap and duplication checks (5 strictly separated classes).
 * Uses internal content hashes (never exported) and sanitized structural projections (never classifying
 * configs with excluded sensitive fields as verified_structural_equivalence).
 */
export function computeOverlaps(data: CollectedProviderData): OverlapFinding[] {
  const findings: OverlapFinding[] = [];
  let seq = 0;
  const nextId = (kind: OverlapFinding['kind']) => `${data.provider}:overlap:${kind}:${++seq}`;

  const exactDuplicatePairs = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  // 1. `exact_content_duplicate`: identical internal content SHA-256 across DISTINCT canonical files.
  const byContentHash = new Map<string, AuditComponent[]>();
  for (const comp of data.inventory) {
    const hash = data.internalMeta.get(comp.id)?.internalContentSha256;
    if (!hash) continue;
    const list = byContentHash.get(hash) ?? [];
    list.push(comp);
    byContentHash.set(hash, list);
  }
  for (const comps of byContentHash.values()) {
    // Group by canonicalPath so symlinks to the exact same physical file are NOT misclassified as duplicates.
    const byCanonical = new Map<string, AuditComponent>();
    for (const c of comps) {
      const ck = c.canonicalPath ?? c.sourcePath;
      if (!byCanonical.has(ck)) byCanonical.set(ck, c);
    }
    const distinctFiles = [...byCanonical.values()];
    if (distinctFiles.length >= 2) {
      for (let i = 0; i < distinctFiles.length; i++) {
        for (let j = i + 1; j < distinctFiles.length; j++) {
          exactDuplicatePairs.add(pairKey(distinctFiles[i]!.id, distinctFiles[j]!.id));
        }
      }
      findings.push({
        id: nextId('exact_content_duplicate'),
        kind: 'exact_content_duplicate',
        criterion: 'internal_sha256_file_content_across_distinct_canonical_paths',
        projectionScope: 'full_content',
        category: distinctFiles[0]!.category,
        componentIds: distinctFiles.map((c) => c.id),
        sources: distinctFiles.map((c) => c.sourcePath),
        note: `${distinctFiles.length} physically distinct files contain byte-identical content (internal SHA-256 match).`,
      });
    }
  }

  // 2. MCP server structural projection checks (distinguishing full verifiable equality vs sanitized-only partial overlap).
  const mcpsByProj = new Map<string, AuditComponent<McpServerDetails>[]>();
  for (const comp of data.inventory) {
    if (comp.category !== 'mcp_server') continue;
    const d = comp.details as McpServerDetails;
    if (!d.observableProjectionSha256) continue;
    const list = mcpsByProj.get(d.observableProjectionSha256) ?? [];
    list.push(comp as AuditComponent<McpServerDetails>);
    mcpsByProj.set(d.observableProjectionSha256, list);
  }
  const structuralMatchedPairs = new Set<string>();
  for (const group of mcpsByProj.values()) {
    if (group.length < 2) continue;
    const anyOmitted = group.some((c) => c.details.hasOmittedSensitiveFields);
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        structuralMatchedPairs.add(pairKey(group[i]!.id, group[j]!.id));
      }
    }
    if (!anyOmitted) {
      findings.push({
        id: nextId('verified_structural_equivalence'),
        kind: 'verified_structural_equivalence',
        criterion: 'mcp_verifiable_fields_exact_match_without_omitted_fields',
        projectionScope: 'full_structural_schema',
        category: 'mcp_server',
        componentIds: group.map((c) => c.id),
        sources: group.map((c) => c.sourcePath),
        note: 'MCP server declarations match across all verifiable structural fields with no omitted arguments, env vars, headers, or URL components.',
      });
    } else {
      findings.push({
        id: nextId('partial_overlap'),
        kind: 'partial_overlap',
        criterion: 'mcp_observable_sanitized_projection_match',
        projectionScope: 'observable_sanitized_projection_only',
        category: 'mcp_server',
        componentIds: group.map((c) => c.id),
        sources: group.map((c) => c.sourcePath),
        note: 'Observable sanitized MCP projections match (transport, executable basename, arg count, endpoint origin, env/header key names), but omitted values (args/env/headers/URL path) were excluded and not compared.',
      });
    }
  }

  // 3. Hook structural projection checks (never classifying hooks with omitted command args/prompts as fully equivalent).
  const hooksByProj = new Map<string, AuditComponent<HookDetails>[]>();
  for (const comp of data.inventory) {
    if (comp.category !== 'hook') continue;
    const d = comp.details as HookDetails;
    if (!d.observableProjectionSha256) continue;
    const list = hooksByProj.get(d.observableProjectionSha256) ?? [];
    list.push(comp as AuditComponent<HookDetails>);
    hooksByProj.set(d.observableProjectionSha256, list);
  }
  for (const group of hooksByProj.values()) {
    if (group.length < 2) continue;
    const anyOmitted = group.some((c) => c.details.hasOmittedActionDetails);
    findings.push({
      id: nextId(anyOmitted ? 'partial_overlap' : 'verified_structural_equivalence'),
      kind: anyOmitted ? 'partial_overlap' : 'verified_structural_equivalence',
      criterion: anyOmitted ? 'hook_observable_sanitized_projection_match' : 'hook_verifiable_fields_exact_match',
      projectionScope: anyOmitted ? 'observable_sanitized_projection_only' : 'full_structural_schema',
      category: 'hook',
      componentIds: group.map((c) => c.id),
      sources: group.map((c) => c.sourcePath),
      note: anyOmitted
        ? 'Hook entries share the same sanitized observable projection (event, matcher, action type, executable basename); raw command arguments/prompts were excluded and not compared.'
        : 'Hook entries match across all verifiable configuration fields.',
    });
  }

  // 4. Runtime exposed tool schema equivalence (`schemaSha256` on structural JSON schema across distinct tool names).
  const toolsBySchema = new Map<string, Array<{ toolId: string; name: string; source: string }>>();
  for (const rt of data.runtimeToolSchemas) {
    const list = toolsBySchema.get(rt.schemaSha256) ?? [];
    if (!list.some((x) => x.name === rt.name)) list.push(rt);
    toolsBySchema.set(rt.schemaSha256, list);
  }
  for (const group of toolsBySchema.values()) {
    if (group.length < 2) continue;
    findings.push({
      id: nextId('verified_structural_equivalence'),
      kind: 'verified_structural_equivalence',
      criterion: 'runtime_tool_input_schema_sha256_match',
      projectionScope: 'full_structural_schema',
      category: 'runtime_tool',
      componentIds: group.map((g) => g.toolId),
      sources: [...new Set(group.map((g) => g.source))],
      note: `${group.length} distinct runtime-exposed tools declare an identical structural input schema.`,
    });
  }

  // 5. Same identifier across scopes / origins -> `possible_override`, `identifier_collision`, or `partial_overlap`.
  // Note: multiple symlinks pointing to the EXACT SAME canonical file are NOT automatically classified as overlap!
  const byCategoryAndName = new Map<string, AuditComponent[]>();
  for (const comp of data.inventory) {
    if (comp.category === 'hook' || comp.category === 'provider_routing') continue;
    // Skip runtime-only observed subagents from static name collision checks.
    if (comp.category === 'agent' && (comp.details as { definitionOrigin?: string }).definitionOrigin === 'runtime_observed_only') {
      continue;
    }
    const normName =
      comp.category === 'instruction_file'
        ? comp.name.toLowerCase().replace(/\.override\.md$/i, '.md').replace(/\.local\.md$/i, '.md')
        : comp.name.toLowerCase();
    const key = `${comp.category}:${normName}`;
    const list = byCategoryAndName.get(key) ?? [];
    list.push(comp);
    byCategoryAndName.set(key, list);
  }

  for (const group of byCategoryAndName.values()) {
    if (group.length < 2) continue;

    // Exclude groups where EVERY member resolves to the exact same physical canonicalPath (shared symlink target),
    // or where all members are untraversed external symlinks (cannot verify whether definitions differ).
    const canonicalSet = new Set(group.map((c) => c.canonicalPath).filter((p): p is string => Boolean(p)));
    if (canonicalSet.size === 1 && group.every((c) => Boolean(c.canonicalPath))) {
      continue;
    }
    if (group.every((c) => data.internalMeta.get(c.id)?.externalSymlinkTarget === true)) {
      continue;
    }

    const cat = group[0]!.category;
    const scopes = new Set(group.map((c) => c.scope));
    const hasPluginAndStandalone = group.some((c) => Boolean(c.originPluginId)) && group.some((c) => !c.originPluginId);
    const hasOverrideFilename =
      cat === 'instruction_file' &&
      group.some((c) => /override\.md$|local\.md$/i.test(c.name));

    // Precedence override when distinct precedence levels exist or AGENTS.override.md / CLAUDE.local.md is present.
    const distinctPrecedence = new Set(group.map((c) => SCOPE_PRECEDENCE[c.scope]));
    if ((distinctPrecedence.size > 1 && !hasPluginAndStandalone) || hasOverrideFilename) {
      findings.push({
        id: nextId('possible_override'),
        kind: 'possible_override',
        criterion: hasOverrideFilename ? 'override_file_precedence' : 'same_identifier_across_precedence_scopes',
        projectionScope: 'identifier_only',
        category: cat,
        componentIds: group.map((c) => c.id),
        sources: group.map((c) => c.sourcePath),
        note: `Identifier "${group[0]!.name}" is declared at multiple precedence scopes (${[...scopes].join(', ')}); higher-precedence declaration may override lower-precedence ones.`,
      });
      continue;
    }

    if (hasPluginAndStandalone) {
      findings.push({
        id: nextId('partial_overlap'),
        kind: 'partial_overlap',
        criterion: 'same_identifier_in_plugin_and_standalone_origin',
        projectionScope: 'identifier_only',
        category: cat,
        componentIds: group.map((c) => c.id),
        sources: group.map((c) => c.sourcePath),
        note: `Identifier "${group[0]!.name}" is provided both by a plugin and as a standalone declaration.`,
      });
      continue;
    }

    // If not already reported as an exact content duplicate or structural match, record identifier collision.
    const allAlreadyExact = group.every((a, idx) =>
      group.slice(idx + 1).every((b) => exactDuplicatePairs.has(pairKey(a.id, b.id)) || structuralMatchedPairs.has(pairKey(a.id, b.id)))
    );
    if (!allAlreadyExact) {
      // Check whether skills are simply from distinct roots with differing content.
      const distinctRoots = new Set(
        group.map((c) => (c.category === 'skill' ? (c.details as SkillDetails).declaredRoot : c.scope))
      );
      findings.push({
        id: nextId('identifier_collision'),
        kind: 'identifier_collision',
        criterion: 'normalized_identifier_collision_with_distinct_definitions',
        projectionScope: 'identifier_only',
        category: cat,
        componentIds: group.map((c) => c.id),
        sources: group.map((c) => c.sourcePath),
        note: `Identifier "${group[0]!.name}" appears in ${group.length} distinct declarations (${[...distinctRoots].join(', ')}); name collision does not imply identical functionality.`,
      });
    }
  }

  return findings;
}
