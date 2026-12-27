import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonlSource, readJsonSnapshot, SourceCursorStore } from '../acquisition/jsonl-reader.js';
import { isPathWithinRoot, normalizeFsPath } from '../acquisition/paths.js';
import {
  asNum,
  asObj,
  asStr,
  type JsonObject,
  type ObservationEnvelope,
  type ProviderId,
} from '../acquisition/types.js';
import { createEmptyState, type RuntimeEvidenceRecord } from '../core/model.js';
import { reconcileObservations } from '../core/reconcile.js';
import { selectClaudeSession, selectCodexSession } from '../core/session-monitor.js';
import { resolveClaudePaths } from '../providers/claude/discovery.js';
import {
  parseClaudeCachedUsageUtilization,
  parseClaudeRuntimeSession,
  parseClaudeSubagentMeta,
  parseClaudeTranscriptRecord,
} from '../providers/claude/parser.js';
import { resolveCodexHome } from '../providers/codex/discovery.js';
import { parseCodexRolloutRecord, type CodexParseContext } from '../providers/codex/parser.js';
import { codexAppSettings } from './codex-apps.js';
import { captureAuditContext } from './context.js';
import {
  asSafeObj,
  extractInstructionReferences,
  inspectPathSafe,
  measureCompanionFilesSafe,
  parseJsonSafe,
  parseTomlSafe,
  parseYamlFrontmatter,
  frontmatterDescription,
  readTextFileChecked,
  resolveAuthorizedRoots,
  sanitizeDisplayPath,
  sanitizeEndpoint,
  sanitizeExecutableBasename,
  sanitizeUntrustedScalar,
  sha256Canonical,
} from './readers.js';
import type {
  AgentDetails,
  AuditComponent,
  AuditDiagnostic,
  AuditOptions,
  AuditScope,
  ComponentLifecycleState,
  ExposureState,
  HookDetails,
  InstructionFileDetails,
  InternalComponentMeta,
  McpServerDetails,
  ObservedRuntimeFootprint,
  PluginDetails,
  ProviderRoutingDetails,
  ProviderTrustEvidence,
  RuntimeAuditSection,
  RuntimeExposedToolSummary,
  RuntimeHookSummary,
  RuntimeInvokedToolSummary,
  RuntimeSubagentSummary,
  SkillDetails,
  ToolAttribution,
  AuditSourceRecord,
} from './types.js';

export interface CollectedProviderData {
  codexAppsConfig?: ReturnType<typeof codexAppSettings>;
  configuredModel?: string;
  claudeCountTokensUrl?: string;
  codexTemplatePoints?: number;
  globalPlugins?: Set<string>;
  provider: ProviderId;
  harnessVersion?: string;
  configRoots: string[];
  harnessTrust: ProviderTrustEvidence;
  sources: AuditSourceRecord[];
  inventory: AuditComponent[];
  internalMeta: Map<string, InternalComponentMeta>;
  runtime: RuntimeAuditSection;
  runtimeFootprint: ObservedRuntimeFootprint;
  runtimeToolSchemas: Array<{ toolId: string; name: string; schemaSha256: string; source: string }>;
  missingSources: string[];
  unsupportedFormats: string[];
  limitations: string[];
  diagnostics: AuditDiagnostic[];
}

const KNOWN_ROUTING_ENV_KEYS = new Set([
  'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'CODEX_HOME', 'CODEX_MODEL',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
]);

function sameFsPath(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const na = normalizeFsPath(path.resolve(a));
  const nb = normalizeFsPath(path.resolve(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function toEpochMs(ts?: string | number): number | undefined {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string') {
    const ms = Date.parse(ts);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function defaultManagedDirs(provider: ProviderId): string[] {
  if (provider === 'codex') {
    if (process.platform === 'win32') {
      const pd = process.env.ProgramData || 'C:\\ProgramData';
      return [path.join(pd, 'OpenAI', 'Codex'), path.join(pd, 'Codex')];
    }
    return ['/etc/codex'];
  }
  if (process.platform === 'win32') {
    const pd = process.env.ProgramData || 'C:\\ProgramData';
    return [path.join(pd, 'ClaudeCode')];
  }
  if (process.platform === 'darwin') return ['/Library/Application Support/ClaudeCode'];
  return ['/etc/claude-code'];
}

function makeLifecycle(partial: Partial<ComponentLifecycleState> = {}): ComponentLifecycleState {
  return {
    discovered: true,
    installed: 'not_applicable',
    declared: true,
    enabled: 'unknown',
    applicableToWorkspace: 'unknown',
    exposedToModel: 'unknown',
    invokedInRuntime: 'unknown',
    ...partial,
  };
}

function applicableFromScope(scope: AuditScope, trust: ProviderTrustEvidence): ComponentLifecycleState['applicableToWorkspace'] {
  if (scope === 'managed' || scope === 'user') return 'yes';
  if (scope === 'workspace' || scope === 'workspace_local') {
    if (trust.status === 'trusted') return 'yes';
    if (trust.status === 'untrusted') return 'no';
    return 'unknown';
  }
  return 'unknown';
}

function extractMcpServerDetails(
  serverName: string,
  rawObj: JsonObject
): McpServerDetails {
  const cmd = asStr(rawObj.command);
  const url = asStr(rawObj.url) ?? asStr(rawObj.serverUrl) ?? asStr(rawObj.endpoint);
  const explicitType = asStr(rawObj.type)?.toLowerCase();
  const transport: McpServerDetails['transport'] =
    explicitType === 'stdio' || cmd
      ? 'stdio'
      : explicitType === 'sse'
        ? 'sse'
        : explicitType === 'http' || explicitType === 'streamable_http' || url
          ? 'http'
          : 'unknown';

  const commandBasename = cmd ? sanitizeExecutableBasename(cmd) : undefined;
  const argCount = Array.isArray(rawObj.args) ? rawObj.args.length : undefined;
  const ep = url ? sanitizeEndpoint(url) : undefined;

  const envObj = asSafeObj(rawObj.env);
  const envKeys = new Set<string>();
  if (envObj) for (const k of Object.keys(envObj)) envKeys.add(sanitizeUntrustedScalar(k, 80));
  if (Array.isArray(rawObj.env_vars)) {
    for (const v of rawObj.env_vars) if (typeof v === 'string') envKeys.add(sanitizeUntrustedScalar(v, 80));
  }

  const hdrKeys = new Set<string>();
  for (const field of ['headers', 'http_headers', 'env_http_headers']) {
    const ho = asSafeObj(rawObj[field]);
    if (ho) for (const k of Object.keys(ho)) hdrKeys.add(sanitizeUntrustedScalar(k, 80));
  }

  const toolsObj = asSafeObj(rawObj.tools);
  const declaredToolNames = toolsObj ? Object.keys(toolsObj).map((k) => sanitizeUntrustedScalar(k, 80)).sort() : undefined;

  const hasOmittedSensitiveFields = Boolean(
    (argCount !== undefined && argCount > 0) ||
      envKeys.size > 0 ||
      hdrKeys.size > 0 ||
      ep?.hasStrippedParts
  );

  // Structural projection uses ONLY sanitized observable fields (never secrets, env values, headers, or CLI args).
  const projection = {
    transport,
    commandBasename: commandBasename ?? null,
    argCount: argCount ?? 0,
    endpointOrigin: ep?.origin ?? null,
    envVarNames: [...envKeys].sort(),
    headerNames: [...hdrKeys].sort(),
  };

  return {
    serverName: sanitizeUntrustedScalar(serverName, 100),
    transport,
    ...(commandBasename ? { commandBasename } : {}),
    ...(argCount !== undefined ? { argCount } : {}),
    ...(ep?.origin ? { endpointOrigin: ep.origin } : {}),
    ...(ep?.hasStrippedParts ? { hasStrippedEndpointParts: true } : {}),
    envVarNames: [...envKeys].sort(),
    headerNames: [...hdrKeys].sort(),
    ...(typeof rawObj.required === 'boolean' ? { required: rawObj.required } : {}),
    ...(asNum(rawObj.startup_timeout_sec) !== undefined ? { startupTimeoutSec: asNum(rawObj.startup_timeout_sec) } : {}),
    ...(asNum(rawObj.tool_timeout_sec) !== undefined ? { toolTimeoutSec: asNum(rawObj.tool_timeout_sec) } : {}),
    ...(declaredToolNames && declaredToolNames.length > 0 ? { declaredToolNames } : {}),
    observedToolNames: [],
    loadingMode: 'unknown',
    runtimeAvailable: 'unknown',
    hasOmittedSensitiveFields,
    observableProjectionSha256: sha256Canonical(projection),
  };
}

function parseHooksTable(
  provider: ProviderId,
  rawHooksObj: JsonObject,
  origin: HookDetails['origin'],
  scope: AuditScope,
  sourceDisplay: string,
  sourceCanonical: string | undefined,
  trust: ProviderTrustEvidence,
  originPluginId?: string,
  codexTrustedKeys?: Set<string>,
  rawFilePath?: string
): AuditComponent<HookDetails>[] {
  const out: AuditComponent<HookDetails>[] = [];
  const root = asSafeObj(rawHooksObj.hooks) ?? rawHooksObj;

  for (const [eventName, rawEntries] of Object.entries(root)) {
    if (!Array.isArray(rawEntries)) continue;
    let groupIdx = 0;
    for (const group of rawEntries) {
      const gObj = asSafeObj(group);
      if (!gObj) {
        groupIdx += 1;
        continue;
      }
      const matcher = asStr(gObj.matcher) ? sanitizeUntrustedScalar(asStr(gObj.matcher)!, 120) : undefined;
      const hookActions = Array.isArray(gObj.hooks) ? gObj.hooks : [gObj];
      let actionIdx = 0;
      for (const actRaw of hookActions) {
        const act = asSafeObj(actRaw);
        if (!act) {
          actionIdx += 1;
          continue;
        }
        const rawType = asStr(act.type)?.toLowerCase();
        const cmd = asStr(act.command);
        const actionType: HookDetails['actionType'] =
          rawType === 'command' || cmd
            ? 'command'
            : rawType === 'prompt'
              ? 'prompt'
              : rawType === 'agent'
                ? 'agent'
                : rawType === 'http'
                  ? 'http'
                  : 'unknown';
        const execBase = cmd ? sanitizeExecutableBasename(cmd) : undefined;
        const hasOmittedActionDetails = Boolean(
          cmd || act.prompt !== undefined || act.url !== undefined || act.headers !== undefined
        );
        const projection = {
          event: eventName,
          matcher: matcher ?? null,
          actionType,
          actionExecutableBasename: execBase ?? null,
        };

        let codexTrusted: boolean | undefined;
        if (provider === 'codex' && codexTrustedKeys && rawFilePath) {
          const eventSnake = eventName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
          const probeLower = `${normalizeFsPath(rawFilePath).toLowerCase()}:${eventSnake}:${groupIdx}:${actionIdx}`;
          codexTrusted = codexTrustedKeys.has(probeLower);
        }

        const safeEvent = sanitizeUntrustedScalar(eventName, 80);
        const idScope = originPluginId ? `plugin:${originPluginId}` : scope;
        const id = `${provider}:hook:${idScope}:${safeEvent}:${groupIdx}:${actionIdx}`;
        const details: HookDetails = {
          event: safeEvent,
          origin,
          ...(matcher ? { matcher } : {}),
          actionType,
          ...(execBase ? { actionExecutableBasename: execBase } : {}),
          hasOmittedActionDetails,
          observableProjectionSha256: sha256Canonical(projection),
          ...(codexTrusted !== undefined ? { codexTrusted } : {}),
        };
        out.push({
          id,
          provider,
          category: 'hook',
          name: `${safeEvent}${matcher ? ` (${matcher})` : ''}`,
          scope: originPluginId ? 'plugin' : scope,
          ...(originPluginId ? { originPluginId } : {}),
          sourcePath: sourceDisplay,
          ...(sourceCanonical ? { canonicalPath: sourceCanonical } : {}),
          lifecycle: makeLifecycle({
            enabled: originPluginId ? 'unknown' : 'enabled',
            applicableToWorkspace: originPluginId ? 'unknown' : applicableFromScope(scope, trust),
          }),
          footprint: {},
          provenance: 'observed',
          details,
        });
        actionIdx += 1;
      }
      groupIdx += 1;
    }
  }
  return out;
}

function summarizeLoadingModes(modes: Set<string>): ExposureState {
  if (modes.size === 0) return 'not_observed';
  if (modes.size === 1) {
    const [only] = modes;
    if (only === 'eager' || only === 'deferred' || only === 'placeholder') return only;
    return 'unknown';
  }
  return 'mixed';
}

function matchMcpAttribution(
  toolName: string,
  namespace: string | undefined,
  declaredServers: Set<string>,
  nativeAttr?: { mcpServer?: string; plugin?: string; skill?: string }
): ToolAttribution {
  if (nativeAttr?.mcpServer || nativeAttr?.plugin || nativeAttr?.skill) {
    return {
      kind: 'native_attribution',
      ...(nativeAttr.mcpServer ? { mcpServer: sanitizeUntrustedScalar(nativeAttr.mcpServer, 100) } : {}),
      ...(nativeAttr.plugin ? { plugin: sanitizeUntrustedScalar(nativeAttr.plugin, 100) } : {}),
      ...(nativeAttr.skill ? { skill: sanitizeUntrustedScalar(nativeAttr.skill, 100) } : {}),
    };
  }
  const probe = namespace ? `${namespace}__${toolName}` : toolName;
  if (!probe.startsWith('mcp__')) return { kind: 'unattributed' };
  const matches: string[] = [];
  for (const srv of declaredServers) {
    if (probe === `mcp__${srv}` || probe.startsWith(`mcp__${srv}__`)) {
      matches.push(srv);
    }
  }
  // Require a unique unambiguous match against declared MCP servers.
  if (matches.length === 1) {
    return { kind: 'mcp_prefix_match', mcpServer: sanitizeUntrustedScalar(matches[0]!, 100) };
  }
  return { kind: 'unattributed' };
}


// Retain only scalar sizes; recorded tool definitions are session scenarios, not startup proof.
function recordToolEstimate(
  tools: Array<{ name: string; namespace?: string; codePoints?: number }>,
  inventory: AuditComponent[], meta: Map<string, InternalComponentMeta>
): void {
  const servers = inventory.filter(c => c.category === 'mcp_server');
  const names = new Set(servers.map(c => (c.details as McpServerDetails).serverName));
  const builtins = new Set(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Task', 'Agent', 'Skill', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookEdit', 'ToolSearch', 'apply_patch', 'exec_command', 'write_stdin', 'update_plan', 'view_image']);
  let system: number | undefined;
  let mcp: number | undefined;
  const serverSizes = new Map<string, number>();
  const unique = new Map(tools.map(t => [`${t.namespace ?? ''}::${t.name}`, t]));
  for (const t of unique.values()) {
    if (t.codePoints === undefined) continue;
    const probe = t.namespace ? `${t.namespace}__${t.name}` : t.name;
    const attr = matchMcpAttribution(t.name, t.namespace, names);
    if (probe.startsWith('mcp__') || attr.mcpServer) {
      mcp = (mcp ?? 0) + t.codePoints;
      if (attr.mcpServer) serverSizes.set(attr.mcpServer, (serverSizes.get(attr.mcpServer) ?? 0) + t.codePoints);
    } else if (!t.namespace && builtins.has(t.name)) {
      system = (system ?? 0) + t.codePoints;
    }
  }
  const old = meta.get('__runtime_estimate__') ?? { componentId: '__runtime_estimate__' };
  meta.set('__runtime_estimate__', { ...old, runtimeSystemToolsCodePoints: system, runtimeMcpCodePoints: mcp });
  for (const [server, count] of serverSizes) {
    const matching = servers.filter(c => (c.details as McpServerDetails).serverName === server);
    if (matching.length !== 1) continue;
    const id = matching[0]!.id;
    meta.set(id, { ...meta.get(id), componentId: id, runtimeMcpCodePoints: count });
  }
}

async function scanSkillsDirectory(
  provider: ProviderId,
  skillsDir: string,
  scope: AuditScope,
  declaredRootLabel: string,
  authorizedRoots: readonly string[],
  displayOpts: { homeDir?: string; workspace?: string },
  trust: ProviderTrustEvidence,
  sources: AuditSourceRecord[],
  inventory: AuditComponent[],
  internalMeta: Map<string, InternalComponentMeta>,
  diagnostics: AuditDiagnostic[],
  originPluginId?: string,
  pluginEnabled?: ComponentLifecycleState['enabled']
): Promise<string[]> {
  const addedIds: string[] = [];
  const rootMeta = await inspectPathSafe(skillsDir, authorizedRoots);
  if (!rootMeta.exists || !rootMeta.isDirectory || rootMeta.blockedSensitive || !rootMeta.withinAuthorizedRoot) {
    return addedIds;
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(skillsDir, { withFileTypes: true });
  } catch (err) {
    diagnostics.push({
      severity: 'warn',
      code: 'source_unreadable',
      provider,
      sourcePath: sanitizeDisplayPath(skillsDir, displayOpts),
      message: `Unable to read skills directory (${(err as NodeJS.ErrnoException).code ?? 'READ_ERROR'})`,
    });
    return addedIds;
  }

  // Handle nested `.system/*` skills directory in Codex alongside top-level skill entries.
  const candidates: Array<{ name: string; fullPath: string }> = [];
  for (const e of entries) {
    const full = path.join(skillsDir, e.name);
    if (e.name === '.system' && e.isDirectory()) {
      try {
        for (const sub of await fs.promises.readdir(full, { withFileTypes: true })) {
          candidates.push({ name: `.system/${sub.name}`, fullPath: path.join(full, sub.name) });
        }
      } catch {
        // Ignore unreadable .system dir.
      }
      continue;
    }
    candidates.push({ name: e.name, fullPath: full });
  }

  for (const cand of candidates.sort((a, b) => a.name.localeCompare(b.name))) {
    const entryMeta = await inspectPathSafe(cand.fullPath, authorizedRoots);
    const displayEntry = sanitizeDisplayPath(cand.fullPath, displayOpts);

    if (entryMeta.blockedSensitive) {
      sources.push({ path: displayEntry, scope: originPluginId ? 'plugin' : scope, kind: 'skill_dir', format: 'directory', status: 'blocked_sensitive' });
      diagnostics.push({ severity: 'warn', code: 'sensitive_path_blocked', provider, sourcePath: displayEntry, message: 'Blocked sensitive skill path' });
      continue;
    }
    if (!entryMeta.exists) continue;
    if (entryMeta.errorCode) {
      diagnostics.push({ severity: 'info', code: 'source_unreadable', provider, sourcePath: displayEntry, message: `Unreadable skill entry (${entryMeta.errorCode})` });
      continue;
    }

    const safeName = sanitizeUntrustedScalar(cand.name, 100);
    const idScope = originPluginId ? `plugin:${originPluginId}` : `${scope}:${declaredRootLabel}`;
    const compId = `${provider}:skill:${idScope}:${safeName}`;

    if (!entryMeta.withinAuthorizedRoot) {
      // Do NOT traverse external symlink targets; preserve permitted metadata only and flag boundary.
      sources.push({
        path: displayEntry,
        scope: originPluginId ? 'plugin' : scope,
        kind: 'skill_external_symlink',
        format: 'directory',
        status: 'external_boundary',
      });
      diagnostics.push({
        severity: 'info',
        code: 'external_symlink_boundary',
        provider,
        sourcePath: displayEntry,
        message: `Skill symlink points outside authorized roots; content not traversed`,
      });
      const details: SkillDetails = {
        skillId: safeName,
        definitionPath: `${displayEntry}/SKILL.md`,
        declaredRoot: declaredRootLabel,
        isSymlink: entryMeta.isSymlink,
        externalSymlinkTarget: true,
        frontmatterPresent: false,
        frontmatterSupported: false,
      };
      inventory.push({
        id: compId,
        provider,
        category: 'skill',
        name: safeName,
        scope: originPluginId ? 'plugin' : scope,
        ...(originPluginId ? { originPluginId } : {}),
        sourcePath: displayEntry,
        lifecycle: makeLifecycle({
          installed: 'yes',
          enabled: originPluginId ? (pluginEnabled ?? 'unknown') : 'enabled',
          applicableToWorkspace: originPluginId ? 'unknown' : applicableFromScope(scope, trust),
        }),
        footprint: {},
        provenance: 'partial',
        uncertainties: ['external_symlink_not_traversed'],
        details,
      });
      internalMeta.set(compId, {
        componentId: compId,
        isSymlink: entryMeta.isSymlink,
        externalSymlinkTarget: true,
        declaredRoot: declaredRootLabel,
      });
      addedIds.push(compId);
      continue;
    }

    if (!entryMeta.isDirectory) continue;
    const skillMdPath = path.join(cand.fullPath, 'SKILL.md');
    const readRes = await readTextFileChecked(skillMdPath, authorizedRoots);
    const displayMd = sanitizeDisplayPath(skillMdPath, displayOpts);
    if (readRes.missing) continue;
    if (readRes.blockedSensitive) {
      sources.push({ path: displayMd, scope: originPluginId ? 'plugin' : scope, kind: 'skill', format: 'markdown', status: 'blocked_sensitive' });
      continue;
    }
    if (!readRes.ok || readRes.text === undefined) {
      sources.push({
        path: displayMd,
        scope: originPluginId ? 'plugin' : scope,
        kind: 'skill',
        format: 'markdown',
        status: readRes.externalBoundary ? 'external_boundary' : 'unreadable',
      });
      continue;
    }

    sources.push({
      path: displayMd,
      ...(readRes.canonicalPath ? { canonicalPath: sanitizeDisplayPath(readRes.canonicalPath, displayOpts) } : {}),
      scope: originPluginId ? 'plugin' : scope,
      kind: 'skill',
      format: 'markdown',
      status: 'read',
      fileBytes: readRes.fileBytes,
      mtimeIso: readRes.mtimeMs ? new Date(readRes.mtimeMs).toISOString() : undefined,
    });

    const fm = parseYamlFrontmatter(readRes.text);
    if (fm.present && !fm.supported) {
      diagnostics.push({
        severity: 'warn',
        code: 'yaml_frontmatter_unsupported',
        provider,
        sourcePath: displayMd,
        message: `Unsupported YAML frontmatter constructs: ${fm.unsupportedReasons.join(', ')}`,
      });
    }

    const companions = await measureCompanionFilesSafe(cand.fullPath, authorizedRoots);
    const description = frontmatterDescription(readRes.text, fm);
    const fmName = typeof fm.fields.name === 'string' ? sanitizeUntrustedScalar(fm.fields.name, 100) : safeName;
    const disableModelInvocation =
      typeof fm.fields['disable-model-invocation'] === 'boolean'
        ? fm.fields['disable-model-invocation']
        : undefined;
    const allowedTools = fm.fields['allowed-tools'];
    const allowedToolsCount = Array.isArray(allowedTools)
      ? allowedTools.length
      : typeof allowedTools === 'string' && allowedTools.trim()
        ? allowedTools.split(/[,\s]+/).filter(Boolean).length
        : undefined;
    const modelOverride =
      typeof fm.fields.model === 'string' ? sanitizeUntrustedScalar(fm.fields.model, 80) : undefined;

    const uncertainties: string[] = [];
    if (fm.present && !fm.supported) uncertainties.push(`yaml_frontmatter_unsupported:${fm.unsupportedReasons.join(',')}`);
    if (scope === 'workspace' && trust.status === 'unknown') uncertainties.push('workspace_trust_unknown');

    const details: SkillDetails = {
      skillId: safeName,
      definitionPath: displayMd,
      declaredRoot: declaredRootLabel,
      isSymlink: entryMeta.isSymlink,
      externalSymlinkTarget: false,
      frontmatterPresent: fm.present,
      frontmatterSupported: fm.supported,
      ...(disableModelInvocation !== undefined ? { disableModelInvocation } : {}),
      ...(allowedToolsCount !== undefined ? { allowedToolsCount } : {}),
      ...(modelOverride ? { modelOverride } : {}),
      companionFilesCount: companions.count,
      companionFilesBytes: companions.bytes,
    };

    inventory.push({
      id: compId,
      provider,
      category: 'skill',
      name: fmName,
      scope: originPluginId ? 'plugin' : scope,
      ...(originPluginId ? { originPluginId } : {}),
      sourcePath: displayMd,
      ...(readRes.canonicalPath ? { canonicalPath: sanitizeDisplayPath(readRes.canonicalPath, displayOpts) } : {}),
      lifecycle: makeLifecycle({
        installed: 'yes',
        enabled: originPluginId
          ? (pluginEnabled ?? 'unknown')
          : disableModelInvocation === true
            ? 'disabled'
            : 'enabled',
        applicableToWorkspace: originPluginId ? 'unknown' : applicableFromScope(scope, trust),
      }),
      footprint: {
        staticFileBytes: readRes.fileBytes,
        staticUtf8Bytes: readRes.utf8Bytes,
      },
      provenance: fm.supported ? 'observed' : 'partial',
      ...(uncertainties.length > 0 ? { uncertainties } : {}),
      details,
    });
    internalMeta.set(compId, {
      componentId: compId,
      textCodePoints: [...readRes.text].length,
      ...(description !== undefined ? { skillMetadataCodePoints: [...(typeof fm.fields.name === 'string' ? fm.fields.name : safeName), ...description].length } : {}),
      internalContentSha256: readRes.internalContentSha256,
      isSymlink: entryMeta.isSymlink,
      externalSymlinkTarget: false,
      companionFilesBytes: companions.bytes,
      declaredRoot: declaredRootLabel,
    });
    addedIds.push(compId);
  }
  return addedIds;
}

async function addInstructionFile(
  provider: ProviderId,
  filePath: string,
  scope: AuditScope,
  applicability: InstructionFileDetails['applicability'],
  authorizedRoots: readonly string[],
  displayOpts: { homeDir?: string; workspace?: string },
  trust: ProviderTrustEvidence,
  sources: AuditSourceRecord[],
  inventory: AuditComponent[],
  internalMeta: Map<string, InternalComponentMeta>,
  diagnostics: AuditDiagnostic[],
  parseRuleFrontmatter = false
): Promise<void> {
  const res = await readTextFileChecked(filePath, authorizedRoots);
  const display = sanitizeDisplayPath(filePath, displayOpts);
  if (res.missing) return;
  if (res.blockedSensitive) {
    sources.push({ path: display, scope, kind: 'instruction_file', format: 'markdown', status: 'blocked_sensitive' });
    diagnostics.push({ severity: 'warn', code: 'sensitive_path_blocked', provider, sourcePath: display, message: 'Blocked sensitive instruction path' });
    return;
  }
  if (!res.ok || res.text === undefined) {
    sources.push({
      path: display,
      scope,
      kind: 'instruction_file',
      format: 'markdown',
      status: res.externalBoundary ? 'external_boundary' : 'unreadable',
    });
    diagnostics.push({
      severity: 'warn',
      code: res.externalBoundary ? 'external_symlink_boundary' : 'source_unreadable',
      provider,
      sourcePath: display,
      message: res.externalBoundary ? 'Instruction symlink points outside authorized roots' : `Unable to read instruction file (${res.errorCode ?? 'unknown'})`,
    });
    return;
  }

  sources.push({
    path: display,
    ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
    scope,
    kind: 'instruction_file',
    format: 'markdown',
    status: 'read',
    fileBytes: res.fileBytes,
    mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined,
  });

  let pathPatterns: string[] | undefined;
  let effectiveApp = applicability;
  const uncertainties: string[] = [];
  if (parseRuleFrontmatter) {
    const fm = parseYamlFrontmatter(res.text);
    if (fm.present && !fm.supported) {
      diagnostics.push({
        severity: 'warn',
        code: 'yaml_frontmatter_unsupported',
        provider,
        sourcePath: display,
        message: `Unsupported YAML frontmatter in rule file: ${fm.unsupportedReasons.join(', ')}`,
      });
      uncertainties.push(`yaml_frontmatter_unsupported:${fm.unsupportedReasons.join(',')}`);
    }
    const rawPatterns = fm.fields.paths ?? fm.fields.globs;
    if (Array.isArray(rawPatterns) && rawPatterns.length > 0) {
      pathPatterns = rawPatterns.map((p) => sanitizeUntrustedScalar(p, 120));
      effectiveApp = 'conditional_paths';
    } else if (typeof rawPatterns === 'string' && rawPatterns.trim()) {
      pathPatterns = [sanitizeUntrustedScalar(rawPatterns, 120)];
      effectiveApp = 'conditional_paths';
    }
  }

  const refs = extractInstructionReferences(res.text, path.dirname(filePath), authorizedRoots);
  const fileName = sanitizeUntrustedScalar(path.basename(filePath), 100);
  const compId = `${provider}:instruction_file:${scope}:${display}`;

  const details: InstructionFileDetails = {
    fileName,
    applicability: effectiveApp,
    ...(pathPatterns ? { pathPatterns } : {}),
    references: refs,
    runtimeInclusion: 'not_directly_attributable',
  };

  inventory.push({
    id: compId,
    provider,
    category: 'instruction_file',
    name: fileName,
    scope,
    sourcePath: display,
    ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
    lifecycle: makeLifecycle({
      enabled: 'enabled',
      applicableToWorkspace:
        effectiveApp === 'conditional_paths' ? 'conditional' : applicableFromScope(scope, trust),
    }),
    footprint: {
      staticFileBytes: res.fileBytes,
      staticUtf8Bytes: res.utf8Bytes,
    },
    provenance: uncertainties.length > 0 ? 'partial' : 'observed',
    ...(uncertainties.length > 0 ? { uncertainties } : {}),
    details,
  });
  internalMeta.set(compId, {
    componentId: compId,
    textCodePoints: [...res.text].length,
    internalContentSha256: res.internalContentSha256,
  });
}

async function scanMarkdownAgentsDir(
  provider: ProviderId,
  agentsDir: string,
  scope: AuditScope,
  authorizedRoots: readonly string[],
  displayOpts: { homeDir?: string; workspace?: string },
  trust: ProviderTrustEvidence,
  sources: AuditSourceRecord[],
  inventory: AuditComponent[],
  internalMeta: Map<string, InternalComponentMeta>,
  diagnostics: AuditDiagnostic[],
  originPluginId?: string,
  pluginEnabled?: ComponentLifecycleState['enabled']
): Promise<string[]> {
  const addedIds: string[] = [];
  const meta = await inspectPathSafe(agentsDir, authorizedRoots);
  if (!meta.exists || !meta.isDirectory || meta.blockedSensitive || !meta.withinAuthorizedRoot) return addedIds;

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(agentsDir, { withFileTypes: true });
  } catch {
    return addedIds;
  }

  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.name.endsWith('.md')) continue;
    const full = path.join(agentsDir, e.name);
    const res = await readTextFileChecked(full, authorizedRoots);
    const display = sanitizeDisplayPath(full, displayOpts);
    if (!res.ok || res.text === undefined) {
      if (res.externalBoundary || res.errorCode) {
        sources.push({ path: display, scope: originPluginId ? 'plugin' : scope, kind: 'agent_def', format: 'markdown', status: res.externalBoundary ? 'external_boundary' : 'unreadable' });
      }
      continue;
    }

    sources.push({
      path: display,
      ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
      scope: originPluginId ? 'plugin' : scope,
      kind: 'agent_def',
      format: 'markdown',
      status: 'read',
      fileBytes: res.fileBytes,
      mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined,
    });

    const fm = parseYamlFrontmatter(res.text);
    if (fm.present && !fm.supported) {
      diagnostics.push({
        severity: 'warn',
        code: 'yaml_frontmatter_unsupported',
        provider,
        sourcePath: display,
        message: `Unsupported YAML frontmatter in agent definition: ${fm.unsupportedReasons.join(', ')}`,
      });
    }

    const agentId = sanitizeUntrustedScalar(
      typeof fm.fields.name === 'string' ? fm.fields.name : path.basename(e.name, '.md'),
      100
    );
    const toolsField = fm.fields.tools;
    const declaredToolsCount = Array.isArray(toolsField)
      ? toolsField.length
      : typeof toolsField === 'string' && toolsField.trim()
        ? toolsField.split(/[,\s]+/).filter(Boolean).length
        : undefined;

    const idScope = originPluginId ? `plugin:${originPluginId}` : scope;
    const compId = `${provider}:agent:${idScope}:${agentId}`;
    const details: AgentDetails = {
      agentId,
      definitionOrigin: 'static_definition',
      ...(typeof fm.fields.model === 'string' ? { model: sanitizeUntrustedScalar(fm.fields.model, 80) } : {}),
      ...(typeof fm.fields.effort === 'string' ? { reasoningEffort: sanitizeUntrustedScalar(fm.fields.effort, 40) } : {}),
      ...(typeof fm.fields.maxTurns === 'number' ? { maxTurns: fm.fields.maxTurns } : {}),
      ...(declaredToolsCount !== undefined ? { declaredToolsCount } : {}),
    };

    inventory.push({
      id: compId,
      provider,
      category: 'agent',
      name: agentId,
      scope: originPluginId ? 'plugin' : scope,
      ...(originPluginId ? { originPluginId } : {}),
      sourcePath: display,
      ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
      lifecycle: makeLifecycle({
        installed: 'yes',
        enabled: originPluginId ? (pluginEnabled ?? 'unknown') : 'enabled',
        applicableToWorkspace: originPluginId ? 'unknown' : applicableFromScope(scope, trust),
      }),
      footprint: {
        staticFileBytes: res.fileBytes,
        staticUtf8Bytes: res.utf8Bytes,
      },
      provenance: fm.supported ? 'observed' : 'partial',
      ...(fm.present && !fm.supported ? { uncertainties: [`yaml_frontmatter_unsupported:${fm.unsupportedReasons.join(',')}`] } : {}),
      details,
    });
    internalMeta.set(compId, {
      componentId: compId,
      ...(fm.supported && typeof fm.fields.description === 'string'
        ? { agentMetadataCodePoints: [...agentId, ...fm.fields.description].length } : {}),
      internalContentSha256: res.internalContentSha256,
    });
    addedIds.push(compId);
  }
  return addedIds;
}

/** Collects static configuration + on-demand runtime evidence for Codex. */
export async function collectCodexAudit(options: AuditOptions): Promise<CollectedProviderData> {
  const homeDir = options.homeDir ?? os.homedir();
  const codexHome = resolveCodexHome({ codexHome: options.codexHome, env: options.env, homeDir });
  const workspace = options.workspace ? normalizeFsPath(path.resolve(options.workspace)) : undefined;
  const managedDirs = (options.managedCodexDirs ?? defaultManagedDirs('codex')).map((d) => normalizeFsPath(d));
  const userAgentsSkillsDir = normalizeFsPath(path.join(homeDir, '.agents', 'skills'));
  const authorizedRoots = await resolveAuthorizedRoots([
    codexHome,
    userAgentsSkillsDir,
    ...managedDirs,
    ...(workspace ? [workspace] : []),
  ]);
  const displayOpts = { homeDir, workspace };

  const sources: AuditSourceRecord[] = [];
  const inventory: AuditComponent[] = [];
  const internalMeta = new Map<string, InternalComponentMeta>();
  const diagnostics: AuditDiagnostic[] = [];
  const missingSources: string[] = [];
  const unsupportedFormats: string[] = [];
  const limitations: string[] = [
    'Codex rollouts do not log the full base tool list exposed per API request (only `additional_tools` deltas are recorded).',
    'Codex rollouts do not log hook execution summaries; hook invocation counts are not observable at runtime.',
    'Static resolution cannot capture CLI flags or transient shell environment overrides.',
  ];

  let harnessVersion: string | undefined;
  let harnessTrust: ProviderTrustEvidence = { status: 'unknown' };
  const pluginEnabledMap = new Map<string, boolean>();
  const trustedHookKeys = new Set<string>();
  const routingDetails: ProviderRoutingDetails = {
    modelOverrides: [],
    routingEnvVarNames: [],
  };
  let routingSourceDisplay = sanitizeDisplayPath(path.join(codexHome, 'config.toml'), displayOpts);

  // Check known non-secret routing env var names in provided env (names only, never values).
  const envObj = options.env ?? process.env;
  for (const k of KNOWN_ROUTING_ENV_KEYS) {
    if ((k.startsWith('OPENAI_') || k.startsWith('CODEX_')) && envObj[k] !== undefined && envObj[k] !== '') {
      routingDetails.routingEnvVarNames.push(k);
    }
  }
  routingDetails.routingEnvVarNames.sort();

  // Read version.json / models_cache.json for observable harness version.
  for (const [fileName, field] of [['version.json', 'latest_version'], ['models_cache.json', 'client_version']] as const) {
    const p = path.join(codexHome, fileName);
    const r = await readTextFileChecked(p, authorizedRoots);
    if (r.ok && r.text) {
      const parsed = parseJsonSafe(r.text);
      if (parsed.ok) {
        const v = asStr(asSafeObj(parsed.data)?.[field]);
        if (v && !harnessVersion) harnessVersion = sanitizeUntrustedScalar(v, 60);
      }
    }
  }

  // First pass: inspect user config.toml to resolve workspace trust & plugin/hook states before workspace files.
  const configTomlTargets: Array<{ scope: AuditScope; filePath: string }> = [
    { scope: 'user', filePath: path.join(codexHome, 'config.toml') },
    ...managedDirs.map((d) => ({ scope: 'managed' as const, filePath: path.join(d, 'config.toml') })),
    ...(workspace ? [{ scope: 'workspace' as const, filePath: path.join(workspace, '.codex', 'config.toml') }] : []),
  ];

  let codexAppsConfig: CollectedProviderData['codexAppsConfig'];
  let configuredModel: string | undefined;
  let codexTemplatePoints: number | undefined;
  const globalPlugins = new Set<string>();
  const parsedTomls: Array<{ scope: AuditScope; filePath: string; display: string; canonical?: string; data: JsonObject }> = [];

  for (const target of configTomlTargets) {
    const res = await readTextFileChecked(target.filePath, authorizedRoots);
    const display = sanitizeDisplayPath(target.filePath, displayOpts);
    if (res.missing) {
      if (target.scope === 'user') {
        missingSources.push(display);
        codexAppsConfig = codexAppSettings({});
      }
      continue;
    }
    if (res.blockedSensitive) {
      sources.push({ path: display, scope: target.scope, kind: 'config_toml', format: 'toml', status: 'blocked_sensitive' });
      diagnostics.push({ severity: 'warn', code: 'sensitive_path_blocked', provider: 'codex', sourcePath: display, message: 'Blocked sensitive path' });
      continue;
    }
    if (!res.ok || res.text === undefined) {
      sources.push({ path: display, scope: target.scope, kind: 'config_toml', format: 'toml', status: res.externalBoundary ? 'external_boundary' : 'unreadable' });
      diagnostics.push({ severity: 'warn', code: res.externalBoundary ? 'external_symlink_boundary' : 'source_unreadable', provider: 'codex', sourcePath: display, message: `Unable to read config.toml (${res.errorCode ?? 'unknown'})` });
      continue;
    }

    const parsed = parseTomlSafe(res.text);
    if (!parsed.ok) {
      sources.push({ path: display, scope: target.scope, kind: 'config_toml', format: 'toml', status: 'parse_error', fileBytes: res.fileBytes, mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined });
      diagnostics.push({ severity: 'warn', code: 'toml_parse_error', provider: 'codex', sourcePath: display, message: `Malformed TOML (${parsed.error})` });
      continue;
    }

    sources.push({
      path: display,
      ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
      scope: target.scope,
      kind: 'config_toml',
      format: 'toml',
      status: 'read',
      fileBytes: res.fileBytes,
      mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined,
    });
    parsedTomls.push({ scope: target.scope, filePath: target.filePath, display, canonical: res.canonicalPath, data: parsed.data });

    // Extract workspace trust & hook trust from user config.toml.
    if (target.scope === 'user') {
      codexAppsConfig = codexAppSettings(parsed.data);
      const projects = asSafeObj(parsed.data.projects);
      if (projects && workspace) {
        for (const [projPath, val] of Object.entries(projects)) {
          if (sameFsPath(projPath, workspace)) {
            const tl = asStr(asSafeObj(val)?.trust_level);
            if (tl) {
              const lower = tl.toLowerCase();
              harnessTrust = {
                status: lower === 'trusted' ? 'trusted' : lower === 'untrusted' ? 'untrusted' : 'unknown',
                source: display,
                declaredValue: sanitizeUntrustedScalar(tl, 40),
              };
            }
          }
        }
      }
      const hooksState = asSafeObj(asSafeObj(parsed.data.hooks)?.state);
      if (hooksState) {
        for (const key of Object.keys(hooksState)) {
          trustedHookKeys.add(normalizeFsPath(key).toLowerCase());
        }
      }
    }
  }

  // Apply precedence order for routing & plugin enabled flags: user -> workspace (if not untrusted) -> managed.
  const precedenceOrder: AuditScope[] = ['user', 'workspace', 'managed'];
  for (const scope of precedenceOrder) {
    for (const cfg of parsedTomls.filter((c) => c.scope === scope)) {
      const d = cfg.data;
      const model = asStr(d.model);
      if (model && scope !== 'workspace') configuredModel = sanitizeUntrustedScalar(model, 80);
      const effort = asStr(d.model_reasoning_effort);
      const mp = asStr(d.model_provider);
      if (model || effort) {
        routingDetails.modelOverrides.push({
          scope,
          ...(model ? { model: sanitizeUntrustedScalar(model, 80) } : {}),
          ...(effort ? { effort: sanitizeUntrustedScalar(effort, 40) } : {}),
        });
      }
      if (scope !== 'workspace' || harnessTrust.status !== 'untrusted') {
        if (model) { routingDetails.configuredModel = sanitizeUntrustedScalar(model, 80); routingSourceDisplay = cfg.display; }
        if (effort) routingDetails.reasoningEffort = sanitizeUntrustedScalar(effort, 40);
        if (mp) routingDetails.configuredProvider = sanitizeUntrustedScalar(mp, 80);
        if (asStr(d.sandbox_mode)) routingDetails.sandboxMode = sanitizeUntrustedScalar(asStr(d.sandbox_mode)!, 60);
        if (asStr(d.approval_policy)) routingDetails.approvalPolicy = sanitizeUntrustedScalar(asStr(d.approval_policy)!, 60);
      }

      const baseUrl = asStr(d.openai_base_url) ?? (mp ? asStr(asSafeObj(asSafeObj(d.model_providers)?.[mp])?.base_url) : undefined);
      if (baseUrl) {
        const ep = sanitizeEndpoint(baseUrl);
        routingDetails.customEndpoint = {
          hasCustomBaseUrl: true,
          ...(ep.origin ? { origin: ep.origin } : {}),
          scope,
        };
      }

      // MCP servers declared in config.toml
      const mcpServers = asSafeObj(d.mcp_servers);
      if (mcpServers) {
        for (const [serverName, rawSrv] of Object.entries(mcpServers)) {
          const srvObj = asSafeObj(rawSrv);
          if (!srvObj) continue;
          const details = extractMcpServerDetails(serverName, srvObj);
          const enabledState: ComponentLifecycleState['enabled'] =
            typeof srvObj.enabled === 'boolean' ? (srvObj.enabled ? 'enabled' : 'disabled') : 'enabled';
          const compId = `codex:mcp_server:${scope}:${details.serverName}`;
          const uncertainties: string[] = [];
          if (scope === 'workspace' && harnessTrust.status === 'unknown') uncertainties.push('workspace_trust_unknown');
          if (details.hasOmittedSensitiveFields) uncertainties.push('sensitive_fields_excluded_from_projection');
          inventory.push({
            id: compId,
            provider: 'codex',
            category: 'mcp_server',
            name: details.serverName,
            scope,
            sourcePath: cfg.display,
            ...(cfg.canonical ? { canonicalPath: sanitizeDisplayPath(cfg.canonical, displayOpts) } : {}),
            lifecycle: makeLifecycle({
              enabled: enabledState,
              applicableToWorkspace: applicableFromScope(scope, harnessTrust),
            }),
            footprint: {},
            provenance: 'observed',
            ...(uncertainties.length > 0 ? { uncertainties } : {}),
            details,
          });
        }
      }

      // Plugins enabled/disabled declarations in config.toml
      const pluginsObj = asSafeObj(d.plugins);
      if (pluginsObj) {
        for (const [pluginId, rawP] of Object.entries(pluginsObj)) {
          const pObj = asSafeObj(rawP);
          if (pObj && typeof pObj.enabled === 'boolean') {
            pluginEnabledMap.set(pluginId, pObj.enabled);
            if (scope !== 'workspace') {
              if (pObj.enabled) globalPlugins.add(pluginId);
              else globalPlugins.delete(pluginId);
            }
          }
        }
      }

      // `notify` array acts as a Codex notification hook.
      if (Array.isArray(d.notify) && d.notify.length > 0) {
        const first = typeof d.notify[0] === 'string' ? d.notify[0] : '';
        const execBase = sanitizeExecutableBasename(first);
        const compId = `codex:hook:${scope}:notify`;
        const details: HookDetails = {
          event: 'notify',
          origin: 'codex_notify',
          actionType: 'command',
          ...(execBase ? { actionExecutableBasename: execBase } : {}),
          hasOmittedActionDetails: d.notify.length > 1 || Boolean(first),
          observableProjectionSha256: sha256Canonical({ event: 'notify', actionType: 'command', actionExecutableBasename: execBase ?? null }),
        };
        inventory.push({
          id: compId,
          provider: 'codex',
          category: 'hook',
          name: 'notify',
          scope,
          sourcePath: cfg.display,
          ...(cfg.canonical ? { canonicalPath: sanitizeDisplayPath(cfg.canonical, displayOpts) } : {}),
          lifecycle: makeLifecycle({
            enabled: 'enabled',
            applicableToWorkspace: applicableFromScope(scope, harnessTrust),
          }),
          footprint: {},
          provenance: 'observed',
          details,
        });
      }
    }
  }

  // Read only the template for the configured model. A previous session may use a different model.
  if (configuredModel) {
    const file = path.join(codexHome, 'models_cache.json');
    const modelRoots = await resolveAuthorizedRoots([codexHome]);
    const meta = await inspectPathSafe(file, modelRoots);
    if (meta.isFile && !meta.isSymlink && meta.withinAuthorizedRoot && (meta.fileBytes ?? 0) <= 8 * 1024 * 1024) {
      const read = await readTextFileChecked(file, modelRoots);
      const parsed = read.ok && read.text ? parseJsonSafe(read.text) : undefined;
      const models = parsed?.ok ? asSafeObj(parsed.data)?.models : undefined;
      const entry = Array.isArray(models) ? asSafeObj(models.find(m => asSafeObj(m)?.slug === configuredModel)) : undefined;
      const template = asStr(asSafeObj(entry?.model_messages)?.instructions_template) || asStr(entry?.base_instructions);
      if (template) codexTemplatePoints = [...template].length;
    }
  }

  // Provider routing component
  if (
    routingDetails.configuredModel ||
    routingDetails.configuredProvider ||
    routingDetails.customEndpoint ||
    routingDetails.sandboxMode ||
    routingDetails.routingEnvVarNames.length > 0
  ) {
    inventory.push({
      id: 'codex:provider_routing:effective',
      provider: 'codex',
      category: 'provider_routing',
      name: routingDetails.configuredProvider ?? 'openai',
      scope: 'user',
      sourcePath: routingSourceDisplay,
      lifecycle: makeLifecycle({ enabled: 'enabled', applicableToWorkspace: 'yes' }),
      footprint: {},
      provenance: 'observed',
      details: routingDetails,
    });
  }

  // Codex hooks.json (user + workspace)
  const hookTargets: Array<{ scope: AuditScope; filePath: string }> = [
    { scope: 'user', filePath: path.join(codexHome, 'hooks.json') },
    ...(workspace ? [{ scope: 'workspace' as const, filePath: path.join(workspace, '.codex', 'hooks.json') }] : []),
  ];
  for (const ht of hookTargets) {
    const res = await readTextFileChecked(ht.filePath, authorizedRoots);
    const display = sanitizeDisplayPath(ht.filePath, displayOpts);
    if (res.missing) continue;
    if (!res.ok || res.text === undefined) {
      sources.push({ path: display, scope: ht.scope, kind: 'hooks_json', format: 'json', status: res.blockedSensitive ? 'blocked_sensitive' : 'unreadable' });
      continue;
    }
    const parsed = parseJsonSafe(res.text);
    if (!parsed.ok || !asSafeObj(parsed.data)) {
      sources.push({ path: display, scope: ht.scope, kind: 'hooks_json', format: 'json', status: 'parse_error', fileBytes: res.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'codex', sourcePath: display, message: 'Malformed hooks.json' });
      continue;
    }
    sources.push({
      path: display,
      ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
      scope: ht.scope,
      kind: 'hooks_json',
      format: 'json',
      status: 'read',
      fileBytes: res.fileBytes,
      mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined,
    });
    inventory.push(
      ...parseHooksTable(
        'codex',
        parsed.data as JsonObject,
        'hooks_json',
        ht.scope,
        display,
        res.canonicalPath ? sanitizeDisplayPath(res.canonicalPath, displayOpts) : undefined,
        harnessTrust,
        undefined,
        trustedHookKeys,
        ht.filePath
      )
    );
  }

  // Codex instruction files (managed, user, workspace)
  for (const d of managedDirs) {
    await addInstructionFile('codex', path.join(d, 'AGENTS.md'), 'managed', 'user_global', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
    await addInstructionFile('codex', path.join(d, 'AGENTS.override.md'), 'managed', 'override', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  }
  await addInstructionFile('codex', path.join(codexHome, 'AGENTS.md'), 'user', 'user_global', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  await addInstructionFile('codex', path.join(codexHome, 'AGENTS.override.md'), 'user', 'override', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  if (workspace) {
    await addInstructionFile('codex', path.join(workspace, 'AGENTS.md'), 'workspace', 'workspace_root', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
    await addInstructionFile('codex', path.join(workspace, 'AGENTS.override.md'), 'workspace', 'override', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  }

  // Codex skills (primary ~/.codex/skills + secondary ~/.agents/skills + workspace .codex/skills & .agents/skills)
  await scanSkillsDirectory('codex', path.join(codexHome, 'skills'), 'user', 'codex_user', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  await scanSkillsDirectory('codex', userAgentsSkillsDir, 'user', 'agents_user', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  if (workspace) {
    await scanSkillsDirectory('codex', path.join(workspace, '.codex', 'skills'), 'workspace', 'codex_workspace', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
    await scanSkillsDirectory('codex', path.join(workspace, '.agents', 'skills'), 'workspace', 'agents_workspace', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  }

  // Codex agents/*.toml (user + workspace)
  const agentDirs: Array<{ scope: AuditScope; dir: string }> = [
    { scope: 'user', dir: path.join(codexHome, 'agents') },
    ...(workspace ? [{ scope: 'workspace' as const, dir: path.join(workspace, '.codex', 'agents') }] : []),
  ];
  for (const ad of agentDirs) {
    const dm = await inspectPathSafe(ad.dir, authorizedRoots);
    if (!dm.exists || !dm.isDirectory || !dm.withinAuthorizedRoot) continue;
    let files: fs.Dirent[];
    try { files = await fs.promises.readdir(ad.dir, { withFileTypes: true }); } catch { continue; }
    for (const f of files.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!f.name.endsWith('.toml')) continue;
      const full = path.join(ad.dir, f.name);
      const res = await readTextFileChecked(full, authorizedRoots);
      const display = sanitizeDisplayPath(full, displayOpts);
      if (!res.ok || res.text === undefined) continue;
      const parsed = parseTomlSafe(res.text);
      if (!parsed.ok) {
        sources.push({ path: display, scope: ad.scope, kind: 'agent_def', format: 'toml', status: 'parse_error', fileBytes: res.fileBytes });
        diagnostics.push({ severity: 'warn', code: 'toml_parse_error', provider: 'codex', sourcePath: display, message: `Malformed agent TOML (${parsed.error})` });
        continue;
      }
      sources.push({
        path: display,
        ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
        scope: ad.scope,
        kind: 'agent_def',
        format: 'toml',
        status: 'read',
        fileBytes: res.fileBytes,
        mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined,
      });
      const agentId = sanitizeUntrustedScalar(asStr(parsed.data.name) ?? path.basename(f.name, '.toml'), 100);
      const compId = `codex:agent:${ad.scope}:${agentId}`;
      const details: AgentDetails = {
        agentId,
        definitionOrigin: 'static_definition',
        ...(asStr(parsed.data.model) ? { model: sanitizeUntrustedScalar(asStr(parsed.data.model)!, 80) } : {}),
        ...(asStr(parsed.data.model_reasoning_effort) ? { reasoningEffort: sanitizeUntrustedScalar(asStr(parsed.data.model_reasoning_effort)!, 40) } : {}),
      };
      inventory.push({
        id: compId,
        provider: 'codex',
        category: 'agent',
        name: agentId,
        scope: ad.scope,
        sourcePath: display,
        ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
        lifecycle: makeLifecycle({
          installed: 'yes',
          enabled: 'enabled',
          applicableToWorkspace: applicableFromScope(ad.scope, harnessTrust),
        }),
        footprint: { staticFileBytes: res.fileBytes, staticUtf8Bytes: res.utf8Bytes },
        provenance: 'observed',
        details,
      });
      internalMeta.set(compId, { componentId: compId, internalContentSha256: res.internalContentSha256 });
    }
  }

  // Codex plugins/cache/<marketplace>/<plugin>/<version>/
  const seenPluginIds = new Set<string>();
  const pluginCacheDir = path.join(codexHome, 'plugins', 'cache');
  const pcMeta = await inspectPathSafe(pluginCacheDir, authorizedRoots);
  if (pcMeta.exists && pcMeta.isDirectory && pcMeta.withinAuthorizedRoot) {
    let marketplaces: fs.Dirent[] = [];
    try { marketplaces = await fs.promises.readdir(pluginCacheDir, { withFileTypes: true }); } catch { marketplaces = []; }
    for (const mp of marketplaces.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!mp.isDirectory()) continue;
      const mpDir = path.join(pluginCacheDir, mp.name);
      let pluginDirs: fs.Dirent[] = [];
      try { pluginDirs = await fs.promises.readdir(mpDir, { withFileTypes: true }); } catch { continue; }
      for (const pd of pluginDirs.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!pd.isDirectory()) continue;
        const pRoot = path.join(mpDir, pd.name);
        let versions: fs.Dirent[] = [];
        try { versions = (await fs.promises.readdir(pRoot, { withFileTypes: true })).filter((d) => d.isDirectory()); } catch { continue; }
        if (versions.length === 0) continue;
        // Pick latest version directory lexicographically (version-sorted) so stale cache dirs are not duplicated.
        versions.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
        const verDir = path.join(pRoot, versions[0]!.name);
        const pluginKey = `${pd.name}@${mp.name}`;
        seenPluginIds.add(pluginKey);

        const manifestCandidates = [
          path.join(verDir, '.codex-plugin', 'plugin.json'),
          path.join(verDir, 'plugin.json'),
        ];
        let manifestData: JsonObject | undefined;
        let manifestDisplay = sanitizeDisplayPath(verDir, displayOpts);
        let manifestBytes: number | undefined;
        let manifestUtf8: number | undefined;
        for (const mc of manifestCandidates) {
          const r = await readTextFileChecked(mc, authorizedRoots);
          if (r.ok && r.text) {
            const p = parseJsonSafe(r.text);
            manifestDisplay = sanitizeDisplayPath(mc, displayOpts);
            if (p.ok && asSafeObj(p.data)) {
              manifestData = p.data as JsonObject;
              manifestBytes = r.fileBytes;
              manifestUtf8 = r.utf8Bytes;
              sources.push({ path: manifestDisplay, scope: 'plugin', kind: 'plugin_manifest', format: 'json', status: 'read', fileBytes: r.fileBytes, mtimeIso: r.mtimeMs ? new Date(r.mtimeMs).toISOString() : undefined });
            } else {
              sources.push({ path: manifestDisplay, scope: 'plugin', kind: 'plugin_manifest', format: 'json', status: 'parse_error', fileBytes: r.fileBytes });
              diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'codex', sourcePath: manifestDisplay, message: 'Malformed plugin.json' });
            }
            break;
          }
        }

        const declaredEnabled = pluginEnabledMap.has(pluginKey)
          ? (pluginEnabledMap.get(pluginKey) ? 'enabled' : 'disabled')
          : 'unknown';
        const provided: PluginDetails['providedComponentIds'] = {
          skills: [], mcpServers: [], hooks: [], agents: [], commands: [],
        };

        // Plugin skills
        provided.skills = await scanSkillsDirectory(
          'codex',
          path.join(verDir, 'skills'),
          'plugin',
          `plugin:${pluginKey}`,
          authorizedRoots,
          displayOpts,
          harnessTrust,
          sources,
          inventory,
          internalMeta,
          diagnostics,
          pluginKey,
          declaredEnabled
        );

        // Plugin MCP servers (.mcp.json or mcp.json)
        for (const mf of ['.mcp.json', 'mcp.json']) {
          const mpFile = path.join(verDir, mf);
          const mr = await readTextFileChecked(mpFile, authorizedRoots);
          if (!mr.ok || !mr.text) continue;
          const mdisp = sanitizeDisplayPath(mpFile, displayOpts);
          const mparsed = parseJsonSafe(mr.text);
          if (!mparsed.ok || !asSafeObj(mparsed.data)) continue;
          sources.push({ path: mdisp, scope: 'plugin', kind: 'plugin_mcp', format: 'json', status: 'read', fileBytes: mr.fileBytes });
          const servers = asSafeObj((mparsed.data as JsonObject).mcpServers) ?? (mparsed.data as JsonObject);
          for (const [sname, sval] of Object.entries(servers)) {
            const so = asSafeObj(sval);
            if (!so || (!so.command && !so.url && !so.type)) continue;
            const det = extractMcpServerDetails(sname, so);
            const cid = `codex:mcp_server:plugin:${pluginKey}:${det.serverName}`;
            const srvEnabled: ComponentLifecycleState['enabled'] =
              declaredEnabled === 'disabled'
                ? 'disabled'
                : typeof so.enabled === 'boolean'
                  ? (so.enabled ? declaredEnabled : 'disabled')
                  : declaredEnabled;
            inventory.push({
              id: cid,
              provider: 'codex',
              category: 'mcp_server',
              name: det.serverName,
              scope: 'plugin',
              originPluginId: pluginKey,
              sourcePath: mdisp,
              lifecycle: makeLifecycle({ installed: 'yes', enabled: srvEnabled, applicableToWorkspace: 'unknown' }),
              footprint: {},
              provenance: 'observed',
              details: det,
            });
            provided.mcpServers.push(cid);
          }
          break;
        }

        // Plugin inline hooks
        if (manifestData && asSafeObj(manifestData.hooks)) {
          const hooks = parseHooksTable('codex', manifestData.hooks as JsonObject, 'plugin', 'plugin', manifestDisplay, undefined, harnessTrust, pluginKey);
          for (const h of hooks) {
            h.lifecycle.enabled = declaredEnabled;
            inventory.push(h);
            provided.hooks.push(h.id);
          }
        }

        const cachedVersionNames = versions.map((v) => sanitizeUntrustedScalar(v.name, 40));
        const isDeclaredInConfig = pluginEnabledMap.has(pluginKey);
        const pluginUncertainties: string[] = [];
        if (cachedVersionNames.length > 1) pluginUncertainties.push('multiple_cached_versions_present');
        if (!isDeclaredInConfig) pluginUncertainties.push('cached_only_not_declared_in_config');

        const pluginDetails: PluginDetails = {
          pluginId: sanitizeUntrustedScalar(pluginKey, 120),
          marketplace: sanitizeUntrustedScalar(mp.name, 80),
          version: sanitizeUntrustedScalar(asStr(manifestData?.version) ?? versions[0]!.name, 40),
          ...(cachedVersionNames.length > 1 ? { cachedVersions: cachedVersionNames } : {}),
          installState: isDeclaredInConfig ? 'installed' : 'cached_only',
          providedComponentIds: provided,
        };
        inventory.push({
          id: `codex:plugin:${pluginDetails.pluginId}`,
          provider: 'codex',
          category: 'plugin',
          name: pluginDetails.pluginId,
          scope: 'user',
          sourcePath: manifestDisplay,
          lifecycle: makeLifecycle({
            installed: isDeclaredInConfig ? 'yes' : 'unknown',
            declared: isDeclaredInConfig,
            enabled: declaredEnabled,
            applicableToWorkspace: declaredEnabled === 'enabled' ? 'yes' : declaredEnabled === 'disabled' ? 'no' : 'unknown',
          }),
          footprint: {
            ...(manifestBytes !== undefined ? { staticFileBytes: manifestBytes } : {}),
            ...(manifestUtf8 !== undefined ? { staticUtf8Bytes: manifestUtf8 } : {}),
          },
          provenance: 'observed',
          ...(pluginUncertainties.length > 0 ? { uncertainties: pluginUncertainties } : {}),
          details: pluginDetails,
        });
      }
    }
  }

  // Plugins declared in config.toml but not present in local cache
  for (const [pluginKey, enabled] of pluginEnabledMap.entries()) {
    if (seenPluginIds.has(pluginKey)) continue;
    const safeKey = sanitizeUntrustedScalar(pluginKey, 120);
    const details: PluginDetails = {
      pluginId: safeKey,
      installState: 'declared_only',
      providedComponentIds: { skills: [], mcpServers: [], hooks: [], agents: [], commands: [] },
    };
    inventory.push({
      id: `codex:plugin:${safeKey}`,
      provider: 'codex',
      category: 'plugin',
      name: safeKey,
      scope: 'user',
      sourcePath: sanitizeDisplayPath(path.join(codexHome, 'config.toml'), displayOpts),
      lifecycle: makeLifecycle({
        installed: 'no',
        declared: true,
        enabled: enabled ? 'enabled' : 'disabled',
        applicableToWorkspace: 'unknown',
      }),
      footprint: {},
      provenance: 'observed',
      uncertainties: ['plugin_not_found_in_local_cache'],
      details,
    });
  }

  // Runtime acquisition (on demand, current/most recent session only)
  const { runtime, runtimeFootprint, runtimeToolSchemas, runtimeVersion } = await collectCodexRuntime(
    options,
    displayOpts,
    sources,
    inventory,
    diagnostics,
    internalMeta
  );
  if (runtimeFootprint.estimateCodePoints) {
    internalMeta.set('__runtime_estimate__', { ...internalMeta.get('__runtime_estimate__'), componentId: '__runtime_estimate__', runtimeSystemCodePoints: runtimeFootprint.estimateCodePoints.system, runtimeToolsCodePoints: runtimeFootprint.estimateCodePoints.tools });
    delete runtimeFootprint.estimateCodePoints;
  }
  if (runtimeVersion && !harnessVersion) harnessVersion = runtimeVersion;

  return {
    provider: 'codex',
    codexAppsConfig, configuredModel, codexTemplatePoints, globalPlugins,
    ...(harnessVersion ? { harnessVersion } : {}),
    configRoots: [
      sanitizeDisplayPath(codexHome, displayOpts),
      ...(fs.existsSync(userAgentsSkillsDir) ? [sanitizeDisplayPath(userAgentsSkillsDir, displayOpts)] : []),
      ...(workspace ? ['<workspace>'] : []),
    ],
    harnessTrust,
    sources,
    inventory,
    internalMeta,
    runtime,
    runtimeFootprint,
    runtimeToolSchemas,
    missingSources,
    unsupportedFormats,
    limitations,
    diagnostics,
  };
}

async function collectCodexRuntime(
  options: AuditOptions,
  displayOpts: { homeDir?: string; workspace?: string },
  staticSources: AuditSourceRecord[],
  inventory: AuditComponent[],
  diagnostics: AuditDiagnostic[],
  internalMeta: Map<string, InternalComponentMeta>
): Promise<{
  runtime: RuntimeAuditSection;
  runtimeFootprint: ObservedRuntimeFootprint;
  runtimeToolSchemas: Array<{ toolId: string; name: string; schemaSha256: string; source: string }>;
  runtimeVersion?: string;
}> {
  const emptyFootprint: ObservedRuntimeFootprint = {
    unit: 'serialized_json_utf8_bytes',
    provenance: 'unavailable',
    tokenAttribution: {
      status: 'unavailable',
      reason: 'Codex does not expose component-level token attribution; bytes are never converted heuristically to tokens.',
    },
  };

  let selection;
  try {
    selection = await selectCodexSession({
      codexHome: options.codexHome,
      env: options.env,
      homeDir: options.homeDir,
      workspace: options.workspace,
      selectionPolicy: 'workspace_first',
      nowMs: options.nowMs?.(),
    });
  } catch (err) {
    diagnostics.push({
      severity: 'warn',
      code: 'runtime_acquisition_error',
      provider: 'codex',
      message: `Codex runtime session selection failed (${(err as Error).name})`,
    });
    return {
      runtime: {
        status: 'unreadable',
        selectionReason: 'error',
        workspaceMatch: options.workspace ? 'unknown' : 'no_workspace_filter',
        ambiguous: false,
        filesRead: 0,
        configModifiedAfterSession: false,
        exposedTools: [],
        invokedTools: [],
        hookExecutions: [],
        executedSubagents: [],
        coverageNotes: ['Runtime session selection failed; static audit remains valid.'],
      },
      runtimeFootprint: emptyFootprint,
      runtimeToolSchemas: [],
    };
  }

  if (!selection.sessionId || selection.sources.length === 0) {
    return {
      runtime: {
        status: 'no_session',
        selectionReason: selection.reason,
        workspaceMatch: options.workspace ? 'unknown' : 'no_workspace_filter',
        ambiguous: false,
        filesRead: 0,
        configModifiedAfterSession: false,
        exposedTools: [],
        invokedTools: [],
        hookExecutions: [],
        executedSubagents: [],
        coverageNotes: ['No Codex session rollouts found; static audit completed without runtime evidence.'],
      },
      runtimeFootprint: emptyFootprint,
      runtimeToolSchemas: [],
    };
  }

  const cursors = new SourceCursorStore();
  const state = createEmptyState();
  const evidence: Record<string, RuntimeEvidenceRecord> = {};
  const observations: Array<ObservationEnvelope<JsonObject>> = [];
  let filesRead = 0;
  let runtimeVersion: string | undefined;
  let baseInstructionsBytes: number | undefined;
  let baseInstructionsCodePoints: number | undefined;
  let additionalToolsCodePoints: number | undefined;
  const disabledPluginIds = new Set<string>();
  let latestModel: string | undefined;
  let latestEffort: string | undefined;

  for (const src of selection.sources) {
    const ctx: CodexParseContext = { extractAuditDetails: true };
    const res = await readJsonlSource(src, cursors, {
      onRecord: (rec, ref) => {
        const parsed = parseCodexRolloutRecord(rec.value, ref, rec.position, ctx);
        for (const o of parsed.observations) {
          observations.push(o);
          if (o.harnessVersion && !runtimeVersion) runtimeVersion = sanitizeUntrustedScalar(o.harnessVersion, 60);
          if (o.eventType === 'session_meta') {
            baseInstructionsCodePoints ??= asNum(o.payload.baseInstructionsCodePoints);
            const bi = asNum(o.payload.baseInstructionsBytes);
            if (bi !== undefined && baseInstructionsBytes === undefined) baseInstructionsBytes = bi;
          } else if (o.eventType === 'turn_context') {
            if (asStr(o.payload.model)) latestModel = sanitizeUntrustedScalar(asStr(o.payload.model)!, 80);
            if (asStr(o.payload.effort)) latestEffort = sanitizeUntrustedScalar(asStr(o.payload.effort)!, 40);
            if (Array.isArray(o.payload.disabled_plugin_ids)) {
              for (const pid of o.payload.disabled_plugin_ids) {
                if (typeof pid === 'string') disabledPluginIds.add(pid);
              }
            }
          }
        }
      },
    });
    if (!res.skippedUnchanged) filesRead += 1;
  }

  reconcileObservations(state, evidence, observations);

  const declaredMcpNames = new Set(
    inventory.filter((c) => c.category === 'mcp_server').map((c) => (c.details as McpServerDetails).serverName)
  );

  // Deduplicate tool calls by (sessionId, call_id) fallback position, and aggregate additional_tools.
  const seenCallKeys = new Set<string>();
  const invokedMap = new Map<string, { name: string; namespace?: string; count: number; attribution: ToolAttribution }>();
  const exposedMap = new Map<
    string,
    { name: string; namespace?: string; minBytes: number; maxBytes: number; latestBytes: number; occurrences: number; attribution: ToolAttribution }
  >();
  const runtimeToolSchemas: Array<{ toolId: string; name: string; schemaSha256: string; source: string }> = [];
  const seenSchemaPair = new Set<string>();
  let totalAdditionalToolBytes = 0;

  for (const ev of Object.values(evidence)) {
    if (ev.details.kind === 'tool_call') {
      const name = sanitizeUntrustedScalar(asStr(ev.details.name) ?? 'unknown', 100);
      const namespace = asStr(ev.details.namespace) ? sanitizeUntrustedScalar(asStr(ev.details.namespace)!, 80) : undefined;
      const callId = asStr(ev.details.call_id) ?? ev.nativeIds.callId;
      const dedupKey = callId ? `${ev.sessionId ?? ''}:${callId}` : `${ev.sourceKey}:${ev.id}`;
      if (seenCallKeys.has(dedupKey)) continue;
      seenCallKeys.add(dedupKey);

      const mapKey = namespace ? `${namespace}::${name}` : name;
      const prev = invokedMap.get(mapKey);
      if (prev) prev.count += 1;
      else {
        invokedMap.set(mapKey, {
          name,
          ...(namespace ? { namespace } : {}),
          count: 1,
          attribution: matchMcpAttribution(name, namespace, declaredMcpNames),
        });
      }
    } else if (ev.details.kind === 'additional_tools') {
      additionalToolsCodePoints = asNum(ev.details.totalSchemaCodePoints) ?? additionalToolsCodePoints;
      const totalB = asNum(ev.details.totalSchemaBytes);
      if (totalB !== undefined) totalAdditionalToolBytes = Math.max(totalAdditionalToolBytes, totalB);
      const detailsArr = Array.isArray(ev.details.toolDetails) ? ev.details.toolDetails : [];
      recordToolEstimate(detailsArr.map(raw => { const t = asObj(raw); return { name: asStr(t?.name) ?? '', namespace: asStr(t?.namespace), codePoints: asNum(t?.schemaCodePoints) }; }).filter(t => t.name), inventory, internalMeta);
      for (const rawT of detailsArr) {
        const t = asObj(rawT);
        const name = asStr(t?.name);
        if (!name) continue;
        const safeName = sanitizeUntrustedScalar(name, 100);
        const ns = asStr(t?.namespace) ? sanitizeUntrustedScalar(asStr(t?.namespace)!, 80) : undefined;
        const bytes = asNum(t?.schemaBytes) ?? 0;
        const key = ns ? `${ns}::${safeName}` : safeName;
        const prev = exposedMap.get(key);
        if (prev) {
          prev.minBytes = Math.min(prev.minBytes, bytes);
          prev.maxBytes = Math.max(prev.maxBytes, bytes);
          prev.latestBytes = bytes;
          prev.occurrences += 1;
        } else {
          exposedMap.set(key, {
            name: safeName,
            ...(ns ? { namespace: ns } : {}),
            minBytes: bytes,
            maxBytes: bytes,
            latestBytes: bytes,
            occurrences: 1,
            attribution: matchMcpAttribution(safeName, ns, declaredMcpNames),
          });
        }
        const sha = asStr(t?.schemaSha256);
        if (sha && !seenSchemaPair.has(`${key}|${sha}`)) {
          seenSchemaPair.add(`${key}|${sha}`);
          runtimeToolSchemas.push({ toolId: `codex:runtime_tool:${key}`, name: key, schemaSha256: sha, source: ev.sourceKey });
        }
      }
    }
  }

  // Executed subagents from reconciled sessions
  const subagentMap = new Map<string, { agentType: string; count: number; models: Set<string> }>();
  for (const s of Object.values(state.sessions)) {
    if (!s.isSubagent) continue;
    const role = sanitizeUntrustedScalar(s.agentType ?? 'unnamed_subagent', 80);
    const entry = subagentMap.get(role) ?? { agentType: role, count: 0, models: new Set<string>() };
    entry.count += 1;
    for (const m of s.modelsObserved) entry.models.add(sanitizeUntrustedScalar(m, 80));
    subagentMap.set(role, entry);
  }

  const exposedTools: RuntimeExposedToolSummary[] = [...exposedMap.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => ({
      name: e.name,
      ...(e.namespace ? { namespace: e.namespace } : {}),
      loadingModes: ['unknown'],
      exposedInShapeCount: e.occurrences,
      definitionBytes: { min: e.minBytes, max: e.maxBytes, latest: e.latestBytes },
      attribution: e.attribution,
    }));

  const invokedTools: RuntimeInvokedToolSummary[] = [...invokedMap.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .map((i) => ({
      name: i.name,
      ...(i.namespace ? { namespace: i.namespace } : {}),
      invocationCount: i.count,
      deduplicationKey: 'sessionId+call_id',
      attribution: i.attribution,
    }));

  const executedSubagents: RuntimeSubagentSummary[] = [...subagentMap.values()]
    .sort((a, b) => b.count - a.count || a.agentType.localeCompare(b.agentType))
    .map((s) => ({ agentType: s.agentType, spawnCount: s.count, modelsObserved: [...s.models].sort() }));

  // Determine workspace match BEFORE correlating runtime evidence onto workspace-scoped config.
  const primarySession = state.sessions[`codex:${selection.sessionId}`] ?? Object.values(state.sessions)[0];
  const sessionWorkspace = selection.workspace ?? primarySession?.workspace;
  const workspaceMatch: RuntimeAuditSection['workspaceMatch'] = !options.workspace
    ? 'no_workspace_filter'
    : sessionWorkspace
      ? sameFsPath(sessionWorkspace, options.workspace)
        ? 'matched'
        : 'mismatched'
      : 'unknown';

  // Correlate runtime findings back onto inventory conservatively (skip workspace-scoped correlation on mismatch).
  for (const comp of inventory) {
    const isWorkspaceScoped = comp.scope === 'workspace' || comp.scope === 'workspace_local';
    if (workspaceMatch === 'mismatched' && isWorkspaceScoped) {
      comp.uncertainties = [...new Set([...(comp.uncertainties ?? []), 'runtime_session_workspace_mismatch'])];
      continue;
    }
    if (comp.category === 'plugin') {
      const pd = comp.details as PluginDetails;
      if (disabledPluginIds.has(pd.pluginId)) pd.runtimeDisabled = true;
    } else if (comp.category === 'mcp_server') {
      const md = comp.details as McpServerDetails;
      const matchedExposed = exposedTools.filter((t) => t.attribution.mcpServer === md.serverName);
      const matchedInvoked = invokedTools.filter((t) => t.attribution.mcpServer === md.serverName);
      const toolNames = new Set([...matchedExposed.map((t) => t.name), ...matchedInvoked.map((t) => t.name)]);
      if (toolNames.size > 0) md.observedToolNames = [...toolNames].sort();
      if (matchedExposed.length > 0) {
        comp.lifecycle.exposedToModel = 'unknown';
        md.runtimeAvailable = 'observed';
      }
      if (matchedInvoked.length > 0) {
        comp.lifecycle.invokedInRuntime = 'observed';
        md.runtimeAvailable = 'observed';
      } else {
        comp.lifecycle.invokedInRuntime = 'not_observed';
      }
    } else if (comp.category === 'provider_routing') {
      const rd = comp.details as ProviderRoutingDetails;
      if (workspaceMatch !== 'mismatched') {
        if (latestModel) rd.runtimeObservedModel = latestModel;
        if (latestEffort) rd.runtimeObservedEffort = latestEffort;
      }
    } else if (comp.category === 'agent') {
      const ad = comp.details as AgentDetails;
      const sub = subagentMap.get(ad.agentId);
      if (sub) {
        ad.observedSpawnCount = sub.count;
        comp.lifecycle.invokedInRuntime = 'observed';
      } else {
        comp.lifecycle.invokedInRuntime = 'not_observed';
      }
    } else if (comp.category === 'skill' || comp.category === 'hook') {
      comp.lifecycle.invokedInRuntime = 'unknown';
    }
  }

  // Record runtime-only executed subagents that have no matching static definition.
  const staticAgentNames = new Set(inventory.filter((c) => c.category === 'agent').map((c) => (c.details as AgentDetails).agentId));
  for (const sub of executedSubagents) {
    if (staticAgentNames.has(sub.agentType)) continue;
    inventory.push({
      id: `codex:agent:runtime_only:${sub.agentType}`,
      provider: 'codex',
      category: 'agent',
      name: sub.agentType,
      scope: 'user',
      sourcePath: sanitizeDisplayPath(selection.sources[0]!.path, displayOpts),
      lifecycle: makeLifecycle({
        discovered: true,
        installed: 'unknown',
        declared: false,
        enabled: 'unknown',
        applicableToWorkspace: workspaceMatch === 'mismatched' ? 'unknown' : 'yes',
        exposedToModel: 'unknown',
        invokedInRuntime: 'observed',
      }),
      footprint: {},
      provenance: 'observed',
      details: {
        agentId: sub.agentType,
        definitionOrigin: 'runtime_observed_only',
        observedSpawnCount: sub.spawnCount,
        ...(sub.modelsObserved[0] ? { model: sub.modelsObserved[0] } : {}),
      } satisfies AgentDetails,
    });
  }

  // Time range & filesystem mtime skew check (exclude mismatched workspace files when session is from another workspace)
  const firstObservedAt = primarySession?.startedAt;
  const lastObservedAt = primarySession?.lastActivityAt;
  const lastMs = toEpochMs(lastObservedAt);
  let configModifiedAfterSession = false;
  if (lastMs !== undefined) {
    for (const s of staticSources) {
      if (workspaceMatch === 'mismatched' && (s.scope === 'workspace' || s.scope === 'workspace_local')) continue;
      const sm = s.mtimeIso ? Date.parse(s.mtimeIso) : undefined;
      if (sm !== undefined && sm > lastMs) {
        configModifiedAfterSession = true;
        break;
      }
    }
  }

  const runtimeFootprint: ObservedRuntimeFootprint = {
    unit: 'serialized_json_utf8_bytes',
    provenance: exposedTools.length > 0 || baseInstructionsBytes !== undefined ? 'observed' : 'unavailable',
    estimateCodePoints: { system: baseInstructionsCodePoints, tools: additionalToolsCodePoints },
    ...(exposedTools.length > 0 ? { codexAdditionalToolsCount: exposedTools.length } : {}),
    ...(totalAdditionalToolBytes > 0 ? { codexAdditionalToolsSchemaBytes: totalAdditionalToolBytes } : {}),
    ...(baseInstructionsBytes !== undefined ? { codexBaseInstructionsBytes: baseInstructionsBytes } : {}),
    tokenAttribution: emptyFootprint.tokenAttribution,
  };

  const coverageNotes = [
    'Codex rollouts only expose `additional_tools` deltas; base built-in tool exposure per API request is not observable.',
    'Hook execution summaries and skill invocations are not directly logged in Codex rollouts.',
    'Serialized JSON UTF-8 bytes are not exact raw API payload sizes and are never converted to tokens.',
  ];
  if (workspaceMatch === 'mismatched') {
    coverageNotes.unshift(
      'Selected Codex session belongs to a different workspace than the audited workspace; runtime observations are reported separately and were NOT correlated to workspace-scoped config components.'
    );
  }

  const context = captureAuditContext(state, selection, observations, options, workspaceMatch);
  return {
    runtime: {
      status: 'observed',
      sessionId: selection.sessionId,
      selectionReason: selection.reason,
      workspaceMatch,
      ambiguous: selection.ambiguous,
      filesRead,
      timeRange: { firstObservedAt, lastObservedAt },
      context,
      configModifiedAfterSession,
      ...(configModifiedAfterSession
        ? { configModifiedAfterSessionNote: 'At least one static config file has mtime > session lastActivityAt (filesystem timestamp discrepancy only; does not prove semantic config drift).' }
        : {}),
      exposedTools,
      invokedTools,
      hookExecutions: [],
      executedSubagents,
      coverageNotes,
    },
    runtimeFootprint,
    runtimeToolSchemas,
    runtimeVersion,
  };
}

/** Collects static configuration + on-demand runtime evidence for Claude Code. */
export async function collectClaudeAudit(options: AuditOptions): Promise<CollectedProviderData> {
  const homeDir = options.homeDir ?? os.homedir();
  const { configDir, claudeJsonPath } = resolveClaudePaths({
    claudeConfigDir: options.claudeConfigDir,
    claudeJsonPath: options.claudeJsonPath,
    env: options.env,
    homeDir,
  });
  const workspace = options.workspace ? normalizeFsPath(path.resolve(options.workspace)) : undefined;
  const managedDirs = (options.managedClaudeDirs ?? defaultManagedDirs('claude')).map((d) => normalizeFsPath(d));
  const userAgentsSkillsDir = normalizeFsPath(path.join(homeDir, '.agents', 'skills'));
  // Note: homeDir itself is NEVER authorized; only exact `claudeJsonPath`, `configDir`, `~/.agents/skills`, managed dirs, and `workspace`.
  const authorizedRoots = await resolveAuthorizedRoots([
    configDir,
    claudeJsonPath,
    userAgentsSkillsDir,
    ...managedDirs,
    ...(workspace ? [workspace] : []),
  ]);
  const displayOpts = { homeDir, workspace };

  const sources: AuditSourceRecord[] = [];
  const inventory: AuditComponent[] = [];
  const internalMeta = new Map<string, InternalComponentMeta>();
  const diagnostics: AuditDiagnostic[] = [];
  const missingSources: string[] = [];
  const unsupportedFormats: string[] = [];
  const limitations: string[] = [
    'Instruction files (CLAUDE.md, .claude/rules/*.md) cannot be individually attributed within `api-request-shape.system` blocks; only aggregate system block byte sizes are observed.',
    'Static resolution cannot capture CLI flags (`--model`, `--mcp-config`) or transient shell environment overrides.',
  ];

  let configuredModel: string | undefined;
  let claudeCountTokensUrl = (options.env ?? process.env).ANTHROPIC_BASE_URL;
  const globalPlugins = new Set<string>();
  let harnessVersion: string | undefined;
  let harnessTrust: ProviderTrustEvidence = { status: 'unknown' };
  const enabledMcpjsonSet = new Set<string>();
  const disabledMcpjsonSet = new Set<string>();
  const enabledPluginsMap = new Map<string, boolean>();
  const blockedPluginIds = new Set<string>();
  const routingDetails: ProviderRoutingDetails = {
    modelOverrides: [],
    routingEnvVarNames: [],
  };
  let routingSourceDisplay = sanitizeDisplayPath(path.join(configDir, 'settings.json'), displayOpts);

  const envObj = options.env ?? process.env;
  for (const k of KNOWN_ROUTING_ENV_KEYS) {
    if ((k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_')) && envObj[k] !== undefined && envObj[k] !== '') {
      routingDetails.routingEnvVarNames.push(k);
    }
  }

  // 1. Selective extraction from ~/.claude.json (ONLY mcpServers + matching project entry; never account/oauth/ids).
  const cjRes = await readTextFileChecked(claudeJsonPath, authorizedRoots);
  const cjDisplay = sanitizeDisplayPath(claudeJsonPath, displayOpts);
  let claudeJsonUserMcps: JsonObject | undefined;
  let claudeJsonProjectMcps: JsonObject | undefined;
  if (cjRes.missing) {
    missingSources.push(cjDisplay);
  } else if (cjRes.ok && cjRes.text !== undefined) {
    const parsed = parseJsonSafe(cjRes.text);
    if (!parsed.ok || !asSafeObj(parsed.data)) {
      sources.push({ path: cjDisplay, scope: 'user', kind: 'claude_json', format: 'json', status: 'parse_error', fileBytes: cjRes.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'claude', sourcePath: cjDisplay, message: 'Malformed ~/.claude.json' });
    } else {
      sources.push({
        path: cjDisplay,
        ...(cjRes.canonicalPath ? { canonicalPath: sanitizeDisplayPath(cjRes.canonicalPath, displayOpts) } : {}),
        scope: 'user',
        kind: 'claude_json',
        format: 'json',
        status: 'read',
        fileBytes: cjRes.fileBytes,
        mtimeIso: cjRes.mtimeMs ? new Date(cjRes.mtimeMs).toISOString() : undefined,
      });
      const root = parsed.data as JsonObject;
      claudeJsonUserMcps = asSafeObj(root.mcpServers);
      const projects = asSafeObj(root.projects);
      if (projects && workspace) {
        for (const [projPath, pVal] of Object.entries(projects)) {
          if (!sameFsPath(projPath, workspace)) continue;
          const po = asSafeObj(pVal);
          if (!po) continue;
          if (typeof po.hasTrustDialogAccepted === 'boolean') {
            harnessTrust = {
              status: po.hasTrustDialogAccepted ? 'trusted' : 'untrusted',
              source: `${cjDisplay}#projects`,
              declaredValue: String(po.hasTrustDialogAccepted),
            };
          }
          if (Array.isArray(po.enabledMcpjsonServers)) {
            for (const s of po.enabledMcpjsonServers) if (typeof s === 'string') enabledMcpjsonSet.add(s);
          }
          if (Array.isArray(po.disabledMcpjsonServers)) {
            for (const s of po.disabledMcpjsonServers) if (typeof s === 'string') disabledMcpjsonSet.add(s);
          }
          claudeJsonProjectMcps = asSafeObj(po.mcpServers);
        }
      }
    }
  }

  // 2. Settings files in precedence order: user -> workspace -> workspace_local -> managed
  const settingsTargets: Array<{ scope: AuditScope; filePath: string }> = [
    { scope: 'user', filePath: path.join(configDir, 'settings.json') },
    { scope: 'user', filePath: path.join(configDir, 'settings.local.json') },
    ...(workspace
      ? [
          { scope: 'workspace' as const, filePath: path.join(workspace, '.claude', 'settings.json') },
          { scope: 'workspace_local' as const, filePath: path.join(workspace, '.claude', 'settings.local.json') },
        ]
      : []),
    ...managedDirs.map((d) => ({ scope: 'managed' as const, filePath: path.join(d, 'managed-settings.json') })),
  ];

  for (const st of settingsTargets) {
    const res = await readTextFileChecked(st.filePath, authorizedRoots);
    const display = sanitizeDisplayPath(st.filePath, displayOpts);
    if (res.missing) {
      if (st.scope === 'user' && st.filePath.endsWith('settings.json')) missingSources.push(display);
      continue;
    }
    if (res.blockedSensitive) {
      sources.push({ path: display, scope: st.scope, kind: 'settings_json', format: 'json', status: 'blocked_sensitive' });
      continue;
    }
    if (!res.ok || res.text === undefined) {
      sources.push({ path: display, scope: st.scope, kind: 'settings_json', format: 'json', status: res.externalBoundary ? 'external_boundary' : 'unreadable' });
      diagnostics.push({ severity: 'warn', code: res.externalBoundary ? 'external_symlink_boundary' : 'source_unreadable', provider: 'claude', sourcePath: display, message: `Unable to read settings (${res.errorCode ?? 'unknown'})` });
      continue;
    }
    const parsed = parseJsonSafe(res.text);
    if (!parsed.ok || !asSafeObj(parsed.data)) {
      sources.push({ path: display, scope: st.scope, kind: 'settings_json', format: 'json', status: 'parse_error', fileBytes: res.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'claude', sourcePath: display, message: 'Malformed settings JSON' });
      continue;
    }
    sources.push({
      path: display,
      ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
      scope: st.scope,
      kind: 'settings_json',
      format: 'json',
      status: 'read',
      fileBytes: res.fileBytes,
      mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined,
    });
    const d = parsed.data as JsonObject;

    // Routing fields (selective)
    const model = asStr(d.model);
    if (model && (st.scope === 'user' || st.scope === 'managed')) configuredModel = sanitizeUntrustedScalar(model, 80);
    const effort = asStr(d.effortLevel) ?? (model ? asStr(asSafeObj(asSafeObj(d.modelSettings)?.[model])?.effortLevel) : undefined);
    if (model || effort) {
      routingDetails.modelOverrides.push({
        scope: st.scope,
        ...(model ? { model: sanitizeUntrustedScalar(model, 80) } : {}),
        ...(effort ? { effort: sanitizeUntrustedScalar(effort, 40) } : {}),
      });
    }
    if ((st.scope !== 'workspace' && st.scope !== 'workspace_local') || harnessTrust.status !== 'untrusted') {
      if (model) { routingDetails.configuredModel = sanitizeUntrustedScalar(model, 80); routingSourceDisplay = display; }
      if (effort) routingDetails.reasoningEffort = sanitizeUntrustedScalar(effort, 40);
      const permMode = asStr(asSafeObj(d.permissions)?.defaultMode);
      if (permMode) routingDetails.permissionMode = sanitizeUntrustedScalar(permMode, 60);
    }

    // Settings `env`: record ONLY known non-secret routing env var names (never values).
    const settingsEnv = asSafeObj(d.env);
    if (settingsEnv) {
      for (const k of Object.keys(settingsEnv)) {
        if (KNOWN_ROUTING_ENV_KEYS.has(k) && !routingDetails.routingEnvVarNames.includes(k)) {
          routingDetails.routingEnvVarNames.push(k);
        }
        if (k === 'ANTHROPIC_BASE_URL' && typeof settingsEnv[k] === 'string') {
          if (st.scope === 'user' || st.scope === 'managed') claudeCountTokensUrl = settingsEnv[k] as string;
          const ep = sanitizeEndpoint(settingsEnv[k] as string);
          routingDetails.customEndpoint = { hasCustomBaseUrl: true, ...(ep.origin ? { origin: ep.origin } : {}), scope: st.scope };
        }
      }
    }

    // Enabled plugins map
    const epMap = asSafeObj(d.enabledPlugins);
    if (epMap) {
      for (const [pid, val] of Object.entries(epMap)) {
        if (typeof val === 'boolean') {
          enabledPluginsMap.set(pid, val);
          if (st.scope === 'user' || st.scope === 'managed') {
            if (val) globalPlugins.add(pid);
            else globalPlugins.delete(pid);
          }
        }
      }
    }

    // Hooks declared in settings.json
    const hooksObj = asSafeObj(d.hooks);
    if (hooksObj) {
      inventory.push(
        ...parseHooksTable(
          'claude',
          hooksObj,
          'settings',
          st.scope,
          display,
          res.canonicalPath ? sanitizeDisplayPath(res.canonicalPath, displayOpts) : undefined,
          harnessTrust
        )
      );
    }
  }

  routingDetails.routingEnvVarNames.sort();
  if (
    routingDetails.configuredModel ||
    routingDetails.customEndpoint ||
    routingDetails.permissionMode ||
    routingDetails.routingEnvVarNames.length > 0
  ) {
    inventory.push({
      id: 'claude:provider_routing:effective',
      provider: 'claude',
      category: 'provider_routing',
      name: 'anthropic',
      scope: 'user',
      sourcePath: routingSourceDisplay,
      lifecycle: makeLifecycle({ enabled: 'enabled', applicableToWorkspace: 'yes' }),
      footprint: {},
      provenance: 'observed',
      details: routingDetails,
    });
  }

  // 3. MCP servers: ~/.claude.json user + project, workspace .mcp.json, managed-mcp.json
  const addMcpServersFromMap = (
    servers: JsonObject | undefined,
    scope: AuditScope,
    sourceDisplay: string,
    isWorkspaceMcpJson: boolean
  ) => {
    if (!servers) return;
    for (const [serverName, rawSrv] of Object.entries(servers)) {
      const so = asSafeObj(rawSrv);
      if (!so) continue;
      const details = extractMcpServerDetails(serverName, so);
      let enabled: ComponentLifecycleState['enabled'] = 'enabled';
      const uncertainties: string[] = [];
      if (isWorkspaceMcpJson) {
        if (disabledMcpjsonSet.has(serverName)) enabled = 'disabled';
        else if (enabledMcpjsonSet.has(serverName)) enabled = 'enabled';
        else {
          enabled = 'unknown';
          uncertainties.push('mcpjson_approval_not_explicitly_recorded');
        }
      } else if (typeof so.disabled === 'boolean') {
        enabled = so.disabled ? 'disabled' : 'enabled';
      }
      if (details.hasOmittedSensitiveFields) uncertainties.push('sensitive_fields_excluded_from_projection');
      if ((scope === 'workspace' || scope === 'workspace_local') && harnessTrust.status === 'unknown') {
        uncertainties.push('workspace_trust_unknown');
      }
      inventory.push({
        id: `claude:mcp_server:${scope}:${details.serverName}`,
        provider: 'claude',
        category: 'mcp_server',
        name: details.serverName,
        scope,
        sourcePath: sourceDisplay,
        lifecycle: makeLifecycle({
          enabled,
          applicableToWorkspace: applicableFromScope(scope, harnessTrust),
        }),
        footprint: {},
        provenance: 'observed',
        ...(uncertainties.length > 0 ? { uncertainties } : {}),
        details,
      });
    }
  };

  addMcpServersFromMap(claudeJsonUserMcps, 'user', `${cjDisplay}#mcpServers`, false);
  addMcpServersFromMap(claudeJsonProjectMcps, 'workspace_local', `${cjDisplay}#projects`, false);

  const mcpJsonTargets: Array<{ scope: AuditScope; filePath: string; isWsMcpJson: boolean }> = [
    ...(workspace ? [{ scope: 'workspace' as const, filePath: path.join(workspace, '.mcp.json'), isWsMcpJson: true }] : []),
    ...managedDirs.map((d) => ({ scope: 'managed' as const, filePath: path.join(d, 'managed-mcp.json'), isWsMcpJson: false })),
  ];
  for (const mt of mcpJsonTargets) {
    const res = await readTextFileChecked(mt.filePath, authorizedRoots);
    const display = sanitizeDisplayPath(mt.filePath, displayOpts);
    if (res.missing) continue;
    if (!res.ok || res.text === undefined) {
      sources.push({ path: display, scope: mt.scope, kind: 'mcp_json', format: 'json', status: res.blockedSensitive ? 'blocked_sensitive' : 'unreadable' });
      continue;
    }
    const parsed = parseJsonSafe(res.text);
    if (!parsed.ok || !asSafeObj(parsed.data)) {
      sources.push({ path: display, scope: mt.scope, kind: 'mcp_json', format: 'json', status: 'parse_error', fileBytes: res.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'claude', sourcePath: display, message: 'Malformed .mcp.json' });
      continue;
    }
    sources.push({
      path: display,
      ...(res.canonicalPath ? { canonicalPath: sanitizeDisplayPath(res.canonicalPath, displayOpts) } : {}),
      scope: mt.scope,
      kind: 'mcp_json',
      format: 'json',
      status: 'read',
      fileBytes: res.fileBytes,
      mtimeIso: res.mtimeMs ? new Date(res.mtimeMs).toISOString() : undefined,
    });
    const servers = asSafeObj((parsed.data as JsonObject).mcpServers) ?? (parsed.data as JsonObject);
    addMcpServersFromMap(servers, mt.scope, display, mt.isWsMcpJson);
  }

  // 4. Instruction files (managed, user, workspace, workspace_local, .claude/rules/*.md)
  for (const d of managedDirs) {
    await addInstructionFile('claude', path.join(d, 'CLAUDE.md'), 'managed', 'user_global', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  }
  await addInstructionFile('claude', path.join(configDir, 'CLAUDE.md'), 'user', 'user_global', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  if (workspace) {
    await addInstructionFile('claude', path.join(workspace, 'CLAUDE.md'), 'workspace', 'workspace_root', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
    await addInstructionFile('claude', path.join(workspace, '.claude', 'CLAUDE.md'), 'workspace', 'workspace_root', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
    await addInstructionFile('claude', path.join(workspace, 'CLAUDE.local.md'), 'workspace_local', 'workspace_local', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  }

  for (const [rScope, rDir] of [
    ['user', path.join(configDir, 'rules')],
    ...(workspace ? [['workspace', path.join(workspace, '.claude', 'rules')]] : []),
  ] as Array<[AuditScope, string]>) {
    const dm = await inspectPathSafe(rDir, authorizedRoots);
    if (!dm.exists || !dm.isDirectory || !dm.withinAuthorizedRoot) continue;
    let files: fs.Dirent[];
    try { files = await fs.promises.readdir(rDir, { withFileTypes: true }); } catch { continue; }
    for (const f of files.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!f.name.endsWith('.md')) continue;
      await addInstructionFile('claude', path.join(rDir, f.name), rScope, 'workspace_root', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics, true);
    }
  }

  // 5. Skills & Agents (user + workspace)
  await scanSkillsDirectory('claude', path.join(configDir, 'skills'), 'user', 'claude_user', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  await scanMarkdownAgentsDir('claude', path.join(configDir, 'agents'), 'user', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  if (workspace) {
    await scanSkillsDirectory('claude', path.join(workspace, '.claude', 'skills'), 'workspace', 'claude_workspace', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
    await scanMarkdownAgentsDir('claude', path.join(workspace, '.claude', 'agents'), 'workspace', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics);
  }

  // 6. Plugins (`installed_plugins.json` + `blocklist.json`)
  const blocklistRes = await readTextFileChecked(path.join(configDir, 'plugins', 'blocklist.json'), authorizedRoots);
  if (blocklistRes.ok && blocklistRes.text) {
    const bp = parseJsonSafe(blocklistRes.text);
    if (bp.ok) {
      const arr = Array.isArray(bp.data) ? bp.data : Array.isArray(asSafeObj(bp.data)?.plugins) ? (asSafeObj(bp.data)!.plugins as unknown[]) : [];
      for (const item of arr) {
        const id = typeof item === 'string' ? item : asStr(asSafeObj(item)?.plugin) ?? asStr(asSafeObj(item)?.id);
        if (id) blockedPluginIds.add(id);
      }
    }
  }

  const seenPluginIds = new Set<string>();
  const instPath = path.join(configDir, 'plugins', 'installed_plugins.json');
  const instRes = await readTextFileChecked(instPath, authorizedRoots);
  const instDisplay = sanitizeDisplayPath(instPath, displayOpts);
  if (instRes.ok && instRes.text) {
    const ip = parseJsonSafe(instRes.text);
    if (!ip.ok || !asSafeObj(ip.data)) {
      sources.push({ path: instDisplay, scope: 'user', kind: 'installed_plugins', format: 'json', status: 'parse_error', fileBytes: instRes.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'claude', sourcePath: instDisplay, message: 'Malformed installed_plugins.json' });
    } else {
      sources.push({ path: instDisplay, scope: 'user', kind: 'installed_plugins', format: 'json', status: 'read', fileBytes: instRes.fileBytes, mtimeIso: instRes.mtimeMs ? new Date(instRes.mtimeMs).toISOString() : undefined });
      const pluginsMap = asSafeObj((ip.data as JsonObject).plugins) ?? {};
      for (const [pluginKey, rawEntries] of Object.entries(pluginsMap).sort(([a], [b]) => a.localeCompare(b))) {
        seenPluginIds.add(pluginKey);
        const list = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
        const entryObjects = list.map(asSafeObj).filter((e): e is JsonObject => Boolean(e));
        const matchedWsEntry = workspace
          ? entryObjects.find((e) => sameFsPath(asStr(e.projectPath), workspace))
          : undefined;
        const entry = matchedWsEntry ?? entryObjects[0];
        const installPath = asStr(entry?.installPath);
        const version = asStr(entry?.version);
        const allVersions = [...new Set(entryObjects.map((e) => asStr(e.version)).filter((v): v is string => Boolean(v)))];
        const isBlocked = blockedPluginIds.has(pluginKey);
        const declaredEnabled: ComponentLifecycleState['enabled'] = isBlocked
          ? 'disabled'
          : enabledPluginsMap.has(pluginKey)
            ? (enabledPluginsMap.get(pluginKey) ? 'enabled' : 'disabled')
            : 'unknown';

        const provided: PluginDetails['providedComponentIds'] = {
          skills: [], mcpServers: [], hooks: [], agents: [], commands: [],
        };
        const uncertainties: string[] = [];
        if (entryObjects.length > 1) uncertainties.push('multiple_installed_plugin_entries');
        let manifestDisplay = instDisplay;
        let manifestBytes: number | undefined;
        let manifestUtf8: number | undefined;

        if (installPath) {
          const ipMeta = await inspectPathSafe(installPath, authorizedRoots);
          if (!ipMeta.withinAuthorizedRoot) {
            uncertainties.push('plugin_install_path_outside_authorized_roots');
            diagnostics.push({
              severity: 'info',
              code: 'external_symlink_boundary',
              provider: 'claude',
              sourcePath: sanitizeDisplayPath(installPath, displayOpts),
              message: `Installed plugin ${sanitizeUntrustedScalar(pluginKey, 80)} path lies outside authorized roots; skipped traversal`,
            });
          } else if (ipMeta.exists && ipMeta.isDirectory) {
            const pManifest = path.join(installPath, '.claude-plugin', 'plugin.json');
            const mr = await readTextFileChecked(pManifest, authorizedRoots);
            if (mr.ok && mr.text) {
              manifestDisplay = sanitizeDisplayPath(pManifest, displayOpts);
              manifestBytes = mr.fileBytes;
              manifestUtf8 = mr.utf8Bytes;
              sources.push({ path: manifestDisplay, scope: 'plugin', kind: 'plugin_manifest', format: 'json', status: 'read', fileBytes: mr.fileBytes });
            }

            provided.skills = await scanSkillsDirectory('claude', path.join(installPath, 'skills'), 'plugin', `plugin:${pluginKey}`, authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics, pluginKey, declaredEnabled);
            provided.agents = await scanMarkdownAgentsDir('claude', path.join(installPath, 'agents'), 'plugin', authorizedRoots, displayOpts, harnessTrust, sources, inventory, internalMeta, diagnostics, pluginKey, declaredEnabled);

            const hookPath = path.join(installPath, 'hooks', 'hooks.json');
            const hr = await readTextFileChecked(hookPath, authorizedRoots);
            if (hr.ok && hr.text) {
              const hp = parseJsonSafe(hr.text);
              const hdisp = sanitizeDisplayPath(hookPath, displayOpts);
              if (hp.ok && asSafeObj(hp.data)) {
                sources.push({ path: hdisp, scope: 'plugin', kind: 'plugin_hooks', format: 'json', status: 'read', fileBytes: hr.fileBytes });
                const hooks = parseHooksTable('claude', hp.data as JsonObject, 'plugin', 'plugin', hdisp, undefined, harnessTrust, pluginKey);
                for (const h of hooks) {
                  h.lifecycle.enabled = declaredEnabled;
                  inventory.push(h);
                  provided.hooks.push(h.id);
                }
              }
            }

            const mcpPath = path.join(installPath, '.mcp.json');
            const pmr = await readTextFileChecked(mcpPath, authorizedRoots);
            if (pmr.ok && pmr.text) {
              const pmp = parseJsonSafe(pmr.text);
              const mdisp = sanitizeDisplayPath(mcpPath, displayOpts);
              if (pmp.ok && asSafeObj(pmp.data)) {
                sources.push({ path: mdisp, scope: 'plugin', kind: 'plugin_mcp', format: 'json', status: 'read', fileBytes: pmr.fileBytes });
                const servers = asSafeObj((pmp.data as JsonObject).mcpServers) ?? (pmp.data as JsonObject);
                for (const [sn, sv] of Object.entries(servers)) {
                  const so = asSafeObj(sv);
                  if (!so || (!so.command && !so.url && !so.type)) continue;
                  const det = extractMcpServerDetails(sn, so);
                  const cid = `claude:mcp_server:plugin:${pluginKey}:${det.serverName}`;
                  inventory.push({
                    id: cid,
                    provider: 'claude',
                    category: 'mcp_server',
                    name: det.serverName,
                    scope: 'plugin',
                    originPluginId: pluginKey,
                    sourcePath: mdisp,
                    lifecycle: makeLifecycle({ installed: 'yes', enabled: declaredEnabled, applicableToWorkspace: 'unknown' }),
                    footprint: {},
                    provenance: 'observed',
                    details: det,
                  });
                  provided.mcpServers.push(cid);
                }
              }
            }
          }
        }

        const safePluginId = sanitizeUntrustedScalar(pluginKey, 120);
        const [, mpName] = safePluginId.split('@');
        const pDetails: PluginDetails = {
          pluginId: safePluginId,
          ...(mpName ? { marketplace: mpName } : {}),
          ...(version ? { version: sanitizeUntrustedScalar(version, 40) } : {}),
          ...(allVersions.length > 1 ? { cachedVersions: allVersions.map((v) => sanitizeUntrustedScalar(v, 40)) } : {}),
          installState: 'installed',
          providedComponentIds: provided,
        };
        inventory.push({
          id: `claude:plugin:${safePluginId}`,
          provider: 'claude',
          category: 'plugin',
          name: safePluginId,
          scope: 'user',
          sourcePath: manifestDisplay,
          lifecycle: makeLifecycle({
            installed: 'yes',
            declared: enabledPluginsMap.has(pluginKey),
            enabled: declaredEnabled,
            applicableToWorkspace: declaredEnabled === 'enabled' ? 'yes' : declaredEnabled === 'disabled' ? 'no' : 'unknown',
          }),
          footprint: {
            ...(manifestBytes !== undefined ? { staticFileBytes: manifestBytes } : {}),
            ...(manifestUtf8 !== undefined ? { staticUtf8Bytes: manifestUtf8 } : {}),
          },
          provenance: uncertainties.length > 0 ? 'partial' : 'observed',
          ...(uncertainties.length > 0 ? { uncertainties } : {}),
          details: pDetails,
        });
      }
    }
  }

  for (const [pluginKey, enabled] of enabledPluginsMap.entries()) {
    if (seenPluginIds.has(pluginKey)) continue;
    const safeKey = sanitizeUntrustedScalar(pluginKey, 120);
    inventory.push({
      id: `claude:plugin:${safeKey}`,
      provider: 'claude',
      category: 'plugin',
      name: safeKey,
      scope: 'user',
      sourcePath: sanitizeDisplayPath(path.join(configDir, 'settings.json'), displayOpts),
      lifecycle: makeLifecycle({
        installed: 'no',
        declared: true,
        enabled: enabled ? 'enabled' : 'disabled',
        applicableToWorkspace: 'unknown',
      }),
      footprint: {},
      provenance: 'observed',
      uncertainties: ['plugin_not_in_installed_plugins_registry'],
      details: {
        pluginId: safeKey,
        installState: 'declared_only',
        providedComponentIds: { skills: [], mcpServers: [], hooks: [], agents: [], commands: [] },
      } satisfies PluginDetails,
    });
  }

  for (const id of blockedPluginIds) globalPlugins.delete(id);

  // 7. On-demand runtime evidence collection
  const { runtime, runtimeFootprint, runtimeToolSchemas, runtimeVersion } = await collectClaudeRuntime(
    options,
    displayOpts,
    sources,
    inventory,
    diagnostics,
    internalMeta
  );
  if (runtimeFootprint.estimateCodePoints) {
    internalMeta.set('__runtime_estimate__', { ...internalMeta.get('__runtime_estimate__'), componentId: '__runtime_estimate__', runtimeSystemCodePoints: runtimeFootprint.estimateCodePoints.system, runtimeToolsCodePoints: runtimeFootprint.estimateCodePoints.tools });
    delete runtimeFootprint.estimateCodePoints;
  }
  if (runtimeVersion && !harnessVersion) harnessVersion = runtimeVersion;

  return {
    provider: 'claude',
    configuredModel, globalPlugins, claudeCountTokensUrl,
    ...(harnessVersion ? { harnessVersion } : {}),
    configRoots: [
      sanitizeDisplayPath(configDir, displayOpts),
      cjDisplay,
      ...(workspace ? ['<workspace>'] : []),
    ],
    harnessTrust,
    sources,
    inventory,
    internalMeta,
    runtime,
    runtimeFootprint,
    runtimeToolSchemas,
    missingSources,
    unsupportedFormats,
    limitations,
    diagnostics,
  };
}

async function collectClaudeRuntime(
  options: AuditOptions,
  displayOpts: { homeDir?: string; workspace?: string },
  staticSources: AuditSourceRecord[],
  inventory: AuditComponent[],
  diagnostics: AuditDiagnostic[],
  internalMeta: Map<string, InternalComponentMeta>
): Promise<{
  runtime: RuntimeAuditSection;
  runtimeFootprint: ObservedRuntimeFootprint;
  runtimeToolSchemas: Array<{ toolId: string; name: string; schemaSha256: string; source: string }>;
  runtimeVersion?: string;
}> {
  const emptyFootprint: ObservedRuntimeFootprint = {
    unit: 'serialized_json_utf8_bytes',
    provenance: 'unavailable',
    tokenAttribution: {
      status: 'unavailable',
      reason: 'Claude Code does not expose component-level token attribution; serialized JSON bytes are never converted heuristically to tokens.',
    },
  };

  let selection;
  try {
    selection = await selectClaudeSession({
      claudeConfigDir: options.claudeConfigDir,
      claudeJsonPath: options.claudeJsonPath,
      env: options.env,
      homeDir: options.homeDir,
      workspace: options.workspace,
      selectionPolicy: 'workspace_first',
      checkPidLiveness: options.checkPidLiveness,
    });
  } catch (err) {
    diagnostics.push({
      severity: 'warn',
      code: 'runtime_acquisition_error',
      provider: 'claude',
      message: `Claude Code runtime session selection failed (${(err as Error).name})`,
    });
    return {
      runtime: {
        status: 'unreadable',
        selectionReason: 'error',
        workspaceMatch: options.workspace ? 'unknown' : 'no_workspace_filter',
        ambiguous: false,
        filesRead: 0,
        configModifiedAfterSession: false,
        exposedTools: [],
        invokedTools: [],
        hookExecutions: [],
        executedSubagents: [],
        coverageNotes: ['Runtime session selection failed; static audit remains valid.'],
      },
      runtimeFootprint: emptyFootprint,
      runtimeToolSchemas: [],
    };
  }

  const transcriptSources = selection.sources.filter(
    (s) => s.kind === 'transcript' || s.kind === 'subagent_transcript' || s.kind === 'subagent_meta' || s.kind === 'runtime_session'
  );
  if (!selection.sessionId || transcriptSources.length === 0) {
    return {
      runtime: {
        status: 'no_session',
        selectionReason: selection.reason,
        workspaceMatch: options.workspace ? 'unknown' : 'no_workspace_filter',
        ambiguous: false,
        filesRead: 0,
        configModifiedAfterSession: false,
        exposedTools: [],
        invokedTools: [],
        hookExecutions: [],
        executedSubagents: [],
        coverageNotes: ['No Claude Code session transcripts found; static audit completed without runtime evidence.'],
      },
      runtimeFootprint: emptyFootprint,
      runtimeToolSchemas: [],
    };
  }

  const cursors = new SourceCursorStore();
  const state = createEmptyState();
  const evidence: Record<string, RuntimeEvidenceRecord> = {};
  const observations: Array<ObservationEnvelope<JsonObject>> = [];
  let filesRead = 0;
  let runtimeVersion: string | undefined;

  for (const src of transcriptSources) {
    if (src.kind === 'subagent_meta' || src.kind === 'runtime_session' || src.kind === 'claude_json_usage') {
      const snap = await readJsonSnapshot(src, cursors);
      if (snap.skippedUnchanged) continue;
      filesRead += 1;
      if (snap.data !== undefined) {
        const parsed =
          src.kind === 'subagent_meta'
            ? parseClaudeSubagentMeta(snap.data, snap.sourceRef, {
                parentSessionId: selection.sessionId,
                agentId: path.basename(src.path, '.meta.json').replace(/^agent-/, ''),
              })
            : src.kind === 'runtime_session'
              ? parseClaudeRuntimeSession(snap.data, snap.sourceRef)
              : parseClaudeCachedUsageUtilization(snap.data, snap.sourceRef);
        for (const o of parsed.observations) {
          observations.push(o);
          if (o.harnessVersion && !runtimeVersion) runtimeVersion = sanitizeUntrustedScalar(o.harnessVersion, 60);
        }
      }
      continue;
    }

    const subCtx = {
      parentSessionId: selection.sessionId,
      ...(src.kind === 'subagent_transcript'
        ? { agentId: path.basename(src.path, '.jsonl').replace(/^agent-/, '') }
        : {}),
      extractAuditDetails: true,
    };
    const res = await readJsonlSource(src, cursors, {
      onRecord: (rec, ref) => {
        const parsed = parseClaudeTranscriptRecord(rec.value, ref, rec.position, subCtx);
        for (const o of parsed.observations) {
          observations.push(o);
          if (o.harnessVersion && !runtimeVersion) runtimeVersion = sanitizeUntrustedScalar(o.harnessVersion, 60);
        }
      },
    });
    if (!res.skippedUnchanged) filesRead += 1;
  }

  reconcileObservations(state, evidence, observations);

  const declaredMcpNames = new Set(
    inventory.filter((c) => c.category === 'mcp_server').map((c) => (c.details as McpServerDetails).serverName)
  );

  interface ShapeDef {
    shapeHash: string;
    hasToolsField: boolean;
    toolsTotalBytes: number;
    tools: Array<{ name: string; loadingMode: 'eager' | 'deferred' | 'placeholder' | 'unknown'; schemaBytes: number; schemaCodePoints?: number; schemaSha256?: string }>;
    systemBlockBytes?: number[];
    systemCodePoints?: number;
    toolsTotalCodePoints?: number;
    sourceKey: string;
  }

  const shapesByHash = new Map<string, ShapeDef>();
  let latestShapeHash: string | undefined;
  let incompleteShapeCount = 0;
  const seenApiRequestIds = new Set<string>();
  const requestCountByShape = new Map<string, number>();
  let totalApiRequestsObserved = 0;
  let unmatchedShapeRequestsCount = 0;
  let latestRoutingModel: string | undefined;
  let contextManagementObserved = false;

  const seenToolUseIds = new Set<string>();
  const invokedMap = new Map<string, { name: string; count: number; attribution: ToolAttribution }>();
  const skillInvocations = new Map<string, number>();
  const pluginInvocations = new Map<string, number>();
  const toolsUsedCrossCheckSet = new Set<string>();

  const seenHookUuids = new Set<string>();
  const hookExecMap = new Map<string, { event: string; execBase?: string; executions: number; errors: number; prevented: number }>();

  // Pass 1: collect shapes first so request -> shape correlation works regardless of record order.
  for (const ev of Object.values(evidence)) {
    if (ev.details.kind !== 'api_request_shape') continue;
    const sh = asStr(ev.details.shapeHash);
    if (!sh) continue;
    latestShapeHash = sh;
    if (shapesByHash.has(sh)) continue;
    const hasToolsField = Array.isArray(ev.details.tools) && asNum(ev.details.toolsTotalBytes) !== undefined;
    if (!hasToolsField) incompleteShapeCount += 1;
    const rawTools = Array.isArray(ev.details.tools) ? ev.details.tools : [];
    const tools: ShapeDef['tools'] = [];
    for (const rt of rawTools) {
      const o = asObj(rt);
      const name = asStr(o?.name);
      if (!name) continue;
      const lm = asStr(o?.loadingMode);
      const loadingMode: 'eager' | 'deferred' | 'placeholder' | 'unknown' =
        lm === 'eager' || lm === 'deferred' || lm === 'placeholder' ? lm : 'unknown';
      tools.push({
        name: sanitizeUntrustedScalar(name, 100),
        loadingMode,
        schemaBytes: asNum(o?.schemaBytes) ?? 0,
        schemaCodePoints: asNum(o?.schemaCodePoints),
        ...(asStr(o?.schemaSha256) ? { schemaSha256: asStr(o?.schemaSha256) } : {}),
      });
    }
    const sysBlocks = Array.isArray(ev.details.systemBlockBytes)
      ? ev.details.systemBlockBytes.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
      : undefined;
    shapesByHash.set(sh, {
      shapeHash: sh,
      hasToolsField,
      toolsTotalBytes: asNum(ev.details.toolsTotalBytes) ?? 0,
      systemCodePoints: asNum(ev.details.systemCodePoints),
      toolsTotalCodePoints: asNum(ev.details.toolsTotalCodePoints),
      tools,
      ...(sysBlocks ? { systemBlockBytes: sysBlocks } : {}),
      sourceKey: ev.sourceKey,
    });
  }

  // Pass 2: api-request, tool_use, tools-used, stop_hook_summary
  for (const ev of Object.values(evidence)) {
    const kind = asStr(ev.details.kind);
    if (kind === 'api_request') {
      const reqKey = asStr(ev.details.id) ?? ev.nativeIds.requestId ?? asStr(ev.details.requestDigest) ?? ev.id;
      if (seenApiRequestIds.has(reqKey)) continue;
      seenApiRequestIds.add(reqKey);
      totalApiRequestsObserved += 1;

      const sh = asStr(ev.details.shapeHash);
      if (sh && shapesByHash.has(sh)) {
        requestCountByShape.set(sh, (requestCountByShape.get(sh) ?? 0) + 1);
      } else {
        unmatchedShapeRequestsCount += 1;
      }

      const rp = asObj(ev.details.routingParams);
      if (rp) {
        if (asStr(rp.model)) latestRoutingModel = sanitizeUntrustedScalar(asStr(rp.model)!, 80);
        if (rp.hasContextManagement === true) contextManagementObserved = true;
      }
    } else if (kind === 'tool_use') {
      const toolName = sanitizeUntrustedScalar(asStr(ev.details.toolName) ?? 'unknown', 100);
      const tuId = asStr(ev.details.toolUseId) ?? ev.nativeIds.toolUseId;
      const dedupKey = tuId ?? `${ev.nativeIds.messageId ?? ev.nativeIds.requestId ?? ev.sourceKey}:${toolName}:${ev.id}`;
      if (seenToolUseIds.has(dedupKey)) continue;
      seenToolUseIds.add(dedupKey);

      const rawAttr = asObj(ev.details.attribution);
      const nativeAttr = rawAttr
        ? {
            mcpServer: asStr(rawAttr.attributionMcpServer),
            plugin: asStr(rawAttr.attributionPlugin),
            skill: asStr(rawAttr.attributionSkill),
          }
        : undefined;
      if (nativeAttr?.skill) {
        const sk = sanitizeUntrustedScalar(nativeAttr.skill, 100);
        skillInvocations.set(sk, (skillInvocations.get(sk) ?? 0) + 1);
      }
      if (nativeAttr?.plugin) {
        const pl = sanitizeUntrustedScalar(nativeAttr.plugin, 100);
        pluginInvocations.set(pl, (pluginInvocations.get(pl) ?? 0) + 1);
      }

      const attr = matchMcpAttribution(toolName, undefined, declaredMcpNames, nativeAttr);
      const prev = invokedMap.get(toolName);
      if (prev) {
        prev.count += 1;
        if (prev.attribution.kind === 'unattributed' && attr.kind !== 'unattributed') prev.attribution = attr;
      } else {
        invokedMap.set(toolName, { name: toolName, count: 1, attribution: attr });
      }
    } else if (kind === 'tools_used') {
      const list = Array.isArray(ev.details.tools) ? ev.details.tools : [];
      for (const t of list) if (typeof t === 'string') toolsUsedCrossCheckSet.add(sanitizeUntrustedScalar(t, 100));
    } else if (kind === 'stop_hook_summary') {
      const hKey = ev.nativeIds.uuid ?? ev.id;
      if (seenHookUuids.has(hKey)) continue;
      seenHookUuids.add(hKey);
      const infos = Array.isArray(ev.details.hookInfos) ? ev.details.hookInfos : [];
      const errCount = Array.isArray(ev.details.hookErrors) ? ev.details.hookErrors.length : 0;
      const prevented = ev.details.preventedContinuation === true ? 1 : 0;
      if (infos.length === 0) {
        const k = 'Stop:unknown';
        const cur = hookExecMap.get(k) ?? { event: 'Stop', executions: 0, errors: 0, prevented: 0 };
        cur.executions += asNum(ev.details.hookCount) ?? 1;
        cur.errors += errCount;
        cur.prevented += prevented;
        hookExecMap.set(k, cur);
      } else {
        for (const rawInfo of infos) {
          const info = asObj(rawInfo);
          const execBase = asStr(info?.command) ? sanitizeExecutableBasename(asStr(info?.command)!) : undefined;
          const k = `Stop:${execBase ?? 'unknown'}`;
          const cur = hookExecMap.get(k) ?? { event: 'Stop', execBase, executions: 0, errors: 0, prevented: 0 };
          cur.executions += 1;
          cur.errors += errCount;
          cur.prevented += prevented;
          hookExecMap.set(k, cur);
        }
      }
    }
  }

  // Aggregate exposed tools across distinct shapes and correlated API requests.
  const exposedToolAgg = new Map<
    string,
    {
      name: string;
      modes: Set<'eager' | 'deferred' | 'placeholder' | 'unknown'>;
      shapeCount: number;
      requestCount: number;
      minBytes: number;
      maxBytes: number;
      latestBytes: number;
      cumulativeBytes: number;
      attribution: ToolAttribution;
    }
  >();
  const runtimeToolSchemas: Array<{ toolId: string; name: string; schemaSha256: string; source: string }> = [];
  const seenSchemaPair = new Set<string>();

  let minShapeTotal = Infinity;
  let maxShapeTotal = 0;
  let latestShapeTotal = 0;
  let cumulativeToolsExposureBytes = 0;
  let matchedRequestsTotal = 0;

  for (const shape of shapesByHash.values()) {
    const reqs = requestCountByShape.get(shape.shapeHash) ?? 0;
    if (shape.hasToolsField) {
      matchedRequestsTotal += reqs;
      cumulativeToolsExposureBytes += shape.toolsTotalBytes * reqs;
      minShapeTotal = Math.min(minShapeTotal, shape.toolsTotalBytes);
      maxShapeTotal = Math.max(maxShapeTotal, shape.toolsTotalBytes);
      if (shape.shapeHash === latestShapeHash) latestShapeTotal = shape.toolsTotalBytes;
    }

    for (const t of shape.tools) {
      const invokedInfo = invokedMap.get(t.name);
      const attr = invokedInfo?.attribution ?? matchMcpAttribution(t.name, undefined, declaredMcpNames);
      const cur = exposedToolAgg.get(t.name);
      if (cur) {
        cur.modes.add(t.loadingMode);
        cur.shapeCount += 1;
        cur.requestCount += reqs;
        cur.minBytes = Math.min(cur.minBytes, t.schemaBytes);
        cur.maxBytes = Math.max(cur.maxBytes, t.schemaBytes);
        if (shape.shapeHash === latestShapeHash) cur.latestBytes = t.schemaBytes;
        cur.cumulativeBytes += t.schemaBytes * reqs;
      } else {
        exposedToolAgg.set(t.name, {
          name: t.name,
          modes: new Set([t.loadingMode]),
          shapeCount: 1,
          requestCount: reqs,
          minBytes: t.schemaBytes,
          maxBytes: t.schemaBytes,
          latestBytes: t.schemaBytes,
          cumulativeBytes: t.schemaBytes * reqs,
          attribution: attr,
        });
      }
      if (t.schemaSha256 && !seenSchemaPair.has(`${t.name}|${t.schemaSha256}`)) {
        seenSchemaPair.add(`${t.name}|${t.schemaSha256}`);
        runtimeToolSchemas.push({
          toolId: `claude:runtime_tool:${t.name}`,
          name: t.name,
          schemaSha256: t.schemaSha256,
          source: shape.sourceKey,
        });
      }
    }
  }

  // Subagents executed from `subagent_meta` lifecycle events + subagent sessions
  const subagentAgg = new Map<string, { agentType: string; isBuiltIn?: boolean; count: number; models: Set<string> }>();
  for (const lc of Object.values(state.lifecycleEvents)) {
    if (lc.kind !== 'subagent_meta') continue;
    const at = sanitizeUntrustedScalar(asStr(lc.details.agentType) ?? 'unnamed_subagent', 80);
    const cur = subagentAgg.get(at) ?? {
      agentType: at,
      ...(typeof lc.details.isBuiltIn === 'boolean' ? { isBuiltIn: lc.details.isBuiltIn } : {}),
      count: 0,
      models: new Set<string>(),
    };
    cur.count += 1;
    if (asStr(lc.details.model)) cur.models.add(sanitizeUntrustedScalar(asStr(lc.details.model)!, 80));
    subagentAgg.set(at, cur);
  }

  const exposedTools: RuntimeExposedToolSummary[] = [...exposedToolAgg.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => ({
      name: e.name,
      loadingModes: [...e.modes].sort() as RuntimeExposedToolSummary['loadingModes'],
      exposedInShapeCount: e.shapeCount,
      ...(totalApiRequestsObserved > 0 ? { exposedInRequestCount: e.requestCount } : {}),
      definitionBytes: { min: e.minBytes, max: e.maxBytes, latest: e.latestBytes },
      ...(e.cumulativeBytes > 0 ? { derivedCumulativeExposureBytes: e.cumulativeBytes } : {}),
      attribution: e.attribution,
    }));

  const invokedTools: RuntimeInvokedToolSummary[] = [...invokedMap.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .map((i) => ({
      name: i.name,
      invocationCount: i.count,
      deduplicationKey: 'toolUseId',
      ...(toolsUsedCrossCheckSet.size > 0 ? { inToolsUsedCrossCheck: toolsUsedCrossCheckSet.has(i.name) } : {}),
      attribution: i.attribution,
    }));

  const hookExecutions: RuntimeHookSummary[] = [...hookExecMap.values()]
    .sort((a, b) => b.executions - a.executions)
    .map((h) => ({
      event: h.event,
      ...(h.execBase ? { executableBasename: h.execBase } : {}),
      executionCount: h.executions,
      errorCount: h.errors,
      preventedContinuationCount: h.prevented,
    }));

  const executedSubagents: RuntimeSubagentSummary[] = [...subagentAgg.values()]
    .sort((a, b) => b.count - a.count || a.agentType.localeCompare(b.agentType))
    .map((s) => ({
      agentType: s.agentType,
      ...(s.isBuiltIn !== undefined ? { isBuiltIn: s.isBuiltIn } : {}),
      spawnCount: s.count,
      modelsObserved: [...s.models].sort(),
    }));

  // Latest shape counts by loadingMode
  const latestShape = latestShapeHash ? shapesByHash.get(latestShapeHash) : undefined;
  if (latestShape) recordToolEstimate(latestShape.tools.map(t => ({ name: t.name, codePoints: t.schemaCodePoints })), inventory, internalMeta);
  let eagerCount = 0;
  let deferredCount = 0;
  let placeholderCount = 0;
  let unknownModeCount = 0;
  if (latestShape) {
    for (const t of latestShape.tools) {
      if (t.loadingMode === 'eager') eagerCount += 1;
      else if (t.loadingMode === 'deferred') deferredCount += 1;
      else if (t.loadingMode === 'placeholder') placeholderCount += 1;
      else unknownModeCount += 1;
    }
  }

  // Determine workspace match BEFORE correlating runtime evidence onto workspace-scoped config.
  const primarySession = state.sessions[`claude:${selection.sessionId}`] ?? Object.values(state.sessions)[0];
  const sessionWorkspace = selection.workspace ?? primarySession?.workspace;
  const workspaceMatch: RuntimeAuditSection['workspaceMatch'] = !options.workspace
    ? 'no_workspace_filter'
    : sessionWorkspace
      ? sameFsPath(sessionWorkspace, options.workspace)
        ? 'matched'
        : 'mismatched'
      : 'unknown';

  // Correlate runtime findings back onto inventory conservatively (skip workspace-scoped correlation on mismatch).
  const latestSystemObserved = Boolean(latestShape?.systemBlockBytes && latestShape.systemBlockBytes.length > 0);
  for (const comp of inventory) {
    const isWorkspaceScoped = comp.scope === 'workspace' || comp.scope === 'workspace_local';
    if (workspaceMatch === 'mismatched' && isWorkspaceScoped) {
      comp.uncertainties = [...new Set([...(comp.uncertainties ?? []), 'runtime_session_workspace_mismatch'])];
      continue;
    }
    if (comp.category === 'mcp_server') {
      const md = comp.details as McpServerDetails;
      const matchedExposed = exposedTools.filter((t) => t.attribution.mcpServer === md.serverName);
      const matchedInvoked = invokedTools.filter((t) => t.attribution.mcpServer === md.serverName);
      const toolNames = new Set([...matchedExposed.map((t) => t.name), ...matchedInvoked.map((t) => t.name)]);
      if (toolNames.size > 0) md.observedToolNames = [...toolNames].sort();
      const modes = new Set<string>();
      for (const e of matchedExposed) for (const m of e.loadingModes) modes.add(m);
      if (matchedExposed.length > 0) {
        const modeSummary = summarizeLoadingModes(modes);
        comp.lifecycle.exposedToModel = modeSummary;
        md.loadingMode = modeSummary;
        md.runtimeAvailable = 'observed';
        comp.footprint.runtimeSchemaBytes = matchedExposed.reduce((acc, t) => acc + (t.definitionBytes?.latest ?? 0), 0);
      } else if (shapesByHash.size > 0) {
        comp.lifecycle.exposedToModel = 'not_observed';
      }
      if (matchedInvoked.length > 0) {
        comp.lifecycle.invokedInRuntime = 'observed';
        md.runtimeAvailable = 'observed';
      } else {
        comp.lifecycle.invokedInRuntime = 'not_observed';
      }
    } else if (comp.category === 'skill') {
      const sd = comp.details as SkillDetails;
      const count = skillInvocations.get(comp.name) ?? skillInvocations.get(sd.skillId) ?? 0;
      sd.invocationCount = count;
      comp.lifecycle.invokedInRuntime = count > 0 ? 'observed' : 'not_observed';
    } else if (comp.category === 'plugin') {
      const pd = comp.details as PluginDetails;
      const shortName = pd.pluginId.split('@')[0]!;
      const count = pluginInvocations.get(pd.pluginId) ?? pluginInvocations.get(shortName) ?? 0;
      comp.lifecycle.invokedInRuntime = count > 0 ? 'observed' : 'not_observed';
    } else if (comp.category === 'hook') {
      const hd = comp.details as HookDetails;
      if (hd.event === 'Stop' && hd.actionExecutableBasename) {
        const matched = hookExecutions.find((h) => h.event === 'Stop' && h.executableBasename === hd.actionExecutableBasename);
        if (matched) {
          hd.observedExecutionCount = matched.executionCount;
          hd.observedErrorCount = matched.errorCount;
          comp.lifecycle.invokedInRuntime = 'observed';
        } else {
          comp.lifecycle.invokedInRuntime = 'not_observed';
        }
      }
    } else if (comp.category === 'agent') {
      const ad = comp.details as AgentDetails;
      const sub = subagentAgg.get(ad.agentId);
      if (sub) {
        ad.observedSpawnCount = sub.count;
        comp.lifecycle.invokedInRuntime = 'observed';
      } else {
        comp.lifecycle.invokedInRuntime = 'not_observed';
      }
    } else if (comp.category === 'instruction_file' && latestSystemObserved) {
      (comp.details as InstructionFileDetails).runtimeInclusion = 'system_bytes_observed_only';
    } else if (comp.category === 'provider_routing') {
      const rd = comp.details as ProviderRoutingDetails;
      if (workspaceMatch !== 'mismatched') {
        if (latestRoutingModel ?? primarySession?.primaryModel) rd.runtimeObservedModel = latestRoutingModel ?? primarySession?.primaryModel;
        if (contextManagementObserved) rd.contextManagementObserved = true;
      }
    }
  }

  // Record runtime-only executed subagents without matching static definitions.
  const staticAgentNames = new Set(inventory.filter((c) => c.category === 'agent').map((c) => (c.details as AgentDetails).agentId));
  for (const sub of executedSubagents) {
    if (staticAgentNames.has(sub.agentType)) continue;
    inventory.push({
      id: `claude:agent:runtime_only:${sub.agentType}`,
      provider: 'claude',
      category: 'agent',
      name: sub.agentType,
      scope: 'user',
      sourcePath: sanitizeDisplayPath(transcriptSources[0]!.path, displayOpts),
      lifecycle: makeLifecycle({
        discovered: true,
        installed: sub.isBuiltIn ? 'yes' : 'unknown',
        declared: false,
        enabled: 'unknown',
        applicableToWorkspace: workspaceMatch === 'mismatched' ? 'unknown' : 'yes',
        exposedToModel: 'unknown',
        invokedInRuntime: 'observed',
      }),
      footprint: {},
      provenance: 'observed',
      details: {
        agentId: sub.agentType,
        definitionOrigin: 'runtime_observed_only',
        ...(sub.isBuiltIn !== undefined ? { isBuiltIn: sub.isBuiltIn } : {}),
        observedSpawnCount: sub.spawnCount,
        ...(sub.modelsObserved[0] ? { model: sub.modelsObserved[0] } : {}),
      } satisfies AgentDetails,
    });
  }

  // Time range & filesystem mtime skew check (skip mismatched workspace files)
  const firstObservedAt = primarySession?.startedAt;
  const lastObservedAt = primarySession?.lastActivityAt;
  const lastMs = toEpochMs(lastObservedAt);
  let configModifiedAfterSession = false;
  if (lastMs !== undefined) {
    for (const s of staticSources) {
      if (workspaceMatch === 'mismatched' && (s.scope === 'workspace' || s.scope === 'workspace_local')) continue;
      const sm = s.mtimeIso ? Date.parse(s.mtimeIso) : undefined;
      if (sm !== undefined && sm > lastMs) {
        configModifiedAfterSession = true;
        break;
      }
    }
  }

  const runtimeFootprint: ObservedRuntimeFootprint = {
    unit: 'serialized_json_utf8_bytes',
    provenance: shapesByHash.size > 0 ? 'observed' : 'unavailable',
    estimateCodePoints: { system: latestShape?.systemCodePoints, tools: latestShape?.hasToolsField ? latestShape.toolsTotalCodePoints : undefined },
    ...(shapesByHash.size > 0 ? { distinctShapesCount: shapesByHash.size } : {}),
    ...(totalApiRequestsObserved > 0 ? { totalApiRequestsObserved } : {}),
    ...(latestShape && latestShape.hasToolsField
      ? {
          exposedToolsLatestCount: latestShape.tools.length,
          exposedToolsEagerCount: eagerCount,
          exposedToolsDeferredCount: deferredCount,
          exposedToolsPlaceholderCount: placeholderCount,
          exposedToolsUnknownModeCount: unknownModeCount,
          singleShapeToolsBytes: {
            min: minShapeTotal === Infinity ? 0 : minShapeTotal,
            max: maxShapeTotal,
            latest: latestShapeTotal,
          },
        }
      : {}),
    ...(matchedRequestsTotal > 0
      ? {
          derivedCumulativeToolsExposureBytes: {
            value: cumulativeToolsExposureBytes,
            provenance: 'derived',
            matchedRequestsCount: matchedRequestsTotal,
          },
        }
      : {}),
    ...(latestShape?.systemBlockBytes
      ? {
          systemBlocksLatestBytes: {
            total: latestShape.systemBlockBytes.reduce((a, b) => a + b, 0),
            blockCount: latestShape.systemBlockBytes.length,
            perBlock: latestShape.systemBlockBytes,
          },
        }
      : {}),
    tokenAttribution: emptyFootprint.tokenAttribution,
  };

  const coverageNotes = [
    'Tool exposure counts distinguish distinct `api-request-shape` definitions (`exposedInShapeCount`) from correlated API requests (`exposedInRequestCount`).',
    '`DeferredToolPlaceholder` entries are classified separately as `placeholder` and do not represent full deferred tool definitions.',
    '`tools-used` is kept strictly as a session cross-check and never summed into `tool_use` invocation counts.',
    'Hook runtime summaries cover `system:stop_hook_summary`; PreToolUse/PostToolUse hook executions are not logged individually in transcripts.',
    'Serialized JSON UTF-8 bytes are not exact raw API payload sizes and are never converted to tokens.',
  ];
  if (incompleteShapeCount > 0) {
    coverageNotes.push(`${incompleteShapeCount} ` + '`api-request-shape` record(s) omitted a valid `tools` array and were excluded from tool footprint totals.');
  }
  if (workspaceMatch === 'mismatched') {
    coverageNotes.unshift(
      'Selected Claude Code session belongs to a different workspace than the audited workspace; runtime observations are reported separately and were NOT correlated to workspace-scoped config components.'
    );
  }

  return {
    runtime: {
      status: 'observed',
      sessionId: selection.sessionId,
      selectionReason: selection.reason,
      workspaceMatch,
      ambiguous: selection.ambiguous,
      filesRead,
      timeRange: { firstObservedAt, lastObservedAt },
      context: captureAuditContext(state, selection, observations, options, workspaceMatch),
      configModifiedAfterSession,
      ...(configModifiedAfterSession
        ? { configModifiedAfterSessionNote: 'At least one static config file has mtime > session lastActivityAt (filesystem timestamp discrepancy only; does not prove semantic config drift).' }
        : {}),
      ...(shapesByHash.size > 0 ? { distinctShapesCount: shapesByHash.size } : {}),
      ...(totalApiRequestsObserved > 0 ? { totalApiRequestsObserved } : {}),
      ...(unmatchedShapeRequestsCount > 0 ? { unmatchedShapeRequestsCount } : {}),
      exposedTools,
      invokedTools,
      ...(toolsUsedCrossCheckSet.size > 0 ? { toolsUsedCrossCheck: [...toolsUsedCrossCheckSet].sort() } : {}),
      hookExecutions,
      executedSubagents,
      coverageNotes,
    },
    runtimeFootprint,
    runtimeToolSchemas,
    runtimeVersion,
  };
}
