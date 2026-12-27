import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonlSource, SourceCursorStore } from '../acquisition/jsonl-reader.js';
import { isPathWithinRoot, normalizeFsPath, resolveCanonicalPath } from '../acquisition/paths.js';
import { asStr, type JsonObject, type ObservationEnvelope } from '../acquisition/types.js';
import { createEmptyState } from '../core/model.js';
import { reconcileObservations } from '../core/reconcile.js';
import { selectAntigravitySession } from '../core/session-monitor.js';
import { resolveAntigravityPaths } from '../providers/antigravity/discovery.js';
import {
  parseAntigravityTranscriptRecord,
  type AntigravityParseContext,
} from '../providers/antigravity/parser.js';
import type { CollectedProviderData } from './collect.js';
import { captureAuditContext } from './context.js';
import {
  asSafeObj,
  inspectPathSafe,
  parseJsonSafe,
  parseYamlFrontmatter,
  frontmatterDescription,
  readTextFileChecked,
  resolveAuthorizedRoots,
  sanitizeDisplayPath,
  sanitizeUntrustedScalar,
  sanitizeEndpoint,
  sanitizeExecutableBasename,
  sha256Canonical,
  sha256Text,
} from './readers.js';
import type {
  AgentDetails,
  AuditComponent,
  AuditDiagnostic,
  AuditOptions,
  AuditScope,
  AuditSourceRecord,
  HookDetails,
  InstructionFileDetails,
  InternalComponentMeta,
  McpServerDetails,
  PluginDetails,
  ProviderRoutingDetails,
  RuntimeAuditSection,
  SkillDetails,
} from './types.js';

const HOOK_EVENTS = [
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
] as const;

function sameFsPath(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const na = normalizeFsPath(path.resolve(a));
  const nb = normalizeFsPath(path.resolve(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** Collects static configuration + on-demand runtime evidence (`workspace_first`) for Antigravity. */
export async function collectAntigravityAudit(
  options: AuditOptions
): Promise<CollectedProviderData> {
  const homeDir = options.homeDir ?? os.homedir();
  const envObj = options.env ?? process.env;
  const workspace = options.workspace ? normalizeFsPath(path.resolve(options.workspace)) : undefined;
  const { agyDir, agyCliDir, configDir, roots } = resolveAntigravityPaths({
    agyDir: options.antigravityDir,
    agyCliDir: options.antigravityCliDir,
    configDir: options.antigravityConfigDir,
    homeDir,
    env: envObj,
  });
  const sharedAgentsDir = normalizeFsPath(path.join(homeDir, '.agents'));
  const displayOpts = { homeDir, workspace };
  const geminiSkills = path.join(homeDir, '.gemini', 'skills');
  const globalInstructions = ['AGENTS.md', 'GEMINI.md'].map(name => path.join(homeDir, '.gemini', name));
  const globalPlugins = new Set<string>();
  let configuredModel: string | undefined;

  const authorizedRoots = await resolveAuthorizedRoots([
    ...roots,
    configDir,
    sharedAgentsDir, geminiSkills, ...globalInstructions,
    ...(workspace ? [workspace] : []),
  ]);

  const configRoots = [configDir, ...roots, sharedAgentsDir]
    .filter((d) => fs.existsSync(d))
    .map((d) => sanitizeDisplayPath(d, displayOpts));

  const sources: AuditSourceRecord[] = [];
  const inventory: AuditComponent[] = [];
  const internalMeta = new Map<string, InternalComponentMeta>();
  const diagnostics: AuditDiagnostic[] = [];
  const missingSources: string[] = [];
  const unsupportedFormats: string[] = [];
  const limitations: string[] = [
    'Antigravity transcripts do not log hook executions; hook invocation counts are not observable at runtime.',
    'Individual instruction files (GEMINI.md, AGENTS.md, .agents/rules/*.md) are not attributable per-file in transcripts; exposure is not inferred from static presence.',
    'Local MCP schema cache files (~/.gemini/antigravity/mcp/<server>/*.json) indicate local availability only and do not prove eager model exposure.',
  ];

  // 1. Read ~/.gemini/config/config.json (plugin enable/disable overrides + routing metadata)
  const pluginEnabledOverride = new Map<string, boolean>();
  const routingEnvVarNames: string[] = [];
  for (const k of Object.keys(envObj)) {
    if ((k.startsWith('AGY_') || k.startsWith('GEMINI_')) && envObj[k] !== undefined && envObj[k] !== '') {
      routingEnvVarNames.push(k);
    }
  }
  routingEnvVarNames.sort();

  const configJsonPath = path.join(configDir, 'config.json');
  const configDisplay = sanitizeDisplayPath(configJsonPath, displayOpts);
  let workspaceTrustedInCli: boolean | undefined;

  const cfgRes = await readTextFileChecked(configJsonPath, authorizedRoots);
  if (cfgRes.ok && cfgRes.text !== undefined) {
    const parsed = parseJsonSafe(cfgRes.text);
    if (parsed.ok) {
      const root = asSafeObj(parsed.data);
      sources.push({ path: configDisplay, scope: 'user', kind: 'config_json', format: 'json', status: 'read', fileBytes: cfgRes.fileBytes });
      const pluginsMap = asSafeObj(root?.plugins);
      if (pluginsMap) {
        for (const [dirName, val] of Object.entries(pluginsMap)) {
          const po = asSafeObj(val);
          if (typeof po?.enabled === 'boolean') pluginEnabledOverride.set(dirName, po.enabled);
        }
      }
    } else {
      sources.push({ path: configDisplay, scope: 'user', kind: 'config_json', format: 'json', status: 'parse_error', fileBytes: cfgRes.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'antigravity', sourcePath: configDisplay, message: 'Malformed ~/.gemini/config/config.json' });
    }
  } else if (cfgRes.errorCode === 'ENOENT') {
    missingSources.push(configDisplay);
  }

  // 2. Read ~/.gemini/antigravity-cli/settings.json (sanitized trust + permission mode)
  const cliSettingsPath = path.join(agyCliDir, 'settings.json');
  const cliSettingsDisplay = sanitizeDisplayPath(cliSettingsPath, displayOpts);
  let permissionMode: string | undefined;
  const cliSetRes = await readTextFileChecked(cliSettingsPath, authorizedRoots);
  if (cliSetRes.ok && cliSetRes.text !== undefined) {
    const parsed = parseJsonSafe(cliSetRes.text);
    if (parsed.ok) {
      const root = asSafeObj(parsed.data);
      sources.push({ path: cliSettingsDisplay, scope: 'user', kind: 'cli_settings_json', format: 'json', status: 'read', fileBytes: cliSetRes.fileBytes });
      if (typeof root?.model === 'string' && root.model) configuredModel = sanitizeUntrustedScalar(root.model, 80);
      const perm = asSafeObj(root?.permission) ?? asSafeObj(root?.permissions);
      permissionMode = asStr(perm?.mode) ?? asStr(perm?.defaultMode);
      if (Array.isArray(root?.trustedWorkspaces) && workspace) {
        workspaceTrustedInCli = root.trustedWorkspaces.some(
          (w) => typeof w === 'string' && sameFsPath(w, workspace)
        );
      }
    } else {
      sources.push({ path: cliSettingsDisplay, scope: 'user', kind: 'cli_settings_json', format: 'json', status: 'parse_error', fileBytes: cliSetRes.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'antigravity', sourcePath: cliSettingsDisplay, message: 'Malformed antigravity-cli/settings.json' });
    }
  }

  // Helper: parse mcp_config.json into McpServer components
  const collectMcpFile = async (
    filePath: string,
    scope: AuditScope,
    originPluginId?: string,
    pluginEnabled: 'enabled' | 'disabled' | 'unknown' = 'enabled'
  ): Promise<string[]> => {
    const ids: string[] = [];
    const disp = sanitizeDisplayPath(filePath, displayOpts);
    const res = await readTextFileChecked(filePath, authorizedRoots);
    if (!res.ok || res.text === undefined) {
      if (res.errorCode === 'ENOENT' && !originPluginId) missingSources.push(disp);
      return ids;
    }
    const parsed = parseJsonSafe(res.text);
    if (!parsed.ok) {
      sources.push({ path: disp, scope, kind: 'mcp_config', format: 'json', status: 'parse_error', fileBytes: res.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'antigravity', sourcePath: disp, message: 'Malformed mcp_config.json' });
      return ids;
    }
    const root = asSafeObj(parsed.data);
    sources.push({ path: disp, scope, kind: 'mcp_config', format: 'json', status: 'read', fileBytes: res.fileBytes });
    const servers = asSafeObj(root?.mcpServers);
    if (!servers) return ids;
    for (const [serverName, rawSrv] of Object.entries(servers)) {
      const srv = asSafeObj(rawSrv);
      if (!srv) continue;
      const rawUrl = asStr(srv.url) ?? asStr(srv.serverUrl);
      const rawCmd = asStr(srv.command);
      const transport: McpServerDetails['transport'] = rawUrl ? 'http' : rawCmd ? 'stdio' : 'unknown';
      const urlSan = rawUrl ? sanitizeEndpoint(rawUrl) : undefined;
      const cmdBasename = rawCmd ? sanitizeExecutableBasename(rawCmd) : undefined;
      const argCount = Array.isArray(srv.args) ? srv.args.length : undefined;
      const envObjSrv = asSafeObj(srv.env);
      const envVarNames = envObjSrv ? Object.keys(envObjSrv).sort() : [];
      const headersObj = asSafeObj(srv.headers);
      const headerNames = headersObj ? Object.keys(headersObj).sort() : [];
      const enabledState =
        pluginEnabled === 'disabled'
          ? 'disabled'
          : srv.disabled === true || srv.enabled === false
            ? 'disabled'
            : 'enabled';

      const compId = `antigravity:mcp:${scope}:${originPluginId ?? 'root'}:${serverName}`;
      ids.push(compId);
      const details: McpServerDetails = {
        serverName,
        transport,
        ...(cmdBasename ? { commandBasename: cmdBasename } : {}),
        ...(argCount !== undefined ? { argCount } : {}),
        ...(urlSan?.origin ? { endpointOrigin: urlSan.origin } : {}),
        ...(urlSan?.hasStrippedParts ? { hasStrippedEndpointParts: true } : {}),
        envVarNames,
        headerNames,
        observedToolNames: [],
        // P6: never infer eager exposure from static config or local MCP cache.
        loadingMode: 'unknown',
        runtimeAvailable: 'unknown',
        hasOmittedSensitiveFields: envVarNames.length > 0 || headerNames.length > 0 || Boolean(urlSan?.hasStrippedParts),
        observableProjectionSha256: sha256Canonical({ serverName, transport, cmdBasename, origin: urlSan?.origin, envVarNames, headerNames }),
      };
      inventory.push({
        id: compId,
        provider: 'antigravity',
        category: 'mcp_server',
        name: serverName,
        scope,
        sourcePath: disp,
        ...(originPluginId ? { originPluginId } : {}),
        lifecycle: {
          discovered: true,
          installed: 'not_applicable',
          declared: true,
          enabled: enabledState,
          applicableToWorkspace: 'yes',
          exposedToModel: 'unknown',
          invokedInRuntime: 'not_observed',
        },
        footprint: {},
        provenance: 'observed',
        details,
      });
    }
    return ids;
  };

  // Helper: parse hooks.json
  const collectHooksFile = async (
    filePath: string,
    scope: AuditScope,
    origin: HookDetails['origin'],
    originPluginId?: string,
    pluginEnabled: 'enabled' | 'disabled' | 'unknown' = 'enabled'
  ): Promise<string[]> => {
    const ids: string[] = [];
    const disp = sanitizeDisplayPath(filePath, displayOpts);
    const res = await readTextFileChecked(filePath, authorizedRoots);
    if (!res.ok || res.text === undefined) return ids;
    const parsed = parseJsonSafe(res.text);
    if (!parsed.ok) {
      sources.push({ path: disp, scope, kind: 'hooks_json', format: 'json', status: 'parse_error', fileBytes: res.fileBytes });
      diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'antigravity', sourcePath: disp, message: 'Malformed hooks.json' });
      return ids;
    }
    const root = asSafeObj(parsed.data);
    sources.push({ path: disp, scope, kind: 'hooks_json', format: 'json', status: 'read', fileBytes: res.fileBytes });
    if (!root) return ids;
    for (const [hookName, rawSpec] of Object.entries(root)) {
      const spec = asSafeObj(rawSpec);
      if (!spec) continue;
      const hookEnabled =
        pluginEnabled === 'disabled'
          ? 'disabled'
          : spec.enabled === false
            ? 'disabled'
            : 'enabled';
      for (const evName of HOOK_EVENTS) {
        const evList = spec[evName];
        if (!Array.isArray(evList)) continue;
        evList.forEach((entry, idx) => {
          const eo = asSafeObj(entry);
          if (!eo) return;
          const matcher = asStr(eo.matcher);
          const handlers = Array.isArray(eo.hooks) ? eo.hooks : [eo];
          handlers.forEach((h, hIdx) => {
            const ho = asSafeObj(h);
            if (!ho) return;
            const cmd = asStr(ho.command);
            const exeBasename = cmd ? sanitizeExecutableBasename(cmd) : undefined;
            const compId = `antigravity:hook:${scope}:${originPluginId ?? 'root'}:${hookName}:${evName}:${idx}:${hIdx}`;
            ids.push(compId);
            const details: HookDetails = {
              event: evName,
              origin,
              ...(matcher ? { matcher } : {}),
              actionType: asStr(ho.type) === 'command' || cmd ? 'command' : 'unknown',
              ...(exeBasename ? { actionExecutableBasename: exeBasename } : {}),
              hasOmittedActionDetails: Boolean(cmd),
              observableProjectionSha256: sha256Canonical({ hookName, evName, matcher, exeBasename }),
            };
            inventory.push({
              id: compId,
              provider: 'antigravity',
              category: 'hook',
              name: `${hookName}:${evName}`,
              scope,
              sourcePath: disp,
              ...(originPluginId ? { originPluginId } : {}),
              lifecycle: {
                discovered: true,
                installed: 'not_applicable',
                declared: true,
                enabled: hookEnabled,
                applicableToWorkspace: 'yes',
                exposedToModel: 'not_observed',
                invokedInRuntime: 'not_observed',
              },
              footprint: {},
              provenance: 'observed',
              details,
            });
          });
        });
      }
    }
    return ids;
  };

  // Helper: collect skills from a `skills/` directory (realpath deduplicated)
  const seenSkillRealPaths = new Set<string>();
  const collectSkillsDir = async (
    skillsRoot: string,
    scope: AuditScope,
    originPluginId?: string,
    pluginEnabled: 'enabled' | 'disabled' | 'unknown' = 'enabled'
  ): Promise<string[]> => {
    const ids: string[] = [];
    if (!fs.existsSync(skillsRoot)) return ids;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(skillsRoot, { withFileTypes: true });
    } catch {
      return ids;
    }
    const rootDisp = sanitizeDisplayPath(skillsRoot, displayOpts);
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const skillDir = path.join(skillsRoot, e.name);
      const skillMd = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const realPath = await resolveCanonicalPath(skillMd);
      const realKey = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
      if (seenSkillRealPaths.has(realKey)) continue;
      seenSkillRealPaths.add(realKey);

      const isSymlink = e.isSymbolicLink();
      const externalSymlinkTarget = !authorizedRoots.some((r) => isPathWithinRoot(realPath, r));
      const disp = sanitizeDisplayPath(skillMd, displayOpts);
      const res = await readTextFileChecked(skillMd, authorizedRoots);
      if (!res.ok || res.text === undefined) continue;

      const fm = parseYamlFrontmatter(res.text);
      const skillName = asStr(fm.fields.name) ?? e.name;
      const compId = `antigravity:skill:${scope}:${originPluginId ?? 'root'}:${skillName}`;
      ids.push(compId);
      const details: SkillDetails = {
        skillId: skillName,
        definitionPath: disp,
        declaredRoot: rootDisp,
        isSymlink,
        externalSymlinkTarget,
        frontmatterPresent: fm.present,
        frontmatterSupported: fm.supported,
        ...(typeof fm.fields['disable-model-invocation'] === 'boolean' ? { disableModelInvocation: fm.fields['disable-model-invocation'] } : {}),
      };
      inventory.push({
        id: compId,
        provider: 'antigravity',
        category: 'skill',
        name: skillName,
        scope,
        sourcePath: disp,
        ...(originPluginId ? { originPluginId } : {}),
        lifecycle: {
          discovered: true,
          installed: 'yes',
          declared: true,
          enabled: pluginEnabled,
          applicableToWorkspace: 'yes',
          // Progressive disclosure: only metadata is injected by default.
          exposedToModel: 'deferred',
          invokedInRuntime: 'not_observed',
        },
        footprint: {
          staticFileBytes: res.fileBytes,
          staticUtf8Bytes: res.utf8Bytes,
        },
        provenance: 'observed',
        details,
      });
      const description = frontmatterDescription(res.text, fm);
      internalMeta.set(compId, {
        componentId: compId,
        textCodePoints: [...res.text].length,
        ...(description !== undefined
          ? {skillMetadataCodePoints: [...(typeof fm.fields.name === 'string' ? fm.fields.name : e.name), ...description].length} : {}),
        internalContentSha256: sha256Text(res.text),
        isSymlink,
        externalSymlinkTarget,
        declaredRoot: rootDisp,
      });
    }
    return ids;
  };

  // Helper: collect instruction / rule Markdown files (realpath deduplicated)
  const seenInstrRealPaths = new Set<string>();
  const collectInstructionFile = async (
    filePath: string,
    scope: AuditScope,
    applicability: InstructionFileDetails['applicability'],
    originPluginId?: string,
    pluginEnabled: 'enabled' | 'disabled' | 'unknown' = 'enabled'
  ): Promise<void> => {
    if (!fs.existsSync(filePath)) return;
    const realPath = await resolveCanonicalPath(filePath);
    const realKey = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
    if (seenInstrRealPaths.has(realKey)) return;
    seenInstrRealPaths.add(realKey);

    const disp = sanitizeDisplayPath(filePath, displayOpts);
    const res = await readTextFileChecked(filePath, authorizedRoots);
    if (!res.ok || res.text === undefined) return;
    sources.push({ path: disp, scope, kind: 'instruction_file', format: 'markdown', status: 'read', fileBytes: res.fileBytes });

    const name = path.basename(filePath);
    const compId = `antigravity:instruction:${scope}:${originPluginId ?? 'root'}:${disp}`;
    const details: InstructionFileDetails = {
      fileName: name,
      applicability,
      references: [],
      runtimeInclusion: 'not_directly_attributable',
    };
    inventory.push({
      id: compId,
      provider: 'antigravity',
      category: 'instruction_file',
      name,
      scope,
      sourcePath: disp,
      ...(originPluginId ? { originPluginId } : {}),
      lifecycle: {
        discovered: true,
        installed: 'not_applicable',
        declared: true,
        enabled: pluginEnabled,
        applicableToWorkspace: workspace ? 'yes' : 'unknown',
        // Never infer exposure from static file presence alone.
        exposedToModel: 'unknown',
        invokedInRuntime: 'unknown',
      },
      footprint: {
        staticFileBytes: res.fileBytes,
        staticUtf8Bytes: res.utf8Bytes,
      },
      provenance: 'observed',
      details,
    });
    internalMeta.set(compId, {
      componentId: compId,
      textCodePoints: [...res.text].length,
      internalContentSha256: sha256Text(res.text),
    });
  };

  // Helper: collect plugins from a `plugins/` directory
  const collectPluginsDir = async (pluginsRoot: string, scope: AuditScope): Promise<void> => {
    if (!fs.existsSync(pluginsRoot)) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(pluginsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const pDir = path.join(pluginsRoot, e.name);
      const manifestCandidates = [
        path.join(pDir, 'plugin.json'),
        path.join(pDir, '.antigravity-plugin', 'plugin.json'),
        path.join(pDir, '.gemini-plugin', 'plugin.json'),
      ];
      const manifestPath = manifestCandidates.find((p) => fs.existsSync(p));
      if (!manifestPath) continue;
      const disp = sanitizeDisplayPath(manifestPath, displayOpts);
      const res = await readTextFileChecked(manifestPath, authorizedRoots);
      if (!res.ok || res.text === undefined) continue;

      const parsed = parseJsonSafe(res.text);
      if (!parsed.ok) {
        sources.push({ path: disp, scope, kind: 'plugin_manifest', format: 'json', status: 'parse_error', fileBytes: res.fileBytes });
        diagnostics.push({ severity: 'warn', code: 'json_parse_error', provider: 'antigravity', sourcePath: disp, message: 'Malformed plugin.json' });
        continue;
      }
      const manifestObj: JsonObject | undefined = asSafeObj(parsed.data);
      sources.push({ path: disp, scope, kind: 'plugin_manifest', format: 'json', status: 'read', fileBytes: res.fileBytes });

      const pluginName = asStr(manifestObj?.name) ?? e.name;
      const override = pluginEnabledOverride.get(e.name);
      const enabled: 'enabled' | 'disabled' =
        override !== undefined
          ? override
            ? 'enabled'
            : 'disabled'
          : manifestObj?.disabled === true
            ? 'disabled'
            : 'enabled';

      const pluginId = 'antigravity:plugin:' + scope + ':' + e.name;
      if (scope === 'user' && enabled === 'enabled') globalPlugins.add(pluginId);
      const providedMcps = await collectMcpFile(path.join(pDir, 'mcp_config.json'), 'plugin', pluginId, enabled);
      const providedHooks = await collectHooksFile(path.join(pDir, 'hooks.json'), 'plugin', 'plugin', pluginId, enabled);
      const providedSkills = await collectSkillsDir(path.join(pDir, 'skills'), 'plugin', pluginId, enabled);

      const rulesDir = path.join(pDir, 'rules');
      if (fs.existsSync(rulesDir)) {
        try {
          for (const rf of await fs.promises.readdir(rulesDir)) {
            if (rf.toLowerCase().endsWith('.md')) {
              await collectInstructionFile(path.join(rulesDir, rf), 'plugin', 'user_global', pluginId, enabled);
            }
          }
        } catch {
          // Ignore unreadable rules dir.
        }
      }

      const details: PluginDetails = {
        pluginId: e.name,
        ...(asStr(manifestObj?.version) ? { version: asStr(manifestObj?.version) } : {}),
        installState: 'installed',
        providedComponentIds: {
          skills: providedSkills,
          mcpServers: providedMcps,
          hooks: providedHooks,
          agents: [],
          commands: [],
        },
      };
      inventory.push({
        id: pluginId,
        provider: 'antigravity',
        category: 'plugin',
        name: pluginName,
        scope,
        sourcePath: disp,
        lifecycle: {
          discovered: true,
          installed: 'yes',
          declared: true,
          enabled,
          applicableToWorkspace: 'yes',
          exposedToModel: 'not_observed',
          invokedInRuntime: 'not_observed',
        },
        footprint: { staticFileBytes: res.fileBytes, staticUtf8Bytes: res.utf8Bytes },
        provenance: 'observed',
        details,
      });
    }
  };

  // 3. Static discovery across workspace, global config, shared ~/.agents, and builtin skills
  for (const file of globalInstructions) await collectInstructionFile(file, 'user', 'user_global');
  await collectSkillsDir(geminiSkills, 'user');
  await collectMcpFile(path.join(configDir, 'mcp_config.json'), 'user');
  await collectHooksFile(path.join(configDir, 'hooks.json'), 'user', 'hooks_json');
  await collectPluginsDir(path.join(configDir, 'plugins'), 'user');
  await collectSkillsDir(path.join(configDir, 'skills'), 'user');
  await collectSkillsDir(path.join(sharedAgentsDir, 'skills'), 'user');
  // Both roots ship the same builtins: read only one, preferring the CLI's, to avoid false duplicates.
  const cliBuiltin = path.join(agyCliDir, 'builtin', 'skills');
  await collectSkillsDir(fs.existsSync(cliBuiltin) ? cliBuiltin : path.join(agyDir, 'builtin', 'skills'), 'user');

  if (workspace) {
    await collectInstructionFile(path.join(workspace, 'GEMINI.md'), 'workspace', 'workspace_root');
    await collectInstructionFile(path.join(workspace, 'AGENTS.md'), 'workspace', 'workspace_root');
    const wsAgents = path.join(workspace, '.agents');
    if (fs.existsSync(wsAgents)) {
      await collectHooksFile(path.join(wsAgents, 'hooks.json'), 'workspace', 'hooks_json');
      await collectPluginsDir(path.join(wsAgents, 'plugins'), 'workspace');
      await collectSkillsDir(path.join(wsAgents, 'skills'), 'workspace');
      const wsRules = path.join(wsAgents, 'rules');
      if (fs.existsSync(wsRules)) {
        try {
          for (const rf of await fs.promises.readdir(wsRules)) {
            if (rf.toLowerCase().endsWith('.md')) {
              await collectInstructionFile(path.join(wsRules, rf), 'workspace', 'conditional_paths');
            }
          }
        } catch {
          // Ignore unreadable rules dir.
        }
      }
    }
  }

  // Cached tool schemas describe local availability, not observed model exposure.
  const cacheRoot = path.join(agyDir, 'mcp');
  const cacheRootMeta = await inspectPathSafe(cacheRoot, authorizedRoots);
  let cacheTotal: number | undefined;
  if (cacheRootMeta.exists && cacheRootMeta.isDirectory && cacheRootMeta.withinAuthorizedRoot) {
    try {
      for (const dir of await fs.promises.readdir(cacheRoot, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        const matching = inventory.filter(c => c.category === 'mcp_server' && (c.details as McpServerDetails).serverName === dir.name);
        if (matching.length !== 1) continue;
        const folder = path.join(cacheRoot, dir.name);
        const folderMeta = await inspectPathSafe(folder, authorizedRoots);
        if (!folderMeta.withinAuthorizedRoot || !folderMeta.isDirectory) continue;
        let count: number | undefined;
        const seenNames = new Set<string>();
        for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const res = await readTextFileChecked(path.join(folder, entry.name), authorizedRoots);
          if (!res.ok || res.text === undefined) continue;
          const parsed = parseJsonSafe(res.text);
          if (!parsed.ok) continue;
          const obj = asSafeObj(parsed.data);
          const name = asStr(obj?.name);
          const description = asStr(obj?.description);
          const schema = obj?.parameters ?? obj?.input_schema ?? obj?.inputSchema;
          if (!name || (description === undefined && schema === undefined) || seenNames.has(name)) continue;
          seenNames.add(name);
          const definition = { name, ...(description !== undefined ? { description } : {}), ...(schema !== undefined ? { parameters: schema } : {}) };
          count = (count ?? 0) + [...JSON.stringify(definition)].length;
        }
        if (count !== undefined) {
          const id = matching[0]!.id;
          internalMeta.set(id, { ...internalMeta.get(id), componentId: id, localMcpCodePoints: count });
          cacheTotal = (cacheTotal ?? 0) + count;
        }
      }
    } catch { /* Missing or unreadable cache remains unknown. */ }
  }
  if (cacheTotal !== undefined) internalMeta.set('__local_mcp_estimate__', { componentId: '__local_mcp_estimate__', localMcpCodePoints: cacheTotal });

  // 4. Runtime evidence collection (`workspace_first` policy, strictly on-demand, ephemeral cursor)
  const runtime: RuntimeAuditSection = {
    status: 'no_session',
    selectionReason: 'none',
    workspaceMatch: workspace ? 'unknown' : 'no_workspace_filter',
    ambiguous: false,
    filesRead: 0,
    configModifiedAfterSession: false,
    exposedTools: [],
    invokedTools: [],
    hookExecutions: [],
    executedSubagents: [],
    coverageNotes: [],
  };

  const modelsObserved = new Set<string>();
  const invokedToolCounts = new Map<string, number>();
  const subagentsObserved = new Map<string, { spawnCount: number; models: Set<string> }>();

  try {
    const selection = await selectAntigravitySession({
      agyDir: options.antigravityDir,
      agyCliDir: options.antigravityCliDir,
      configDir: options.antigravityConfigDir,
      homeDir,
      env: envObj,
      workspace,
      selectionPolicy: 'workspace_first',
      nowMs: options.nowMs?.(),
    });

    if (selection.sessionId) {
      runtime.status = 'observed';
      runtime.sessionId = selection.sessionId;
      runtime.selectionReason = selection.reason;
      runtime.ambiguous = selection.ambiguous;
      if (selection.workspace && workspace) {
        runtime.workspaceMatch = sameFsPath(selection.workspace, workspace) ? 'matched' : 'mismatched';
      }

      const cursors = new SourceCursorStore();
      const contextObservations: ObservationEnvelope<JsonObject>[] = [];
      for (const src of selection.sources) {
        if (src.kind !== 'transcript') continue;
        runtime.filesRead += 1;
        const convId = src.logicalKey.replace(/^antigravity:transcript:/, '');
        const meta = selection.conversationMeta?.[convId];
        const isSub = Boolean(meta?.parentConversationId);
        const subKey = meta?.agentName ?? convId;
        if (isSub && !subagentsObserved.has(subKey)) {
          subagentsObserved.set(subKey, { spawnCount: 1, models: new Set() });
        } else if (isSub) {
          subagentsObserved.get(subKey)!.spawnCount += 1;
        }
        const ctx: AntigravityParseContext = {
          conversationId: convId,
          parentConversationId: meta?.parentConversationId,
          agentName: meta?.agentName,
          workspace: meta?.workspace,
          extractAuditDetails: true,
        };
        await readJsonlSource(src, cursors, {
          onRecord: (rec, ref) => {
            const obsList = parseAntigravityTranscriptRecord(rec.value, ref, rec.position, ctx);
            for (const o of obsList) {
              contextObservations.push(o);
              if (o.category === 'usage_point') {
                const m = asStr(o.payload.model);
                if (m) {
                  modelsObserved.add(m);
                  if (isSub) subagentsObserved.get(subKey)?.models.add(m);
                }
              } else if (o.category === 'runtime_evidence' && o.eventType === 'tool_call') {
                const name = asStr(o.payload.name);
                if (name) invokedToolCounts.set(name, (invokedToolCounts.get(name) ?? 0) + 1);
              }
            }
          },
        });
      }

      const contextState = createEmptyState();
      reconcileObservations(contextState, {}, contextObservations);
      runtime.context = captureAuditContext(contextState, selection, contextObservations, options, runtime.workspaceMatch);

      const invokedNames = [...invokedToolCounts.keys()].sort();
      runtime.invokedTools = invokedNames.map((name) => ({
        name,
        invocationCount: invokedToolCounts.get(name) ?? 0,
        deduplicationKey: `antigravity:tool:${name}`,
        attribution: { kind: 'unattributed' as const },
      }));
      runtime.executedSubagents = [...subagentsObserved.entries()].map(([agentType, info]) => ({
        agentType,
        spawnCount: info.spawnCount,
        modelsObserved: [...info.models].sort(),
      }));

      // Record observed runtime subagents as `agent` components.
      for (const [agentType, info] of subagentsObserved.entries()) {
        const agentDetails: AgentDetails = {
          agentId: agentType,
          definitionOrigin: 'runtime_observed_only',
          observedSpawnCount: info.spawnCount,
          ...(info.models.size > 0 ? { model: [...info.models][0] } : {}),
        };
        inventory.push({
          id: `antigravity:agent:runtime_only:${agentType}`,
          provider: 'antigravity',
          category: 'agent',
          name: agentType,
          scope: 'user',
          sourcePath: sanitizeDisplayPath(selection.sources[0]?.path ?? agyDir, displayOpts),
          lifecycle: {
            discovered: true,
            installed: 'not_applicable',
            declared: false,
            enabled: 'enabled',
            applicableToWorkspace: 'yes',
            exposedToModel: 'unknown',
            invokedInRuntime: 'observed',
          },
          footprint: {},
          provenance: 'observed',
          details: agentDetails,
        });
      }

      // Correlate invoked MCP tool names (`mcp_<server>_...` or `<server>__...`) to declared MCP servers.
      if (runtime.workspaceMatch !== 'mismatched') {
        for (const comp of inventory) {
          if (comp.category !== 'mcp_server') continue;
          const d = comp.details as McpServerDetails;
          const normSrv = d.serverName.toLowerCase().replace(/[^a-z0-9]/g, '_');
          const matchedTools = invokedNames.filter((t) => {
            const lt = t.toLowerCase();
            return (
              lt.startsWith(`mcp_${normSrv}_`) ||
              lt.startsWith(`${d.serverName.toLowerCase()}__`) ||
              lt.startsWith(`${normSrv}__`)
            );
          });
          if (matchedTools.length > 0) {
            d.observedToolNames = matchedTools;
            d.runtimeAvailable = 'observed';
            comp.lifecycle.invokedInRuntime = 'observed';
            for (const inv of runtime.invokedTools) {
              if (matchedTools.includes(inv.name)) {
                inv.attribution = { kind: 'mcp_prefix_match', mcpServer: d.serverName };
              }
            }
          }
        }
      } else {
        runtime.coverageNotes.push(
          'Selected Antigravity session belongs to a different workspace than the audited workspace; runtime observations were not correlated to workspace-scoped components.'
        );
      }

      if (selection.roleUnverified) {
        runtime.coverageNotes.push(
          'Subagent role attribution could not be verified (SQLite conversation_summaries.db unavailable).'
        );
      }
    } else {
      runtime.coverageNotes.push('No Antigravity sessions found; static audit completed without runtime evidence.');
    }
  } catch (err) {
    runtime.status = 'unreadable';
    diagnostics.push({
      severity: 'warn',
      code: 'runtime_acquisition_error',
      provider: 'antigravity',
      sourcePath: sanitizeDisplayPath(agyDir, displayOpts),
      message: `Antigravity runtime collection failed (${err instanceof Error ? err.name : 'Error'})`,
    });
  }

  // 5. Provider routing component
  const routingDetails: ProviderRoutingDetails = {
    modelOverrides: [],
    ...(permissionMode ? { permissionMode } : {}),
    routingEnvVarNames,
    ...(modelsObserved.size > 0 ? { runtimeObservedModel: [...modelsObserved][0] } : {}),
  };
  inventory.push({
    id: 'antigravity:routing:user',
    provider: 'antigravity',
    category: 'provider_routing',
    name: 'Antigravity Routing & Environment',
    scope: 'user',
    sourcePath: configDisplay,
    lifecycle: {
      discovered: true,
      installed: 'not_applicable',
      declared: true,
      enabled: 'enabled',
      applicableToWorkspace: 'yes',
      exposedToModel: 'not_observed',
      invokedInRuntime: modelsObserved.size > 0 ? 'observed' : 'not_observed',
    },
    footprint: {},
    provenance: 'observed',
    details: routingDetails,
  });

  return {
    provider: 'antigravity',
    configuredModel, globalPlugins,
    configRoots,
    harnessTrust: {
      status:
        workspaceTrustedInCli === true
          ? 'trusted'
          : workspaceTrustedInCli === false
            ? 'untrusted'
            : 'unknown',
      ...(workspaceTrustedInCli !== undefined ? { source: cliSettingsDisplay } : {}),
    },
    sources,
    inventory,
    internalMeta,
    runtime,
    runtimeFootprint: {
      unit: 'serialized_json_utf8_bytes',
      provenance: 'unavailable',
      // P6: local MCP cache is NOT runtime model exposure footprint.
      tokenAttribution: {
        status: 'unavailable',
        reason: 'Antigravity transcripts do not record full per-request system/tool prompt schema byte sizes.',
      },
    },
    runtimeToolSchemas: [],
    missingSources,
    unsupportedFormats,
    limitations,
    diagnostics,
  };
}
