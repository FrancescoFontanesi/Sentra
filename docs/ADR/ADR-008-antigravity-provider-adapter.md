# ADR-008 — Antigravity Provider Adapter

- **Identificativo:** ADR-008
- **Data:** 2026-11-29
- **Stato:** Approved
- **Baseline di riferimento:** ADR-001–007 (`Approved`), commit `57a91ce`

---

## Contesto

ADR-001–007 hanno consolidato l'architettura V0.1 di Sentra come estensione VS Code locale, passiva e rigorosamente read-only per **Codex** e **Claude Code** (Usage Observatory, Preventive Monitoring, Context Budget, Harness Auditor e UI Cyber Nihilism).

Questo ADR definisce l'integrazione di **Antigravity** (`antigravity`, codice breve `AGY`) come **terzo provider** supportato da Sentra V0.1, massimizzando la copertura delle metriche effettivamente osservabili in modo passivo senza introdurre parità artificiale, stime sintetiche, dipendenze runtime non approvate o accesso a RPC private del Language Server.

Antigravity viene modellato come un **unico provider** indipendentemente dalla superficie (`Antigravity App` 2.0 / Desktop, `Antigravity CLI` `agy`) e dal modello sottostante utilizzato dall'harness (es. Gemini o altri modelli instradati dall'harness).

---

## 1. Analisi della baseline Sentra (`57a91ce`)

### Componenti già indipendenti dal provider (riutilizzabili direttamente)
- `src/acquisition/jsonl-reader.ts` (`readJsonlSource`, `readJsonSnapshot`, `SourceCursorStore`): lettura incrementale byte-offset con rilevamento troncamento/sostituzione/compressione.
- `src/core/model.ts`: `SentraState`, `SessionRecord`, `TurnRecord`, `InferenceRecord`, `LifecycleEventRecord`, `RuntimeEvidenceRecord`, `NormalizedTokens`.
- `src/observatory/metrics.ts`: `computeProviderMetrics`, `computeContextBudgetMetrics`, `updateTimeDependentMetrics`, `snapshotChangeSignature` (salvo 2 punti minori legati a `claude` quota stale).
- `src/monitoring/rules.ts` & `monitoring.ts`: 5 delle 6 regole preventive (`context_pressure`, `context_growth`, `repeated_context_processing`, `agentic_intensity`, `consumption_acceleration`) operano esclusivamente su `ProviderObservatorySnapshot`.
- `src/auditor/types.ts`, `analyze.ts`, `report.ts`: modello canonico `HarnessAuditReport`, `AuditComponent`, 3 assi di footprint, 5 classi di overlap, formatter Markdown compatto e JSON.
- `src/webview/charts.ts`, `motion.ts`, `sidebar.ts`: grafici `RecentContextChart`, `ContextEvolutionChartWidget`, layout adattivo a 4 sezioni e controlli Context Budget.

### Componenti con assunzioni specifiche sui 2 provider (`codex` | `claude`)
1. **Tipi e manifest:** `ProviderId = 'codex' | 'claude'` (`src/acquisition/types.ts`), `UiProviderId = 'codex' | 'claude'` (`src/ui/protocol.ts`), `VALID_PROVIDERS` e limite `providers.length <= 2` in `parseWebviewMessage`, `package.json` (`sentra.contextBudget.*`).
2. **Path guard:** `src/acquisition/paths.ts` (`SENSITIVE_EXTS` blocca globalmente `.db`, `.sqlite`, `.sqlite-wal`, `.sqlite-shm`).
3. **Normalizzazione e riconciliazione:** `src/core/normalize.ts` (`normalizeCodexUsage`, `normalizeClaudeUsage`), `src/core/reconcile.ts` (switch espliciti `codex` / `claude` su dedup key, parent/subagent, turn, model, usage).
4. **Session Monitor & Observatory:** `src/core/session-monitor.ts` (`selectCodexSession`, `selectClaudeSession`, `ProviderSessionMonitor`), `src/observatory/observatory.ts` (record fisso `{ codex, claude }`, `isProviderAvailable`).
5. **Preventive Monitoring:** `evaluateQuotaPressure` (`src/monitoring/rules.ts`) gestisce rami espliciti per `codex` e `claude`; `PreventiveMonitor` (`src/monitoring/monitoring.ts`) itera sui provider fissi.
6. **Harness Auditor:** `src/auditor/collect.ts` (`collectCodexAudit`, `collectClaudeAudit`, `defaultManagedDirs`), `src/extension.ts` (coalescing opzioni audit).
7. **UI & Webview:** `src/ui/controller.ts` (`readBudget`, `promptBudget`, `writeBudget`), `src/ui/core.ts` (`triggerAudit` default `['codex', 'claude']`), `src/ui/viewmodel.ts` (`PROVIDER_META`, `buildSubscriptionVM`, `buildStatusBarState`), `src/webview/components.ts` (`PROVIDERS`, `SI_CODES`), `src/webview/dashboard.ts` (`AuditScopeChoice`, pulsanti scope Auditor), `media/hud.css` (`.si__bar { width: 50% }`).

---

## 2. Investigazione dell'installazione locale Antigravity e reference tecniche

### Installazione locale rilevata (sola lettura)
| Superficie | Percorso / Binario | Versione rilevata | Directory dati | Stato osservato |
|---|---|---|---|---|
| **Antigravity Desktop / App 2.0** | `%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe` | `44.9.1` | `~/.gemini/antigravity/` + `%APPDATA%\Antigravity\` | Attiva (conversazione live con WAL/SHM) |
| **Antigravity CLI (`agy`)** | `%LOCALAPPDATA%\agy\bin\agy.exe` | `1.5.16` | Unificata in `~/.gemini/antigravity/` (legacy in `~/.gemini/antigravity-cli/`) | Installata; sessioni CLI presenti in `antigravity/conversation_summaries.db` (`source = CORTEX_TRAJECTORY_SOURCE_CLI`) |
| **Antigravity ACP** | `~/.gemini/antigravity-acp/` | — | Assente | Non presente localmente |
| **Configurazione condivisa** | `~/.gemini/config/` | — | `config.json`, `mcp_config.json`, `plugins/`, `projects/`, `sidecars/` | Presente e attiva (es. plugin `ponytail`, `basic-memory`) |
| **Skill condivise** | `~/.agents/` | — | `skills/` (44 skill), `.skill-lock.json` | Presente (condivisa tra harness) |
| **VS Code Extension Host** | `D:\Microsoft VS Code\Code.exe` | VS Code `1.148.0`, Electron `43.8.10`, Node `v24.22.1` | — | `require('node:sqlite').DatabaseSync` verificato disponibile |

### Valutazione delle reference tecniche
- **Documentazione ufficiale locale & online** (`~/.gemini/antigravity/builtin/skills/antigravity_guide/` e `agy-customizations/`): conferma l'architettura unificata delle personalizzazioni (`~/.gemini/config/`, `.agents/`, `skills.json`, `plugins.json`, `hooks.json`, `mcp_config.json`, regole `GEMINI.md`/`AGENTS.md`, progressive disclosure e limiti 24 KB / 20K token per regole).
- **Implementazioni indipendenti di confronto** (`rimio-ai/rimz`, `yuhuan-dev/antigravity-usage-monitor`, `Sethu-madhav/antigravity-usage`, `tokmesh-core`, `datadog-labs/trajectory`, `robinebers/openusage`): usate esclusivamente come materiale di confronto (zero dipendenze). Alcuni progetti community (es. `openusage`, `antigravity-usage`) interrogano RPC locali del Language Server o script statusline per ottenere le quote account; tali meccanismi sono **esplicitamente esclusi** dal perimetro passivo V0.1 di Sentra.

---

## 3. Discovery e validazione empirica delle sorgenti

Ispezione passiva e read-only eseguita su tutte le 16 conversazioni di `~/.gemini/antigravity/` e su un campione di 15 delle 535 conversazioni legacy di `~/.gemini/antigravity-cli/`:

| Sorgente | Percorso canonico | Formato | Copertura osservata | Informazioni verificate | Rischi / Note |
|---|---|---|---|---|---|
| **Transcript compatto** | `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` (e legacy `antigravity-cli/brain/<id>/...`) | JSONL append-only | **16/16 (100%)** in `antigravity`; **517/535 (96,6%)** in `antigravity-cli` | `step_index`, `type` (`USER_INPUT`, `PLANNER_RESPONSE`, `CHECKPOINT`, `SYSTEM_MESSAGE`, `GENERIC`, `ERROR_MESSAGE`), `status`, `source`, `created_at` (ISO-8601 UTC), `model` (stringa leggibile), `input_tokens`, `cache_read_tokens`, `output_tokens`, `tool_calls[].name`, `thinking` (flag presenza) | Contiene campi testuali (`content`, `thinking`): **mai** memorizzati né esportati da Sentra (allowlist stretta di soli campi numerici/metadati). |
| **Transcript esteso** | `.../transcript_full.jsonl` | JSONL | 16/16; 517/535 | Identico schema di `transcript.jsonl` ma ~2x più grande (senza troncamento dei contenuti) | **Non letto**: ridondante rispetto a `transcript.jsonl` e più costoso in I/O. |
| **Indice conversazioni** | `~/.gemini/antigravity/conversation_summaries.db` (+ `-wal`/`-shm`) | SQLite 3 (WAL) | 574 righe (16 App + 558 CLI) | `conversation_id`, `last_modified_time`, `last_user_input_time`, `workspace_uris` (JSON array `file:///...`), `status` (`CASCADE_RUN_STATUS_RUNNING`/`IDLE`), `source`, `parent_conversation_id`, `nesting_depth`, `agent_name`, `step_count`, `not_fully_idle` | `title`, `preview`, `raw_summary` e tabelle `conversations_fts*` **esclusi** dalle query per sicurezza/privacy. |
| **DB conversazione** | `~/.gemini/antigravity/conversations/<id>.db` (+ `-wal`/`-shm`) | SQLite 3 (WAL) + Protobuf | 16 DB (fino a 58,6 MB live) | `trajectory_meta` (`trajectory_id`, `cascade_id`, `trajectory_type`, `source`), `trajectory_metadata_blob` (`f1.f1`/`f7` = workspace URI), `steps` (`idx`, `step_type` 15=`PLANNER_RESPONSE` / 23=`CHECKPOINT`, `status`, `metadata` Protobuf con `f9`=`ModelUsage`), `gen_metadata` (`idx`, `data` Protobuf con `f1.f4`=`ModelUsage` e `f1.f9.f10.f4`=256000/512000). `parent_references` osservata sempre vuota (`0` righe su 31 DB). | Acceduto **solo** per la sessione selezionata (e relativi subagent) con query selettive e decodifica Protobuf minimale. |
| **Stato / Config / Quota** | `antigravity_state.pbtxt`, `jetski_state.pbtxt`, `daemon/hub_*.json`, `AppData\Roaming\Antigravity\*` | pbtxt / JSON | Presenti | Solo stato onboarding, `last_selected_agent_model`, porte daemon. **Nessun file locale contiene snapshot di quota account o finestre di reset.** | `installation_id`, `credential-user-scope`, `Local State`, `Network`, `SharedStorage` restano **strettamente bloccati**. |
| **Configurazioni Auditor** | `~/.gemini/config/{config.json,mcp_config.json,plugins/,projects/}`, `~/.gemini/antigravity/{builtin/skills/,mcp/}`, `~/.agents/skills/`, `<workspace>/{.agents/,GEMINI.md,AGENTS.md}`, `~/.gemini/antigravity-cli/settings.json` | JSON / Markdown | Presenti | Inventario completo di MCP, skill, plugin, hook, regole/istruzioni, routing e schemi tool MCP differiti (`~/.gemini/antigravity/mcp/<server>/*.json`). | Solo lettura selettiva con redazione segreti/env values come da ADR-006. |

---

## 4. Strategia di acquisizione (ibrida gerarchica)

In conformità all'ordine di preferenza definito:

1. **Fonte primaria per la serie temporale e le inferenze: `transcript.jsonl` (riutilizzo diretto di `readJsonlSource` + `SourceCursorStore`)**
   - Fornisce nativamente: `created_at` (timestamp affidabile per Burn Rate 5m), `model` leggibile, `input_tokens`, `cache_read_tokens`, `output_tokens`, `USER_INPUT` (turn), `CHECKPOINT` (compaction), `tool_calls[].name` (evidenza runtime Auditor).
   - Validato contro `conversations/<id>.db`: **0 mismatch** su `103/103` (sessione chiusa) e `454/454` (sessione attiva da 58,6 MB) record correlati.
   - Copre anche i rari casi (4–5 step su >100) in cui `steps.idx` in SQLite ha subito riordinamento/sostituzione mentre `transcript.jsonl` ha preservato l'evento `PLANNER_RESPONSE`.
2. **Fonte complementare circoscritta via `node:sqlite` (read-only): `conversation_summaries.db` + `conversations/<id>.db`**
   - **`conversation_summaries.db`**: usato come indice leggero per `workspace_uris`, collegamento `parent_conversation_id` / `nesting_depth` / `agent_name` (subagent) e individuazione rapida dei candidati recenti (App + CLI). Se assente/bloccato, fallback automatico su scan mtime di `brain/*/logs/transcript.jsonl`.
   - **`conversations/<id>.db`** (letto incrementalmente con `WHERE idx > lastIdx` solo per la sessione selezionata e i suoi subagent): arricchisce le inferenze con:
     - `response_id` (`ModelUsage.f7`, stringa opaca deterministica es. `mnQHa9TCGv2lvdIP89_twAc`) per deduplicazione forte;
     - `reasoningTokens` (`ModelUsage.f9`, verificato con `f9 + f10 === f3 === output_tokens`);
     - `cacheWriteTokens` (`ModelUsage.f4`, se presente in modelli non-Gemini);
     - `harnessContextCap` (`gen_metadata` `f1.f9.f10.f4`, osservato `256000` o `512000` — vedi *Open Questions*).
   - **Nessun doppio conteggio:** `transcript.jsonl` è la fonte autorevole per l'emissione di `usage_point` (`PLANNER_RESPONSE` e `CHECKPOINT` con token) e `lifecycle` (`USER_INPUT`, `CHECKPOINT`). SQLite arricchisce il record corrispondente per `(conversationId, stepIndex)` o fornisce fallback se `transcript.jsonl` manca (es. 18 vecchie sessioni CLI), **mai** generando un secondo `InferenceRecord`.

### Decodifica Protobuf minimale (zero dipendenze)
Non è necessaria alcuna libreria Protobuf né decodifica completa dei payload. Un decoder wire-format di ~60 righe (`src/providers/antigravity/proto.ts`) estrae esclusivamente:
- `steps.metadata` → field `9` (`ModelUsage`): `f1` (model enum, varint), `f2` (uncached input, varint), `f3` (output, varint), `f4` (cache_write, varint opzionale), `f5` (cache_read, varint), `f7` (response_id, length-delimited ASCII), `f9` (thinking/reasoning, varint), `f10` (candidate output, varint).
- `trajectory_metadata_blob.data` → `f1.f1` / `f7` (workspace URI, solo se `conversation_summaries.db` non disponibile).
- `gen_metadata.data` → `f1.f4` (`ModelUsage`) e `f1.f9.f10.f4` (limite contesto harness, varint).

---

## 5. SQLite, compatibilità runtime ed eccezione circoscritta alla denylist

### Compatibilità `node:sqlite`
- **Extension Host locale (VS Code `1.148.0`):** Node `v24.22.1` (Electron `43.8.10`) → `require('node:sqlite').DatabaseSync` verificato funzionante.
- **Baseline minima (`engines.vscode: "^1.101.0"`):** VS Code 1.101 usa Electron 35 / Node 22.14+, dove `node:sqlite` è presente nativamente (con `ExperimentalWarning`).
- **Degradazione sicura:** caricamento lazy `try { require('node:sqlite') } catch { return null }` senza aggiungere alcuna dipendenza npm. Se `node:sqlite` non fosse disponibile o un DB risultasse `SQLITE_BUSY`/`SQLITE_CORRUPT`, l'adapter degrada automaticamente a solo `transcript.jsonl` emettendo una diagnostica `source_unreadable`.

### Verifica concorrenza WAL/SHM e sicurezza
- Apertura rigorosamente in sola lettura: `new DatabaseSync(dbPath, { readOnly: true, timeout: 500 })`.
- Verificato empiricamente sulla conversazione live da `58,6 MB` con file `-wal` e `-shm` attivi: apertura e query completate senza errori di lock, senza creare/modificare file WAL/SHM e senza alterare `mtime`/`size`.
- **Eccezione circoscritta alla denylist (`src/acquisition/paths.ts`):** la denylist globale su `.db`/`.sqlite*` resta **intatta** per tutti i percorsi generici e per tutti gli altri provider. Viene introdotta una funzione dedicata `isAllowedAntigravitySqlitePath(canonicalPath, roots)` che consente l'accesso read-only **esclusivamente** a:
  1. `<agyRoot>/conversation_summaries.db`
  2. `<agyRoot>/conversations/<uuid>.db` (nome file strettamente conforme a UUID v4 + `.db`, dentro `realpath` verificato di `~/.gemini/antigravity` o `~/.gemini/antigravity-cli`).
- **Esclusione assoluta:** nessun accesso a DB sotto `%APPDATA%\Antigravity\` (`DIPS`, `SharedStorage`, `declarative_performance_observer.db`), né a file di credenziali, account o autenticazione.
- **Query consentite (allowlist statica):** solo `SELECT` esplicite su `conversation_summaries` (escludendo `title`, `preview`, `raw_summary`), `trajectory_meta`, `trajectory_metadata_blob`, `steps` (`idx, step_type, status, metadata`), `gen_metadata` (`idx, data`). Nessuna query su `conversations_fts*` o `steps.step_payload`.

---

## 6. Normalizzazione e deduplicazione

### Semantica verificata empiricamente
Su `02f3da56-...` e `f57fa462-...` (`557` inferenze verificate):
- **`input_tokens` (JSONL) / `ModelUsage.f2` (SQLite):** è **strettamente uncached input** (esclude `cache_read_tokens`). Prova: `input_tokens < cache_read_tokens` in 92/108 inferenze; la progressione del contesto segue esattamente `(input_tokens + cache_read_tokens)_t ≈ (input_tokens + cache_read_tokens + output_tokens)_{t-1} + tool_result_tokens`.
- **`cache_read_tokens` / `ModelUsage.f5`:** token serviti da prompt cache.
- **`cache_write_tokens` / `ModelUsage.f4`:** assente (`undefined`) sui modelli Gemini osservati; gestito se presente (`totalInputTokens = uncached + cacheRead + (cacheWrite ?? 0)`).
- **`totalInputTokens`:** `input_tokens + (cache_read_tokens ?? 0) + (cache_write_tokens ?? 0)` (`provenance: 'derived'`).
- **`output_tokens` / `ModelUsage.f3`:** **include** i reasoning/thinking tokens. Prova: `f9 + f10 === f3` esattamente in tutti i record ispezionati (`245+143=388`, `1714+4087=5801`, `9+1257=1266`).
- **`reasoningTokens` (`ModelUsage.f9`):** popolato solo quando SQLite è disponibile e `f9 <= f3` (mai stimato da `transcript.jsonl`, dove `thinking` è solo testo/flag).
- **Metriche per singola generazione:** ogni `PLANNER_RESPONSE` (e ogni `CHECKPOINT` di compaction) rappresenta una singola generazione non cumulativa.
- **Chiamate ausiliarie / step non-inferenza:** step di tipo `USER_INPUT`, `GENERIC`, `SYSTEM_MESSAGE`, `ERROR_MESSAGE` non vengono mai convertiti in inferenze. Solo record con `type ∈ {'PLANNER_RESPONSE', 'CHECKPOINT'}` e consumo token positivo (`hasPositiveConsumption`) generano un `InferenceRecord`.

### Chiave di deduplicazione deterministica
- **Chiave primaria (quando disponibile `response_id` da SQLite `ModelUsage.f7`):** `antigravity:resp:<responseId>` (verificata 0 duplicati su 456 inferenze).
- **Chiave di fallback (modalità JSONL-only o step senza `f7`):** `antigravity:step:<conversationId>:<stepIndex>` con alias registrato in `state.inferenceAliases` per riconciliare automaticamente eventuali arricchimenti SQLite successivi sullo stesso `(conversationId, stepIndex)`.
- **Timestamp:** utilizzato esclusivamente `created_at` nativo da `transcript.jsonl` (o timestamp Protobuf di `steps.metadata.f1` in fallback SQLite). **Mai** usato `mtime` del `.db` come timestamp di generazione.

---

## 7. Session-centric monitoring e aggiornamento incrementale

- **Politica Observatory:** `activity_first` (coerente con ADR-004 §9).
- **Identità della sessione:** `conversation_id` (UUID v4), unificata tra App (`~/.gemini/antigravity/`) e CLI (`~/.gemini/antigravity/` e legacy `~/.gemini/antigravity-cli/`).
- **Individuazione sessione principale più recente:**
  1. Se `conversation_summaries.db` è leggibile e cambiato (`mtime`/`size` di `.db` o `.db-wal`): query top-20 righe ordinate per `last_modified_time DESC`.
  2. Esclusione subagent dalla candidatura a sessione primaria: righe con `parent_conversation_id != ''` o `nesting_depth > 0` attribuiscono la propria attività al `parent_conversation_id` (come per Codex/Claude), senza mai essere promosse a sessione primaria.
  3. Recenza verificata tramite tail-peek (`peekLastActivityFromTail`, ≤ 32 KB) sul `transcript.jsonl` dei top candidati (caching per `mtime/size/ino` già presente in `TailActivityCacheEntry`), usando `created_at` dell'ultimo evento `USER_INPUT`/`PLANNER_RESPONSE`/`CHECKPOINT`. Fallback su `last_modified_time` di `conversation_summaries` o `mtime` del file solo se `transcript.jsonl` non contiene timestamp validi.
  4. **Workspace:** estratto da `workspace_uris` (decodificando `file:///...` via `fileURLToPath`) per display in Observatory e per priorità `workspace_first` nell'Harness Auditor.
  5. **Subagent della sessione selezionata:** tutte le conversazioni con `parent_conversation_id === selected.sessionId` vengono aggiunte come sorgenti secondarie della sessione (contribuendo a `usage.subagents` e `burnRate` session-total, mai inquinando il contesto della sessione principale).
- **Aggiornamento incrementale (zero riletture inutili):**
  - `transcript.jsonl`: cursore byte-offset nativo di `SourceCursorStore` (`filesSkippedUnchanged` quando `mtime/size/ino` invariati).
  - `conversations/<id>.db`: cursore `(lastStepIdx, lastGenMetaIdx, dbMtimeMs, walMtimeMs, walSize)`. Se `.db` e `.db-wal` sono invariati, **0 query SQLite**; se cambiati, solo `WHERE idx > lastStepIdx` (`0,08 ms` misurati).
- **Monitoraggio di 1 sola sessione per provider**, nessun indice globale, nessuna persistenza su disco, stesso timer unico da `3.000 ms` di `UsageObservatory`.

---

## 8. Coverage Matrix — Metriche e Regole Preventive

### Metriche Sentra
| Metrica | Disponibilità | Sorgente | Semantica / Derivazione | Copertura | Limitazioni / Note |
|---|---|---|---|---|---|
| **Contesto corrente** | Disponibile | `transcript.jsonl` | `input_tokens + cache_read_tokens` dell'ultima inferenza primaria valida (`PLANNER_RESPONSE`) | `full` (derivata) | Esclude subagent e `CHECKPOINT` se non rappresentano il prompt principale. |
| **Context window** | Parziale / Condizionata | `conversations/<id>.db` (`gen_metadata` `f1.f9.f10.f4`) | Valori osservati: `256.000` / `512.000` | `partial` o `unavailable` | Vedi *Open Question #1*: rappresenta il tetto harness/compaction, non necessariamente la finestra grezza del modello (es. 1M). |
| **Input (totale / uncached / cache-read)** | Disponibile | `transcript.jsonl` (+ SQLite verifica) | `uncached = input_tokens`, `cacheRead = cache_read_tokens`, `total = uncached + cacheRead` | `full` | `cache_write` osservato assente su Gemini; gestito se presente in `ModelUsage.f4`. |
| **Output** | Disponibile | `transcript.jsonl` | `output_tokens` (include reasoning) | `full` (osservata) | — |
| **Reasoning / Thinking** | Condizionata | `conversations/<id>.db` (`ModelUsage.f9`) | Osservato nativamente (`f9 <= f3`) quando SQLite è disponibile | `observed` (con SQLite) / `unavailable` (JSONL-only) | Mai stimato dal testo `thinking` di JSONL. |
| **Context Evolution** | Disponibile | `transcript.jsonl` | Serie ordinata di `totalInputTokens` per inferenza primaria + marker `CHECKPOINT` | `full` | — |
| **Inferenze (primary / subagents)** | Disponibile | `transcript.jsonl` + `conversation_summaries.db` | Conteggio deduplicato (`PLANNER_RESPONSE`) separato tra primary e child conversations | `full` | Subagent non collegati se `conversation_summaries.db` è assente. |
| **User turn** | Disponibile | `transcript.jsonl` | Ricostruiti dagli eventi `type === 'USER_INPUT'` (`source === 'USER_EXPLICIT'`) | `full` | `inferencesInLatestTurn` calcolato fino all'ultimo `PLANNER_RESPONSE`. |
| **Subagent** | Disponibile | `conversation_summaries.db` (`parent_conversation_id`) | Sessioni figlie collegate al `parent_conversation_id` | `full` (con summaries DB) | `parent_references` osservata vuota; dipende da `conversation_summaries.db`. |
| **Compaction** | Disponibile | `transcript.jsonl` (`type === 'CHECKPOINT'`) | Evento lifecycle `compaction` esplicito con timestamp e step index | `full` (osservata) | — |
| **Processing / Inference / Cache-read Rate (5m)** | Disponibile | `transcript.jsonl` (`created_at`) | Finestre mobili 5m corrente e precedente basate su timestamp ISO-8601 nativi | `full` | Nessun timestamp sintetico necessario. |
| **Quota account e reset** | **Non disponibile** | Nessuna fonte passiva locale | — | `unavailable` | Ottenibile solo via RPC private del Language Server (escluse in V0.1). |
| **Context Budget (Excess / Cum / Th.Red)** | Disponibile | `computeContextBudgetMetrics` + `sentra.contextBudget.antigravity` | Identico a Codex/Claude; indipendente dalla context window | `complete` (quando abilitato) | Impostazione dedicata `sentra.contextBudget.antigravity`. |

### Regole Preventive (6 regole esistenti, nessuna nuova regola)
| Regola | Compatibilità Antigravity | Note |
|---|---|---|
| **Context Pressure** | Valutabile **solo** se `contextWindow` è esposto (vedi OQ #1); altrimenti `not_evaluable` (`context_window_unavailable`) | Nessuna stima hardcoded della finestra per nome modello. |
| **Context Growth** | **Valutabile** (`full`) | Rispetta automaticamente i boundary `CHECKPOINT` (compaction) e i cambi modello. |
| **Repeated Context Processing** | **Valutabile** (`full`) | Usa `cacheReadTokensPerMin` e `inputTokensPerMin` su 5m con timestamp nativi. |
| **Agentic Intensity** | **Valutabile** (`full`) | Usa i turn ricostruiti da `USER_INPUT`. |
| **Consumption Acceleration** | **Valutabile** (`full`) | Usa finestre 5m corrente e precedente con timestamp nativi. |
| **Quota Pressure** | **`not_evaluable`** (`unavailable`) | Nessuna fonte passiva di quota account in V0.1. |

### Configurazione auto-compaction nativa (`AGY_CLI_AUTO_COMPACT_OVERRIDE`)
`AGY_CLI_AUTO_COMPACT_OVERRIDE` è documentata nelle release compatibili di Antigravity CLI, indipendentemente dalla presenza di una configurazione attiva nell'installazione locale. Sentra può osservarne l'eventuale presenza nell'ambiente (solo nome variabile in `provider_routing`, mai valore) e documentarla nell'Auditor, ma **non modifica mai** tale configurazione né applica compaction automatiche.

---

## 9. Harness Auditor per Antigravity

Riutilizzo integrale di `AuditComponent`, 3 assi di footprint (`static`, `declared`, `runtime`), 5 classi di overlap, `HarnessAuditReport`, formatter Markdown compatto e JSON.

### Fonti statiche e runtime per le 7 categorie esistenti
| Categoria | Fonti statiche (scope e precedenza) | Evidenze runtime verificabili | Stato ciclo di vita ricostruibile |
|---|---|---|---|
| **1. `mcp_server`** | Global: `~/.gemini/config/mcp_config.json`; Plugin: `<plugin>/mcp_config.json` (solo se plugin abilitato). | Tool invocati in `transcript.jsonl` (`tool_calls[].name`); schemi differiti in `~/.gemini/antigravity/mcp/<server>/*.json` (`byteSize`, `schemaSha256`, `instructions.md`). | `discovered`, `declared`, `enabled`, `exposedToModel: 'deferred' | 'unknown'`, `invoked`. |
| **2. `skill`** | Workspace (gerarchico CWD→repo root): `.agents/skills/*/SKILL.md`, `.agents/skills.json` (`entries`/`inherits`/`include_only`/`exclude`); Global: `~/.gemini/config/skills/`, `~/.agents/skills/`; Built-in: `~/.gemini/antigravity/builtin/skills/`; Plugin: `<plugin>/skills/*/SKILL.md`. Deduplica su `realpath`. | Progressive disclosure documentata (solo `name`+`description` iniettati di default). Invocazioni non loggate come evento dedicato (eventuale `read_file` su `SKILL.md` in `tool_calls`). | `discovered`, `declared`, `enabled`, `exposedToModel: 'deferred'` (metadati) / `'not_observed'` per attivazione. |
| **3. `plugin`** | Workspace: `.agents/plugins/*/plugin.json`, `.agents/plugins.json`; Global: `~/.gemini/config/plugins/*/plugin.json` (supporta anche `.antigravity-plugin/plugin.json`, `.gemini-plugin/plugin.json`). Stato abilitazione: `config.json#plugins.<dir>.enabled` vince su `plugin.json#disabled`. | Componenti figli collegati tramite `originPluginId` (nessun doppio conteggio). | `discovered`, `installed: 'yes'`, `enabled` (deterministico da `config.json` + `plugin.json`). |
| **4. `hook`** | Workspace: `.agents/hooks.json`; Global: `~/.gemini/config/hooks.json`; Plugin: `<plugin>/hooks.json` (solo root del plugin). Eventi: `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`; flag `enabled` per hook. | Esecuzioni hook **non** registrate in `transcript.jsonl` → `invoked: 'not_observed'` (nota esplicita di coverage). | `discovered`, `declared`, `enabled`, `exposedToModel: 'not_observed'`. |
| **5. `agent`** | Subagent built-in/custom definiti in plugin o workspace (se presenti). | Subagent effettivamente eseguiti osservati in `conversation_summaries.db` (`parent_conversation_id === sessionId`, `agent_name`) e `tool_calls` (`invoke_subagent`, `define_subagent`). | `observed_runtime` per subagent eseguiti. |
| **6. `instruction_file`** | Workspace (CWD→repo root): `GEMINI.md`, `AGENTS.md`, `.agents/rules/*.md`, `.agents/rules.json`; Plugin: `<plugin>/rules/*.md` (es. `rules/AGENTS.md`). Deduplica su `realpath`. | Iniezione per-file non scomponibile nel transcript; annotati i limiti documentati (`24 KB/file`, budget aggregato `20.000` token per regole user/workspace). | `discovered`, `declared`, `applicableToWorkspace`, `exposedToModel: 'unknown'` (non dedotto dalla sola presenza). |
| **7. `provider_routing`** | `~/.gemini/config/config.json` (`userSettings`, `sidecars`), `~/.gemini/antigravity-cli/settings.json` (`permission`/`permissions`, `statusLine` sanitizzato, `trustedWorkspaces`), variabili env `AGY_*`/`GEMINI_*` (*solo nomi*, mai valori). | Modelli effettivamente usati in `transcript.jsonl` (`model`). | `declared` + `observed_runtime`. |

Vincoli di sicurezza ADR-006 integralmente preservati: lettura solo dentro root autorizzate, redazione valori `env`, blocco assoluto su credenziali/segreti/token OAuth/prompt.

---

## 10. Architettura proposta (estensione minimale)

### Nuovi moduli in `src/providers/antigravity/`
1. `src/providers/antigravity/discovery.ts`: risoluzione root (`~/.gemini/antigravity`, fallback/unificazione legacy `~/.gemini/antigravity-cli`, `~/.gemini/config`), validazione `isAllowedAntigravitySqlitePath`, discovery sorgenti.
2. `src/providers/antigravity/proto.ts`: decoder Protobuf wire-format minimale (~60 LOC, zero dipendenze) per `ModelUsage`, `trajectory_metadata_blob`, `gen_metadata`.
3. `src/providers/antigravity/sqlite-reader.ts`: wrapper `node:sqlite` lazy read-only (`timeout: 500`, allowlist statica query `SELECT`, cursore incrementale per `idx`, degradazione sicura se assente/bloccato).
4. `src/providers/antigravity/parser.ts`: parser per `transcript.jsonl` (`USER_INPUT`, `PLANNER_RESPONSE`, `CHECKPOINT`, `tool_calls`) + arricchimento da record SQLite → `ObservationEnvelope`.

### Modifiche trasversali minime (da 2 a 3 provider)
- `src/acquisition/types.ts`: `ProviderId = 'codex' | 'claude' | 'antigravity'` (+ `export const ALL_PROVIDERS = ['codex', 'claude', 'antigravity'] as const`).
- `src/acquisition/paths.ts`: export `isAllowedAntigravitySqlitePath` (eccezione strettamente circoscritta senza alterare `isCredentialOrSecretPath` / `isSensitivePath`).
- `src/core/normalize.ts`: `normalizeAntigravityUsage`.
- `src/core/reconcile.ts`: ramo `antigravity` per dedup key (`antigravity:resp:` / `antigravity:step:`), subagent linking, turn da `USER_INPUT` e compaction da `CHECKPOINT`.
- `src/core/session-monitor.ts`: `selectAntigravitySession` (`activity_first` / `workspace_first`) + ramo `antigravity` in `ProviderSessionMonitor`.
- `src/observatory/observatory.ts`: estensione mappa `monitors`/`snapshots`/`signatures` a `ALL_PROVIDERS` + `isProviderAvailable('antigravity')`.
- `src/monitoring/monitoring.ts` & `rules.ts`: iterazione su `ALL_PROVIDERS`; `evaluateQuotaPressure` restituisce `not_evaluable` per `antigravity`.
- `src/auditor/collect.ts` & `src/extension.ts`: `collectAntigravityAudit` + registro provider Auditor.
- `package.json`: aggiunta proprietà `sentra.contextBudget.antigravity` (`type: ["number", "null"]`, `default: null`, `minimum: 1000`).

Nessuna modifica o riscrittura di `src/providers/codex/` o `src/providers/claude/`.

---

## 11. Integrazione UI (adattamenti circoscritti ad ADR-007)

Design Cyber Nihilism e 4 sezioni operative della Sidebar **invariati**. Adattamenti minimi:
1. **`src/ui/protocol.ts`:** `UiProviderId = 'codex' | 'claude' | 'antigravity'`, `VALID_PROVIDERS` a 3 elementi, limite `providers.length <= 3` in `parseWebviewMessage`.
2. **`src/ui/viewmodel.ts`:** `PROVIDER_META.antigravity = { label: 'Antigravity', short: 'AGY' }`; aggregazione alert nella Status Bar su tutti e 3 i provider; stato `Quota` = `UNAVAILABLE · PASSIVE` per Antigravity.
3. **`src/ui/controller.ts` & `src/ui/core.ts`:** `readBudget`/`promptBudget`/`writeBudget` tipizzati su `UiProviderId`; default `triggerAudit` esteso ai 3 provider.
4. **Selettore Swiss Index (`src/webview/components.ts` & `media/hud.css`):**
   - `PROVIDERS` a 3 voci: `CODEX` (`01 / 03`), `CLAUDE CODE` (`02 / 03`), `ANTIGRAVITY` (`03 / 03`); `SI_CODES.antigravity = 'AGY'`.
   - `.si__bar`: larghezza dinamica `calc(100% / 3)` (o CSS custom property `--si-count: 3`, `width: calc(100% / var(--si-count))`) così `translateX(idx * 100%)` copre esattamente i 3 segmenti.
   - **Verifica lunghezza `ANTIGRAVITY`:** `ANTIGRAVITY` (11 caratteri) ha esattamente la stessa lunghezza di `CLAUDE CODE` (11 caratteri); `.si__name` usa già `max-width: 100%; overflow: hidden; text-overflow: ellipsis;` e scala con `--si-name-size` nei livelli `fit()` 0–6 senza rotture di layout.
   - Navigazione ciclica `(idx + dir + 3) % 3` invariata per click, wheel e frecce tastiera.
   - Indicatore `NEXT / ...` (e badge alert su altri provider): mostra il provider successivo nel ciclo e segnala eventuali alert attivi sugli altri due provider.
5. **Harness Auditor (`src/webview/dashboard.ts` & `media/hud.css`):**
   - Scope radio group: `ALL` | `CODEX` | `CLAUDE` | `AGY`.
   - Griglia sezioni Auditor (`.aud-grid`): layout adattivo a 1, 2 o 3 colonne (`grid-template-columns: repeat(auto-fit, minmax(340px, 1fr))`) preservando leggibilità su tutte le larghezze.

---

## 12. Performance e sicurezza

### Evidenze empiriche su sessione reale live (`58,6 MB`, 2.087 righe JSONL, 453 generazioni)
| Operazione | Costo iniziale (cold) | Costo incrementale (warm) |
|---|---|---|
| `conversation_summaries.db` (top 20) | `14,77 ms` | `0 ms` (skip su mtime/WAL invariati) |
| `transcript.jsonl` (`3,86 MB`) | `23,78 ms` | `< 1 ms` (byte-offset `SourceCursorStore`) |
| `conversations/<id>.db` (`steps` usage) | `4,59 ms` | `0,08 ms` (`WHERE idx > ?`) |
| `conversations/<id>.db` (`gen_metadata`) | `10,47 ms` | `0,07 ms` (`WHERE idx > ?`) |
| **Totale per ciclo refresh (3.000 ms)** | **~53,6 ms** | **< 1 ms (idle: 0 I/O)** |

### Invarianti di sicurezza
- Zero accessi di rete, zero RPC verso `daemon/hub_*.json` o Language Server, zero hook installati da Sentra, zero modifiche a file/DB Antigravity.
- Isolamento errori per provider già garantito da `UsageObservatory.executeProviderRefresh`.
- Zero contenuti di prompt, risposte, thinking o payload tool memorizzati in `SentraState` o esportati nei report.

---

## 13. Strategia di validazione

1. **Unit & integration test (`test/antigravity.test.ts`):**
   - Discovery (App + CLI unificata + legacy, root mancanti, path traversal bloccati, denylist DB non-Antigravity preservata).
   - Decodifica Protobuf minimale (`ModelUsage` completo, parziale, troncato/corrotto senza eccezioni).
   - Normalizzazione token (`input_tokens` uncached + `cache_read_tokens` + `cache_write_tokens`, `reasoningTokens <= outputTokens`, `hasPositiveConsumption`).
   - Deduplicazione (`response_id` vs fallback `step_index`, arricchimento SQLite senza doppio conteggio).
   - Aggiornamento incrementale (byte-offset JSONL + `WHERE idx > ?` SQLite) e cambio sessione `activity_first` (inclusa attribuzione subagent senza promozione).
   - Resilienza SQLite (DB mancante, bloccato/corrotto, assenza `node:sqlite` → fallback JSONL-only).
   - Timestamp mancanti, coverage parziale, Context Budget, 6 regole preventive (`quota_pressure` = `not_evaluable`).
   - Harness Auditor (7 categorie, `config.json` override su `plugin.json#disabled`, `skills.json`/`plugins.json` `inherits`/`exclude`, redazione `env`, `workspace_first`).
   - UI & protocollo (`parseWebviewMessage` a 3 provider, Swiss Index ciclo 01/03→02/03→03/03, Status Bar aggregata, Auditor scope `ALL/CODEX/CLAUDE/AGY`).
   - Regressione completa sui 61 test esistenti (`codex` e `claude`).
2. **Validazione read-only su installazione locale reale:** verifica conteggi, performance e integrità `mtime`/`size` sui DB live.
3. **Smoke test in Extension Development Host reale** (`Code.exe`): verifica `node:sqlite`, attivazione, selezione 3 provider, `sentra.contextBudget.antigravity`, audit on-demand.

---

## 14. Decisioni approvate e vincoli integrativi (Approval & Implementation)

Le tre questioni aperte della proposta e le precisazioni P1–P6 sono state risolte e approvate come segue:

1. **OQ1 — Context Window:** `f1.f9.f10.f4` **non** viene utilizzato come capacità del modello finché la sua semantica non è verificata ufficialmente. `contextWindowTokens` resta `undefined`/`null`, `Context Pressure` resta `not_evaluable`, e `sentra.contextBudget.antigravity` opera senza tetto derivato dalla capacità del modello.
2. **OQ2 — SQLite (`node:sqlite`):** caricamento condizionale (`try { require('node:sqlite') } catch`), apertura read-only compatibile con Node 22.15 (`{ readOnly: true }`, senza opzioni non portabili, attesa nulla/minima via `PRAGMA busy_timeout`), eccezione strettamente circoscritta ai soli `conversation_summaries.db` e `conversations/<uuid>.db` dentro le root canoniche Antigravity, denylist generale intatta, fallback automatico JSONL-only, zero nuove dipendenze npm e nessun innalzamento di `engines.vscode`.
3. **OQ3 — Directory legacy:** entrambe le root (`~/.gemini/antigravity/` e `~/.gemini/antigravity-cli/`) sono scansionate e deduplicate per `conversation_id` verificato (la root legacy non è subordinata all'assenza della root unificata).
4. **Subscription Quota via CLI nativa `agy` (eccezione esplicita e circoscritta):**
   - Comando validato localmente su `agy v1.5.16`: `agy -p "/quota" --output-format json` (`exit=0`, `num_turns=0`, `status="SUCCESS"`, `command.name="usage"`, `0` conversazioni persistenti create, `0` token consumati, ~`5 s` asincroni).
   - Reference implementativa primaria: Only-One-Chat (`e5aeef3f09456c22e833fb9a04856692a2ebddd9`), senza importare dipendenze né l'adapter ACP.
   - Garanzie: check preventivo `agy --version >= 1.1.11` con cache invalidata su cambio `mtime`/`size` dell'eseguibile; `spawn` asincrono senza shell (`windowsHide: true`, `stdio: ['ignore', 'pipe', 'pipe']`); rimozione variabili `*_API_KEY`/`*_ACCESS_TOKEN`/`*_AUTH_TOKEN`; timeout, cap byte stdout/stderr, verifica `exitCode === 0`, `status === 'SUCCESS'`, `command.name === 'usage'`, `num_turns === 0`; cancellazione/terminazione su `dispose()`; TTL 5 minuti dentro il ciclo di refresh esistente (non bloccante, anti-concorrenza, backoff su errore); flag di controllo per futura disabilitazione integrale delle quote.
   - Normalizzazione: preservati tutti i gruppi (`groups[].name`) e i relativi bucket (`buckets[].window`, `remaining_fraction`, `reset_time` ignorando epoch `<= 0` o date invalide) senza aggregazioni tra gruppi; `Quota Pressure` valuta ogni finestra disponibile identificando il gruppo.
5. **Precisazioni P1–P6 applicate:**
   - **P1:** arricchimento `conversationId:stepIndex` → `response_id` tramite `inferenceAliases` senza duplicazione.
   - **P2:** `cache_write` assente resta `undefined` (non `0` accertato); `reasoningTokens` incluso in `outputTokens` senza doppio conteggio; copertura parziale propagata.
   - **P3:** i record `steps` in SQLite possono transizionare stato (`status 3/5/6`); la lettura incrementale riesamina una finestra di coda o gli indici pendenti oltre a `idx > lastStepIdx`, e gestisce troncamento/sostituzione dei transcript.
   - **P4:** subagent attribuiti solo tramite `parent_conversation_id` verificato; in modalità JSONL-only senza evidenza padre-figlio, l'incertezza di ruolo viene propagata nella copertura.
   - **P5:** `CHECKPOINT` emette evento lifecycle `compaction` solo con `status === 'DONE'` e non inquina la serie/contesto delle inferenze agentiche (`PLANNER_RESPONSE`).
   - **P6:** la presenza di file JSON in `~/.gemini/antigravity/mcp/<server>/` attesta solo disponibilità/cache locale, non `exposedToModel: 'eager'`.

---

## 15. Implementazione effettiva e verifiche (stato `Approved`)

- **Moduli introdotti:** `src/providers/antigravity/{discovery.ts,proto.ts,sqlite-reader.ts,parser.ts,quota-cli.ts}`, `src/auditor/collect-antigravity.ts`, `test/antigravity.test.ts`, `test/fixtures/fake-agy.mjs`.
- **Fix UI integrato (ADR-008):** rimosso il ternario residuo a 2 provider nella top bar della Dashboard (`src/webview/dashboard.ts`), ora mappata esplicitamente su `CDX / CODEX`, `CLD / CLAUDE CODE` e `AGY / ANTIGRAVITY` (incluso badge `otherCode`).
- **Validazione eseguita:**
  - `npm run typecheck` e `npm run build`: **PASS** (`exit 0`, zero dipendenze aggiunte).
  - `npm test`: **68/68 test PASS** (`1,51 s`), inclusi 7 nuovi test mirati Antigravity (zero quote reali consumate).
  - **Dati reali locali (sola lettura):** cold 3 provider `945,8 ms`, warm `397,3 ms`, RSS delta `+70,8 MB`; Codex (`1.546` inf) e Claude (`211` inf) invariati; Antigravity live `503` inf dirette + `3` subagent, `57` user turn, `6` compaction, `contextWindow = null`; Auditor Antigravity `459,1 ms`, `35` componenti, `12,3 KB` Markdown / `48,2 KB` JSON.
  - **CLI nativa `/quota`:** validata su `agy v1.5.16` (`exit 0`, `num_turns = 0`, `0` conversazioni create, 2 gruppi distinti, `~4,96 s` asincroni).
  - **Extension Development Host (`Code.exe`, Node `v24.22.1`):** `EXIT_CODE=0`, 3 provider attivi, `sentra.contextBudget.antigravity` round-trip `128000` ok, Auditor `35` componenti.
