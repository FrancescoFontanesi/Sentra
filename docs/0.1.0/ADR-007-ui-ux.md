# ADR-007 — UI/UX

- **Stato:** Approved
- **Data:** 2026-11-25
- **Baseline vincolante:** ADR-001, ADR-002, ADR-003, ADR-004, ADR-005, ADR-006
- **Perimetro:** Interfaccia utente VS Code V0.1 (Sidebar compatta, Dashboard estesa on demand, Status Bar) come consumatore read-only del backend esistente.

---

## 1. Contesto e Obiettivo

Sentra espone già tre sottosistemi completi e validati:

- **Usage Observatory** (`src/observatory/`, ADR-004): metriche session-centric per `codex` e `claude` aggiornate da un singolo timer (3 s) con pubblicazione su cambiamento significativo.
- **Preventive Monitoring** (`src/monitoring/`, ADR-005): sei regole deterministiche con isteresi (`context_pressure`, `context_growth`, `repeated_context_processing`, `agentic_intensity`, `consumption_acceleration`, `quota_pressure`) pubblicate come snapshot read-only `Object.freeze`.
- **Harness Auditor** (`src/auditor/`, ADR-006): audit statico + runtime strettamente read-only ed eseguito esclusivamente on demand, con report canonico `HarnessAuditReport` ed export Markdown/JSON.

L'obiettivo di ADR-007 è definire l'interfaccia utente V0.1 di Sentra come strumento di telemetria tecnica ad alta leggibilità, coerente con il design system **Cyber Nihilism** adottato nei progetti dell'autore (**Only-One-Chat** e **Nihil Quickshell**), utilizzabile durante il lavoro ordinario in VS Code **senza occupare l'area editor dedicata a Only-One-Chat**.

La UI è un **puro consumatore** del backend esistente: non introduce nuovi poller di acquisizione, nuove metriche di dominio, persistenza su disco, indicizzazione storica o logica preventiva duplicata.

---

## 2. Analisi della Baseline Backend e Gap Rilevati

### 2.1 Contratti disponibili su `SentraExtensionHandle` (`src/extension.ts`)

| Contratto | Sorgente | Dati principali esposti |
|---|---|---|
| `getSnapshot()` / `getProviderSnapshot(p)` / `onDidUpdate(cb)` / `refresh()` | `UsageObservatory` | `identity` (`status`, `activityEvidence`, `runtimePresent`, `sessionId`, `workspace`, `currentModel`, `modelsObserved`, `selectionReason`, `ambiguous`, `candidateCount`, `runtimePid`, `runtimeStatus`, `lastError`); `coverage` (`level`, `sourceKind`, contatori partial/conflicts/apiError/missingTimestamp, `hasSnapshotDiscrepancy`, `notes`); `usage` (`direct`, `subagents`, `total`, `byModel`, `harnessSnapshot`); `agentic` (`directInferenceCount`, `totalInferenceCount`, `userTurnCount`, `latestTurnId`, `latestTurnStatus`, `inferencesInLatestTurn`, `avgInferencesPerTurn`, `avg/maxInputTokensPerInference`, `subagentCount`, `subagents[]`); `context` (`series: ContextPoint[]`, `compactions: CompactionMarker[]`, `currentContextTokens`, `isCurrentContextFromLatestInference`, `contextWindowTokens`, `contextOccupancyPercent`); `burnRate` (finestra 5 min corrente + `previousWindow` `(now-10m, now-5m]`); `subscription` (Codex `categories[].windows` + `recentTrend` ≤ 50 pt; Claude `cached` con `ageMs`/`isStale`/`windows`/`spend`/`extraUsage` + `rateLimitStatus`). |
| `getMonitoringSnapshot()` / `onDidUpdateMonitoring(cb)` | `PreventiveMonitor` | `providers[p].alerts: PreventiveAlert[]` frozen con `id`, `ruleId`, `provider`, `scope` (`session` \| `account`), `sessionId`, `turnId`, `quotaCategory`, `quotaWindowId`, `state` (`active` \| `resolved` \| `not_evaluable`), `severity` (`warning` \| `critical`), `observedValue`, `threshold`, `unit`, `activatedAtMs`, `updatedAtMs`, `resolvedAtMs`, `evidence`, `coverage` (`evaluable`, `status`, `reason`), `summary`. |
| `runAudit(options?)` + `formatAuditReportMarkdown` / `formatAuditReportJson` | `src/auditor/report.ts` | `HarnessAuditReport` canonico e sanitizzato: `schemaVersion`, `auditedAt`, `workspace`, `scopeSummary`, `providers[p]` (`harnessVersion`, `configRoots`, `harnessTrust`, `sources`, `inventory`, `footprint` a 3 assi separati, `overlaps` in 5 classi, `runtime` con `workspaceMatch` e `configModifiedAfterSession`, `coverage`, `diagnostics`). |

### 2.2 Gap concreti individuati e risoluzione senza modifiche al backend

Nessuna modifica strutturale al backend o agli schemi canonici è necessaria. Quattro aspetti di presentazione vengono gestiti esclusivamente nel layer host UI (`src/ui/`):

1. **Durata dell'audit (`durationMs`):** `HarnessAuditReport` contiene `auditedAt` ma intenzionalmente non include `durationMs` per preservare il determinismo del report canonico. **Risoluzione:** il controller UI misura `durationMs = Date.now() - startedAtMs` attorno a `runAudit()` e lo allega al solo stato volatile di presentazione (`AuditUiState`), lasciando intatto `HarnessAuditReport`.
2. **Invalidazione risultato Audit su cambio workspace:** `src/extension.ts` aggiorna già l'Observatory su `vscode.workspace.onDidChangeWorkspaceFolders`. **Risoluzione:** il controller UI si sottoscrive allo stesso evento e invalida immediatamente l'eventuale `lastAudit` in memoria (passando allo stato `workspace_changed_cleared`), garantendo che un audit del workspace precedente non sia mai mostrato come attuale.
3. **Apertura diretta dei report Markdown/JSON senza riesecuzione:** il comando `sentra.runHarnessAudit` oggi esegue sempre un nuovo audit prima di aprire il documento. **Risoluzione:** quando un `lastAudit` coerente con il workspace corrente è presente in memoria nel controller UI, i pulsanti `[ OPEN MARKDOWN ]` e `[ OPEN JSON ]` formattano e aprono direttamente `lastAudit.report` tramite `formatAuditReportMarkdown` / `formatAuditReportJson` + `vscode.workspace.openTextDocument` (zero scrittura su disco da parte di Sentra).
4. **Granularità di `ContextPoint`:** ogni punto in `context.series` espone `totalInputTokens`, `cacheReadTokens`, `cumulativeTotalTokens`, `model`, `turnId`, `timestampMs`, `isAggregatedServerSide` — non espone `outputTokens` o `cacheWriteTokens` per singola inferenza. **Risoluzione:** nessun ampliamento di `ContextPoint`; i grafici impiegano esclusivamente le serie già disponibili (`totalInputTokens` + `cacheReadTokens` per Context Evolution, `cumulativeTotalTokens` per Cumulative Consumption, `usage.total`/`direct` per distribuzione categorie di input).

---

## 3. Design System e Analisi delle Reference

### 3.1 Fonti analizzate e stato dell'artifact Claude

- **Reference implementativa principale — Only-One-Chat (`F:\Only One Chat`):** analizzati `apps/vscode/media/cn/{fonts.css, oo.css, bundle.css, app.css}`, `apps/vscode/webview/{Hud.tsx, hudGeometry.ts, ui.tsx, lattice.tsx, latticeGeometry.ts, motion.tsx, Dock.tsx}`, `apps/vscode/src/webview/{html.ts, panel.ts, security-gates.ts}`, `apps/vscode/package.json`, `apps/vscode/esbuild.mjs` e screenshot reali `docs/images/{chat.png, squad.png, node.png}`.
- **Reference complementare HUD/telemetria — Nihil Quickshell (`FrancescoFontanesi/nihil-quickshell`):** analizzati `modules/common/{Hud.qml, CnSegmented.qml, CnStatus.qml, HudCornerFrame.qml, HudDivider.qml, HudSummary.qml, StatRow.qml}`, `modules/bar/HudBattery.qml`, `modules/hud/LlmHud.qml` e screenshot reali `docs/screenshots/{full-hud.png, llm-hud.png, battery-telemetry.png, bottom-status.png}`.
- **Design system sottostante — Cyber Nihilism (`F:\cyber-nihilism`):** i token e i componenti di Only-One-Chat e Nihil Quickshell derivano direttamente da `tokens/tokens.css`, `tokens/dtcg/{base,theme-dark}.tokens.json`, `README.md` e `skills/cn-ui/SKILL.md`.
- **Artifact Claude (`https://claude.ai/artifact/JZ4WHjAnt6UjM2aXhCfpwP`):** **non accessibile automaticamente** in questa sessione (Chrome DevTools remote debugging non attivo nell'ambiente locale; nessun tentativo di scraping o bypass automatizzato). Tutti i token monocromatici, tipografici, di spacing, geometria e motion sono stati verificati con certezza da Only-One-Chat e Cyber Nihilism; l'unico token non presente nei CSS monocromatici di Only-One-Chat è il rosso riservato a `Critical`, per il quale si fa riferimento al token `alert` di `nihil-quickshell` sottoponendolo a conferma esplicita nelle Open Questions (§13).

### 3.2 Design Token approvati (Espressione *Signal* — Dark HUD)

La UI di Sentra adotta l'espressione *Signal* (nero puro dominante) all'interno delle proprie webview senza alterare il tema globale di VS Code.

| Categoria | Token CSS | Valore | Ruolo e vincoli |
|---|---|---|---|
| **Massa** | `--ground` | `#000000` | Sfondo esclusivo di superficie e pannelli non invertiti. |
| **Massa** | `--ink` | `#ffffff` | Testo primario, display, bordi attivi, focus ring, riempimento segmenti attivi e chip invertiti (contrasto 21:1). |
| **Grigi (solo secondari)** | `--ink-muted` | `#a3a3a3` | Label mono, metadati, unità, testo secondario su `--ground` (7.1:1). Mai riempimento di massa. |
| **Grigi (su invertito)** | `--on-slab-muted` | `#595959` | Testo secondario su chip/header invertiti `--ink` (7.0:1). |
| **Linee** | `--line-strong` | `#7a7a7a` | Cornici strutturali, separatori di sezione, tracce meter, assi grafici (4.4:1). |
| **Linee** | `--line` | `#333333` | Hairline interne, griglie secondarie, divisori di riga (mai unico indicatore di stato). |
| **Pattern** | `--grid` | `#141414` | Griglia di riferimento nei plot SVG; mai dietro testo corrente. |
| **Disabilitato** | `--ink-disabled` | `#5e5e5e` | Controlli disabilitati, segmenti inattivi, dati `N/A`, croci `+` a riposo. |
| **Eccezione Critical** | `--critical` | `#ff5555` *(proposto da `nihil-quickshell/Hud.qml`)* | **Unica eccezione cromatica ammessa.** Riservato esclusivamente a segnalazioni `Critical` (6.27:1 su `#000000`, 6.27:1 con testo `#000000` su chip invertito). Mai usato per Warning, errori generici o provider. |
| **Tipografia Display** | `--font-display` | `'Rajdhani', 'Arial Narrow', sans-serif` | Titoli (`20–32px`, peso `600–700`) e cifre KPI grandi (`28–40px`, peso `600`). Mai sotto `16px`. |
| **Tipografia Mono** | `--font-mono` | `'JetBrains Mono', ui-monospace, monospace` | Label `10–11px` uppercase (`letter-spacing: 0.12–0.14em`), dati tabellari `12–13px` (`font-variant-numeric: tabular-nums`), timestamp, unità, codici stato. |
| **Spacing** | `--space-1..6` | `4 / 8 / 16 / 24 / 40 / 64 px` | Scala rigida senza valori arbitrari. |
| **Geometria & Stroke** | `--radius-none`, `--stroke-*` | `0px` radius; `1px` hairline; `2px` focus/rule | Angoli retti o chamfer 45° opzionale (`6px` / `12px` su chip/header). Zero `border-radius`, zero ombre, zero gradienti tonali, zero glow. |
| **Motion** | `--dur-micro / short / medium` | `80ms / 160ms / 240ms` (stepped / `cubic-bezier(0.2,0,0,1)`) | Solo transizioni funzionali su cambio stato. Disattivate con `prefers-reduced-motion: reduce`. |

### 3.3 Pattern riutilizzati (adattati senza copiare il runtime di Only-One-Chat)

- **Numerazione tecnica delle sezioni:** `01 / OBSERVATORY`, `02 / HARNESS AUDITOR`, sotto-blocchi `01/`, `02/`, `03/` in mono uppercase (`cn-tag`).
- **Divisori con terminali `+` (`app.css` / `latticeGeometry.ts`):** hairline `1px` con croce `+` `7×7px` alle estremità o giunzioni di griglia (`--ink-disabled` a riposo, `--ink` su focus/attivo), e corner nodes quadrati `4–6px` (`HudCornerFrame.qml`) per i pannelli analitici della dashboard.
- **Selettore ciclico HUD (`Hud.tsx` / `hudGeometry.ts`):** geometria ad arco/righello con tacche radiali o lineari, focus bracket `[ CODEX ]` centrato, interazione click + wheel con `preventDefault()` + debounce `160ms` + frecce tastiera.
- **Indicatori segmentati (`HudBattery.qml`, `CnSegmented.qml`, `app.css .hud__cells` / `.scale`):** barre a 10–20 celle discrete (`1px` bordo, riempimento pieno `--ink`, oppure `--critical` solo in stato `Critical`).
- **Codifica stato senza colore (`CnStatus.qml`, `README.md` Cyber Nihilism):** coppia obbligatoria **glifo geometrico + codice/etichetta mono**:
  - `■` attivo / osservato / nominal (`ACT`, `OBS`, `OK`)
  - `□` recente / cached / parziale (`REC`, `CACHED`, `PARTIAL`)
  - `○` idle / inattivo / non eseguito (`IDLE`, `NO SESSION`)
  - `▲` **Warning** (monocromatico: bordo `1px --ink` o chip invertito `--ink`/`--ground`, mai giallo/arancione)
  - `×` **Critical** (unico uso di `--critical`, bordo/chip rosso + glifo `× CRIT`) oppure errore acquisizione (`× ERR` monocromatico invertito `--ink`/`--ground`)
  - `—` non disponibile / non valutabile (`N/A`, `NOT EVAL`)
- **Pulsanti testuali tra parentesi (`cn-btn--text` / `cn-btn--outline`):** `[ DASHBOARD ↗ ]`, `[ RUN AUDIT ]`, `[ MARKDOWN ↗ ]`, `[ JSON ↗ ]`, con inversione netta su hover e focus ring `2px --ink`.

---

## 4. Collocazione nell'Interfaccia VS Code (Struttura Ibrida)

Sentra espone tre superfici coordinate dallo stesso controller nell'Extension Host:

| Superficie | API VS Code | Attivazione / Visibilità | Ruolo operativo |
|---|---|---|---|
| **1. Sidebar compatta** | `WebviewViewProvider` (`sentra.sidebarView`) in `viewsContainers.activitybar` (`id: "sentra"`, icona SVG monocromatica) | Su apertura della vista da parte dell'utente (Activity Bar o trascinata nella **Secondary Sidebar** tramite funzionalità nativa VS Code). | Monitoraggio continuo *Prevention First* durante l'uso di Only-One-Chat nell'editor. |
| **2. Dashboard estesa** | `WebviewPanel` singleton (`sentra.dashboardPanel`, `ViewColumn.Active`) | **Esclusivamente on demand** (`Sentra: Open Dashboard`, bottone `[ EXPAND ↗ ]` in sidebar, comando da status bar). **Mai aperta automaticamente in `activate()`.** | Approfondimento metriche secondarie/analitiche, grafici SVG, ledger segnalazioni e vista `02 / HARNESS AUDITOR`. |
| **3. Status Bar** | `vscode.StatusBarItem` (`StatusBarAlignment.Right`, priorità discreta es. `100`) | Creata in `activate()`, sempre consultabile anche a sidebar e dashboard chiuse. | Sintesi non invasiva dello stato preventivo aggregato senza mai implicare attività runtime non provata. |

### Comandi registrati (`package.json`)

- `sentra.verifyInstallation` (invariato, ADR-001)
- `sentra.runHarnessAudit` (invariato, ADR-006)
- `sentra.openDashboard` — `Sentra: Open Dashboard` (apre o rivela il `WebviewPanel` singleton su `01 / OBSERVATORY`)
- `sentra.openAuditor` — `Sentra: Open Harness Auditor` (apre o rivela il `WebviewPanel` singleton direttamente su `02 / HARNESS AUDITOR`, senza eseguire l'audit automaticamente)
- Click sulla **Status Bar**: esegue `workbench.view.extension.sentra` (porta in vista la Sidebar senza invadere l'editor occupato da Only-One-Chat). Se la Sidebar è già visibile o l'utente vuole l'analisi estesa, usa `[ EXPAND ↗ ]` nella Sidebar o `Sentra: Open Dashboard`.

### Regole della Status Bar (rigore semantico)

La Status Bar **non** mostra simboli di attività (`$(sync~spin)`, velocità token o stato "running") quando le evidenze non lo dimostrano. Visualizza esclusivamente lo stato preventivo e la disponibilità dei dati:

| Condizione aggregata (`codex`, `claude`) | Testo Status Bar | Stile VS Code | Tooltip (multilinea) |
|---|---|---|---|
| Inizializzazione | `SENTRA · INIT` | Standard (monocromatico) | `Sentra: initializing local monitors...` |
| ≥ 1 alert `active` con severità `critical` | `SENTRA · × <N> CRIT` *(+ `▲ <M>` se presenti warning)* | `ThemeColor('statusBarItem.errorBackground')` / `errorForeground` | Elenco sintetico alert critici/warning per provider + stato sessione |
| 0 critical, ≥ 1 alert `active` `warning` | `SENTRA · ▲ <M> WARN` | Standard (monocromatico; **nessun sfondo giallo**) | Elenco alert warning per provider (con turn phase se `agentic_intensity`) |
| 0 alert attivi, almeno 1 provider con dati osservabili | `SENTRA · ■ NOM` | Standard (monocromatico) | Stato per provider (`CDX: recent / idle`, `CLD: active / idle`), `0 active alerts` |
| Tutti i provider `unavailable` / `no_session` / `error` | `SENTRA · ○ IDLE` oppure `SENTRA · × ERR` | Standard (monocromatico) | Dettaglio stato disponibilità/errore per provider |

---

## 5. Information Architecture e Gerarchia *Prevention First*

### 5.1 Due viste nella Dashboard (nessuna terza vista per il Monitoring)

- **`01 / OBSERVATORY`**: integra **Usage Observatory** e **Preventive Monitoring** in un'unica superficie. Ogni segnalazione preventiva attiva è visibile:
  1. come **alert strip prioritaria** in cima alla vista (Critical prima di Warning),
  2. come **badge contestuale** direttamente nel pannello della metrica sorgente (Context → `context_pressure` / `context_growth`; Burn Rate → `repeated_context_processing` / `consumption_acceleration`; Agentic → `agentic_intensity`; Quota → `quota_pressure`),
  3. nel **Preventive Rules Ledger** espandibile con tutte le 6 regole (`ACTIVE`, `RESOLVED`, `NOT EVALUABLE`), valori, soglie, evidenze e limitazioni.
- **`02 / HARNESS AUDITOR`**: vista separata, indipendente dal monitoraggio continuativo. All'apertura è in stato `IDLE` (nessun audit eseguito automaticamente). Mostra l'esecuzione on demand, il riepilogo strutturato dell'ultimo audit valido per il workspace corrente e l'accesso diretto ai report Markdown e JSON.

### 5.2 Matrice di allocazione dei dati per superficie (*Prevention First*)

| Livello | Informazione | Sorgente backend | Status Bar | Sidebar compatta | Dashboard `01 / Observatory` |
|---|---|---|---|---|---|
| **Primario** | Segnalazioni preventive attive (Critical / Warning) | `monitoring.alerts` (`state === 'active'`) | Conteggio sintetico | Alert strip + espansione inline essenziale | Alert strip + badge contestuali + ledger completo |
| **Primario** | Stato sessione, evidenza attività, copertura | `identity.status`, `activityEvidence`, `runtimePresent`, `coverage.level` | Solo in tooltip | Header compatto (codice + copertura + ambiguità) | Header esteso (PID/status, selectionReason, candidati, workspace) |
| **Primario** | Contesto corrente e occupazione context window | `context.currentContextTokens`, `contextWindowTokens`, `contextOccupancyPercent`, `isCurrentContextFromLatestInference` | No | Valore + barra segmentata 10 celle (Codex) o `N/A` (Claude) | KPI grande + barra segmentata 20 celle + timestamp ultima osservazione |
| **Primario** | Burn rate (5 min corrente + confronto finestra prec.) | `burnRate.*`, `burnRate.previousWindow` | No | `tok/min` + `inf/min` + delta vs prec. + coverage | Pannello dedicato 2 finestre (`CUR 5M` vs `PREV 5M`) + cache-read/write rate |
| **Primario** | Quota osservata e freschezza | `subscription.*` | No | Finestre principali (barra segmentata + `%` + tag `OBS`/`CACHED`/`STALE`/`EXP` + reset) | Tutte le categorie/finestre, `ageMs`, `resetsAtMs`, `spend`/`extraUsage`, `rateLimitStatus`, trend Codex se ≥ 2 pt |
| **Secondario** | Input cumulativo e ripartizione (`uncached`, `cacheRead`, `cacheWrite`, `cacheHitRatio`) | `usage.total`, `usage.direct` | No | Una riga sintetica (`IN`, `CACHE %`, `OUT`) | Breakdown completo + barra di distribuzione categorie + tabella per modello (`byModel`) |
| **Secondario** | Output e reasoning | `usage.total.outputTokens`, `reasoningTokens` | No | `OUT` nella riga sintetica | Valori separati `direct` / `subagents` / `total` |
| **Secondario** | Inferenze, User Turn, Inferenze/Turn | `agentic.*` | No | `INF` / `TURNS` + `latestTurn` (se disponibile) | Pannello Agentic completo (`direct`/`total`, `latestTurnStatus`, `inferencesInLatestTurn`, `avgInferencesPerTurn`, `avg/maxInput`) |
| **Secondario** | Consumi diretti vs Subagent | `usage.direct`, `usage.subagents`, `agentic.subagents[]` | No | Conteggio subagent se `> 0` | Tabella subagent (`agentType`, `model`, `inferences`, `tokens`) |
| **Secondario** | Modello corrente e info sessione | `identity.currentModel`, `modelsObserved`, `nativeSessionId`, `startedAtMs`, `lastActivityAtMs` | No | Modello corrente (1 riga) | Spec list completa + `harnessSnapshot` cross-check (`totalCostUSD` Claude se presente) |
| **Analitico** | Evoluzione del contesto + Compaction + Cambio modello | `context.series`, `context.compactions` | No | No *(evita rumore e payload)* | Grafico lineare SVG con gap espliciti, marker compaction e cambi modello |
| **Analitico** | Evoluzione consumi cumulativi | `context.series[].cumulativeTotalTokens` | No | No | Grafico lineare SVG (`PRIMARY DIRECT · CUMULATIVE`) |
| **Analitico** | Ledger completo regole preventive (Active / Resolved / Not Evaluable) | `monitoring.alerts` (tutti gli stati) | No | Conteggio sintesi + lista attivi | Tabella/accordion completo con `observedValue`, `threshold`, `scope`, `evidence`, `coverage.reason` |
| **Analitico** | Copertura dati, conflitti e limitazioni | `coverage.*`, `notes[]` | No | Badge `PARTIAL`/`SNAP`/`ERR` | Pannello diagnostico con note esplicite (`completeness_unverified`, `context_window_unavailable`, ecc.) |

---

## 6. Selettore Ciclico a Provider Singolo

- **Provider supportati (ordine canonico):** `['codex', 'claude']` (`CDX / CODEX`, `CLD / CLAUDE CODE`).
- **Principio:** la UI mostra sempre e solo il dettaglio di un provider alla volta. Nessun tab affiancato permanente e nessuna tabella comparativa parallela.
- **Geometria HUD (ispirata a Only-One-Chat `Hud.tsx`):**
  - Un **righello/arco ciclico centrato** a voce singola incorniciata da parentesi di focus (`⌜ CODEX ⌝` / `[ CODEX ]`) con tacche geometriche laterali e frecce direzionali minimali `‹` / `›`, più un micro-indicatore numerico (`01/02`) e un eventuale marcatore passivo dell'altro provider **solo** se quest'ultimo ha un alert attivo (es. `CLD ×1` o `CLD ▲1`, senza mai cambiare vista automaticamente).
- **Interazioni supportate:**
  1. **Click:** click sul nome centrale o sulle frecce `‹` / `›` cicla al provider successivo/precedente (`codex ↔ claude`).
  2. **Scroll intenzionale circoscritto:** listener `wheel` (`{ passive: false }`) collegato **esclusivamente** al container `.provider-dial` (non alla pagina):
     - ignora micro-impulsi (`Math.abs(deltaY) < 12 && Math.abs(deltaX) < 12`),
     - applica debounce/throttle `160 ms` (stesso intervallo di `Hud.tsx`),
     - invoca `event.preventDefault()` solo all'interno della hitbox del selettore, così lo scroll ordinario della sidebar o della dashboard non viene mai interferito.
  3. **Tastiera:** container focusabile (`role="radiogroup"`, `tabindex="0"`, `aria-label="Active provider"`), risponde a `ArrowLeft`, `ArrowRight`, `ArrowUp`, `ArrowDown`, `Enter` e `Space`.
- **Coerenza e selezione iniziale deterministica:**
  - `selectedProvider` risiede esclusivamente nel `UiController` nell'Extension Host.
  - **Valore iniziale deterministico:** `'codex'` (primo elemento dell'ordine canonico), mantenuto in memoria per la sessione VS Code corrente. **Nessun auto-routing** basato su euristiche di attività o ultimi timestamp.
  - Il cambio di provider da Sidebar o Dashboard notifica l'altra superficie (se visibile) e **non interrompe né rallenta** il monitoraggio in background dell'altro provider.

---

## 7. Visualizzazione della Telemetria

Tutti i grafici e gli indicatori sono resi con **HTML/CSS e SVG nativo inline** (zero librerie di charting).

| Visualizzazione | Dati sorgente | Semantica e gestione delle eccezioni |
|---|---|---|
| **Context Pressure Bar (segmentata)** | `context.contextOccupancyPercent`, `currentContextTokens`, `contextWindowTokens` | 10 celle (Sidebar) / 20 celle (Dashboard), marker verticale hairline a `80%` (Warn) e `90%` (Crit). Su **Claude Code** (`contextWindowTokens === undefined`): nessuna barra percentuale né capacità inventata — mostra esclusivamente `currentContextTokens` + label `WINDOW N/A (NOT OBSERVED)`. Se `!isCurrentContextFromLatestInference`, mostra marker `STALE PT` (ultima inferenza aggregata server-side). |
| **Quota Windows Bars (segmentate)** | `subscription.categories[].windows` (Codex) / `subscription.cached.windows` (Claude) | 10 celle per finestra (`usedPercent`), etichetta esplicita `USED %` + `REM %`, `RESET HH:MM`, badge freschezza obbligatorio (`OBS`, `CACHED`, `STALE`, `RESET EXPIRED`). Se `resetPassedWithoutNewObservation === true`, le celle sono rese con pattern hollow/trattaggiato e label `RESET PASSED — AWAITING OBS`. |
| **Context Evolution Chart (SVG lineare)** | `context.series[]` (`totalInputTokens`, `cacheReadTokens`, `model`, `isAggregatedServerSide`), `context.compactions[]` | Polilinea bianca `1.5px` per `totalInputTokens`; seconda traccia sottile tratteggiata (`--line-strong`, `1px`) per `cacheReadTokens` quando presente. **Discontinuità esplicite:** ogni punto con `totalInputTokens === undefined` o `isAggregatedServerSide === true` **interrompe** il path SVG (`M` sul prossimo punto valido, zero interpolazione) e segna un tick vuoto sull'asse X. **Compaction:** linea verticale tratteggiata `--ink` + marker `C` (`pre → post` nel tooltip/riepilogo). **Cambio modello:** linea verticale sottile `--line-strong` + sigla modello (`M`). |
| **Cumulative Consumption Chart (SVG lineare)** | `context.series[].cumulativeTotalTokens` | Polilinea `1.5px` su scala dedicata, etichetta esplicita `SCOPE: PRIMARY DIRECT`. Interruzione del path in assenza di `cumulativeTotalTokens`. Non somma i subagent sulla serie (i subagent hanno tabella dedicata). |
| **Input Categories Distribution (barra segmentata 1-bit)** | `usage.total` (`cacheReadTokens`, `cacheWriteTokens`, `uncachedInputTokens`) | Barra orizzontale unica divisa in segmenti distinguibili per **texture 1-bit** (senza colori): `CACHE READ` pieno `--ink`, `CACHE WRITE` tratteggio diagonale/1-bit, `UNCACHED` contorno vuoto `1px --ink`. Se una categoria è `undefined` (es. `cacheWrite` su Codex), viene marcata `N/A` nella legenda e non trattata come `0`. |
| **Burn Rate Comparison (2 finestre)** | `burnRate` (`CUR 5M`) vs `burnRate.previousWindow` (`PREV 5M`) | Due barre orizzontali/colonne affiancate (`CUR 5M` vs `PREV 5M`) per `inputTokensPerMin` + valori numerici `outputTokensPerMin`, `inferencesPerMin`, `inferencesInWindow`, `windowCoverage` (`FULL` / `PARTIAL` / `N/A`). **Nessuno storico multi-punto inventato.** |
| **Codex Quota Trend (opzionale)** | `subscription.categories[].recentTrend` | Solo su Codex e solo se `recentTrend.length >= 2`: mini step-sparkline SVG monocromatico sotto la finestra quota. Assente su Claude (non disponibile). |

### Decimazione deterministica per sessioni estese (`downsampleContextSeries`)

Su sessioni reali osservate (es. 5.917 inferenze in Claude Code), trasferire e disegnare tutti i punti SVG a ogni aggiornamento causerebbe overhead DOM inutile. La funzione pura `downsampleContextSeries(series, compactions, maxBuckets = 200)` in `src/ui/viewmodel.ts`:

1. Se `series.length <= maxBuckets`, restituisce la serie invariata (1:1).
2. Se `series.length > maxBuckets`, partiziona gli indici in bucket uniformi ed emette per ciascun bucket:
   - gli **estremi locali** (`min` e `max` di `totalInputTokens` in ordine cronologico nel bucket), preservando picchi e cali improvvisi;
   - **tutti gli eventi significativi** senza mai scartarli: primo e ultimo punto, punti immediatamente precedenti e successivi a ogni `CompactionMarker`, punti di cambio modello, e punti di discontinuità (`totalInputTokens === undefined` o `isAggregatedServerSide === true`).
3. Espone nel view model `rawPointCount` e `renderedPointCount` (indicando esplicitamente `DOWNSAMPLED: 5,917 -> ~380 PTS · PEAKS & EVENTS PRESERVED`).

---

## 8. Presentazione del Preventive Monitoring

- Utilizza **esclusivamente** le 6 regole di ADR-005 e gli snapshot frozen di `PreventiveMonitor`. Nessuna modifica a soglie, isteresi, severità o logica.
- **Distinzione netta degli stati:**
  - `ACTIVE · CRITICAL`: bordo `2px solid --critical` (`#ff5555`), chip `× CRIT` (`background: --critical; color: #000000`), priorità assoluta in cima alla lista.
  - `ACTIVE · WARNING`: bordo `1px solid --ink` (`#ffffff`), chip monocromatico invertito `▲ WARN` (`background: --ink; color: --ground`). Nessun giallo/arancione.
  - `RESOLVED`: riga attenuata (`--ink-muted`), glifo `■ RESOLVED` + timestamp `resolvedAtMs` (se mai attivato) o `BELOW THRESHOLD`.
  - `NOT EVALUABLE`: riga attenuata (`--ink-disabled` / `--ink-muted`), glifo `— NOT EVAL` + codice `coverage.status` e motivazione `coverage.reason` (es. `context_window_unavailable`, `quota_stale`, `insufficient_baseline_activity`). **Mai resa come `OK` o `RESOLVED`.**
- **Campi accessibili per ogni segnalazione** (espansione inline via `<details>` / toggle accessibile):
  - Condizione (`ruleId` + label leggibile), severità, stato, scope (`SESSION` / `ACCOUNT`).
  - Valore osservato vs soglia con unità esplicita (es. `84.2% >= 80%`, `2.65x >= 2.5x`, `42 inf >= 30 inf`).
  - `summary` testuale del backend + mappa `evidence` chiave/valore + `coverage.status` / `coverage.reason`.
- **Protezione semantica `agentic_intensity`:** se `alert.ruleId === 'agentic_intensity'` e `alert.evidence.turnPhase` è `'completed'` o `'aborted'`, la card espone il tag esplicito `[ LAST COMPLETED TURN ]` o `[ LAST ABORTED TURN ]` accanto allo stato, chiarendo che l'alert descrive un turn già concluso/interrotto e non un'esecuzione ancora attiva.
- **Zero notifiche native / toast automatici** nella V0.1.

---

## 9. Interfaccia dell'Harness Auditor (`02 / HARNESS AUDITOR`)

- Vista completamente separata da `01 / OBSERVATORY` nella Dashboard; in Sidebar è presente solo una riga di azione compatta (`AUDIT: IDLE · [ RUN ] / [ OPEN ]`).
- **Stati espliciti:**
  1. `IDLE` (iniziale): dichiara chiaramente `AUDITOR INACTIVE · NO CURRENT REPORT · READ-ONLY ON DEMAND` con bottone primario `[ RUN HARNESS AUDIT ]` e selettore opzionale dello scope di esecuzione (`BOTH` / `CODEX` / `CLAUDE`, default `BOTH`). Nessuna esecuzione automatica all'apertura della vista o al cambio di provider.
  2. `RUNNING`: bottone disabilitato, indicatore di avanzamento a celle stepped (`PROGRESS · SCANNING LOCAL CONFIGS`), nessun effetto sull'Observatory.
  3. `COMPLETED`: riepilogo fattuale derivato da `HarnessAuditReport` + `durationMs` misurato dal controller host:
     - **Header metadati:** `auditedAt`, `durationMs`, `providers`, `workspace.path`, `vscodeWorkspaceTrusted`, `schemaVersion`.
     - **Azioni report dirette:** `[ OPEN MARKDOWN ↗ ]`, `[ OPEN JSON ↗ ]`, `[ RE-RUN AUDIT ]`.
     - **Sezione per provider analizzato:**
       - `harnessVersion`, `harnessTrust.status`, `coverage` (`staticStatus`, `runtimeStatus`), `sources` (`read / total`, `external_boundary`, `blocked_sensitive`).
       - **Componenti per categoria** (conteggio sulle 7 categorie: `mcp_server`, `skill`, `plugin`, `hook`, `agent`, `instruction_file`, `provider_routing` + split `enabled / disabled / unknown`).
       - **Footprint su 3 assi rigorosamente separati** (tre blocchi distinti, mai sommati):
         1. *Static Filesystem* (`uniqueFilesCount`, `uniqueFileBytes`, `skillMainDefinitionBytes`, `skillCompanionFilesBytes`, `symlinkEntriesCount` / `externalSymlinkCount`),
         2. *Declared Configuration* (`totalComponents`, `standalone` vs `pluginProvided`, `instructionFilesUtf8BytesByScope`, `skillDefinitionsUtf8Bytes`, `agentDefinitionsUtf8Bytes`),
         3. *Observed Runtime* (`distinctShapesCount`, `totalApiRequestsObserved`, `exposedToolsLatestCount` con `eager`/`deferred`/`placeholder`/`unknown`, `singleShapeToolsBytes`, `derivedCumulativeToolsExposureBytes`, `systemBlocksLatestBytes` / `codexAdditionalToolsSchemaBytes`, `tokenAttribution: UNAVAILABLE`).
       - **Sovrapposizioni (`overlaps`):** totale e conteggio per le 5 classi (`exact_content_duplicate`, `verified_structural_equivalence`, `identifier_collision`, `partial_overlap`, `possible_override`).
       - **Evidenze runtime & pertinenza workspace:** `runtime.status`, `selectionReason`, badge esplicito `workspaceMatch` (`MATCHED` / `MISMATCHED` / `NO WORKSPACE FILTER` / `UNKNOWN`), `filesRead`, `exposedTools.length`, `invokedTools.length`, `hookExecutions.length`, `executedSubagents.length`, flag mtime `configModifiedAfterSession` (con nota che è sola discrepanza `mtime`, non prova di drift semantico).
       - **Limitazioni e diagnostica:** elenco compatto di `coverage.limitations`, `runtime.coverageNotes` e conteggio `diagnostics` per codice/severità.
  4. `ERROR`: pannello `× AUDIT FAILED` monocromatico con messaggio sanitizzato e `[ RETRY ]`.
  5. `CLEARED (workspace changed)`: se cambia il workspace aperto in VS Code, il risultato in memoria viene scartato e sostituito dallo stato `IDLE` con nota `PREVIOUS AUDIT CLEARED AFTER WORKSPACE CHANGE`.
- **Fuori perimetro esplicito:** nessun explorer dettagliato di tutti i componenti, nessun editor configurazioni, nessuna raccomandazione di rimozione/ottimizzazione, nessun nuovo formato di report, nessuna persistenza su disco.

---

## 10. Semantica e Stati Grafici Completi

### 10.1 Distinzioni semantiche vincolanti

| Distinzione | Rappresentazione UI obbligatoria |
|---|---|
| `0` osservato vs `undefined` | `0` numerico in `--ink` vs `—` (`N/A`) in `--ink-disabled` con tooltip/nota di indisponibilità. |
| Completo vs Parziale | Badge `COMPLETE` (`■`) vs `PARTIAL` (`□`) vs `SNAPSHOT ONLY` (`□ SNAP`) + lista `coverage.notes`. |
| Sessione corrente vs più recente | Distinzione esplicita tramite `selectionReason` (`ACTIVE WORKSPACE` / `ACTIVE` / `RECENT WORKSPACE` / `MOST RECENT FALLBACK`). |
| Processo runtime vs attività agentica | `runtimePresent === true` con status `runtime_idle` reso come `○ RUNTIME IDLE (PID …)` — mai `ACTIVE`; Codex con `recent` reso come `□ RECENT TRANSCRIPT` — mai `ACTIVE`. |
| Quota aggiornata vs obsoleta | Tag obbligatorio: `OBS` (Codex fresco), `CACHED` (Claude ≤ 15m), `STALE` (> 15m), `RESET EXPIRED` (`resetPassedWithoutNewObservation`). |
| Configurazione attuale vs esposizione storica | In Auditor: separazione visiva tra asse Static/Declared e asse Observed Runtime + nota `configModifiedAfterSession` quando `true`. |
| Workspace matched vs mismatched | In Auditor: badge esplicito `WS: MATCHED` vs `WS: MISMATCHED (RUNTIME NOT CORRELATED TO WORKSPACE CONFIG)`. |
| Segnalazione risolta vs non valutabile | `■ RESOLVED` vs `— NOT EVALUABLE (<reason>)` in gruppi/stati separati. |

### 10.2 Matrice degli 11 stati grafici

1. **Inizializzazione (`status === 'initializing'`):** scheletro HUD con badge `INIT`, valori `—`, nessun alert simulato.
2. **Provider assente (`status === 'unavailable'`):** pannello vuoto pulito `○ PROVIDER NOT DETECTED` (percorsi locali non presenti), controlli metriche a `—`.
3. **Nessuna sessione (`status === 'no_session'`):** `○ NO SESSION OBSERVED` + quota account comunque visualizzata se presente (`scope: provider_account`).
4. **Selezione ambigua (`identity.ambiguous === true`):** badge `▲ AMBIGUOUS (<candidateCount> CANDIDATES)` nell'header sessione con elenco sintetico dei candidati in tooltip/espansione.
5. **Sessione inattiva (`idle` / `runtime_idle`):** stato `○ IDLE` / `○ RUNTIME IDLE`, burn rate `0 tok/min` (quando osservato), metriche cumulative e context evolution comunque consultabili.
6. **Copertura parziale (`coverage.level === 'partial' | 'snapshot_only'`):** badge `□ PARTIAL` / `□ SNAPSHOT ONLY` + link/espansione al pannello `Coverage & Limitations`.
7. **Quota obsoleta (`stale` / `expired_reset`):** badge `□ STALE` o `□ RESET PASSED`, celle hollow/tratteggiate, regola `quota_pressure` mostrata come `— NOT EVALUABLE`.
8. **Errore di acquisizione (`status === 'error'`):** banner monocromatico invertito `× ACQUISITION ERROR` con `identity.lastError` sanitizzato + `[ RETRY ]`; l'altro provider resta pienamente operativo.
9. **Audit non eseguito (`audit.state === 'idle'`):** stato `○ AUDITOR INACTIVE` con descrizione read-only on demand e `[ RUN HARNESS AUDIT ]`.
10. **Audit in esecuzione (`audit.state === 'running'`):** barra a celle stepped + `RUNNING · READ-ONLY SCAN`, azione disabilitata fino al completamento.
11. **Audit completato / fallito (`completed` / `error`):** riepilogo strutturato + bottoni `[ OPEN MARKDOWN ↗ ]` / `[ OPEN JSON ↗ ]`, oppure pannello errore `× AUDIT FAILED` + `[ RETRY ]`.

---

## 11. Wireframe Funzionali a Bassa Fedeltà

> Nota: i valori numerici nei wireframe seguenti sono **dati dimostrativi puramente illustrativi** (non misurazioni live).

### 11.1 Sidebar Compatta (`220px – 340px`)

> **Superato da §16** (information architecture a 4 sezioni, 2026-11-29). Il wireframe sotto resta come storico.

```text
+--------------------------------------+
| SENTRA · HUD          [ EXPAND ↗ ]   |  <- Header compatto + apertura Dashboard
+--------------------------------------+
|       ‹   [  CODEX  ]   ›    01/02   |  <- Selettore ciclico (click / wheel / keys)
|           ·····|·····        CLD ▲1  |     (micro-badge passivo altro provider solo se alert)
+--------------------------------------+
| ■ RECENT · PARTIAL · gpt-6.1-sol     |  <- Stato + coverage + modello corrente
| WS: Sentra · sess: 019a..f4          |     (o badge ▲ AMBIGUOUS se candidateCount > 1)
+--------------------------------------+
| [× CRIT] CONTEXT PRESSURE   91.4%    |  <- Alert strip (solo attivi; Critical in #ff5555,
|          >= 90% · SESSION   [ v ]    |     Warning monocromatico; clic espande evidenze)
+--------------------------------------+
| 01/ CONTEXT                          |
| 182.8K / 200.0K tok         91.4%    |
| [■■■■■■■■■□]  80|90                  |  <- Barra 10 celle (su Claude: "WINDOW N/A")
+--------------------------------------+
| 02/ BURN RATE (5M · SESSION TOTAL)   |
| 142.0K tok/m   3.2 inf/m    [FULL]   |
| PREV 5M: 68.0K tok/m   (2.09x)       |
+--------------------------------------+
| 03/ QUOTA (ACCOUNT · OBS · 1M AGO)   |
| 5H  [■■■■■■□□□□]  62% USED · R 14:00 |
| 1W  [■■■□□□□□□□]  34% USED · R THU   |
+--------------------------------------+
| 04/ SESSION TOTALS                   |
| IN 1.42M (84% CACHE) · OUT 28.4K     |  <- 2 righe secondarie essenziali
| INF 48 · TURNS 4 (12/T) · SUB 2      |
+--------------------------------------+
| 05/ HARNESS AUDITOR · ○ IDLE         |  <- Stato sintetico + trigger esplicito
| [ RUN AUDIT ]  [ OPEN AUDITOR ↗ ]    |
+--------------------------------------+
```

- **Comportamento responsive Sidebar:** sempre a colonna singola; sotto `240px` le etichette secondarie (`PREV 5M`, `RESET`) vanno a capo in 2 righe pulite senza overflow orizzontale; nessun grafico SVG pesante.

### 11.2 Dashboard — Vista `01 / OBSERVATORY` (`≥ 840px` 2 colonne / `< 840px` impilata)

```text
+------------------------------------------------------------------------------+
| SENTRA  |  [ 01 / OBSERVATORY ]   02 / HARNESS AUDITOR   |  ‹ [ CODEX ] ›    |
|         |                                                |  [ REFRESH ]      |
+---------+------------------------------------------------+-------------------+
| ■ RECENT · TRANSCRIPT · PARTIAL · MODEL: gpt-6.1-sol · SESS: 019a..f4        |
| WS: f:\Sentra · STARTED 09:42 · LAST 10:18 · SELECTION: workspace_recent     |
+------------------------------------------------------------------------------+
| ! ACTIVE ALERTS (1 CRIT · 1 WARN)                                            |
| [× CRIT] CONTEXT PRESSURE · 91.4% >= 90% · SESSION · 182.8K / 200K  [DETAILS]|
| [▲ WARN] AGENTIC INTENSITY · 34 >= 30 INF · LAST COMPLETED TURN     [DETAILS]|
+-------------------------------------+----------------------------------------+
| 01/ CONTEXT                         | 02/ BURN RATE (5M · SESSION TOTAL)     |
| 182.8K tok   [ 91.4% ]              | CUR 5M   142.0K tok/m  (16 inf · FULL) |
| [■■■■■■■■■■■■■■■■■■□□] 80|90        | [████████████████░░░░]                 |
| WINDOW: 200.0K · OBS 10:18          | PREV 5M   68.0K tok/m  ( 8 inf · FULL) |
|                                     | [████████░░░░░░░░░░░░]  RATIO 2.09x    |
|                                     | CACHE-R 121K/m · OUT 4.1K/m            |
+-------------------------------------+----------------------------------------+
| 03/ SUBSCRIPTION QUOTA (ACCOUNT · OBSERVED · 1M AGO)                         |
| PRIMARY 5H  [■■■■■■■■■■■■□□□□□□□□]  62% USED · 38% REM · RESETS 14:00        |
| SECONDARY   [■■■■■■■□□□□□□□□□□□□□]  34% USED · 66% REM · RESETS THU 00:00    |
| CODEX TREND (12 OBS):  ▁▂▃▃▄▅▅▆▆▆                                            |
+------------------------------------------------------------------------------+
| 04/ CONTEXT EVOLUTION (PRIMARY DIRECT · 48/48 PTS)     — IN  -- CACHE  |C|M  |
| 200K |                                    .---*                              |
| 100K |          .---*  |C        .-------'                                   |
|    0 +---------'-------*--------'------------------------------------------->|
|       #1              #18 (COMP 118K->42K)         #34 (M)              #48  |
+-------------------------------------+----------------------------------------+
| 05/ CUMULATIVE CONSUMPTION (DIRECT) | 06/ INPUT DISTRIBUTION & TOTALS        |
| 1.5M |                        .--*  | [█████████████░░░░░▒▒]                 |
| 0.7M |             .---------'      | CACHE READ 1.19M (83.8%)               |
|    0 +------------'---------------> | CACHE WRITE — N/A (NOT REPORTED)       |
|       #1                       #48  | UNCACHED   230K (16.2%)                |
|                                     | OUTPUT 28.4K · REASONING 6.2K          |
+-------------------------------------+----------------------------------------+
| 07/ AGENTIC & SUBAGENTS             | 08/ PREVENTIVE RULES LEDGER (6 RULES)  |
| DIRECT INF 42 · SUBAGENT INF 6      | × CRIT  context_pressure       91.4%   |
| USER TURNS 4 · LATEST: 34 (DONE)    | ▲ WARN  agentic_intensity      34 inf  |
| AVG 10.5 INF/TURN · MAX 182.8K      | ■ RES   context_growth        +12.4K   |
| SUBAGENTS (2):                      | ■ RES   repeated_context      605K/5m  |
|  - worker-a · gpt-6-luna · 4 inf    | ■ RES   consumption_accel      2.09x   |
|  - worker-b · gpt-6-luna · 2 inf    | ■ RES   quota_pressure (5h)    62.0%   |
+-------------------------------------+----------------------------------------+
| 09/ COVERAGE & LIMITATIONS          | 10/ BY MODEL & HARNESS SNAPSHOT        |
| LEVEL: PARTIAL · SOURCE: BOTH       | gpt-6.1-sol : 1.38M in · 26.1K out     |
| CONFLICTS: 0 · API ERR: 0 · NOTES:  | gpt-6-luna  :  42.0K in ·  2.3K out    |
| - no_runtime_process_evidence       | SNAPSHOT: codex_token_count (MATCHED)  |
+-------------------------------------+----------------------------------------+
```

### 11.3 Dashboard — Vista `02 / HARNESS AUDITOR`

```text
+------------------------------------------------------------------------------+
| SENTRA  |  01 / OBSERVATORY   [ 02 / HARNESS AUDITOR ]   |  SCOPE: [ BOTH ]  |
|         |                                                |  [ RUN AUDIT ]    |
+---------+------------------------------------------------+-------------------+
| [STATO IDLE]                                                                 |
| ○ AUDITOR INACTIVE · READ-ONLY ON DEMAND                                     |
| No current audit report in memory. Run an audit to inspect local Codex       |
| and Claude Code configurations and current-session runtime evidence.         |
| [ RUN HARNESS AUDIT ]                                                        |
+------------------------------------------------------------------------------+
| [STATO COMPLETED]                                                            |
| ■ AUDIT COMPLETED · 2026-11-25T10:20:00Z · DURATION 2,410 ms                 |
| WS: f:\Sentra · TRUST: true · PROVIDERS: CODEX, CLAUDE CODE                  |
| [ OPEN MARKDOWN ↗ ]   [ OPEN JSON ↗ ]   [ RE-RUN AUDIT ]                     |
+-------------------------------------+----------------------------------------+
| CODEX (v0.169.0)                    | CLAUDE CODE (v2.1.310)                 |
| TRUST: trusted · STATIC: PARTIAL    | TRUST: trusted · STATIC: PARTIAL       |
| RUNTIME: PARTIAL · WS: MISMATCHED   | RUNTIME: OBSERVED · WS: MISMATCHED     |
| SOURCES: 143/216 read (73 ext sym)  | SOURCES: 23/59 read (36 ext sym)       |
+-------------------------------------+----------------------------------------+
| COMPONENTS (232)                    | COMPONENTS (61)                        |
| MCP 4 · SKILL 188 · PLUGIN 12       | MCP 6 · SKILL 28 · PLUGIN 8            |
| HOOK 2 · AGENT 14 · INSTR 11 · RT 1 | HOOK 5 · AGENT 4 · INSTR 9 · RT 1      |
+-------------------------------------+----------------------------------------+
| FOOTPRINT (3 SEPARATED AXES)        | FOOTPRINT (3 SEPARATED AXES)           |
| 1. STATIC FS: 1.07 MB (comp 40.0MB) | 1. STATIC FS: 82.0 KB (comp 1.41MB)    |
| 2. DECLARED:  232 comp (210 en)     | 2. DECLARED:  61 comp (52 en)          |
| 3. RUNTIME:   11 files · tokens N/A | 3. RUNTIME:   40 shapes · 5,917 req    |
|                                     |    24 tools (15E/8D/1P) · tokens N/A   |
+-------------------------------------+----------------------------------------+
| OVERLAPS (4)                        | OVERLAPS (0)                           |
| verified_structural_equiv: 3        | None detected                          |
| identifier_collision: 1             |                                        |
+-------------------------------------+----------------------------------------+
| LIMITATIONS & DIAGNOSTICS           | LIMITATIONS & DIAGNOSTICS              |
| - WS mismatch: runtime not linked   | - 6 yaml_frontmatter_unsupported       |
| - 73 external_symlink_boundary      | - 36 external_symlink_boundary         |
+-------------------------------------+----------------------------------------+
```

---

## 12. Architettura Frontend, Performance e Sicurezza

### 12.1 Stack frontend minimale (scelta motivata)

Only-One-Chat usa Preact + esbuild + KaTeX + sax perché renderizza chat streaming Markdown/LaTeX, composer interattivi e un board pannabile. **Sentra non ha nessuna di queste esigenze**: è una vista di telemetria read-only strutturata + grafici SVG lineari/segmentati.

**Scelta proposta:** **Vanilla TypeScript + HTML/CSS + SVG nativo inline**, compilato tramite il compilatore TypeScript già installato (`tsc -p tsconfig.webview.json`, target `ES2022`, `module: "ES2022"`, `lib: ["ES2022", "DOM"]`, `outDir: "out/webview"`).

- **Nuove dipendenze runtime:** `0` (rimane la sola `smol-toml@1.9.1`).
- **Nuove dipendenze di sviluppo:** `0` (nessun framework UI, nessuna libreria di charting, nessun bundler aggiuntivo).
- **Asset statici locali (`media/`):**
  - `media/sentra-icon.svg`: icona monocromatica Activity Bar.
  - `media/tokens.css`, `media/hud.css`: token Cyber Nihilism + componenti HUD Sentra (zero dipendenze condivise fra repo).
  - `media/fonts/`: `Rajdhani-{Light,Regular,Medium,SemiBold,Bold}.woff2` (~113 KB) e `JetBrainsMono-{Regular,Medium,Bold}.woff2` (~280 KB) + licenze `OFL-Rajdhani.txt` e `OFL-JetBrainsMono.txt` (SIL OFL 1.1, ridistribuzione locale pienamente conforme, zero richieste di rete).

*(Alternativa valutata: aggiungere `esbuild` come unica `devDependency` per emettere un solo IIFE `out/webview/main.js` con CSP `script-src 'nonce-...'` priva di `${cspSource}`; riportata nelle Open Questions §13 per decisione esplicita.)*

### 12.2 Organizzazione minimale dei file

```text
src/
  ui/                       # Layer Extension Host (Node, CJS/NodeNext)
    protocol.ts             # Tipi IPC Host<->Webview + parser/validatore strict (zero import vscode)
    viewmodel.ts            # Proiezioni pure: SidebarVM, DashboardVM, StatusBarState, AuditSummaryVM, downsampleContextSeries
    html.ts                 # Generatore CSP + HTML documento webview (zero import vscode)
    controller.ts           # UiController: StatusBar, SidebarViewProvider, DashboardPanel singleton, selezione provider, audit state
  webview/                  # Layer browser (ES2022 + DOM, zero import Node/vscode)
    main.ts                 # Bootstrap webview (sidebar | dashboard), bridge acquireVsCodeApi()
    components.ts           # Primitive DOM sicure (textContent): ProviderDial, SegmentedBar, AlertRow, SpecList
    charts.ts               # Renderer SVG nativo: ContextEvolutionChart, CumulativeChart, InputDistributionBar, BurnRateBars
    sidebar.ts              # Rendering vista compatta
    dashboard.ts            # Rendering 01 / Observatory e 02 / Harness Auditor
media/
  sentra-icon.svg
  tokens.css
  hud.css
  fonts/                    # Rajdhani + JetBrains Mono .woff2 + OFL-*.txt
tsconfig.webview.json       # Compilazione TypeScript del solo src/webview -> out/webview
```

### 12.3 Comunicazione, Lifecycle e Performance

- **Una sola fonte autorevole:** `UiController` si sottoscrive una sola volta a `observatory.onDidUpdate` e `monitor.onDidUpdate`. Nessuna duplicazione di stato o timer nelle webview.
- **Contratto IPC minimale e validato (`src/ui/protocol.ts`):**
  - `Webview -> Host` (allowlist chiusa, validata a runtime con `parseWebviewMessage(raw)`):
    - `{ type: 'ready', surface: 'sidebar' | 'dashboard' }`
    - `{ type: 'selectProvider', provider: 'codex' | 'claude' }`
    - `{ type: 'switchDashboardView', view: 'observatory' | 'auditor' }`
    - `{ type: 'openDashboard', view?: 'observatory' | 'auditor' }`
    - `{ type: 'refreshObservatory' }`
    - `{ type: 'runAudit', providers?: ('codex' | 'claude')[] }`
    - `{ type: 'openAuditReport', format: 'markdown' | 'json' }`
  - `Host -> Webview`:
    - `{ type: 'sidebarState', payload: SidebarViewModel }`
    - `{ type: 'dashboardState', payload: DashboardViewModel }`
    - `{ type: 'auditState', payload: AuditUiState }`
- **Payload mirati e deduplicati:**
  - La Sidebar riceve **solo** `SidebarViewModel` (pochi KB, **mai** `context.series`, **mai** `HarnessAuditReport.inventory`).
  - La Dashboard riceve `DashboardViewModel` con `context.series` già decimata (`≤ ~400` punti) e il solo `AuditSummaryViewModel` (mai i ~560 KB di JSON integrale, che resta nell'Extension Host per `[ OPEN JSON ↗ ]`).
  - Deduplicazione tramite firma JSON (`lastPostedSig`) per ciascuna superficie: se la proiezione per il provider visibile non cambia, non viene inviato alcun `postMessage`.
- **Gestione viste nascoste e riaperte:**
  - `retainContextWhenHidden: false` sul `WebviewPanel` della Dashboard (e controllo `webviewView.visible` sulla Sidebar): mentre una vista è nascosta, `UiController` **non invia alcun messaggio** e non viene eseguito alcun rendering DOM/SVG.
  - Alla riapertura/visibilità (`onDidChangeVisibility` / `ready`), `UiController` invia immediatamente lo snapshot corrente con `selectedProvider` e `activeDashboardView` preservati nell'Extension Host.
- **Cleanup:** tutti i listener, `StatusBarItem`, `WebviewPanel` e riferimenti a `lastAudit` vengono rilasciati in `dispose()`.

### 12.4 Sicurezza

- **CSP restrittiva (`src/ui/html.ts`):**
  - Con ES module nativi (`tsc`):
    `default-src 'none'; style-src ${cspSource}; font-src ${cspSource}; img-src ${cspSource}; script-src 'nonce-${nonce}' ${cspSource}; base-uri 'none'; form-action 'none'; connect-src 'none';`
  - *(Con eventuale bundle IIFE `esbuild`: `script-src 'nonce-${nonce}'` senza `${cspSource}`.)*
- **Opzioni webview (`vscode.WebviewOptions`):** `enableScripts: true`, `enableForms: false`, `enableCommandUris: false`, `localResourceRoots` ristretto esclusivamente a `[out/webview, media]`.
- **Zero `innerHTML` su dati dinamici:** ogni stringa proveniente da harness, nomi di modelli, workspace, percorsi, note di coverage o diagnostiche Auditor è inserita esclusivamente tramite `document.createTextNode` / `element.textContent` e attributi SVG/DOM sicuri (mai interpolazione HTML grezza).
- **Zero esposizione sensibile:** nessun transcript, prompt, credenziale, env value o configurazione grezza attraversa il confine IPC.
- **Zero rete / CDN:** font e stylesheet interamente locali e inclusi nel VSIX (aggiornando `.vscodeignore` per includere `out/webview/**` e `media/**`, escludendo sempre `src/**`, `test/**`, `*.map`).

---

## 13. Strategia di Validazione e Checkpoint Visivo

### 13.1 Validazione automatizzata

1. **Test unitari puri (`node --test`, senza Extension Host):**
   - `buildSidebarViewModel`, `buildDashboardViewModel`, `buildStatusBarState`, `buildAuditSummaryViewModel` su tutti gli 11 stati grafici (inclusi `0` vs `undefined`, Claude `contextWindowTokens === undefined`, `agentic_intensity` su turn `completed`/`aborted`, `quota_pressure` `stale`/`expired_reset`, `workspaceMatch: mismatched`).
   - `downsampleContextSeries`: verifica determinismo, invarianza per serie corte, preservazione esatta di picchi/valli, compaction, cambi modello e discontinuità su serie sintetiche da 6.000+ punti.
   - `parseWebviewMessage`: validazione positiva e rigetto di payload malformati/non autorizzati/prototype pollution.
   - `buildContentSecurityPolicy` / `renderWebviewHtml`: verifica direttive CSP, nonce univoco ed escaping attributi.
   - Invalidazione `lastAudit` su cambio workspace.
2. **Test di integrazione e smoke test in Extension Development Host (`Code.exe`):**
   - Attivazione su `onStartupFinished` verificando che la Dashboard **non** si apra automaticamente e `0` editor untitled vengano creati.
   - Registrazione comandi (`sentra.openDashboard`, `sentra.openAuditor`, `sentra.runHarnessAudit`, `sentra.verifyInstallation`) e `WebviewViewProvider` `sentra.sidebarView`.
   - Apertura, chiusura e riapertura della Dashboard; verifica che `postMessage` sia azzerato quando nascosta.
   - Cambio provider sincronizzato tra Sidebar e Dashboard senza interferire sul monitoraggio dell'altro provider.
   - Esecuzione Audit on demand e apertura dei report Markdown/JSON; verifica assenza di regressioni su memoria/CPU dell'Observatory.
   - Verifica pacchetto `.vsix` (presenza di `out/src/**`, `out/webview/**`, `media/**`, `OFL-*.txt`, `smol-toml/LICENSE`; assenza di test/sorgenti/mappe).

### 13.2 Checkpoint visivo circoscritto (Fase Implementation)

Durante la successiva fase di implementazione è previsto **un singolo checkpoint visivo strutturato** prima del consolidamento finale:

1. Cattura di screenshot reali della UI renderizzata (Sidebar stretta ~260 px, Dashboard `01 / OBSERVATORY` larga ~1280 px e stretta ~720 px con alert Warning + Critical e grafici SVG, Dashboard `02 / HARNESS AUDITOR` in stato Idle e Completed) tramite headless browser/Extension Host sui dati di fixture rappresentativi.
2. Presentazione del set di screenshot all'utente in un unico passaggio per validare gerarchia, leggibilità, fedeltà al design system e comportamento responsive prima della chiusura finale — evitando cicli iterativi indefiniti.

---

## 14. Decisioni Risolte (Approvate per l'Implementazione)

Tutte le questioni aperte della proposta sono state risolte in modo vincolante (stato documento mantenuto `Proposed` fino al completamento di revisione indipendente e validazione):

1. **Token `--critical`:** approvato **`#ff5555`** (da `nihil-quickshell/modules/common/Hud.qml`, contrasto `6.27:1` su `#000000`), riservato esclusivamente alle segnalazioni `Critical`. Warning, errori, stati ordinari e condizioni non valutabili restano strettamente monocromatici. L'indisponibilità automatica dell'artifact Claude resta documentata.
2. **Build webview:** approvata **Opzione A** — Vanilla TypeScript, HTML, CSS e SVG nativo, compilazione ES modules via `tsc -p tsconfig.webview.json` verso `out/webview/`, zero nuove dipendenze runtime o `devDependencies`, nessun framework/bundler/charting library.
3. **Font self-hosted nel VSIX:** approvati `Rajdhani` (`Regular`, `Medium`, `SemiBold`, `Bold`) e `JetBrains Mono` (`Regular`, `Medium`, `Bold`) in `media/fonts/*.woff2` con licenze `OFL-Rajdhani.txt` e `OFL-JetBrainsMono.txt` incluse nel VSIX (zero richieste di rete).
4. **Click Status Bar:** apre/focalizza `sentra.sidebarView` tramite `workbench.view.extension.sentra`, senza sostituire l'editor di Only-One-Chat, senza cambiare il provider selezionato e senza aprire automaticamente la dashboard.
5. **Decimazione e invalidazione Audit:** `downsampleContextSeries` usa ~400 punti come target indicativo (superabile se gli eventi obbligatori — compaction, cambi modello, discontinuità, estremi — lo richiedono) con cache sul riferimento `context.series`; il controller UI invalida `lastAudit` al cambio workspace e scarta risultati asincroni completati dopo cambio workspace o `dispose()`.

---

## 15. Semplificazione dell'Information Architecture (2026-11-26)

Per eliminare le ridondanze tra Sidebar e Dashboard Observatory, le due superfici sono state specializzate con responsabilità complementari (mantenendo invariati backend, regole ADR-005, Harness Auditor e design system Cyber Nihilism):

- **Sidebar (`sentra.sidebarView` — monitoraggio operativo e prevenzione):** selettore provider (unica fonte di verità), identità sintetica e stato sessione, `01/ CONTEXT` (arco + contesto corrente + capacità modello se presente + Context Budget modificabile + strip leggibile `CURRENT EXCESS / CUMULATIVE EXCESS / THEORETICAL RED.` + mini grafico `CONTEXT EVOLUTION · DIRECT`), `02/ BURN RATE · 5M` (corrente e precedente), `03/ QUOTA · ACCT` (meter validi oppure stato primario `STALE` / `RESET EXPIRED` con ultimo valore storico secondario), `04/ LAST TURN`, sintesi segnalazioni preventive e accesso alla Dashboard. Rimossi: Cache Read autonomo, conteggio subagent, dettagli estesi di coverage e comandi/stato Auditor.
- **Dashboard `01 / OBSERVATORY` (approfondimento contesto ed evidenze preventive):**
  - Header essenziale (navigazione Observatory/Auditor, indicatore read-only del provider selezionato nella Sidebar, riferimento sintetico sessione e validità osservazioni). Rimossi la fascia KPI superiore a 5 colonne, la barra findings duplicata, `02 / CUMULATIVE CONSUMPTION`, `03 / INPUT DISTRIBUTION`, `04 / BURN RATE COMPARE` e i cassetti diagnostici `02/03/04` (incluso `Quota Trend`).
  - **Pannello 01 — `01 / CONTEXT ANALYSIS`:** grafico `CONTEXT EVOLUTION` a piena larghezza con linea Context Budget, campitura rossa discreta strettamente sulle porzioni sopra budget (spezzata sui gap), crosshair ispettivo sui soli punti rappresentati (`#idx`, timestamp, input, cache-read, eccedenza budget, modello) e fascia analitica integrata (`Observed Input`, `Input Above Budget`, `Hypothetical Capped Input`, `Theoretical Input Reduction` con scope `PRIMARY DIRECT`, copertura e assunzione di inferenze invariate).
  - **Diagnostica 01 — `01 / PREVENTIVE RULES LEDGER`:** tabella tecnica compatta (`RULE | OBSERVED | THRESHOLD | STATE`) ordinata per severità/stato con espansione della singola riga; eventuale nota separata per superamento del budget personale (mai settima regola di `PreventiveMonitor`).
- **Riduzione codice e payload:** rimossi tipi, proiezioni ViewModel, widget SVG (`CumulativeChartWidget`, `renderInputAndBurnStage`, `createQuotaTrendSparkline`) e regole CSS privi di consumatori.

---

## 16. Sidebar a quattro sezioni (2026-11-29)

> **Riferimento post-release (`v0.1.1`):** la sezione `04 / ATTENTION REQUIRED` e alcuni dettagli grafici/motion del presente paragrafo sono stati parzialmente superati da [PF-005](../0.1.1/PF-005-sidebar-visual-motion-refinement.md) e [PF-006](../0.1.1/PF-006-agentic-activity-contextual-alerting.md) (`04 / AGENTIC ACTIVITY` e alerting contestuale). Il testo storico sottostante resta preservato integralmente.

La Sidebar risponde a una sola domanda: **quando intervenire?** Il perché e il dove restano alla Dashboard. Supera la parte Sidebar del §15 e il wireframe del §11.1.

| Sezione | Domanda | Contenuto |
|---|---|---|
| `01 / CONTEXT` | Quanto è grande il contesto e come evolve? | Contesto corrente (token), limite personale modificabile in un clic, barra con tacca sul limite (rosso oltre il limite), eccedenza o margine in token, traccia delle **ultime 100 inferenze** con linea del limite e area sopra il limite. Nessun indicatore circolare, nessuna capacità del modello. |
| `02 / PROCESSING RATE` | Quanto velocemente viene elaborato l'input? | Input/min sugli ultimi 5 min; scomposizione `≈ input per inferenza × inferenze per min` (stessa finestra e stesso scope: input medio = input/min ÷ inferenze/min); variazione rispetto ai 5 min precedenti; input in cache/min. |
| `03 / SUBSCRIPTION QUOTA` | Quanto utilizzo resta? | Percentuale **residua** per finestra (`5 hours`, `7 days`) con ora del reset. Dati scaduti o obsoleti: `Quota unavailable — last observation expired`, mai percentuali vecchie presentate come correnti. |
| `04 / ATTENTION REQUIRED` | C'è qualcosa su cui intervenire? | Le condizioni attive per nome, in linguaggio comune (titolo + conseguenza), più il superamento del limite personale. Senza condizioni la sezione è una riga (`None`); le regole non valutabili sono dichiarate a parte (`N checks have insufficient data`) e non vengono mai contate come normali. Soglie ed evidenze restano nella Dashboard. |

- **Spostato nella Dashboard:** eccedenza cumulativa, riduzione teorica dell'input (simulazione del budget), compaction e cambi modello, `LAST TURN`.
- **Terminologia:** `PREV` → *Latest observed session*, `BUDGET` → *Personal limit*, `BURN RATE` → *Processing rate*, `AGENTIC INTENSITY` → *High inference count*, `ACTIVE FINDINGS` → *Attention required*, `RESET EXPIRED` → *Quota unavailable*, `NOT EVAL` → *Insufficient data*. In maiuscolo restano solo i tag di sezione `0N / …`; il resto è in sentence case.
- **Layout dinamico:** colonna singola su griglia 4px. La traccia di `01` è l'unico elemento elastico: occupa l'altezza residua (minimo 96px, massimo 360px), il resto ha altezza naturale. Nessun `calc(100vh - N)`. A 300×700 lo stato senza condizioni entra senza scroll; con condizioni attive la sezione `04` cresce e la pagina scorre.
- **Colore:** il rosso (`--critical`) indica solo il superamento del limite e le condizioni critiche.
- **Codice:** rimossi `ContextArcWidget`, `hud-geometry.ts`, `tweenNumber` e la modalità `compact` di `ContextEvolutionChartWidget`; la Sidebar usa `RecentContextChart`. `buildSidebarViewModel` passa la coda grezza delle ultime 100 inferenze (`SIDEBAR_RECENT_INFERENCES`), senza decimazione e senza marcatori di compaction.

### 16.1 Limite personale e conformità a Cyber Nihilism (2026-11-29)

- **Limite personale:** rotella sopra la riga del limite e sulla barra, oppure ↑ ↓ con il valore a fuoco: si muove a passi di 32K (`CONTEXT_BUDGET_STEP`). Un valore fuori griglia viene prima allineato; il minimo è 32K; senza limite si parte dal contesto corrente. Il nuovo valore si vede subito e viene salvato dopo 400 ms senza input, con il messaggio validato `setContextBudget` (intero tra 1.000 e 10.000.000). Il clic apre ancora l'input di testo.
- **Tetto del limite personale:** non si può impostare un limite superiore alla finestra di contesto osservata del provider selezionato (`contextWindowTokens`, oggi solo Codex; Claude Code non la espone e resta senza tetto). La rotella si ferma esattamente sulla finestra, anche se è fuori dalla griglia di 32K, e scendendo torna sulla griglia; l'input di testo rifiuta i valori oltre la finestra e la indica nel testo del prompt; l'host applica comunque il tetto a ogni `setContextBudget`.
- **Verifica rispetto al design system** (`project/README.md` e `tokens.json` dell'artifact Cyber Nihilism):
  - Il rosso resta l'**unica deroga confermata** al §0: solo per il superamento del limite e per gli stati Critical, mai con alpha. L'area sopra il limite nei grafici è un tratteggio 1-bit, non una campitura semitrasparente.
  - Token allineati al design system: `ink-muted #a3a3a3`, `ink-disabled #5e5e5e`, `space-7`; rimossi i token chamfer.
  - Tipografia: etichette e metadati in mono 11px, maiuscolo, 0.14em; dati in mono 13px; Rajdhani mai sotto i 16px; cifre display di peso 500.
  - Movimento: tutte le transizioni sono a scatti (`--ease-step: steps(4, end)`); il Counter usa 16 passi lineari a `tempo-tick`; nessuna animazione di opacità.
  - Hover del ledger con contorno sottile in `ink` invece di una fascia grigia; tracce dei meter come linee sottili, mai riempimenti grigi; focus ring con offset di 3px.
- **Dashboard allineata:** tutte le spaziature usano i token `--space-*`; le strisce con bordo sinistro sono diventate cornici sottili (Frame) oppure sono state rimosse dove la colonna di stato già indica la gravità; la terminologia segue la tabella del §16 (*Personal limit*, *Total input above limit*, *Insufficient data*, *Latest observed session*, *Quota unavailable*).

### 16.2 Sidebar senza scroll (2026-11-29)

La shell della Sidebar è alta esattamente quanto la vista (`height: 100vh; overflow: hidden`). Lo spazio libero va al grafico `01`; quando lo spazio manca, `SidebarView.fit()` applica in ordine il primo livello che fa stare tutto il contenuto, misurando a ogni aggiornamento e a ogni resize:

| Livello | Cosa cambia | Contenuto perso |
|---|---|---|
| 0 | Layout pieno; il grafico occupa l'altezza residua (96–360px) | — |
| 1 | Gap a 4px, cifre a 32/24px | — |
| 2 | I dettagli delle condizioni passano nei tooltip | nessuno (nei tooltip) |
| 3 | La quota mostra solo le percentuali, senza meter a celle | solo la resa grafica |
| 4 | Il confronto sui 5 min diventa `+38%` accanto alla cifra | nessuno (nel tooltip) |
| 5 | Il grafico diventa una striscia senza intestazione (minimo 32px) | — |
| 6 | Il grafico sparisce; contesto e limite restano come cifre | il grafico |
| poi | Le condizioni in coda (prima le critiche) si riassumono in `+N more ↗`, che apre la Dashboard | sono riassunte |
| ultima risorsa | Scroll verticale | — |

A 300px di larghezza la Sidebar non scorre mai sopra circa 495px di altezza con condizioni attive, né sopra circa 460px senza condizioni.

### 16.3 Header a carosello e spaziatura prima della compressione (2026-11-29)

- **Header:** sopra `01` resta solo il carosello del provider. Wordmark, `Dashboard ↗`, workspace, modello, stato e "Latest observed session" sono stati rimossi: la Dashboard è raggiungibile da `Inspect session ↗`, ora sempre visibile in fondo a `04`. Restano i banner di errore e di sessione assente.
- **Carosello (Button + Tag + Progress segmentato):** cornice sottile con tre celle, `←` · nome in Rajdhani 600 maiuscolo con indice `01 / 02` · `→`, alta 48px. Le frecce si invertono al passaggio del mouse, il focus ring è interno di 4px e una traccia a 2 segmenti indica la posizione. Click, rotella e frecce lo fanno ciclare. Una riga `▲ CLAUDE CODE · N TO REVIEW` compare solo se l'altro provider ha condizioni attive.
- **Spaziatura prima della compressione:** l'aria sta nei separatori `+` tra le sezioni, da 16px a 40px per lato. Il grafico parte da 136px e cresce più in fretta dei separatori, ma senza superare `min(180px, 36cqw + 40px)`. Lo spazio che avanza oltre va solo ai separatori. I livelli di compattazione del §16.2 scattano solo quando il grafico è sceso a 80px; il livello 4 ora si limita a mostrare il confronto sui 5 min come delta.

### 16.4 Selettore del provider e sequenza d'apertura (2026-11-29)

Supera la parte "Header" del §16.3.

- **Header:** torna la riga `SENTRA · Dashboard ↗`, seguita dal quadrante del provider e dal nome; dettagli di sessione, workspace e modello restano solo nella Dashboard. `Inspect session ↗` in `04` compare solo quando ci sono condizioni.
- **Selettore del provider (`ProviderSelectorWidget`, Swiss Index)**, che sostituisce il quadrante:
  - Composizione: `SELECTED PROVIDER` · `01 / 02` in mono 11px; sotto, il nome del provider in Rajdhani 600 maiuscolo, allineato a sinistra, con un doppio chevron a destra; poi un indicatore lineare a due posizioni (traccia sottile, barra `ink` di 3px sulla metà selezionata); infine `SCROLL TO SWITCH` · `NEXT / CDX|CLD`.
  - Le condizioni dell'altro provider compaiono su `NEXT` (`▲1`, oppure `×1` in rosso se critiche).
  - Il nome ha una sola dimensione per tutti i provider, `clamp(28px, 11.5cqw, 48px)`, scelta perché `CLAUDE CODE` stia accanto al chevron; resta comunque protetto con l'ellissi. L'altezza del componente non cambia al cambio di provider.
  - Si cambia con un click sul nome o sul chevron, con la rotella solo sopra il componente o con le frecce. Il nome scorre in orizzontale nella direzione del cambio e l'indicatore si sposta, entrambi in 220 ms con `cubic-bezier(0.2, 0.8, 0.2, 1)`, come in Only One Chat. Con il movimento ridotto il cambio è istantaneo.
- **Sequenza d'apertura** (una volta per caricamento, saltata con il movimento ridotto):
  - Il nome del provider entra scorrendo da destra.
  - Fino a 6 blocchi (sezioni `01`–`04` e grafico) entrano con un reveal *construct*, a 120 ms l'uno dall'altro: la cornice sottile si disegna in 6 passi, il blocco atterra in 4 bande e le linee diventano tratteggiate e poi spariscono.
  - I nomi di sezione si decodificano, le cifre contano da 0 in 16 passi e la traccia del contesto si disegna in 12 passi.
  - Lo stato statico del CSS è già quello finale, quindi senza animazioni il contenuto è subito visibile.

---

## 17. Validazione Conclusiva e Chiusura (2026-11-29)

Revisione tecnica indipendente, riduzione del report Markdown dell'Auditor e validazione conclusiva completate su Windows (`Node.js v24`, `VS Code Extension Development Host`, unica dipendenza runtime invariata `smol-toml@1.9.1` BSD-3-Clause):

- **Interventi consolidati rispetto alla proposta iniziale (preservando la cronologia §1–§16):**
  - **Session Selection (`activity_first`):** monitoraggio automatico della sessione principale con attività osservata più recente per provider (`src/core/session-monitor.ts`, `src/observatory/observatory.ts`), mantenendo il workspace come metadato descrittivo e preservando `workspace_first` per l'Harness Auditor (`src/auditor/collect.ts`, documentato in ADR-004 §9).
  - **Context Budget (Personal Limit):** soglia personale per provider (`sentra.contextBudget.codex`, `sentra.contextBudget.claude`), persistita nelle impostazioni native di VS Code, regolabile via click/wheel/frecce (`stepContextBudget` su griglia 32K, con tetto sulla finestra osservata quando disponibile e senza tetto quando assente come in Claude Code), calcolo retrospettivo sull'intera serie deduplicata con cache bounded (`MAX_BUDGET_CACHE_PER_SERIES = 8`).
  - **Information Architecture definitiva & Provider Selector Swiss Index:** Sidebar a 4 sezioni (`01 / CONTEXT`, `02 / PROCESSING RATE`, `03 / SUBSCRIPTION QUOTA`, `04 / ATTENTION REQUIRED`) con `ProviderSelectorWidget` (Swiss Index), `RecentContextChart` elastico e compaction adattiva `SidebarView.fit()`; Dashboard snellita su `01 / CONTEXT ANALYSIS` (grafico full-width + simulazione budget) e `01 / PREVENTIVE RULES LEDGER`, più `02 / HARNESS AUDITOR`.
  - **Compact Audit Report (ADR-006):** formatter Markdown ristrutturato in 6 sezioni deterministiche (`18.943 B` / `183` righe contro `84.323 B` / `582` righe a parità di input, `-77,5%`), mantenendo invariati `HarnessAuditReport` e `formatAuditReportJson` (`543.703 B`).
  - **Correzioni di revisione (F1–F8):** isolamento per provider di `setContextBudget`/`pendingLimit`, distinzione `ALIGNED`/`MISMATCH`/`NO FILTER`/`UNVERIFIED` e overlap neutrali nell'Auditor UI, cache bounded `budgetMetricsCache`, `sidebarTailCache`, cleanup animazioni `ProviderSelectorWidget.slideTo` e `triggerPulseClass`, rimozione di helper/CSS/messaggi IPC inutilizzati.
- **Esito verifiche automatiche e Extension Development Host:**
  - `npm run build` (`tsc -p . && tsc -p tsconfig.webview.json`): **PASS** (`exit 0`).
  - `npm run typecheck`: **PASS** (`exit 0`).
  - `npm test`: **61/61 test PASS**.
  - **Extension Development Host reale (`Code.exe`, `EXIT_CODE=0`):** attivazione automatica senza apertura della Dashboard e con `0` editor untitled, `4` comandi registrati, `UsageObservatory` (`Codex 1.546 inf`, `Claude 211 inf`) e `PreventiveMonitor` frozen operativi, apertura/chiusura/riapertura Sidebar e Dashboard, scrittura/lettura/disattivazione `sentra.contextBudget.*`, esecuzione on-demand `runAudit()` e apertura documenti untitled Markdown compatto (`18.943 B`) e JSON (`543.703 B`).
  - **Packaging VSIX (`vsce package`):** `62` file (`570,53 KB`), inclusi `out/src/**`, `out/webview/**`, `media/**` (7 font WOFF2 `Rajdhani` + `JetBrains Mono` + licenze `OFL-*.txt`) e `node_modules/smol-toml/` (con `LICENSE`), esclusi sorgenti, test, mappe, `docs/` e archivi temporanei.
- **Limitazioni residue documentate:** le interazioni puntatore/tastiera dentro la DOM delle webview (wheel sul selettore Swiss Index, hover crosshair, click di espansione righe ledger, verifica visuale `document.fonts`) sono state verificate in browser headless sui bundle compilati reali anziché automatizzate dentro il processo renderer VS Code; una verifica manuale rapida in VS Code resta consigliata al primo utilizzo.
