import type { ProviderId } from '../acquisition/types.js';

export const AUDIT_REPORT_SCHEMA_VERSION = '0.1.0' as const;

export type AuditScope = 'managed' | 'user' | 'workspace' | 'workspace_local' | 'plugin';

export type ComponentCategory =
  | 'mcp_server'
  | 'skill'
  | 'plugin'
  | 'hook'
  | 'agent'
  | 'instruction_file'
  | 'provider_routing';

export type ProvenanceKind = 'observed' | 'derived' | 'partial' | 'unavailable';

export type ExposureState = 'eager' | 'deferred' | 'placeholder' | 'mixed' | 'not_observed' | 'unknown';

/** Seven independent component dimensions (never collapsed into a single enabled/active flag). */
export interface ComponentLifecycleState {
  discovered: boolean;
  installed: 'yes' | 'no' | 'not_applicable' | 'unknown';
  declared: boolean;
  enabled: 'enabled' | 'disabled' | 'unknown';
  applicableToWorkspace: 'yes' | 'no' | 'conditional' | 'unknown';
  exposedToModel: ExposureState;
  invokedInRuntime: 'observed' | 'not_observed' | 'unknown';
}

export interface ComponentFootprint {
  staticFileBytes?: number;
  staticUtf8Bytes?: number;
  runtimeSchemaBytes?: number;
}

export interface McpServerDetails {
  serverName: string;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  commandBasename?: string;
  argCount?: number;
  endpointOrigin?: string;
  hasStrippedEndpointParts?: boolean;
  envVarNames: string[];
  headerNames: string[];
  required?: boolean;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
  declaredToolNames?: string[];
  observedToolNames: string[];
  loadingMode: ExposureState;
  runtimeAvailable: 'observed' | 'not_observed' | 'unknown';
  hasOmittedSensitiveFields: boolean;
  /** SHA-256 of the sanitized observable projection only (never computed over secrets or raw args). */
  observableProjectionSha256?: string;
}

export interface SkillDetails {
  skillId: string;
  definitionPath: string;
  declaredRoot: string;
  isSymlink: boolean;
  externalSymlinkTarget: boolean;
  frontmatterPresent: boolean;
  frontmatterSupported: boolean;
  disableModelInvocation?: boolean;
  allowedToolsCount?: number;
  modelOverride?: string;
  companionFilesCount?: number;
  companionFilesBytes?: number;
  invocationCount?: number;
}

export interface PluginDetails {
  pluginId: string;
  marketplace?: string;
  version?: string;
  cachedVersions?: string[];
  installState: 'installed' | 'cached_only' | 'declared_only';
  runtimeDisabled?: boolean;
  providedComponentIds: {
    skills: string[];
    mcpServers: string[];
    hooks: string[];
    agents: string[];
    commands: string[];
  };
}

export interface HookDetails {
  event: string;
  origin: 'settings' | 'hooks_json' | 'plugin' | 'codex_notify';
  matcher?: string;
  actionType: 'command' | 'prompt' | 'agent' | 'http' | 'unknown';
  actionExecutableBasename?: string;
  hasOmittedActionDetails: boolean;
  /** SHA-256 of the sanitized observable hook projection only (never raw command args/prompts). */
  observableProjectionSha256?: string;
  codexTrusted?: boolean;
  observedExecutionCount?: number;
  observedErrorCount?: number;
}

export interface AgentDetails {
  agentId: string;
  definitionOrigin: 'static_definition' | 'runtime_observed_only';
  isBuiltIn?: boolean;
  model?: string;
  reasoningEffort?: string;
  maxTurns?: number;
  declaredToolsCount?: number;
  observedSpawnCount?: number;
}

export interface InstructionReference {
  rawTarget: string;
  withinAuthorizedRoot: boolean;
  exists?: boolean;
}

export interface InstructionFileDetails {
  fileName: string;
  applicability:
    | 'user_global'
    | 'workspace_root'
    | 'workspace_local'
    | 'override'
    | 'conditional_paths'
    | 'unknown';
  pathPatterns?: string[];
  references: InstructionReference[];
  runtimeInclusion: 'not_directly_attributable' | 'system_bytes_observed_only';
}

export interface ProviderRoutingDetails {
  configuredProvider?: string;
  configuredModel?: string;
  reasoningEffort?: string;
  modelOverrides: Array<{ scope: AuditScope; model?: string; effort?: string }>;
  customEndpoint?: { hasCustomBaseUrl: boolean; origin?: string; scope: AuditScope };
  sandboxMode?: string;
  approvalPolicy?: string;
  permissionMode?: string;
  routingEnvVarNames: string[];
  runtimeObservedModel?: string;
  runtimeObservedEffort?: string;
  contextManagementObserved?: boolean;
}

export type ComponentDetails =
  | McpServerDetails
  | SkillDetails
  | PluginDetails
  | HookDetails
  | AgentDetails
  | InstructionFileDetails
  | ProviderRoutingDetails;

export interface AuditComponent<TDetails = ComponentDetails> {
  id: string;
  provider: ProviderId;
  category: ComponentCategory;
  name: string;
  scope: AuditScope;
  originPluginId?: string;
  sourcePath: string;
  canonicalPath?: string;
  lifecycle: ComponentLifecycleState;
  footprint: ComponentFootprint;
  provenance: 'observed' | 'derived' | 'partial';
  uncertainties?: string[];
  details: TDetails;
}

export type AuditSourceStatus =
  | 'read'
  | 'missing'
  | 'unreadable'
  | 'blocked_sensitive'
  | 'parse_error'
  | 'external_boundary';

export interface AuditSourceRecord {
  path: string;
  canonicalPath?: string;
  scope: AuditScope;
  kind: string;
  format: 'json' | 'toml' | 'markdown' | 'jsonl' | 'text' | 'directory';
  status: AuditSourceStatus;
  fileBytes?: number;
  mtimeIso?: string;
}

export type OverlapKind =
  | 'exact_content_duplicate'
  | 'verified_structural_equivalence'
  | 'identifier_collision'
  | 'partial_overlap'
  | 'possible_override';

export interface OverlapFinding {
  id: string;
  kind: OverlapKind;
  criterion: string;
  projectionScope:
    | 'full_content'
    | 'full_structural_schema'
    | 'observable_sanitized_projection_only'
    | 'identifier_only';
  category: ComponentCategory | 'runtime_tool';
  componentIds: string[];
  sources: string[];
  note: string;
}

export interface StaticFilesystemFootprint {
  unit: 'bytes';
  provenance: 'observed' | 'partial';
  uniqueFilesCount: number;
  symlinkEntriesCount: number;
  externalSymlinkCount: number;
  uniqueFileBytes: number;
  uniqueUtf8Bytes: number;
  skillMainDefinitionBytes: number;
  skillCompanionFilesBytes: number;
  byCategory: Record<string, { uniqueFiles: number; fileBytes: number; utf8Bytes: number }>;
  byScope: Record<string, { uniqueFiles: number; fileBytes: number; utf8Bytes: number }>;
}

export interface DeclaredConfigurationFootprint {
  unit: 'count_and_utf8_bytes';
  provenance: 'observed' | 'partial';
  totalComponents: number;
  standaloneComponents: number;
  pluginProvidedComponents: number;
  byCategory: Record<string, number>;
  byScope: Record<string, number>;
  byEnabledState: { enabled: number; disabled: number; unknown: number };
  instructionFilesUtf8BytesByScope: Record<string, number>;
  skillDefinitionsUtf8Bytes: number;
  agentDefinitionsUtf8Bytes: number;
}

export interface ObservedRuntimeFootprint {
  unit: 'serialized_json_utf8_bytes';
  provenance: ProvenanceKind;
  distinctShapesCount?: number;
  totalApiRequestsObserved?: number;
  exposedToolsLatestCount?: number;
  exposedToolsEagerCount?: number;
  exposedToolsDeferredCount?: number;
  exposedToolsPlaceholderCount?: number;
  exposedToolsUnknownModeCount?: number;
  singleShapeToolsBytes?: { min: number; max: number; latest: number };
  derivedCumulativeToolsExposureBytes?: {
    value: number;
    provenance: 'derived';
    matchedRequestsCount: number;
  };
  systemBlocksLatestBytes?: { total: number; blockCount: number; perBlock: number[] };
  codexAdditionalToolsCount?: number;
  codexAdditionalToolsSchemaBytes?: number;
  codexBaseInstructionsBytes?: number;
  tokenAttribution: { status: 'unavailable'; reason: string };
}

export interface FootprintSummary {
  staticFilesystem: StaticFilesystemFootprint;
  declaredConfiguration: DeclaredConfigurationFootprint;
  observedRuntime: ObservedRuntimeFootprint;
}

export interface ToolAttribution {
  kind: 'native_attribution' | 'mcp_prefix_match' | 'unattributed';
  mcpServer?: string;
  plugin?: string;
  skill?: string;
}

export interface RuntimeExposedToolSummary {
  name: string;
  namespace?: string;
  loadingModes: Array<'eager' | 'deferred' | 'placeholder' | 'unknown'>;
  exposedInShapeCount: number;
  exposedInRequestCount?: number;
  definitionBytes?: { min: number; max: number; latest: number };
  derivedCumulativeExposureBytes?: number;
  attribution: ToolAttribution;
}

export interface RuntimeInvokedToolSummary {
  name: string;
  namespace?: string;
  invocationCount: number;
  deduplicationKey: string;
  inToolsUsedCrossCheck?: boolean;
  attribution: ToolAttribution;
}

export interface RuntimeHookSummary {
  event: string;
  executableBasename?: string;
  executionCount: number;
  errorCount: number;
  preventedContinuationCount: number;
}

export interface RuntimeSubagentSummary {
  agentType: string;
  isBuiltIn?: boolean;
  spawnCount: number;
  modelsObserved: string[];
}

export interface RuntimeAuditSection {
  status: 'observed' | 'no_session' | 'unreadable';
  sessionId?: string;
  selectionReason: string;
  workspaceMatch: 'matched' | 'mismatched' | 'no_workspace_filter' | 'unknown';
  ambiguous: boolean;
  filesRead: number;
  timeRange?: {
    firstObservedAt?: string | number;
    lastObservedAt?: string | number;
  };
  /** Pure filesystem mtime discrepancy (static config mtime > session last activity); not proof of semantic drift. */
  configModifiedAfterSession: boolean;
  configModifiedAfterSessionNote?: string;
  distinctShapesCount?: number;
  totalApiRequestsObserved?: number;
  unmatchedShapeRequestsCount?: number;
  exposedTools: RuntimeExposedToolSummary[];
  invokedTools: RuntimeInvokedToolSummary[];
  toolsUsedCrossCheck?: string[];
  hookExecutions: RuntimeHookSummary[];
  executedSubagents: RuntimeSubagentSummary[];
  coverageNotes: string[];
}

export type AuditDiagnosticCode =
  | 'sensitive_path_blocked'
  | 'external_symlink_boundary'
  | 'toml_parse_error'
  | 'json_parse_error'
  | 'yaml_frontmatter_unsupported'
  | 'source_unreadable'
  | 'runtime_acquisition_error'
  | 'trust_unknown';

export interface AuditDiagnostic {
  severity: 'info' | 'warn' | 'error';
  code: AuditDiagnosticCode;
  provider: ProviderId;
  sourcePath?: string;
  message: string;
}

export interface ProviderTrustEvidence {
  status: 'trusted' | 'untrusted' | 'unknown';
  source?: string;
  declaredValue?: string;
}

export interface ProviderAuditSection {
  provider: ProviderId;
  harnessVersion?: string;
  configRoots: string[];
  harnessTrust: ProviderTrustEvidence;
  sources: AuditSourceRecord[];
  inventory: AuditComponent[];
  footprint: FootprintSummary;
  overlaps: OverlapFinding[];
  runtime: RuntimeAuditSection;
  coverage: {
    staticStatus: 'complete' | 'partial' | 'empty';
    runtimeStatus: 'observed' | 'partial' | 'no_session' | 'unreadable';
    missingSources: string[];
    unsupportedFormats: string[];
    limitations: string[];
  };
  diagnostics: AuditDiagnostic[];
}

export interface HarnessAuditReport {
  schemaVersion: typeof AUDIT_REPORT_SCHEMA_VERSION;
  auditedAt: string;
  workspace: {
    status: 'provided' | 'none';
    path?: string;
    vscodeWorkspaceTrusted: boolean | 'unknown';
  };
  scopeSummary: {
    providers: ProviderId[];
    runtimeScope: 'current_or_most_recent_session';
    readOnly: true;
  };
  providers: Partial<Record<ProviderId, ProviderAuditSection>>;
}

export interface AuditOptions {
  workspace?: string;
  vscodeWorkspaceTrusted?: boolean;
  providers?: ProviderId[];
  codexHome?: string;
  claudeConfigDir?: string;
  claudeJsonPath?: string;
  antigravityDir?: string;
  antigravityCliDir?: string;
  antigravityConfigDir?: string;
  homeDir?: string;
  managedCodexDirs?: string[];
  managedClaudeDirs?: string[];
  env?: NodeJS.ProcessEnv;
  checkPidLiveness?: boolean;
  nowMs?: () => number;
}

/** Internal-only metadata used during analysis and never serialized into `HarnessAuditReport`. */
export interface InternalComponentMeta {
  componentId: string;
  internalContentSha256?: string;
  isSymlink?: boolean;
  externalSymlinkTarget?: boolean;
  companionFilesBytes?: number;
  declaredRoot?: string;
  runtimeToolSchemaSha256?: string;
}
