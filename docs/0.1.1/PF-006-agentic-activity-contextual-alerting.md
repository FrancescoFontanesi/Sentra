# PF-006 — Agentic Activity & Contextual Alerting

- **Stato:** Closed
- **Target:** `v0.1.1`
- **Data:** 2026-12-03
- **Baseline:** `v0.1.1` + `PF-001`–`PF-005` (`6bd5840`)
- **Riferimenti architetturali:** `ADR-007 — UI/UX` (§§5, 8, 15, 16, 17), `ADR-005 — Preventive Monitoring` (preservato integralmente)

---

## 1. Contesto e riferimenti architetturali

La sezione `04 / ATTENTION REQUIRED` della Sidebar (`sentra.sidebarView`), introdotta con la revisione a 4 sezioni di `ADR-007 §16` nel commit originario **`57a91ce`** (`feat: implement Sentra UI and operational telemetry (ADR-007)`, 2026-11-29; nessuna PR GitHub associata, sviluppo diretto su `main`), aggregava in coda tutte le condizioni preventive attive più il superamento del limite personale (`Context above personal limit`).

In uso operativo sono emerse tre criticità strutturali:

1. **Ridondanza informativa:** segnalazioni già visibili sulla metrica sorgente (es. `Context above personal limit` in `01 / CONTEXT`, `quota_pressure` in `03 / SUBSCRIPTION QUOTA`) venivano ripetute come elenco separato in `04`, sottraendo spazio verticale elastico al grafico `Recent context` e forzando il folding (`+N more ↗`).
2. **Bassa densità informativa in stato nominale:** in assenza di alert, l'intera sezione `04` si riduceva a una riga statica (`All clear` / `All checks nominal`), lasciando priva di telemetria agentica in Sidebar la parte più utile per valutare il comportamento del turno corrente e il riutilizzo della cache.
3. **Altezza variabile e instabilità di layout:** la crescita dinamica della lista alert in `04` faceva scattare i livelli di compattazione `fit()` di `SidebarView` anche su viewport ordinari.

`PF-006` sostituisce `04 / ATTENTION REQUIRED` con **`04 / AGENTIC ACTIVITY`** e distribuisce le segnalazioni preventive contestualmente alle metriche interessate, preservando integralmente `ADR-005 — Preventive Monitoring` (regole, soglie, isteresi, copertura), il **Preventive Rules Ledger** completo nella Dashboard e l'aggregazione multi-provider nella **Status Bar**.

---

## 2. Decisioni precedenti parzialmente superate

> **Nota di governance:** gli ADR storici in `docs/0.1.0/` non vengono riscritti retroattivamente. Il riferimento bidirezionale in `ADR-007` sarà aggiunto esclusivamente durante la fase di **Closure** di `PF-006`.

| Riferimento `ADR-007` | Decisione originaria (commit `57a91ce`) | Revisione introdotta da `PF-006` | Stato |
|---|---|---|---|
| **§5.2** (Matrice di allocazione Sidebar) | Alert strip + elenco segnalazioni attive in Sidebar; telemetria agentica in riga secondaria. | Le segnalazioni in Sidebar sono contestuali alle sezioni sorgente; `context_growth` e `consumption_acceleration` restano esclusivamente in Dashboard (+ Status Bar). | Parzialmente superato |
| **§8** (Presentazione Preventive Monitoring) | Card/righe alert con badge, severità, distinzione `NOT EVALUABLE` e protezione `turnPhase` per `agentic_intensity`. | Preservata integralmente su Dashboard e Status Bar; in Sidebar la codifica `▲` (Warning monocromatico) / `×` (Critical `--critical`) / `—` (`not_evaluable`) e il `turnPhase` (`current` / `last` / `aborted`) sono integrati direttamente nelle metriche sorgente senza duplicare i valori numerici. | Preservato ed esteso |
| **§15** (Semplificazione IA) | `04 / LAST TURN` + sintesi segnalazioni preventive in Sidebar. | Sostituito definitivamente da `04 / AGENTIC ACTIVITY` (già superato da §16). | Superato |
| **§16 & §16.2** (Sidebar a 4 sezioni e folding `fit()`) | Sezione `04 / ATTENTION REQUIRED` come elenco testuale di condizioni attive; spostamento della telemetria del turno corrente nella sola Dashboard; folding delle condizioni eccedenti in `+N more ↗`. | **`04 / ATTENTION REQUIRED` sostituita da `04 / AGENTIC ACTIVITY`** con metriche canoniche del turno e cache 5 min; rimosso il meccanismo di folding `+N more ↗`; `Inspect session ↗` resta sempre disponibile quando esiste una sessione ispezionabile. | **Parzialmente superato** |
| **§17** (Validazione conclusiva V0.1) | Consolida la Sidebar a 4 sezioni con `04 / ATTENTION REQUIRED`. | Aggiornato nella composizione della quarta sezione (`04 / AGENTIC ACTIVITY`) e nella proiezione `SidebarViewModel`. | Parzialmente superato |

---

## 3. Nuova Information Architecture

### 3.1 Le quattro sezioni della Sidebar

1. **`01 / CONTEXT`** — Contesto corrente, limite personale (`[ 160K ]`), barra scalata su `sentra.contextCapacity.*`, nota eccedenza/margine, grafico `Recent context`, e stato contestuale di **`context_pressure`** nell'aside di sezione (`▲ 84.2% WINDOW`, `× 92.0% WINDOW`, `— WINDOW N/A`, oppure `From an earlier inference`).
2. **`02 / PROCESSING RATE`** — `tokens / min` ultimi 5 min, scomposizione `≈ tok/inf × inf/min`, variazione `% vs previous 5 min` (conservata), `Cached input / min`. Nessun alert duplicato (`consumption_acceleration` resta solo in Dashboard e Status Bar).
3. **`03 / SUBSCRIPTION QUOTA`** — Finestre di quota per provider (nascosta quando disabilitata nelle impostazioni, con rinumerazione automatica `03 / AGENTIC ACTIVITY`) con stato contestuale di **`quota_pressure`** per singola finestra: `▲ X% left` (warning monocromatico), `× X% left` (`--critical` + tick meter critico), `Unavailable` / `—` per dati scaduti o `not_evaluable`.
4. **`04 / AGENTIC ACTIVITY`** — Sezione compatta e informativa anche in stato nominale, organizzata con griglia KPI a 2 colonne + barra share lineare:
   - **`INFERENCES / TURN`** — sorgente canonica `snap.agentic.inferencesInLatestTurn` (scope: **primary session direct inferences**, esclusi subagent), cifra display Rajdhani (`24px`, `--critical` se `agentic_intensity` critico), fase turno (`current` / `last completed` / `aborted` / `latest observed`) nel tooltip e nella riga alert contestuale.
   - **`CACHE READ / 5M`** — sorgente canonica `Math.round(snap.burnRate.cacheReadTokensPerMin * snap.burnRate.windowMinutes)` (scope: **session total**, finestra rolling 5 min, identica alla grandezza valutata da `evaluateRepeatedContextProcessing`), cifra display Rajdhani (`24px`, `--critical` se `repeated_context_processing` critico).
   - **`CACHE READ SHARE`** — sorgente canonica `(cacheReadTokensPerMin / inputTokensPerMin) * 100` sulla stessa finestra rolling 5 min (`session_total`), resa con percentuale + **indicatore lineare minimale senza bordo** (`3px`, track `--line`, fill `--ink` o `--critical` se `repeated_context_processing` è critico).
   - **Riga alert contestuale (solo se attiva):** esposta sotto la barra lineare (`▲ High inference count`, `× Repeated context processing`, con suffisso `(last turn)` / `(aborted)` se applicabile), senza duplicare i valori numerici già mostrati sopra; l'aside di sezione dichiara esclusivamente la non valutabilità (`1 not eval` / `Not eval`, mai mostrata come nominale).
   - **Footer e distribuzione spazio verticale:** `.sb-chartbox` elastico fino a `260px` (`flex: 2 1 160px`), divisori `.sb-div` elastici tra `13px` e `44px` (`flex: 1 1 20px`), e `Inspect session ↗` ancorato in fondo tramite `margin-top: auto` così la Sidebar occupa integralmente l'altezza disponibile senza lasciare vuoto morto in coda.

### 3.2 Allocazione delle segnalazioni

| Segnalazione | Sidebar | Dashboard Ledger | Status Bar |
|---|---|---|---|
| `Context above personal limit` | `01 / CONTEXT` (indicazione esistente: KPI rosso, barra rossa, nota `+X above your limit`) | Nota separata nel Ledger | Non è regola ADR-005 |
| `context_pressure` | `01 / CONTEXT` (aside + KPI rosso su `critical`; `— Window N/A` se `not_evaluable`) | Completo | Aggregato |
| `context_growth` | **Rimossa** (solo Dashboard) | Completo | Aggregato |
| `consumption_acceleration` | **Rimossa** (mantiene variazione `%` in `02 / PROCESSING RATE`) | Completo | Aggregato |
| `quota_pressure` | `03 / SUBSCRIPTION QUOTA` (per finestra: `▲` / `×` / `Unavailable`) | Completo | Aggregato |
| `repeated_context_processing` | `04 / AGENTIC ACTIVITY` (`Cache read / 5 min` + barra `Cache read share` + aside) | Completo | Aggregato |
| `agentic_intensity` | `04 / AGENTIC ACTIVITY` (`Inferences / current\|last\|aborted turn` + aside) | Completo | Aggregato |

### 3.3 Copertura, comparabilità e semantica dei valori sui 3 provider

- **Distinzione rigorosa dei valori:**
  - **Zero osservato:** `0` / `0%` in `--ink` (es. `inferencesInLatestTurn === 0`, oppure `cacheReadTokens5m === 0` in finestra osservata, oppure `cacheReadSharePercent === 0` quando `inputTokensPerMin > 0` e `cacheReadTokensPerMin === 0`).
  - **Denominatore assente (inattività 5 min):** quando `windowCoverage !== 'unavailable'` e `inputTokensPerMin === 0`, `Cache read / 5 min` mostra `0` osservato mentre `Cache read share` mostra `—` (`--ink-disabled`, tooltip `No input processed in the last 5 min`) evitando un fuorviante `0%`.
  - **Dato assente / non valutabile:** `—` (`--ink-disabled`) + disclosure esplicita nell'aside (`— Window N/A`, `1 not eval` / `Not eval`, `Unavailable`), mai reso come nominale.
- **Copertura per provider (solo metriche canoniche Observatory, nessuna nuova acquisizione):**
  - **Codex:** supporta `turn_lifecycle` (`started`/`completed`/`aborted`) e `cached_input_tokens` (copertura completa quando presenti i rollout).
  - **Claude Code:** supporta `user_turn` (senza stato esplicito di chiusura turno → `turnPhase: 'latest_observed'`) e `cache_read_input_tokens`. `contextWindowTokens` è `undefined` salvo configurazione manuale (`PF-004`), producendo correttamente `— Window N/A` in `01 / CONTEXT`.
  - **Antigravity:** supporta `user_input` (`USER_EXPLICIT` come confine di turno) e `cache_read_tokens`; quando i record turno o i campi cache mancano nei log/step, le metriche degradano pulitamente a `—` e `1 not eval` / `Not eval`.
- **Comparabilità di scope:** `Inferences / current turn` ha scope `primary_session` diretto; `Cache read / 5 min` e `Cache read share` hanno scope `session_total` (5 min), identico ad `ADR-005`. Gli scope sono esplicitati nei tooltip di ciascuna riga.

---

## 4. Implementazione e codice obsoleto eliminato

### File modificati

- `src/ui/protocol.ts`: aggiunti `ContextualRuleVM` e `AgenticActivityVM`; aggiunto `pressureAlert?: ContextualRuleVM` su `ContextMetricVM` e `alertState`/`alertSummary` su `QuotaWindowVM`; sostituite le proiezioni obsolete su `SidebarViewModel` con `agenticActivity: AgenticActivityVM | null`.
- `src/ui/viewmodel.ts`: introdotti `projectContextualRule()` e `projectAgenticActivity()`; `projectContext()` isola strettamente `context_pressure` (escludendo `context_growth`); `projectSubscription()` propaga `alertState`/`alertSeverity`/`alertSummary` per finestra; aggiornata `sidebarViewModelSignature()`. Nessuna modifica a `buildDashboardViewModel()` e `buildStatusBarState()`.
- `src/webview/sidebar.ts`: sostituita `04 / ATTENTION REQUIRED` (`updateAttention`) con `04 / AGENTIC ACTIVITY` (`updateAgentic`); integrati alert contestuali in `updateContext()` e `updateQuota()`; sincronizzato `.is-snap` su `limitBar` e `shareBar` al cambio sessione/provider per impedire interpolazioni cross-session; semplificata `fit()`.
- `media/hud.css`: aggiunti stili minimali `.sb-agentic`, `.sb-share*`, `.sb-aside.is-warn/.is-dim`, `.sb-kv__v.is-dim`; risolta la specificità CSS di `.crit-ink` su `.sb-big__num`, `.sb-limit-note`, `.sb-aside` e `.sb-kv__v`; protetto `.sb-aside` con `text-overflow: ellipsis` su viewport stretti (`280px`).
- `test/ui.test.ts`: aggiornati gli assert su `SidebarViewModel` e aggiunto il test dedicato `PF-006: Agentic Activity and contextual alerting isolate Dashboard-only rules and distinguish zero vs absent vs not_evaluable`.

### Codice obsoleto eliminato

- **ViewModel / Protocol:** rimossi `SidebarViewModel.activeAlerts`, `SidebarViewModel.notEvaluableCount`, `SidebarViewModel.lastTurn`, `ContextMetricVM.alertSeverity`, `BurnRateVM.alertSeverity` e l'helper `highestAlertSeverity()` in `src/ui/viewmodel.ts`.
- **Sidebar DOM / logica:** rimossi `ALERT_DETAIL`, `attnList`, `attnLackEl`, `attnFootBtn`, `lastAttnDomSig`, `lastAttnSig`, `updateAttention()` e il loop di folding `+N more ↗` in `SidebarView.fit()`.
- **CSS:** rimossi `.sb-attn`, `.sb-attn__item`, `.sb-attn__glyph`, `.sb-attn-note` e le relative regole di compattazione in `data-fit='2'`.

---

## 5. Validazione funzionale, visuale e prestazionale

### Verifiche automatizzate

- `npm run typecheck` (`tsc --noEmit -p . && tsc --noEmit -p tsconfig.webview.json`): **PASS** (`exit 0`).
- `npm run build` (`tsc -p . && tsc -p tsconfig.webview.json`): **PASS** (`exit 0`).
- `npm test`: **76/76 PASS** (`1.81 s`), inclusi:
  - isolamento `context_growth` / `consumption_acceleration` fuori dalla Sidebar;
  - preservazione integrale del Dashboard Ledger (7/7 regole nel test) e della Status Bar;
  - distinzione `0` osservato vs denominatore assente (`share: null`, `hasInputInWindow: false`) vs `0%` osservato (`input > 0, cacheRead === 0`) vs `not_evaluable`;
  - sensibilità di `sidebarViewModelSignature()` a cambi di `agenticActivity` e `pressureAlert`.

### Validazione visuale comparativa (Before / After a parità di dati) e verifica DOM/Motion

Eseguiti render headless Chrome reali su bundle compilati (`out/webview/webview/main.js` + `media/tokens.css` + `media/hud.css`) a parità di snapshot canonici (`pf006-capture.mjs` e `pf006-verify.mjs`):

| Scenario | Viewport | Risultato verificato |
|---|---|---|
| `01-codex-nominal` | `360×860` & `360×1040` | `04 / AGENTIC ACTIVITY` informativa in stato nominale (`8`, `432.0K`, `72%` + barra lineare); zero elementi `ATTENTION REQUIRED`. |
| `02-codex-alerts` | `360×860` & `360×1040` | `01 / CONTEXT` (`▲ 84.2% WINDOW`, `215.5K` rosso, `+23.5K above your limit` rosso), `02 / PROCESSING RATE` (`+425%`, senza alert duplicato), `03 / SUBSCRIPTION QUOTA` (`× 4% left` rosso + `▲ 17% left` bianco), `04 / AGENTIC ACTIVITY` (`× 2 ALERTS`, `INFERENCES / LAST TURN ▲ 34`, `CACHE READ / 5 MIN × 5.40M`, `CACHE READ SHARE 86%` rosso). `context_growth` e `consumption_acceleration` assenti dalla Sidebar. |
| `03-claude-noteval-zero` | `360×860` | `01 / CONTEXT` mostra `— WINDOW N/A`; `03 / SUBSCRIPTION QUOTA` mostra `Quota unavailable — last observation expired`; `04 / AGENTIC ACTIVITY` distingue `0` osservato (`Inferences / current turn`, `Cache read / 5 min`) da `—` per `Cache read share` (nessun input negli ultimi 5 min). |
| `04-agy-quota-disabled` | `280×640` | `03 / SUBSCRIPTION QUOTA` nascosta; quarta sezione rinumerata `03 / AGENTIC ACTIVITY`; `1 NOT EVAL` protetto da ellissi senza overflow orizzontale; `× 92.0% WINDOW` critico in `01`. |
| `05-codex-nosession` | `360×860` | Banner `No session observed yet`, metriche agentiche a `—`, footer `Inspect session ↗` nascosto. |
| Switch provider/sessione & DOM | `360×1040` | `obsoleteAttnCount === 0`, rinumerazione dinamica `04 /` → `03 /`, `.is-snap` rimosso al frame successivo, nessuna interpolazione cross-session su `limitBar`/`shareBar`, `prefers-reduced-motion` preservato. |

### Impatto prestazionale

- Zero nuovi poller, timer, dipendenze o calcoli backend; `SidebarViewModel` riduce il payload IPC rimuovendo `activeAlerts[]` (array di `AlertItemVM` con `evidence[]`) a favore di due oggetti compatti `ContextualRuleVM`.
- Eliminata la ricostruzione DOM `replaceChildren` della lista alert e il loop di folding in `fit()`.

---

## 6. Limitazioni residue

1. **Verifica interattiva in VS Code Extension Development Host:** la validazione DOM/visuale è stata eseguita in Chrome headless sui bundle compilati reali; la verifica manuale live in VS Code (tooltip hover, resize continuo e `prefers-reduced-motion` di sistema) resta consigliata prima della Closure.
2. **Stato `latestTurnStatus` su Claude Code e Antigravity:** poiché questi provider non emettono un evento esplicito di chiusura turno, `turnPhase` resta `latest_observed` e la label mostra `Inferences / current turn` con nota esplicita nel tooltip.
3. **Viewport molto compatti (`fit >= 3`):** come per i meter di quota, a partire da `fit=3` la barra lineare di `Cache read share` viene nascosta mantenendo sempre visibile la percentuale numerica; a `280px` di larghezza gli aside di sezione lunghi vengono troncati con ellissi (`title` completo al passaggio del puntatore).
4. **Screenshot pubblici (`docs/images/01-sidebar-*.png`):** non aggiornati in questo step; saranno rigenerati congiuntamente alla chiusura/rilascio se richiesto.

---

## 7. Post-release Correction

- **Baseline:** commit pubblicato `aafcf2d` (`v0.1.1`)
- **Data:** 2026-12-03
- **Stato:** Closed

### Finding 1 — Agentic Activity (`— / — / —` su sessione Claude Code attiva)

**Analisi end-to-end della pipeline (`Observatory → Monitoring → ViewModel → IPC → DOM`):**

- **Observatory & Monitoring:** `evaluateAgenticIntensity` (`src/monitoring/rules.ts`) e `evaluateRepeatedContextProcessing` leggono esattamente gli stessi campi canonici proiettati da `projectAgenticActivity` (`src/ui/viewmodel.ts`): `agentic.inferencesInLatestTurn`, `agentic.userTurnCount`, `burnRate.windowCoverage`, `burnRate.cacheReadTokensPerMin`, `burnRate.inputTokensPerMin`. Se entrambe le regole sono `active`, i tre valori proiettati non possono risultare `null`.
- **Verifica su sessione Claude Code reale locale (`43927c79-8fa2-4044-8c50-c499447e36fa.jsonl`, 9.313 righe):** testata su caricamento iniziale (`71` inf, `1.60M`, `99.8%`), append incrementale simulato (`67` inf, `2.03M`, `99.8%` con `agentic_intensity:critical` + `repeated_context_processing:warning`) e decadimento idle `+60s` (`67` inf, `1.36M`, `99.8%`). `snapshotChangeSignature` e `sidebarViewModelSignature` invalidano correttamente a ogni variazione.
- **Root cause identificata (`src/webview/sidebar.ts`):** quando un pacchetto `.vsix` con la **stessa versione `0.1.1`** viene installato in-place sopra un Extension Host già in esecuzione senza eseguire *Reload Window*, Node mantiene in `require.cache` il vecchio `out/src/ui/viewmodel.js` (pre-PF-006, privo del campo `agenticActivity`, quindi `vm.agenticActivity === undefined`), mentre la Sidebar (`retainContextWhenHidden: false`) carica da disco il nuovo `out/webview/webview/sidebar.js`. In `SidebarView.update()`, `vm.agenticActivity !== null` valutava `true` per `undefined` e `updateAgentic()` usciva silenziosamente su `if (!ag) return;`, lasciando congelati i placeholder `—` / `—` / `—` mentre `01 / CONTEXT` e `02 / PROCESSING RATE` (`620.9K`, `3.0`, `616.7K`) continuavano ad aggiornarsi live.
- **Correzione applicata (`src/webview/sidebar.ts`):** `updateAgentic()` gestisce esplicitamente l'assenza di `vm.agenticActivity` (skew host/webview) senza inventare valori: azzera i display a `—` (`.is-dim` / `.is-empty`), imposta l'aside di sezione a `Reload window` e mostra l'avviso `▲ Reload VS Code window to finish updating Sentra`.

### Finding 2 — Rimozione completa della Status Bar

- **Decisione:** rimossa completamente la Status Bar di Sentra (`statusBarItem` in `src/ui/controller.ts`, `StatusBarSink`/`syncStatusBar()` in `src/ui/core.ts`, `StatusBarState`/`buildStatusBarState()` in `src/ui/viewmodel.ts`, relativi test in `test/ui.test.ts` e `test/antigravity.test.ts`), eliminando il duplicato informativo e i relativi identificativi tecnici in tooltip. Restano integralmente preservati il **Preventive Rules Ledger** nella Dashboard e l'alerting contestuale nella Sidebar (incluso l'indicatore cross-provider `NEXT / <COD>` nello Swiss Index).

### Validazione della Post-release Correction

- **Unit & Integration (`npm run typecheck`, `npm run build`, `npm test`):** **75/75 PASS** (rimosso il test dedicato a `buildStatusBarState`, tutti gli altri test verdi senza regressioni).
- **Verifica live multi-provider (`Codex`, `Claude Code`, `Antigravity`):** confermate proiezioni e render DOM di `04 / AGENTIC ACTIVITY` in Chrome headless su tutti e tre i provider (`Codex`, `Claude Code`, `Antigravity`), oltre allo scenario di skew host/webview (`RELOAD WINDOW` + `▲ Reload VS Code window to finish updating Sentra`).

### Limitazioni residue e nota operativa di aggiornamento

- **Reload richiesto dopo reinstallazione a parità di versione (`0.1.1`):** quando `sentra-0.1.1.vsix` viene reinstallato in-place sopra una build precedente della stessa versione `0.1.1` in un'istanza VS Code già aperta, Node mantiene in `require.cache` il modulo `viewmodel.js` precedente fino al riavvio dell'Extension Host. È pertanto necessario eseguire **`Developer: Reload Window`** (o riavviare VS Code) dopo l'installazione del VSIX aggiornato; in caso contrario la Sidebar segnala esplicitamente `RELOAD WINDOW` / `▲ Reload VS Code window to finish updating Sentra` invece di mostrare `—` silenziosi.
