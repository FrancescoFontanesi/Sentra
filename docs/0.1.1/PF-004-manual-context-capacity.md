# PF-004 — Manual Context Capacity

- **Versione target:** `0.1.1`
- **Stato:** `Closed`
- **Fase corrente:** `Closed` (`Proposal → Implementation → Review, Validation & Closure`)
- **Baseline:** commit `6439f01`
- **Indice:** [`docs/0.1.1/README.md`](README.md)

## Obiettivo

Sostituire il rilevamento automatico della capacità della finestra di contesto (`contextWindowTokens`) con una configurazione esclusivamente manuale e indipendente per provider tramite i settings nativi di VS Code (`sentra.contextCapacity.{codex,claude,antigravity}`), analoga a `sentra.contextBudget.*`.

In assenza di capacità configurata (`null`, default), la capacità resta `undefined` e la regola preventiva `context_pressure` risulta `not_evaluable`, senza valori predefiniti arbitrari né fallback automatici. L'acquisizione dei token effettivamente elaborati, le metriche assolute di contesto e il Context Budget restano integralmente preservati.

---

## 1. Meccanismi automatici da rimuovere

Oggi l'unico provider con rilevamento automatico della capacità è **Codex** (Claude Code e Antigravity omettono già intenzionalmente `contextWindowTokens`). Il flusso automatico da dismettere attraversa quattro file:

| File | Meccanismo attuale | Azione proposta |
|---|---|---|
| `src/core/model.ts` | `NormalizedTokens.contextWindow` (r. 18) e `UsageSnapshotRecord.modelContextWindow` (r. 86) trasportano la finestra rilevata dai rollout Codex. | Rimuovere entrambi i campi. |
| `src/core/normalize.ts` | `normalizeCodexUsage(rawUsage, contextWindow?)` (r. 13, 62) e `normalizeClaudeUsage(rawUsage, contextWindow?)` (r. 76, 133) accettano e propagano `contextWindow`. | Rimuovere il parametro `contextWindow` e la relativa proprietà restituita. |
| `src/core/reconcile.ts` | `BatchScratch.latestContextWindow` (r. 48, 795), `'contextWindow'` in `TOKEN_NUM_FIELDS` (r. 56), estrazione di `p.context_window` / `p.model_context_window` in `reconcileLifecycle` (r. 467–468, 484–485) e `reconcileSnapshot` (r. 688–691, 699), passaggio `cw` in `reconcileInference` (r. 567–573), seeding da stato pregresso in `reconcileObservations` (r. 805–814). | Rimuovere interamente `latestContextWindow` e il relativo seeding/propagazione. |
| `src/observatory/metrics.ts` | `HarnessUsageSnapshot.modelContextWindow` (r. 83, 1187), accumulo `observedWindow` in `buildContextEvolution()` (r. 515–516, 524–526, 584) e ramo provider-specifico `(provider === 'claude' \|\| provider === 'antigravity')` per la nota `context_window_unavailable` (r. 1303). | Rimuovere `modelContextWindow` e `observedWindow`; alimentare `contextWindowTokens` esclusivamente da `MetricsOptions.contextWindowTokens` e generalizzare la nota `context_window_unavailable` a tutti i provider quando `context.contextWindowTokens === undefined`. |

---

## 2. Configurazione proposta

### 2.1 Settings VS Code (`package.json`)

Introdurre tre proprietà indipendenti sotto `contributes.configuration.properties`, ricalcando esattamente schema, tipo e validazione di `sentra.contextBudget.*`:

- `sentra.contextCapacity.codex`
- `sentra.contextCapacity.claude`
- `sentra.contextCapacity.antigravity`

Schema comune per ciascuna proprietà:

```json
{
  "type": ["number", "null"],
  "default": null,
  "minimum": 1000,
  "description": "Manual context window capacity in tokens for <Provider> (e.g. 200000). Set to null to leave unconfigured (Context Pressure will be not_evaluable)."
}
```

Validazione runtime (identica a `readBudget` in `src/ui/controller.ts:58-61`): accettare solo `typeof v === 'number' && Number.isFinite(v) && v >= 1000` (arrotondato con `Math.round(v)`), trattando `null` o valori non validi come `undefined` (non configurato).

### 2.2 Propagazione live senza riavvio

A differenza di `sentra.contextBudget.*` (simulazione puramente lato ViewModel), `sentra.contextCapacity.*` determina `contextWindowTokens` e `contextOccupancyPercent` nello snapshot dell'Observatory, da cui dipende `PreventiveMonitor` (`evaluateContextPressure`). Il punto di iniezione più piccolo e coerente è **`UsageObservatory`**, seguendo lo stesso pattern già adottato per `sentra.subscriptionQuota.enabled`:

1. **`src/extension.ts`**:
   - Leggere `sentra.contextCapacity.{codex,claude,antigravity}` all'attivazione e passarlo a `new UsageObservatory({ ..., contextCapacity })`.
   - Nel listener `vscode.workspace.onDidChangeConfiguration`, reagire a `ev.affectsConfiguration('sentra.contextCapacity')` invocando `observatory.setContextCapacity(readContextCapacity())`.
2. **`src/observatory/observatory.ts`**:
   - Aggiungere `contextCapacity?: Partial<Record<ProviderId, number | null>>` a `UsageObservatoryOptions` e il metodo `setContextCapacity(...)`.
   - Passare `contextWindowTokens: this.contextCapacity[provider]` in tutte le chiamate a `computeProviderMetrics(...)` e `updateTimeDependentMetrics(...)`.
   - Nella guardia `isUnchangedIdle` (`executeProviderRefresh`, r. 474–481), aggiungere la condizione `prev.context.contextWindowTokens === this.contextCapacity[provider]` così che un cambio di configurazione su sessione ferma (`filesRead === 0`) forzi il ricalcolo di `computeProviderMetrics` senza attendere nuovi eventi di transcript.
   - `snapshotChangeSignature()` include già `s.context.contextWindowTokens` (r. 1668): la variazione propaga automaticamente a `PreventiveMonitor` e a `SentraUiCore` (Sidebar, Dashboard, Status Bar).

---

## 3. Impatto su metriche, regole preventive, vincoli con Context Budget e UI

### 3.1 Metriche di contesto e copertura
- **Preservate integralmente:** `currentContextTokens`, `currentContextTimestampMs`, `isCurrentContextFromLatestInference`, `series`, `compactions`, `burnRate`, `usage` (direct/subagents/total/byModel) e l'intera simulazione teorica `computeContextBudgetMetrics()`.
- **Aggiornate:**
  - `context.contextWindowTokens`: valorizzato esclusivamente dalla capacità manuale configurata per il provider (altrimenti `undefined`).
  - `context.contextOccupancyPercent`: `(currentContextTokens / contextWindowTokens) * 100` solo se entrambi presenti e `contextWindowTokens > 0`, altrimenti `undefined`.
  - `coverage.notes`: aggiunge `'context_window_unavailable'` per qualunque provider con `total.length > 0 && context.contextWindowTokens === undefined`.

### 3.2 Regole preventive (`src/monitoring/rules.ts`)
- **`context_pressure`**:
  - Con `sentra.contextCapacity.<provider>` = `null` → stato `not_evaluable` (`coverage.status: 'unavailable'`, `reason: 'context_window_unavailable'`), nessun fallback.
  - Con capacità configurata → valuta `contextOccupancyPercent` con le soglie e l'isteresi esistenti (`warningPct: 75`, `criticalPct: 88`, `resolvePct: 68`, `deescalateCriticalPct: 82`) in modo uniforme su **Codex, Claude Code e Antigravity**.
  - Al cambio live di capacità: azzerare la capacità mentre un alert è attivo lo porta immediatamente a `not_evaluable`; alzarla o abbassarla rivaluta l'alert contro l'isteresi corrente.
- **Altre regole (`context_growth`, `repeated_context_processing`, `consumption_acceleration`, `quota_pressure`)**: invariate.

### 3.3 Relazione e vincoli tra Context Capacity e Context Budget
Oggi `contextWindowTokens` funge da tetto superiore (hard cap) per la modifica interattiva di `contextBudget` in tre punti:
- `src/ui/core.ts` (`contextWindowCap()`, r. 303, 311–312, 404–408): limita il prompt input e clamp-a `setContextBudget` al valore di `contextWindowTokens`.
- `src/ui/controller.ts` (`promptBudget()`, r. 63–86): rifiuta in validazione un budget superiore a `maxTokens`.
- `src/webview/sidebar.ts` (r. 483) e `src/ui/protocol.ts` (`stepContextBudget()`, r. 350–364): limita lo scorrimento rotella/frecce a `vm.context.windowTokens`.

Con entrambe le impostazioni manuali e indipendenti:
- **Invariante non negoziabile:** Sentra **non deve mai** modificare, ridurre o azzerare silenziosamente `sentra.contextBudget.<provider>` quando l'utente modifica o rimuove `sentra.contextCapacity.<provider>` (né viceversa).
- **Proposta di gestione (vedi OQ1):** rimuovere del tutto il vincolo `contextWindowCap` su `contextBudget`, lasciando a `contextBudget` esclusivamente i limiti globali (`MIN_CONTEXT_BUDGET = 1_000`, `MAX_CONTEXT_BUDGET = 10_000_000`). Le due impostazioni restano semanticamente e operativamente indipendenti (la capacità descrive la finestra del modello; il budget è una soglia personale dell'utente) e si elimina codice di accoppiamento superfluo.

### 3.4 UI (Sidebar, Dashboard, Status Bar)
- **Nessun nuovo controllo** in Sidebar o Dashboard: la capacità si configura solo dai settings nativi di VS Code (raggiungibili anche dal pulsante ingranaggio già presente).
- **Dashboard (`src/webview/charts.ts`, `src/webview/dashboard.ts`)**: la linea di riferimento `WINDOW <N>` sul grafico di evoluzione contesto e la riga `context_pressure` nel ledger regole funzionano già in modo trasparente su `vm.context.windowTokens` per tutti e tre i provider.
- **ViewModel (`src/ui/viewmodel.ts`)**: `windowUnavailableReason` (r. 263–270) va aggiornato da messaggi provider-specifici (`NOT REPORTED BY CLAUDE CODE` / `NOT REPORTED BY ANTIGRAVITY` / `NOT OBSERVED`) a un messaggio uniforme e veritiero (`WINDOW N/A · NOT CONFIGURED`, vedi OQ2).
- **IPC signatures**: `sidebarViewModelSignature()` e `dashboardViewModelSignature()` includono già `vm.context.windowTokens` e `vm.context.occupancyPercent`.

---

## 4. Codice obsoleto eliminabile vs dati nativi preservati

- **Eliminabile:**
  - Campi/parametri/mappe di rilevamento automatico elencati in §1 (`NormalizedTokens.contextWindow`, `UsageSnapshotRecord.modelContextWindow`, `HarnessUsageSnapshot.modelContextWindow`, `BatchScratch.latestContextWindow`, parametro `contextWindow` di `normalizeCodexUsage`/`normalizeClaudeUsage`, `observedWindow` in `buildContextEvolution`).
  - Se approvata OQ1 (Opzione A): `contextWindowCap()` in `src/ui/core.ts`, parametro `maxTokens` di `promptBudget` in `src/ui/controller.ts`, parametro `cap` di `stepContextBudget()` in `src/ui/protocol.ts` e passaggio `vm.context.windowTokens` in `src/webview/sidebar.ts`.
- **Preservato (dati nativi usati per altre finalità):**
  - `src/providers/codex/parser.ts` (`SESSION_META_KEYS`, `MODEL_META_KEYS`, `parseCodexModelsCache`, `token_count`, `turn_lifecycle`): i whitelist raw del parser restano invariati (`models_cache.json` fornisce `client_version` all'Auditor e ai test del parser; `token_count` fornisce `last_token_usage`, `total_token_usage` e `rate_limits`; `turn_lifecycle` fornisce i confini dei turni). Nessuno di questi campi alimenterà più `contextWindowTokens`.
  - Tutti i contatori token effettivamente elaborati (`totalInputTokens`, `uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`, `totalTokens`) su Codex, Claude Code e Antigravity.

---

## 5. File interessati e strategia di validazione

### File interessati (implementazione)
- `package.json` — aggiunta delle 3 chiavi `sentra.contextCapacity.{codex,claude,antigravity}`.
- `src/core/model.ts` — rimozione `NormalizedTokens.contextWindow` e `UsageSnapshotRecord.modelContextWindow`.
- `src/core/normalize.ts` — rimozione parametro/campo `contextWindow` in `normalizeCodexUsage` e `normalizeClaudeUsage`.
- `src/core/reconcile.ts` — rimozione `latestContextWindow` e relativa propagazione/seeding.
- `src/observatory/metrics.ts` — `MetricsOptions.contextWindowTokens`, rimozione `HarnessUsageSnapshot.modelContextWindow` e `observedWindow`, generalizzazione `context_window_unavailable`.
- `src/observatory/observatory.ts` — `UsageObservatoryOptions.contextCapacity`, `setContextCapacity()`, propagazione nei refresh e guardia `isUnchangedIdle`.
- `src/extension.ts` — lettura iniziale `sentra.contextCapacity.*` e listener `onDidChangeConfiguration`.
- `src/monitoring/rules.ts` — aggiornamento testo `summary` di `evaluateContextPressure` per riflettere la configurazione manuale (mantenendo `not_evaluable`).
- `src/ui/viewmodel.ts` — unificazione testo `windowUnavailableReason`.
- *(Subordinato a OQ1)* `src/ui/core.ts`, `src/ui/controller.ts`, `src/ui/protocol.ts`, `src/webview/sidebar.ts` — rimozione del cap tra `contextBudget` e `contextWindowTokens`.
- Test da aggiornare/estendere: `test/bootstrap.test.ts`, `test/normalize.test.ts`, `test/observatory-metrics.test.ts`, `test/observatory.test.ts`, `test/monitoring-rules.test.ts`, `test/monitoring.test.ts`, `test/antigravity.test.ts`, `test/ui.test.ts`.

### Strategia di validazione
1. **Unit & integration test (`npm test`):**
   - Registrazione delle 3 impostazioni in `package.json` con default `null` e `minimum: 1000` (`bootstrap.test.ts`).
   - Verifica che rollout Codex con `context_window`/`model_context_window` producano `contextWindowTokens === undefined` e `context_pressure === 'not_evaluable'` quando `contextCapacity.codex` non è configurata.
   - Verifica che configurando `contextCapacity` per Codex, Claude Code e Antigravity si ottengano `contextWindowTokens`, `contextOccupancyPercent` e transizioni `context_pressure` (`active`/`resolved`) coerenti su tutti e tre i provider.
   - Verifica dell'aggiornamento live (`setContextCapacity`) senza riavvio anche su sessione idle (`filesRead === 0`) e del ritorno immediato a `not_evaluable` quando rimessa a `null`.
   - Verifica dell'indipendenza tra `contextCapacity` e `contextBudget` (nessuna modifica silenziosa delle preferenze utente).
   - Assenza di regressioni su PF-001 (discovery 0–3 provider), PF-002 (identità sidebar), PF-003 (stabilità selezione Claude).
2. **Typecheck, build e packaging:** `npm run typecheck`, `npm run build`, `npm run package` (VSIX).
3. **Smoke test in Extension Development Host:** modifica live di `sentra.contextCapacity.*` nei Settings di VS Code con verifica immediata di `WINDOW` in Dashboard e stato di `context_pressure` nel ledger senza riavvio.

---

## 6. Decisioni aperte

| ID | Questione | Decisione applicata |
|---|---|---|
| **OQ1** | **Vincolo tra `contextBudget` e `contextCapacity`** | **Opzione A (approvata):** rimosso `contextWindowCap` e ogni accoppiamento tra `contextBudget` e `contextWindowTokens` (`core.ts`, `controller.ts`, `protocol.ts`, `sidebar.ts`); le due impostazioni sono indipendenti (`1_000..10_000_000`). |
| **OQ2** | **Codice diagnostico e testo quando la capacità è `null`** | **Opzione A (approvata):** mantenuto il codice macchina `context_window_unavailable` e unificati i testi utente (`Context window capacity is not configured for this provider.` in `rules.ts`, `WINDOW N/A · NOT CONFIGURED` in `viewmodel.ts`). |

---

## 7. Esito Implementation

- Rimossa integralmente la pipeline automatica Codex (`NormalizedTokens.contextWindow`, `UsageSnapshotRecord.modelContextWindow`, `HarnessUsageSnapshot.modelContextWindow`, `BatchScratch.latestContextWindow`, parametro `contextWindow` in `normalizeCodexUsage`/`normalizeClaudeUsage`, `observedWindow` in `buildContextEvolution`).
- Introdotte `sentra.contextCapacity.{codex,claude,antigravity}` in `package.json` (`type: ["integer", "null"]`, `default: null`, `minimum: 1000`, `maximum: 10000000`) e `normalizeContextCapacity()` in `src/observatory/metrics.ts`.
- Propagazione live senza riavvio né rilettura dei transcript tramite `UsageObservatory.setContextCapacity()` (ricalcolo in-memory su `monitor.currentState` + guardia `isUnchangedIdle`) collegato a `onDidChangeConfiguration('sentra.contextCapacity')` in `src/extension.ts`.
- Validazione automatica: `npm run typecheck`, `npm run build`, `npm test` (75/75 test superati).

---

## 8. Review, Validation & Closure

- **Finding e correzioni:**
  - *Concorrenza `setContextCapacity()` vs refresh in-flight (`src/observatory/observatory.ts`):* se `inFlight[provider]` era attivo durante una modifica della capacità, `setContextCapacity()` leggeva `monitor.currentState` mentre `monitor.refresh()` poteva essere a metà transizione di sessione. Corretto differendo il ricalcolo su `pending.finally(...)` quando `inFlight[provider]` è presente (e verificando se lo snapshot pubblicato ha già recepito la nuova capacità).
  - *Pulizia Ponytail:* rimosso argomento inutilizzato `contextWindowTokens` passato a `updateTimeDependentMetrics()` in `src/observatory/observatory.ts` e commento obsoleto su `contextWindow` in `src/core/normalize.ts`.
- **Validazione:**
  - `npm run typecheck`: PASS (`tsc --noEmit -p .` + `tsconfig.webview.json`).
  - `npm run build` + `npm test`: **75/75 PASS** (`1.56 s`), inclusa isteresi `null → 100k (critical) → 115k (warning) → 150k (resolved) → null (not_evaluable)` e aggiornamento concorrente con `refreshProvider()`.
  - `npm run package`: PASS (`sentra-0.1.0.vsix`, 75 file, `891.9 KB`, 0 warning).
  - Smoke test `out/src/extension.js` (`activate()`) contro i provider locali reali (`codex`, `claude`, `antigravity`): default `null` → `not_evaluable` su tutti i provider (incluso Codex con rollout contenente `context_window`), update live `200_000` → `window: 200000`, `occ: 20.0%`, `context_pressure: resolved`, budget `350_000` invariato; reset a `null` → `not_evaluable` e budget `350_000` invariato. *(Avvio diretto di `Code.exe` EDH temporaneamente bloccato dal mutex di aggiornamento host `vscode-updating` / `CodeSetup-stable`.)*
