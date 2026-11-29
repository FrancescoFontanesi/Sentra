# ADR-006 — Harness Auditor

- **Identificativo:** ADR-006
- **Data:** 2026-11-25
- **Stato:** Approved

## Contesto

ADR-001 (bootstrap estensione VS Code), ADR-002 (acquisizione passiva read-only), ADR-003 (modello dati canonico e stato in memoria session-centric), ADR-004 (Usage Observatory) e ADR-005 (Preventive Monitoring) costituiscono la baseline tecnica vincolante e risultano tutti `Approved`.

Questo ADR definisce il sottosistema **Harness Auditor** di Sentra: un componente indipendente, deterministico, rigorosamente read-only ed eseguito **esclusivamente on demand**, destinato all'analisi delle configurazioni locali di **Codex** e **Claude Code**. L'Auditor raccoglie evidenze verificabili su inventario dei componenti, stato di risoluzione, footprint statico/dichiarato/runtime, duplicazioni o sovrapposizioni strutturali, esposizione al modello e utilizzo osservato, generando un report strutturato (**JSON** e **Markdown** derivati dallo stesso modello dati) che l'utente può fornire a un coding agent per un'eventuale ottimizzazione successiva.

L'Auditor non decide quali componenti rimuovere, non propone configurazioni sostitutive, non calcola efficiency score né stime arbitrarie di token risparmiabili, non modifica alcuna configurazione e non introduce timer, watcher, indicizzazione globale o archivi persistenti. La presentazione grafica definitiva e le interazioni utente avanzate appartengono ad ADR-007.

### Verifica della baseline e delle fonti locali

#### Componenti esistenti riutilizzabili e gap mirati

Dall'esame di `src/acquisition/`, `src/providers/codex/`, `src/providers/claude/`, `src/core/model.ts`, `src/core/reconcile.ts`, `src/core/session-monitor.ts` e `src/extension.ts`:

- **Riutilizzabili direttamente (senza dipendere da Observatory o Preventive Monitoring):**
  - `src/acquisition/paths.ts`: `normalizeFsPath`, `resolveCanonicalPath`, `walkFilesSafe` (traversal cycle-safe per symlink/junction su Windows).
  - `src/acquisition/jsonl-reader.ts`: `readJsonlSource`, `readJsonSnapshot`, `SourceCursorStore` (istanziato in modo effimero per singola esecuzione e rilasciato al termine).
  - `src/providers/codex/discovery.ts` e `src/providers/claude/discovery.ts`: `resolveCodexHome`, `resolveClaudePaths`, `discoverCodexSources`, `discoverClaudeSources`.
  - `src/core/session-monitor.ts`: `selectCodexSession`, `selectClaudeSession` per individuare on demand la sessione corrente o più recente del provider rispetto al workspace, inclusi segmenti e subagent, senza reintrodurre indicizzazione storica globale.
  - `src/core/reconcile.ts`: `reconcileObservations(state, evidence, observations)` supporta già il parametro opzionale `evidence: Record<string, RuntimeEvidenceRecord>` predisposto in ADR-003.
- **Tre gap circoscritti e motivati nella baseline:**
  1. **`src/acquisition/paths.ts` (`isSensitivePath`):** la denylist di ADR-002 include `config.toml`, `settings.json` e `settings.json.bak` perché l'acquisizione di usage non doveva leggerli. In ADR-006 questi file sono fonti statiche primarie dell'Auditor (da leggere tramite estrazione selettiva e sanitizzazione), mantenendo **invariato** il blocco assoluto su credenziali/segreti (`auth.json*`, `.credentials.json`, `credentials.json`, `cap_sid`, `installation_id`, `.env*`, `*.key`, `*.pem`, `*.p12`, `*.pfx`, `*.sqlite*`, `*.db`, `.sandbox-secrets/`, `shell-snapshots/`, `file-history/`, `session-env/`, `backups/`, `sqlite/`). Occorre quindi distinguere `isCredentialOrSecretPath` (blocco assoluto condiviso) dal filtro di ADR-002 per il flusso usage, senza indebolire alcun guard esistente.
  2. **`src/providers/codex/parser.ts` (`runtime_evidence`):** attualmente `response_item/additional_tools` estrae solo il nome top-level del namespace (`collaboration`, `mcp__cua_repl`), omettendo i tool annidati (`tools[].tools[].name`, es. `collaboration::spawn_agent`, `mcp__cua_repl::js`), la dimensione in byte degli schemi esposti (`schemaBytes`) e l'hash strutturale dello schema (`schemaSha256`); inoltre `session_meta` può esporre opzionalmente il solo conteggio `baseInstructionsBytes` senza mai catturare il testo.
  3. **`src/providers/claude/parser.ts` (`runtime_evidence`):** attualmente `api-request-shape` estrae solo `shapeHash` e `shapeKeys` (`['system', 'tools']`), scartando l'elenco strutturale dei tool esposti (`shape.tools`), il flag `defer_loading` / `DeferredToolPlaceholder`, i byte per singola definizione tool, l'hash canonico di `input_schema` e le dimensioni in byte dei blocchi `shape.system` (senza mai esportare testo del system prompt o descrizioni). Analogamente `api-request` può estrarre i soli parametri scalari di routing (`model`, `max_tokens`, `betas`, tipo `thinking`, presenza `context_management`), continuando a escludere `base` e `tail`.

#### Verifica empirica read-only delle fonti locali

Ispezione strutturale read-only condotta sull'ambiente locale (chiavi/schemi soltanto, nessun valore sensibile o contenuto testuale esportato):

| Provider | Categoria / Fonte | Osservato localmente | Formato | Note e limitazioni |
|---|---|---|---|---|
| **Codex** | `~/.codex/config.toml` | Presente (`8,5 KB`) | TOML 1.0 | Usa chiavi quotate con backslash Windows (`[hooks.state.'C:\...\hooks.json:...']`, `[plugins."..."]`, `[projects."..."]`), `[model_providers.*]`, `[mcp_servers.*.env]`, `[features]`, `[agents]`, `notify`. |
| **Codex** | `~/.codex/hooks.json` | Presente (`213 B`) | JSON | Chiave `hooks.<Event>[]` con matcher/azioni; trust tracciato in `config.toml` (`[hooks.state.*]`). |
| **Codex** | `~/.codex/AGENTS.md` | Presente (`3,5 KB`) | Markdown | Presenti anche `RTK.md` e `guidelines/*.md` (da considerare solo come riferimenti verificabili entro le root autorizzate). |
| **Codex** | `~/.codex/skills/` (+ `.system/`) | `47` voci (`10` dir, `37` symlink) | Markdown + frontmatter YAML | Molti symlink puntano a `~/.oleafly/skills` o directory esterne; serve deduplicazione su `realpath`. |
| **Codex** | `~/.codex/agents/*.toml` | `1` file (`1,3 KB`) | TOML 1.0 | Chiavi: `name`, `description`, `model`, `model_reasoning_effort`, `developer_instructions` (stringhe multilinea). |
| **Codex** | `~/.codex/plugins/cache/` | `3` marketplace, `218` marker | JSON + Markdown | `.codex-plugin/plugin.json` o `plugin.json` (con `hooks` inline, `skills`, `version`), `.mcp.json` / `mcp.json` (con `tools`, `env`, `env_vars`, `enabled`), `skills/*/SKILL.md`. |
| **Codex** | `~/.codex/rules/*.rules`, `version.json`, `models_cache.json` | Presenti | Testo / JSON | `models_cache.json` esclude `identity`. |
| **Codex** | Managed (`%ProgramData%\OpenAI\Codex\...`, `/etc/codex/...`) | Assente localmente | TOML | Verificato assente; gestito gracefully quando presente/leggibile. |
| **Codex** | Runtime rollout (`sessions/**/*.jsonl[.zst]`) | Presente (`22,7 MB` ultima sessione) | JSONL / Zstd | `session_meta`, `turn_context` (incluso `disabled_plugin_ids`), `world_state` (`state.environments.subagents`), `additional_tools` (`namespace` + `tools[]` annidati, `~6,3–6,6 KB`), `function_call`/`custom_tool_call`/`web_search_call` (`call_id`, `name`, `namespace`), `thread_settings_applied`. **Limite:** i rollout Codex non registrano l'elenco integrale dei tool di base inviati a ogni richiesta API né riepiloghi esecuzione hook. |
| **Claude Code** | `~/.claude/settings.json` (+ `settings.local.json`) | `settings.json` presente (`1,5 KB`) | JSON | `model`, `modelSettings`, `hooks`, `enabledPlugins`, `extraKnownMarketplaces`, `env` (*solo nomi*), `statusLine` (*sanitizzato*). |
| **Claude Code** | `~/.claude.json` | Presente (`174 KB`) | JSON | Estrazione strettamente selettiva: `mcpServers` globali e `projects[<workspace>]` (`mcpServers`, `enabledMcpjsonServers`, `disabledMcpjsonServers`, `hasTrustDialogAccepted`, `hasClaudeMdExternalIncludesApproved`, `allowedTools`). Esclusi `oauthAccount`, `userID`, `machineID`, cache interne. |
| **Claude Code** | `~/.claude/CLAUDE.md` | Presente (`1,1 KB`) | Markdown | Anche `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, `.claude/rules/*.md` nel workspace. |
| **Claude Code** | `~/.claude/skills/`, `agents/`, `commands/`, `rules/` | `45` skill (`43` symlink), `4` agent `.md` | Markdown + frontmatter YAML | Symlink verso `~/.agents/skills` e `~/.oleafly/skills`; frontmatter agent: `name`, `description`, `tools`, `model`, `effort`, `maxTurns`. |
| **Claude Code** | `~/.claude/plugins/` | `installed_plugins.json`, `known_marketplaces.json`, `cache/` | JSON + Markdown | `installed_plugins.json` elenca i plugin installati (`installPath`, `version`, `scope`); ciascun plugin contiene `.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json`, `skills/`, `agents/`, `commands/`. |
| **Claude Code** | Managed (`%ProgramData%\ClaudeCode\...`, `/etc/claude-code/...`) | Assente localmente | JSON / Markdown | `managed-settings.json`, `managed-mcp.json`, `CLAUDE.md` gestiti quando presenti e leggibili. |
| **Claude Code** | Runtime transcript (`projects/<slug>/<id>.jsonl` + `subagents/`) | Presente (`160,7 MB` ultima sessione) | JSONL | `api-request-shape` (`34` shape: `shape.tools` con `17–18` tool, `76–84 KB`, flag `defer_loading: true` e `DeferredToolPlaceholder`, `shape.system` byte per blocco), `api-request` (`4.904` richieste collegate via `shapeHash`), `tool_use` con `attribution*` nativi (`mcpServer: 167`, `skill: 197`, `plugin: 2`), `tools-used`, `system:stop_hook_summary` (`175` record), `subagent_meta` (`*.meta.json`). |

## Decisione

### 1. Perimetro V0.1 e principi operativi

- **Provider supportati:** esclusivamente **Codex** e **Claude Code**. Nessun supporto ad Antigravity (`~/.gemini`), altri harness o scansioni indiscriminate del filesystem/altri repository.
- **Modalità di esecuzione:** esclusivamente **on demand**, sincrona rispetto alla richiesta dell'utente (`async runHarnessAudit(...)`), completamente separata dal timer da `3.000 ms` dell'Usage Observatory e dal `PreventiveMonitor`. Al termine di ogni esecuzione tutte le strutture temporanee (`SourceCursorStore`, `SentraState`, mappa `RuntimeEvidenceRecord`) vengono rilasciate.
- **Scope analizzati per singolo audit:**
  1. `managed` — configurazioni di sistema/enterprise note per OS, se presenti e leggibili.
  2. `user` — configurazioni globali (`CODEX_HOME` / `~/.codex`, `CLAUDE_CONFIG_DIR` / `~/.claude`, `~/.claude.json`, e `~/.agents/skills` per i soli provider che lo caricano nativamente).
  3. `workspace` — configurazioni condivise nella root del workspace selezionato (`.codex/`, `.claude/`, `.mcp.json`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `.agents/skills` per Codex).
  4. `workspace_local` — configurazioni locali al workspace (`.claude/settings.local.json`, `CLAUDE.local.md`, `~/.claude.json#projects[<workspace>]`).
  5. `plugin` — componenti dichiarati all'interno di un plugin installato (collegati al plugin padre tramite `originPluginId` per prevenire doppio conteggio).
- **Assenza di workspace:** se nessun workspace è aperto o specificato, l'audit esegue comunque gli scope `managed` e `user`, marcando esplicitamente `workspace.status = 'none'`.

### 2. Modello dati dell'inventario (7 categorie)

Un unico modello tipizzato in `src/auditor/types.ts` rappresenta ogni entità individuata mediante un envelope comune `AuditComponent`:

```ts
export type AuditScope = 'managed' | 'user' | 'workspace' | 'workspace_local' | 'plugin';
export type ComponentCategory =
  | 'mcp_server'
  | 'skill'
  | 'plugin'
  | 'hook'
  | 'agent'
  | 'instruction_file'
  | 'provider_routing';

export interface ComponentLifecycleState {
  discovered: boolean;
  installed: 'yes' | 'no' | 'not_applicable' | 'unknown';
  declared: boolean;
  enabled: 'enabled' | 'disabled' | 'unknown';
  applicableToWorkspace: 'yes' | 'no' | 'conditional' | 'unknown';
  exposedToModel: 'eager' | 'deferred' | 'mixed' | 'not_observed' | 'unknown';
  invokedInRuntime: 'observed' | 'not_observed' | 'unknown';
}

export interface AuditComponent<TDetails = Record<string, unknown>> {
  id: string;                     // stabile e deterministico: <provider>:<category>:<scope>:<key>
  provider: ProviderId;
  category: ComponentCategory;
  name: string;
  scope: AuditScope;
  originPluginId?: string;        // valorizzato se fornito da un plugin
  sourcePath: string;             // percorso normalizzato e sanitizzato
  canonicalPath?: string;         // realpath per rilevazione symlink/duplicati fisici
  lifecycle: ComponentLifecycleState;
  footprint: {
    staticFileBytes?: number;
    staticUtf8Bytes?: number;
    runtimeSchemaBytes?: number;
  };
  contentSha256?: string;         // hash contenuto file (senza esportare testo)
  configSha256?: string;          // hash canonico campi verificabili sanitizzati
  provenance: 'observed' | 'derived' | 'partial';
  uncertainties?: string[];
  details: TDetails;
}
```

Campi specifici sanitizzati per ciascuna delle sette categorie:

1. **MCP server (`mcp_server`):** `serverName`, `transport: 'stdio' | 'http' | 'sse' | 'unknown'`, `commandBasename?`, `argCount?`, `endpointOrigin?` (solo `protocol://host[:port]`, mai credenziali/path/query), `envVarNames: string[]` (solo nomi), `headerNames: string[]` (solo nomi), `required?`, `startupTimeoutSec?`, `toolTimeoutSec?`, `declaredToolNames?: string[]`, `observedToolNames: string[]`, `loadingMode: 'eager' | 'deferred' | 'mixed' | 'unknown'`, `runtimeAvailable: 'observed' | 'not_observed' | 'unknown'`. **Vincolo:** nessun server MCP viene mai avviato o interrogato.
2. **Skill (`skill`):** `skillId`, `definitionPath`, `isSymlink`, `externalSymlinkTarget`, `frontmatterPresent`, `disableModelInvocation?: boolean`, `allowedToolsCount?: number`, `modelOverride?: string`, `companionFilesCount`, `companionFilesBytes` (separati dai byte di `SKILL.md`), `invocationCount?: number`. **Vincolo:** una skill presente su disco non viene mai considerata automaticamente caricata per intero nel contesto iniziale del modello.
3. **Plugin (`plugin`):** `pluginId`, `marketplace?`, `version?`, `installState: 'installed' | 'cached_only' | 'declared_only'`, `runtimeDisabled?: boolean` (da Codex `turn_context.disabled_plugin_ids`), `providedComponentIds: { skills: string[]; mcpServers: string[]; hooks: string[]; agents: string[]; commands: string[] }`. I componenti forniti da un plugin portano `originPluginId` e non vengono riconteggiati come entità standalone indipendenti nei riepiloghi per categoria.
4. **Hook (`hook`):** `event`, `origin: 'settings' | 'hooks_json' | 'plugin' | 'codex_notify'`, `matcher?`, `actionType: 'command' | 'prompt' | 'agent' | 'http' | 'unknown'`, `actionExecutableBasename?`, `actionFingerprint` (SHA-256 della definizione normalizzata, senza mai esportare comandi/argomenti grezzi), `codexTrusted?: boolean`, `observedExecutionCount?: number`, `observedErrorCount?: number`. **Vincolo:** nessuno script viene eseguito o interpretato semanticamente.
5. **Agent / Subagent (`agent`):** `agentId`, `definitionOrigin: 'static_definition' | 'runtime_observed_only'`, `isBuiltIn?: boolean`, `model?`, `reasoningEffort?`, `maxTurns?`, `declaredToolsCount?`, `observedSpawnCount?: number`. Distingue nettamente una definizione statica (`agents/*.toml`, `agents/*.md`) da un subagent effettivamente eseguito a runtime (`subagent_meta`, `session_meta.agent_role`).
6. **Instruction files (`instruction_file`):** `fileName` (`AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/*.md`), `applicability: 'user_global' | 'workspace_root' | 'workspace_local' | 'override' | 'conditional_paths' | 'unknown'`, `pathPatterns?: string[]`, `references: Array<{ rawTarget: string; withinAuthorizedRoot: boolean; exists?: boolean }>` (estrazione non ricorsiva a 1 hop dei soli riferimenti sintattici `@path` o link Markdown relativi, senza leggere file fuori dalle root autorizzate), `runtimeInclusion: 'not_directly_attributable' | 'system_bytes_observed_only'`. **Vincolo:** non assume mai che tutti i file individuati siano caricati simultaneamente.
7. **Provider e routing (`provider_routing`):** `configuredProvider?`, `configuredModel?`, `reasoningEffort?`, `modelOverrides: Array<{ scope: AuditScope; model?: string; effort?: string }>`, `customEndpoint?: { hasCustomBaseUrl: boolean; origin?: string; scope: AuditScope }`, `sandboxMode?`, `approvalPolicy?`, `permissionMode?`, `routingEnvVarNames: string[]` (solo nomi noti non sensibili es. `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, mai valori), `runtimeObservedModel?`, `runtimeObservedEffort?`, `contextManagementObserved?: boolean`.

### 3. Configuration resolution (stati distinti e gestione incertezze)

I sette stati di `ComponentLifecycleState` restano sempre separati: un componente `discovered` o `installed` non viene mai promosso automaticamente a `enabled`, `applicableToWorkspace`, `exposedToModel` o `invokedInRuntime`.

Regole conservative di precedenza verificate (senza replicare i resolver interni completi degli harness):

- **Codex:** `managed` > `workspace (.codex/config.toml)` > `user (~/.codex/config.toml)`; `AGENTS.override.md` prevale su `AGENTS.md` nella stessa directory; per il workspace trust si verifica `[projects.<workspace>].trust_level` in `~/.codex/config.toml` (e `vscode.workspace.isTrusted` quando disponibile). Se il trust è assente o non verificabile, le configurazioni workspace restano `declared: true` con `applicableToWorkspace: 'unknown'` e nota esplicita in `uncertainties`. I plugin presenti in `turn_context.disabled_plugin_ids` segnalano esplicitamente `runtimeDisabled: true`.
- **Claude Code:** `managed` > `workspace_local` (`.claude/settings.local.json`, `CLAUDE.local.md`, `~/.claude.json#projects[<ws>]`) > `workspace` (`.claude/settings.json`, `.mcp.json`, `CLAUDE.md`) > `user` (`~/.claude/settings.json`, `~/.claude.json#mcpServers`, `~/.claude/CLAUDE.md`). Per i server in `.mcp.json` si verifica `enabledMcpjsonServers`, `disabledMcpjsonServers` e `hasTrustDialogAccepted` in `~/.claude.json#projects[<ws>]`. Per i plugin si incrociano `installed_plugins.json`, `blocklist.json` e `enabledPlugins` nei `settings*.json`.
- **Configurazioni non risolvibili staticamente:** flag CLI, variabili d'ambiente iniettate dal terminale, policy remote o stati dinamici di sessione non vengono indovinati; si conservano tutte le dichiarazioni originali marcando `enabled: 'unknown'` o `applicableToWorkspace: 'unknown'` con relativa spiegazione in `uncertainties`.

### 4. Metriche di footprint (tre livelli separati, zero stime token)

Il footprint viene sempre riportato su **tre assi distinti e mai sommati tra loro**:

1. **`staticFilesystem` (su disco):**
   - `uniqueFilesCount`, `symlinkEntriesCount`, `uniqueFileBytes`, `uniqueUtf8Bytes` aggregati per categoria e per scope, deduplicati per `canonicalPath` (un symlink verso la stessa `SKILL.md` non raddoppia i byte fisici) e senza riconteggiare i componenti di un plugin come entità indipendenti.
   - Per le skill, i byte di `SKILL.md` sono tenuti distinti dai byte dei file ausiliari nella cartella (`companionFilesBytes`).
2. **`declaredConfiguration` (configurazioni dichiarate):**
   - Conteggio componenti per `(category, scope, enabled)` (distinguendo `enabled`, `disabled`, `unknown`).
   - Dimensione UTF-8 delle istruzioni dichiarate suddivise per scope e applicabilità (mai sommate come "sempre nel prompt"), più dimensioni delle definizioni skill/agent dichiarate.
3. **`observedRuntime` (osservato nei record runtime della sessione selezionata):**
   - **Claude Code (`api-request-shape`):** numero tool esposti (`total`, `eager`, `deferred`), `exposedToolsSchemaBytes` (`min`, `max`, `latest`), `systemBlocksBytes` (`latestTotal`, `blockCount`, `perBlockBytes`) senza esportare alcun testo.
   - **Codex (`response_item/additional_tools`, `session_meta`):** numero tool addizionali osservati, `additionalToolsSchemaBytes`, `baseInstructionsBytes` (se presente).
   - Ogni grandezza riporta `provenance: 'observed' | 'derived' | 'unavailable'`.
   - **Divieti espliciti:** nessun tokenizer, nessuna conversione euristica `byte → token` (es. `/4`), nessuna somma tra filesystem, configurazione dichiarata e runtime. Qualora un harness esponga un conteggio nativo di token attribuibile a un componente, viene preservato con provenienza nativa; in assenza, l'attribuzione in token è `unavailable`.

### 5. Controlli deterministici di duplicazione e sovrapposizione

Solo hashing nativo (`node:crypto` SHA-256) e confronti strutturali su campi sanitizzati. Nessuna semantic similarity, nessun embedding, nessun LLM, nessuna raccomandazione di rimozione.

Cinque classi rigorosamente distinte (`OverlapKind`):

| Classe | Criterio deterministico | Semantica neutra |
|---|---|---|
| `exact_content_duplicate` | Stesso `contentSha256` su **due `canonicalPath` distinti** (file di istruzioni, `SKILL.md`, definizioni agent). | Due file fisicamente separati contengono byte identici. |
| `verified_structural_equivalence` | Stesso `configSha256` sui campi verificabili sanitizzati (MCP: trasporto + basename comando + numero/impronta argomenti o origin HTTP; Hook: evento + matcher + impronta azione; Tool runtime: stesso `schemaSha256` tra tool distinti). | Due dichiarazioni o schemi coincidono strutturalmente sui campi verificabili. |
| `identifier_collision` | Stesso identificativo normalizzato in scope o origini diverse con `contentSha256`/`configSha256` **differenti**. | Collisione di nome; non dimostra funzione equivalente né sostituibilità. |
| `partial_overlap` | Medesimo `canonicalPath` esposto attraverso più radici/symlink (es. `~/.codex/skills/X` e `~/.agents/skills/X`) oppure stesso componente presente sia standalone sia dentro un plugin, o stesso MCP dichiarato in più scope con configurazione parzialmente diversa. | Raggiungibilità multipla o dichiarazione ripetuta. |
| `possible_override` | Stesso identificativo dichiarato in due livelli con relazione di precedenza nota (`managed` > `workspace_local` > `workspace` > `user`, o `AGENTS.override.md` vs `AGENTS.md`). | La dichiarazione a precedenza maggiore può oscurare quella inferiore. |

Ogni evidenza conserva `id`, `kind`, `criterion`, `category`, `componentIds[]`, `sources[]` e una breve nota puramente fattuale.

### 6. Evidenze runtime, correlazione conservativa e scope temporale

#### Acquisizione e scope temporale on demand

- **Audit statico autonomo:** funziona anche in completa assenza di sessioni o transcript (`runtimeEvidence.status = 'no_session'`).
- **Baseline runtime V0.1:** seleziona on demand la **sessione corrente o più recente pertinente** per ciascun provider e workspace tramite `selectCodexSession` e `selectClaudeSession` (includendo tutti i relativi segmenti e subagent), coerente con il perimetro session-centric consolidato in ADR-003. Non reintroduce scansioni storiche automatiche, watcher, timer o indici persistenti.
- **Trasparenza temporale:** il report dichiara `sessionId`, `selectionReason`, `ambiguous`, l'intervallo `[firstObservedAt, lastObservedAt]`, il numero di file letti e un flag `configModifiedAfterSession: boolean` se un file di configurazione statica ha `mtimeMs > lastObservedAt`, segnalando esplicitamente che la configurazione attuale può differire da quella attiva nella sessione osservata.

#### Deduplicazione e correlazione verificabile

- **Claude Code:**
  - `api-request-shape` + `api-request`: deduplicazione delle richieste per `requestId` (`id` / `requestDigest`), conteggio esatto delle richieste API in cui ciascun tool risulta esposto (`exposedInRequestCount`), distinzione `eager` vs `deferred` (`defer_loading: true` o `DeferredToolPlaceholder`), `schemaBytes` e `schemaSha256`.
  - `tool_use`: deduplicazione per `toolUseId` (evitando doppi conteggi da chunk streaming, resume o fork `derived-from`), preservando gli attributi nativi (`attributionMcpServer`, `attributionMcpTool`, `attributionPlugin`, `attributionSkill`, `attributionAgent`).
  - `tools-used`: conservato separatamente come controllo incrociato senza mai sommarlo ai conteggi `tool_use`.
  - `system:stop_hook_summary`: deduplicato per `uuid` (conteggi di esecuzione/errori; `command` sanitizzato al solo basename/hash).
  - `subagent_meta`: conteggio subagent eseguiti per `agentType` e `isBuiltIn`.
- **Codex:**
  - `session_meta`, `turn_context`, `world_state`, `thread_settings_applied`: versione, modello/effort effettivi, `disabled_plugin_ids`, subagent eseguiti (`agent_role`), chiavi di stato.
  - `response_item/additional_tools`: nomi tool/namespace esposti, `schemaBytes`, `schemaSha256` (esplicitando che i tool built-in base non compaiono in questo record).
  - `function_call`, `custom_tool_call`, `web_search_call`: deduplicati per `call_id` (fallback posizione) con conteggio invocazioni per `(namespace, name)`.
- **Regole di attribuzione conservativa:**
  - Un tool osservato a runtime viene associato a un MCP server **solo** tramite evidenza verificabile: `attributionMcpServer` nativo (Claude) oppure prefisso convenzionale `mcp__<server>__<tool>` / namespace `mcp__<server>` coincidente con un server dichiarato (marcando esplicitamente il criterio: `native_attribution` vs `mcp_prefix_match`). In mancanza di legame verificabile il tool resta `unattributed`.
  - L'assenza di invocazioni osservate viene sempre rappresentata come `invokedInRuntime: 'not_observed'` (`observedInvocations: 0` nella sessione analizzata), mai come prova che il componente sia inutile o rimovibile.

### 7. Contratto del report (modello unico → JSON e Markdown)

Un solo oggetto tipizzato `HarnessAuditReport` (`schemaVersion: '0.1.0'`) alimenta entrambi i renderer senza duplicare alcuna logica analitica:

- **Struttura `HarnessAuditReport`:**
  - `schemaVersion`, `auditedAt`, `workspace` (`path?`, `trusted: boolean | 'unknown'`, `status`), `optionsSummary`.
  - `providers: Record<ProviderId, ProviderAuditSection>`:
    - `provider`, `harnessVersion?`, `configRoots`, `sources[]` (percorso sanitizzato, scope, tipo, formato, stato `read | missing | unreadable | blocked_sensitive | parse_error`, `fileBytes`, `mtimeIso`).
    - `inventory[]` (`AuditComponent[]` ordinati deterministicamente per categoria, scope, nome).
    - `footprint` (`staticFilesystem`, `declaredConfiguration`, `observedRuntime`, ciascuno con `provenance`).
    - `overlaps[]` (`OverlapFinding[]`).
    - `runtime` (`status`, `sessionId?`, `selectionReason`, `timeRange`, `configModifiedAfterSession`, `exposedTools[]`, `invokedTools[]`, `hookExecutions[]`, `executedSubagents[]`, `coverageNotes[]`).
    - `coverage` (`staticStatus`, `runtimeStatus`, `missingSources[]`, `unsupportedFormats[]`, `limitations[]`).
    - `diagnostics[]` (codici e messaggi sanitizzati).
- **JSON (`formatAuditReportJson`):** serializzazione deterministica e compatta, pronta per parsing automatico o consumo da parte di un coding agent, priva di dump integrali di file di configurazione o transcript.
- **Markdown (`formatAuditReportMarkdown`):** proiezione leggibile e compatta dello stesso oggetto (metadati/scope/trust, tabelle sintetiche per provider su inventario, footprint a 3 livelli, duplicazioni/sovrapposizioni, esposizione vs invocazioni runtime, routing, incertezze e diagnostiche), direttamente incollabile come contesto per un agente.
- **Esclusioni rigorose in entrambi i formati:** nessuna raccomandazione di ottimizzazione, nessun suggerimento di rimozione, nessuna configurazione sostitutiva, nessun efficiency score, nessuna classifica arbitraria, nessuna stima di token risparmiabili.

### 8. Sicurezza e privacy

- **Read-only assoluto:** nessuna scrittura su configurazioni harness, nessun comando o script eseguito, nessun server MCP avviato, nessun plugin/skill attivato, nessuna chiamata di rete.
- **Denylist rigida credenziali/segreti:** blocco invariato e incondizionato (pre e post `realpath`) su `auth.json*`, `.credentials.json`, `credentials.json`, `cap_sid`, `installation_id`, `.env*`, `*.key`, `*.pem`, `*.p12`, `*.pfx`, `*.sqlite*`, `*.db`, `.sandbox-secrets/`, `shell-snapshots/`, `file-history/`, `session-env/`, `backups/`, `sqlite/`.
- **Estrazione selettiva e sanitizzazione preventiva:**
  - Mappe `env` e `headers`: esportati esclusivamente i **nomi** delle chiavi, mai i valori.
  - URL/endpoint (`base_url`, `openai_base_url`, MCP HTTP/SSE): parsati con `new URL()`, conservando solo `protocol` + `host` (+ porta), rimuovendo `username`, `password`, `pathname`, `search`, `hash`.
  - Comandi/argomenti (MCP `stdio`, hook, `statusLine`, `notify`): solo basename eseguibile, numero argomenti e impronta SHA-256 normalizzata per controlli di equivalenza; mai argomenti grezzi.
  - Contenuti testuali (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`, `agents/*`, system prompt): misurati in byte e sottoposti ad hash SHA-256 in memoria senza mai includere il contenuto originale nel report.
  - `~/.claude.json`: estratti esclusivamente i campi strutturali di configurazione allowlisted (`mcpServers`, `projects[<workspace>]` campi non sensibili), escludendo `oauthAccount`, `userID`, `machineID` e tutto il resto.
  - Errori e percorsi: serializzazione dei soli codici errore e messaggi sanitizzati, mai stack o righe grezze con segreti.
  - Symlink/junction: `realpath` cycle-safe con tracciamento dei nodi visitati; i symlink verso l'esterno delle root autorizzate vengono segnalati (`externalSymlinkTarget: true`) senza scansioni ricorsive arbitrarie al di fuori del perimetro consentito.

### 9. Architettura, formati e dipendenze

#### Struttura minimale (`src/auditor/`)

```text
src/auditor/
├── types.ts       (modello HarnessAuditReport, inventario, footprint, overlap, runtime, diagnostiche)
├── readers.ts     (lettori read-only sanitizzati: JSON, TOML, frontmatter YAML, Markdown, SHA-256, guard sensibili)
├── collect.ts     (discovery statica Codex/Claude, risoluzione stati, acquisizione runtime on demand e correlazione)
├── analyze.ts     (calcolo footprint 3-livelli e controlli deterministici duplicazioni/sovrapposizioni)
└── report.ts      (orchestratore runHarnessAudit + formatAuditReportJson + formatAuditReportMarkdown)
```

Nessun framework di auditing, nessuna gerarchia complessa di classi, nessuna CLI esterna, nessun archivio automatico degli audit.

- **Modifiche alla baseline (zero overhead sul monitoraggio continuativo):**
  1. `src/acquisition/paths.ts`: separata `isCredentialOrSecretPath` (blocco assoluto credenziali/segreti) da `isSensitivePath` (che preserva il blocco di ADR-002 su `config.toml` e `settings.json` per l'acquisizione usage) e aggiunta `isPathWithinRoot`.
  2. `src/providers/codex/parser.ts`: opzione opt-in `extractAuditDetails?: boolean` su `CodexParseContext` (default `false`, costo nullo per l'Observatory) per estrarre in `additional_tools` i tool annidati (`namespace::tool`), `schemaBytes` e `schemaSha256`, oltre a `baseInstructionsBytes` in `session_meta`.
  3. `src/providers/claude/parser.ts`: opzione opt-in `extractAuditDetails?: boolean` su `ClaudeTranscriptContext` (default `false`) per estrarre in `api-request-shape` l'elenco dei tool (`loadingMode: 'eager' | 'deferred' | 'placeholder' | 'unknown'`, `schemaBytes`, `schemaSha256`) e `systemBlockBytes`, più i soli parametri scalari di routing in `api-request`.

- **Estrazione selettiva, impronte sicure e protezione Markdown:**
  - I file di configurazione vengono letti con estrazione selettiva dei campi consentiti e `stripUnsafeKeys` (protezione da `__proto__`/`constructor`/`prototype`).
  - Gli hash SHA-256 sul contenuto dei file sono calcolati e conservati esclusivamente in una side-table interna (`InternalComponentMeta`) durante l'analisi e **mai esportati** nel report; le impronte esportabili (`observableProjectionSha256`) sono calcolate unicamente su proiezioni strutturali sanitizzate (mai su segreti, argomenti CLI, valori `env`/`headers` o credenziali).
  - Quando due configurazioni MCP o hook coincidono solo sulla proiezione sanitizzata ma contengono campi sensibili esclusi (`hasOmittedSensitiveFields` / `hasOmittedActionDetails`), vengono classificate come `partial_overlap` (`projectionScope: 'observable_sanitized_projection_only'`) e **mai** come `verified_structural_equivalence`.
  - Tutti i valori non fidati provenienti dagli harness sono ripuliti da CR/LF/caratteri di controllo ed escapati in `formatAuditReportMarkdown`, con intestazione esplicita di data-framing per prevenire alterazioni strutturali o injection verso l'agente consumatore.
  - Il trust di VS Code (`workspace.vscodeWorkspaceTrusted`) e il trust dei singoli harness (`providers.<p>.harnessTrust`) sono preservati separatamente.
  - Per le skill, `~/.agents/skills` e `<workspace>/.agents/skills` sono inclusi come radici secondarie per Codex; il footprint fisico viene deduplicato su `canonicalPath` e più symlink verso lo stesso file fisico **non** vengono classificati automaticamente come sovrapposizione o esposizione multipla. I symlink verso directory esterne alle root autorizzate non vengono attraversati (`external_symlink_boundary`).

- **Integrazione on demand nell'estensione:**
  - `SentraExtensionHandle` (`src/extension.ts`) espone `runAudit(options?: AuditOptions): Promise<HarnessAuditReport>` con coalescing per chiamate concorrenti di default e isolamento completo degli errori rispetto a `UsageObservatory` e `PreventiveMonitor`.
  - Comando unico `sentra.runHarnessAudit` (`Sentra: Run Harness Audit`) registrato in `package.json`, con QuickPick `Markdown` / `JSON` e apertura del risultato in un editor untitled non salvato (`vscode.workspace.openTextDocument`). Sentra non scrive report su disco né mantiene archivi degli audit; si tiene tuttavia conto che VS Code può gestire autonomamente il backup/hot-exit dei buffer untitled.

#### Gestione formati e dipendenze

- **JSON / JSONL / `.jsonl.zst`:** `JSON.parse` e lettore streaming nativo (`node:zlib`) — **0 nuove dipendenze**.
- **Markdown e frontmatter YAML (`SKILL.md`, `agents/*.md`, `rules/*.md`):** estrattore mirato e circoscritto ai costrutti effettivamente necessari (`parseYamlFrontmatter`), che emette una diagnostica esplicita `yaml_frontmatter_unsupported` in presenza di costrutti YAML non supportati (block scalar `|`/`>`, anchor/alias `&`/`*`, tag espliciti `!`, flow mapping complessi) senza interpretazioni parziali silenziose — **0 nuove dipendenze**.
- **TOML (`config.toml`, `agents/*.toml`):** approvata e installata **`smol-toml@1.9.1`** come unica dipendenza runtime in `package.json` / `package-lock.json` — licenza **BSD-3-Clause** (verificata su registry npm e file `node_modules/smol-toml/LICENSE` preservato nel VSIX), **0 dipendenze transitive**, compatibile con Node.js `>= 18` (incluso Node 22/24), CommonJS (`require`) e TypeScript `NodeNext`, `0` vulnerabilità (`npm audit --omit=dev`).

### 10. Strategia di testing e validazione

Stack invariato (`node:test` + `node:assert/strict` su fixture sintetiche/anonimizzate in directory temporanee):

- **Unit & integration test (`test/auditor-*.test.ts`):**
  - Discovery globale, locale e managed per entrambi i provider.
  - Parsing JSON, TOML, Markdown e frontmatter YAML (inclusi casi malformati/inaccessibili con diagnostiche pulite).
  - Stati `enabled`, `disabled`, `unknown`, precedenza/override verificabili e workspace trust (`trusted`, `untrusted`, `unknown`).
  - Duplicazioni esatte (`contentSha256`), symlink verso lo stesso `canonicalPath` (no doppio conteggio byte), equivalenze strutturali (MCP, hook, schemi tool runtime), collisioni ID, sovrapposizioni parziali e possibili override.
  - Footprint separato sui tre livelli (`staticFilesystem`, `declaredConfiguration`, `observedRuntime`), prevenzione doppio conteggio plugin/symlink, assenza di conversioni byte→token.
  - Distinzione configurato / esposto (`eager` vs `deferred` / `DeferredToolPlaceholder`) / invocato; deduplicazione runtime (`tool_use` streaming, `call_id`, `api-request`/`shapeHash`, `stop_hook_summary`, resume/fork); correlazione conservativa MCP e componenti `unattributed`.
  - Audit statico in assenza di sessioni runtime e flag `configModifiedAfterSession`.
  - Sicurezza/privacy: blocco credenziali (`auth.json`, `.credentials.json`, `.env`), esclusione valori `env`/`headers`/credenziali URL/argomenti CLI/testo grezzo di `AGENTS.md`/`CLAUDE.md`/`SKILL.md`/system prompt.
  - Coerenza tra output JSON e Markdown generati dal medesimo `HarnessAuditReport`.
  - Idempotenza su esecuzioni ripetute senza accumulo di stato e verifica che nessun file di configurazione venga modificato (`mtime` e hash invariati).
- **Validazione read-only su installazioni reali (separata da `npm test`, senza includere dati reali nel repository):** misura numero di fonti analizzate, componenti per categoria, evidenze runtime disponibili, tempo di esecuzione, memoria, dimensione dei report JSON/Markdown, copertura e limitazioni.

## Motivazioni

- **Indipendenza dall'Observatory:** disaccoppiare l'Auditor dal ciclo a `3.000 ms` evita di appesantire il monitoraggio live con I/O statico o strutture dati pesanti (schemi tool, hash file) e garantisce zero overhead quando l'audit non è invocato.
- **Separazione semantica rigorosa:** distinguere i 7 stati del ciclo di vita, i 3 livelli di footprint e le 5 classi di sovrapposizione impedisce di confondere configurazione su disco, esposizione effettiva al modello e utilizzo osservato, fornendo all'agente destinatario evidenze fattuali anziché euristiche opache.
- **Pragmatismo sul parsing TOML:** valutare esplicitamente `smol-toml` (0 dipendenze transitive) rispetto a un parser proprietario rispetta sia la qualità del parsing sui file reali Codex sia la trasparenza sui costi di dipendenza.

## Alternative rilevanti

1. **Derivare le evidenze runtime dagli snapshot dell'Observatory:** scartata perché `ProviderObservatorySnapshot` espone metriche aggregate di consumo (non gli elenchi tool, schemi, `defer_loading`, `stop_hook_summary` o `disabled_plugin_ids`) e accoppierebbe un'operazione on demand al ciclo continuo.
2. **Estendere l'acquisizione runtime a tutto lo storico (`archived_sessions/`, tutti i transcript):** scartata perché violerebbe il perimetro session-centric di ADR-003 e introdurrebbe tempi e memoria elevati su installazioni reali (oltre 1.000 file locali).
3. **Avviare i server MCP o interpretare gli script hook per enumerare i tool:** scartata per vincoli assoluti di sicurezza, passività e assenza di side effect.
4. **Esportare un dump completo delle configurazioni nel report:** scartata per rischi di privacy/segreti e dimensioni sproporzionate per il contesto di un coding agent.

## Conseguenze e limitazioni

- **Copertura runtime asimmetrica tra provider:** Claude Code registra in `api-request-shape` l'elenco completo dei tool esposti (inclusi `defer_loading` e byte degli schemi) e in `assistant` i metadati `attribution*`; Codex registra invece solo `additional_tools` (delta) e le chiamate effettuate, senza l'elenco completo dei tool base esposti per richiesta né log di esecuzione hook. Il report esplicita questa differenza in `coverage.limitations`.
- **Campione temporale circoscritto:** la baseline V0.1 osserva la sessione corrente o più recente per provider/workspace; un componente non invocato in quella sessione può essere regolarmente utilizzato in altri task o workspace.
- **Deriva temporale statico/runtime:** le configurazioni statiche riflettono lo stato al momento dell'audit, che può essere successivo alla sessione runtime analizzata (`configModifiedAfterSession` segnala il caso).
- **Risoluzione statica incompleta per natura:** override passati via CLI, variabili d'ambiente della shell utente o policy remote non sono ricostruibili dai soli file locali e vengono dichiarati come incertezze.
- **Impatto packaging (`smol-toml@1.9.1`):** introduce l'unica dipendenza runtime autorizzata nel `package.json` (`1` pacchetto, `0` dipendenze transitive, licenza BSD-3-Clause con file `LICENSE` incluso nel VSIX).
- **Documenti untitled in VS Code:** l'apertura del report in un editor untitled evita qualsiasi scrittura automatica su disco da parte di Sentra, ma VS Code può gestire autonomamente il backup/hot-exit dei documenti non salvati; non viene pertanto dichiarata l'assenza assoluta di persistenza da parte dell'editor.

## Criteri di accettazione

### Fase corrente — Proposta

- [x] Baseline degli ADR precedenti verificata.
- [x] Fonti statiche e runtime supportabili individuate e verificate localmente.
- [x] Perimetro V0.1 circoscritto a Codex e Claude Code.
- [x] Inventario e modello dati tipizzato definiti per le 7 categorie.
- [x] Distinzione esplicita tra configurazione, risoluzione, esposizione e utilizzo.
- [x] Metriche di footprint separate sui 3 livelli senza equivalenze arbitrarie con i token.
- [x] Controlli deterministici di duplicazione e sovrapposizione definiti (5 classi).
- [x] Scope temporale circoscritto e motivato.
- [x] Contratto unico dei report JSON e Markdown definito.
- [x] Strategia di sicurezza e privacy esplicita.
- [x] Architettura minimale e indipendente dall'Observatory definita.
- [x] Dipendenza TOML valutata e motivata con alternativa zero-dipendenze.
- [x] Strategia di testing e validazione definita.
- [x] Limitazioni e questioni aperte documentate.
- [x] ADR salvato in `docs/ADR/ADR-006-harness-auditor.md` con stato `Proposed`.

### Fase successiva — Implementazione

- [x] Auditor funzionante on demand per Codex e Claude Code (`src/auditor/`).
- [x] Inventario verificabile delle configurazioni supportate con stati distinti.
- [x] Footprint misurato sui 3 livelli senza equivalenze arbitrarie con i token.
- [x] Evidenze di duplicazione e sovrapposizione deterministiche senza analisi semantica.
- [x] Correlazione conservativa tra configurazione statica ed evidenze runtime deduplicate.
- [x] Report JSON e Markdown coerenti, privi di raccomandazioni/score/stime non verificabili.
- [x] Nessuna modifica alle configurazioni analizzate, nessuna persistenza permanente, nessun timer/watcher.
- [x] Nessuna esposizione di credenziali, segreti o contenuti sensibili.
- [x] Test automatici (`npm test`), `npm run build`, `npm run typecheck`, validazione read-only reale e smoke test superati senza regressioni sugli ADR precedenti.
- [x] ADR aggiornato ad `Approved` dopo revisione indipendente e commit locale circoscritto (`feat: implement harness auditor (ADR-006)`).

## Questioni aperte

Nessuna. Tutte le questioni aperte sono state risolte, implementate e validate:

1. **Parsing TOML:** approvata **`smol-toml@1.9.1`** (**BSD-3-Clause**, `0` dipendenze transitive, `0` vulnerabilità, CJS + ESM + `NodeNext`, file `LICENSE` preservato nel VSIX) come unica nuova dipendenza runtime; frontmatter YAML circoscritto con diagnostica esplicita su costrutti non supportati.
2. **Scope temporale runtime V0.1:** confermata la **sola sessione corrente o più recente** per provider e workspace (+ segmenti e subagent), senza `maxSessionsPerProvider` né scansioni storiche aggiuntive; audit statico autonomo in assenza di sessioni e nessuna correlazione silenziosa quando la sessione ricade su un workspace differente (`workspaceMatch: 'mismatched'`).
3. **Invocazione on demand VS Code:** confermati `runAudit()` su `SentraExtensionHandle`, unico comando `sentra.runHarnessAudit`, QuickPick `Markdown`/`JSON` e apertura in editor untitled (senza archivio né salvataggio automatico da parte di Sentra).
4. **Directory skill `~/.agents/skills` e `.agents/skills`:** confermata l'inclusione come radici secondarie per Codex con deduplicazione del footprint fisico tramite `canonicalPath` e distinzione netta tra symlink allo stesso file fisico e sovrapposizioni funzionali.

## Esito della validazione

Revisione tecnica indipendente e validazione completate il 2026-11-25 su Windows (`Node.js v24.11.1`, `npm 11.6.2`, `VS Code 1.147.0`, unica dipendenza runtime `smol-toml@1.9.1` BSD-3-Clause):

- **Correzioni applicate in revisione:**
  - `resolveAuthorizedRoots` evita di autorizzare destinazioni esterne se una root autorizzata è essa stessa un symlink/junction; perimetro `~/.agents` ristretto a `~/.agents/skills`; controllo symlink anche su `extractInstructionReferences`.
  - Aggiunto `workspaceMatch` (`matched | mismatched | no_workspace_filter | unknown`) su `RuntimeAuditSection` per impedire la correlazione silenziosa di sessioni appartenenti a un workspace differente sui componenti workspace-scoped.
  - Gestione conservativa di `plugins/cache/` (`cached_only` con `installed: 'unknown'` se non dichiarato in `config.toml`, `cachedVersions` su versioni multiple), attribuzione MCP `mcp_prefix_match` solo su corrispondenza univoca e non ambigua, esclusione di shape Claude privi di `tools` dai totali byte, esclusione dei symlink esterni non attraversati da falsi positivi `identifier_collision`.
  - Coalescing di `runAudit()` in `src/extension.ts` indicizzato su `(workspace, vscodeWorkspaceTrusted, providers)` e ripulito su `dispose()`; colonne `Installed`/`Declared` aggiunte nella tabella Markdown.
- **Build, typecheck, test e packaging:** `npm run build` (`exit 0`), `npm run typecheck` (`exit 0`), VS Code TypeScript `6.0.3` (`0` diagnostiche), `npm test` (`44/44 pass`, `527,5 ms`), `npm audit --omit=dev` (`0` vulnerabilità). `vsce package` verificato (`38` file, `141,71 KB`), contenente solo `out/src/**/*.js`, `package.json` e `node_modules/smol-toml/` (incluso `LICENSE` BSD-3-Clause), senza test/fixture/sourcemap.
- **Extension Development Host smoke test (`Code.exe`, `EXIT_CODE=0`):** auto-attivazione su `onStartupFinished`, zero documenti untitled aperti all'avvio, Observatory e `PreventiveMonitor` frozen operativi, comandi `sentra.verifyInstallation` e `sentra.runHarnessAudit` registrati, `handle.runAudit()` ripetuto con esito deterministico e apertura documenti untitled Markdown/JSON verificata (selezione interattiva modale QuickPick non guidabile in headless Extension Host).
- **Validazione read-only su installazioni reali (`workspace: f:\Sentra`):**
  - *Codex:* `216` fonti (`143` lette, `73` `external_boundary`), `232` componenti (`180` skill, `29` plugin, `11` hook, `7` MCP, `3` agent, `1` instruction, `1` routing), `1.072.284 B` statici unici + `40.045.674 B` file ausiliari skill separati, `4` overlap (`3` `verified_structural_equivalence`, `1` `identifier_collision`), `11` file runtime letti (`workspaceMatch: mismatched`).
  - *Claude Code:* `59` fonti (`23` lette, `36` `external_boundary`), `61` componenti (`50` skill, `7` agent, `1` plugin, `1` hook, `1` instruction, `1` routing), `82.026 B` statici unici + `1.413.724 B` ausiliari skill, `0` overlap, `78` file runtime letti (`40` shape distinte, `5.917` richieste API, `24` tool nell'ultimo shape: `15` eager / `8` deferred / `1` placeholder, `singleShapeToolsBytes` `6.752–94.424 B`, `derivedCumulativeToolsExposureBytes` `493.060.921 B`, `workspaceMatch: mismatched`).
  - *Report e sicurezza:* JSON `563.609 B`, Markdown `88.850 B` (`638` righe), `0` leak rilevati.
  - *Prestazioni e memoria:* audit combinato `2.730 ms` (`938 ms` Codex, `2.243 ms` Claude), heap post-GC stabile su 3 esecuzioni ripetute (`13,65 → 13,83 → 13,80 MB`, picco heap `81,35 MB` / RSS `308,28 MB`), Observatory + Audit concorrente `2.675 ms` senza interferenze; monitoraggio ordinario (`extractAuditDetails` disabilitato) init `2.833 ms` (su mega-sessione cresciuta a `5.917` richieste), idle `123,8 ms` Codex / `110,3 ms` Claude, `0` file riletti, heap finale post-GC `30,47 MB`.
- **Limitazioni residue documentate:** le API filesystem native non offrono un sandbox ermetico contro race condition TOCTOU durante la lettura; l'escaping Markdown e il data-framing riducono ma non eliminano in assoluto i rischi di prompt injection; VS Code può effettuare backup/hot-exit autonomi sui buffer untitled.

## Revisione del formato Markdown — Compact Audit Report (2026-11-29)

Per rendere il report Markdown direttamente fruibile nel contesto di un coding agent senza duplicare l'intero inventario del report JSON, `formatAuditReportMarkdown` (`src/auditor/report.ts`) è stato aggiornato a una struttura diagnostica compatta in 6 sezioni, mantenendo **invariati** `HarnessAuditReport` e `formatAuditReportJson`:

- **Separazione dei ruoli:** il **JSON** conserva l'inventario completo per componente, tutte le fonti, gli stati dettagliati e l'elenco completo delle diagnostiche; il **Markdown** espone un riepilogo diagnostico deterministico privo di troncamenti arbitrari delle evidenze.
- **Struttura in 6 sezioni:** `01 / Configuration Overview` (cardinalità aggregate per provider, categoria, scope e stato), `02 / Context Footprint` (3 assi separati senza conversioni byte→token), `03 / Runtime Exposure & Utilization` (tabella unificata tool esposti/invocati, esposizioni ripetute, tool senza invocazioni osservate non classificati come inutili, evidenze non attribuibili, hook e subagent), `04 / Structural Findings` (tutte le evidenze delle 5 classi di sovrapposizione in forma fattuale), `05 / Relevant Components` (sottoinsieme selettivo dei componenti legati a overlap, esposizione/invocazione runtime o superfici core MCP/istruzioni/routing), `06 / Coverage & Limitations` (diagnostiche aggregate per `(provider, severity, code)` con cardinalità e fino a 3 sorgenti rappresentative + limitazioni deduplicate).
- **Garanzie invariate:** nessun LLM, nessun tokenizer, nessuna nuova dipendenza, nessuno score di efficienza né raccomandazione automatica; invariati data-framing ed escaping anti-injection.
