# PF-002 — Tracked Session Identity

- **Versione target:** `0.1.1`
- **Stato:** `Closed`
- **Fase corrente:** `Closed` (`Proposal → Implementation → Review, Validation & Closure`)
- **Indice:** [`docs/0.1.1/README.md`](README.md)

## Obiettivo

Ripristinare nella Sidebar l'identità compatta della sessione effettivamente monitorata, rendendo immediatamente osservabili il progetto/workspace, lo stato della sessione, il modello corrente e un identificativo breve e stabile della sessione — inclusi eventuali cambi di sessione tra progetti differenti o all'interno dello stesso progetto — senza nuove acquisizioni né modifiche alla politica di selezione (demandata a PF-003).

---

## 1. Analisi dello stato attuale (post PF-001)

Dopo PF-001, `SidebarView` (`src/webview/sidebar.ts`) è composta in sequenza da:

1. Header (`SENTRA` + `Dashboard ↗`).
2. `ProviderSelectorWidget` (Swiss Index dinamico per 0–3 provider).
3. `this.bannerSlot` (usato solo per `initializing`, `0 provider`, `error`, `unavailable`, `no_session`).
4. Le quattro sezioni telemetriche (`01 / CONTEXT` + grafico, `02 / PROCESSING RATE`, `03 / SUBSCRIPTION QUOTA`, `04 / ATTENTION REQUIRED`).

Attualmente la Sidebar non visualizza alcun dato di identità della sessione (il commento in `src/webview/sidebar.ts:110` delega tutti i dettagli alla Dashboard). Di conseguenza l'utente non ha visibilità immediata su quale progetto o sessione stiano alimentando le metriche mostrate, né si accorge se il monitoraggio passa a un altro workspace o a un'altra sessione dello stesso progetto.

### Dati già disponibili in `IdentityVM`

Tutti i dati necessari sono **già calcolati e trasmessi** nel `SidebarViewModel.identity` (`src/ui/protocol.ts:118-151`, proiettato in `src/ui/viewmodel.ts:186-230`) in modo sincrono con le metriche dello stesso snapshot:

| Campo `IdentityVM` | Origine | Uso proposto nella Sidebar |
|---|---|---|
| `workspace?: string` | `primarySession?.workspace ?? selection.workspace` | Nome breve del progetto (basename del percorso) + percorso completo nel tooltip. |
| `workspaceMatch` | `'matched' \| 'mismatched' \| 'no_workspace' \| 'unknown'` (confronto normalizzato con `obs.workspace`) | Evidenziazione esplicita `▲ OTHER WS` quando `'mismatched'`. |
| `status`, `statusCode`, `statusGlyph`, `statusLabel` | `STATUS_DISPLAY` (`■ ACT`, `○ RT-IDL`, `□ REC`, `○ IDLE`, `○ NO-SES`, `× ERR`, `— UNAVAIL`) | Badge compatto di stato sulla riga 1 + descrizione estesa nel tooltip. |
| `isHistoricalSession: boolean` | `status === 'idle' \|\| selectionReason === 'most_recent' \|\| 'mtime_fallback'` | Segnalazione esplicita di sessione storica/fallback (`HIST`) + dettaglio nel tooltip. |
| `currentModel?: string` | `primarySession?.primaryModel` | Modello corrente sulla riga 2 + valore completo nel tooltip. |
| `nativeSessionId?: string`, `sessionId?: string` | `selection.sessionId` / `canonicalSessionId` | Identificativo breve e stabile via `shortId(nativeSessionId ?? sessionId, 14)` + ID completo nel tooltip. |
| `ambiguous: boolean`, `candidateCount: number` | `selection.ambiguous` / `candidates.length` | Dettaglio opzionale nel tooltip in caso di più candidate. |

**Nota di sincronizzazione IPC:** `sidebarViewModelSignature()` (`src/ui/viewmodel.ts:987-1005`) include già `status`, `sessionId`, `currentModel`, `workspace`, `workspaceMatch` e `isHistoricalSession`, ma non include `nativeSessionId`. L'aggiunta di `vm.identity.nativeSessionId` nella signature (1 riga) garantisce che la deduplicazione IPC non salti mai aggiornamenti dell'ID nativo visualizzato.

---

## 2. Composizione proposta (Sidebar)

Viene introdotto un unico blocco tipografico compatto `section.sb-ident` (o `div.sb-ident`), montato una sola volta nel DOM **tra `ProviderSelectorWidget` e `01 / CONTEXT`** (prima del divisore di `01 / CONTEXT`), in pura grammatica Cyber Nihilism: **nessuna card, nessun bordo riquadrato, nessun pannello aggiuntivo e nessuna animazione decorativa**.

```text
[ Sentra ]                                   [ ■ ACT ]
  gpt-5.4                                    019d7e..a4b912
```

Esempio con sessione appartenente a un altro workspace e/o storica:

```text
[ ▲ OTHER WS · OtherRepo ]               [ ○ IDLE ]
  claude-opus-4-6                            f57fa4..781696
```

### Struttura a due righe

1. **Riga 1 — Progetto & Stato:**
   - **Sinistra (`sb-ident__ws`):** nome del progetto estratto da `workspace` (ultimo segmento gestendo `/` e `\`, rimuovendo trailing slash; per root di filesystem mantiene il path stesso; se assente mostra `Unknown workspace` in tono muted).
     - Quando `workspaceMatch === 'mismatched'`, precede il nome un marker ad alto contrasto `▲ OTHER WS` (stile `.mark--attn`, coerente con la Dashboard) che segnala immediatamente che la sessione monitorata non appartiene al workspace aperto in VS Code.
   - **Destra (`sb-ident__status`):** stato compatto `${statusGlyph} ${statusCode}` (`.mark`, variante `ink` per `active`, `crit` per `error`, `muted` altrimenti). Se `isHistoricalSession` è `true` con stato diverso da `idle` (es. `REC` selezionata via `most_recent` / `mtime_fallback`), affianca un tag sobrio `HIST` (`.mark--outline`).
2. **Riga 2 — Modello & Identificativo sessione:**
   - **Sinistra (`sb-ident__model`):** `currentModel ?? '—'` in font monospace compatto (`11px`, tono muted/ink, `text-overflow: ellipsis`).
   - **Destra (`sb-ident__sess`):** identificativo breve e stabile tramite `shortId(id.nativeSessionId ?? id.sessionId, 14)` (`abcdef..123456`, `tabular-nums`, `flex: none`), così da non venire mai troncato e rendere immediatamente distinguibili due sessioni diverse dello stesso progetto.

### Tooltip completi (attributi `title` nativi)

- **Area progetto/workspace:** percorso completo `workspace` (o `Workspace not reported`) + stato rispetto a VS Code (`Matches open VS Code workspace`, `Different from open VS Code workspace`, `No VS Code workspace open`, `Workspace match unknown`).
- **Area stato/sessione (e contenitore):** stato esteso (`statusLabel`, più `Historical / latest observed session` se `isHistoricalSession`), modello completo (`currentModel`), identificativo completo (`nativeSessionId` e, se diverso, `sessionId`), ed eventuale nota di ambiguità (`candidateCount` candidate) se `ambiguous`.

### Gestione degli stati limite

| Scenario | Comportamento di `.sb-ident` |
|---|---|
| **0 provider / `initializing`** | Nascosto (`hidden = true`). Resta attivo esclusivamente il flusso informativo introdotto in PF-001. |
| **Provider rilevato senza sessioni (`no_session`)** | Nascosto per evitare duplicazione con `bannerSlot` (`No session observed yet`) *(v. §5 OQ1)*. |
| **Errore (`error`) / `unavailable` senza sessione** | Nascosto quando mancano sia `nativeSessionId` sia `sessionId` (il dettaglio è già in `bannerSlot`). Se una sessione nota è comunque presente, viene mostrata con stato `× ERR`. |
| **Sessione storica (`isHistoricalSession`)** | Stato `○ IDLE` (o `HIST` accanto a `□ REC`) con nota esplicita nel tooltip. |
| **Dati mancanti parziali** | `workspace` assente → `Unknown workspace` (muted); `currentModel` assente → `—`; `nativeSessionId` assente → fallback su `sessionId`, altrimenti `—`. |
| **Cambio sessione (stesso progetto o progetto diverso)** | Aggiornamento in-place sincrono con le metriche: cambia il nome progetto / `▲ OTHER WS` e/o lo short session ID sulla riga 2. |

### Layout compatto e responsive (`SidebarView.fit()`)

- Altezza target contenuta (~34–38 px su due righe `16px` + `2–4px` di gap), senza sottrarre spazio critico al grafico `01 / CONTEXT`.
- Su larghezze strette: `min-width: 0` + `overflow: hidden; text-overflow: ellipsis; white-space: nowrap` su nome progetto e modello; stato e short session ID restano `flex: none` sempre visibili.
- Nei livelli di compressione `data-fit="1..6"` di `SidebarView.fit()`: `.sb-ident` mantiene sempre visibili progetto, stato, modello e session ID (eventualmente riducendo il solo `gap` interno), rispettando il vincolo che nessun dato essenziale venga nascosto.
- Nessuna modifica alla sequenza `intro()` né nuove animazioni decorative.

---

## 3. File interessati (stima minimale)

| File | Intervento |
|---|---|
| `src/webview/components.ts` | Aggiunta di un piccolo helper puro `workspaceLabel(workspace?: string): string` (estrazione basename cross-platform Windows/POSIX); riutilizzo di `shortId()` e `createMark()` esistenti. |
| `src/webview/sidebar.ts` | Montaggio una tantum di `.sb-ident` tra `this.dial.element` e `01 / CONTEXT`; metodo `updateIdentity(vm)` sincronizzato con `updateHeader()` e `telemetryNodes`. |
| `media/hud.css` | Regole CSS compatte per `.sb-ident` (2 righe flex, ellipsis, `tabular-nums`, varianti `mismatched` / `muted`, compatibilità `data-fit`). |
| `src/ui/viewmodel.ts` | Inclusione di `vm.identity.nativeSessionId` in `sidebarViewModelSignature()` (1 riga). |
| `test/ui.test.ts` | Test di regressione su `sidebarViewModelSignature` (cambio `nativeSessionId`, `workspace`, `workspaceMatch`, `isHistoricalSession`) e casi limite dell'helper di formattazione. |

Nessuna modifica a `src/observatory/`, `src/core/`, `src/monitoring/`, `src/providers/`, `src/auditor/`, `src/ui/protocol.ts` o `src/extension.ts`.

---

## 4. Strategia di validazione

1. **Test unitari (`npm test`):**
   - Verifica che `sidebarViewModelSignature()` cambi al variare di `nativeSessionId` (due sessioni dello stesso progetto), `workspace`, `workspaceMatch` (`matched` ↔ `mismatched`), `currentModel`, `status` e `isHistoricalSession`.
   - Verifica `workspaceLabel()` su percorsi Windows (`F:\Sentra`, `C:\Users\dev\app\`, `C:\`), POSIX (`/home/user/sentra`, `/`), e valori vuoti/`undefined`.
   - Regressione completa sui 71 test esistenti (inclusa l'intera suite PF-001).
2. **Validazione DOM e visuale (Chrome headless sul bundle webview + Extension Development Host):**
   - Rendering nei casi: sessione attiva (`matched`), sessione in altro workspace (`mismatched` con `▲ OTHER WS`), cambio tra due sessioni dello stesso progetto (variazione short ID), sessione storica (`IDLE` / `HIST`), dati mancanti, `no_session`, `error`, e `0 provider` / `initializing` (zero regressioni PF-001).
   - Verifica tooltip (`title`) con percorso completo e session ID completo.
   - Verifica responsive su larghezze strette (~220–260 px) e altezze ridotte (`data-fit="1..6"`).
3. **Build & Typecheck:** `npm run typecheck`, `npm run build`, `npm test`.

---

## 5. Decisioni recepite

- **OQ1 (chiusa):** `.sb-ident` viene nascosto quando non esiste una sessione (`no_session`, `unavailable`, o `error` privo di `nativeSessionId` e `sessionId`), evitando duplicazione con `bannerSlot`.
- **OQ2 (chiusa):** il marker compatto `HIST` viene mostrato ogni volta che `isHistoricalSession` è `true`, indipendentemente dallo stato di attività (`idle`, `recent`, ecc.).

---

## 6. Esito implementazione

- Montato `.sb-ident` una tantum in `src/webview/sidebar.ts` tra `ProviderSelectorWidget` e `01 / CONTEXT`, con aggiornamento DOM in-place (`updateIdentity()`), tooltip completi su workspace/stato/modello/session ID e zero animazioni decorative o card.
- Aggiunto `workspaceLabel()` in `src/webview/components.ts` (estrazione basename cross-platform Windows/POSIX) e stili compatti `.sb-ident` in `media/hud.css` con ellipsis sui campi lunghi e compatibilità `data-fit`.
- Inclusa `vm.identity.nativeSessionId` in `sidebarViewModelSignature()` (`src/ui/viewmodel.ts`) e aggiunto test di regressione dedicato in `test/ui.test.ts`.
- Verificati `npm run typecheck`, `npm run build`, `npm test` (72/72 pass) e validazione DOM/visuale headless Chrome (stati `matched`, `mismatched`, `historical`, cambio sessione sullo stesso progetto, campi mancanti, `no_session`, `0 provider` e larghezza stretta 240 px).

---

## 7. Review, Validation & Closure

- **Revisione diff rispetto a `a098d65`:** verificata la copertura completa di `sidebarViewModelSignature()`, gli aggiornamenti DOM in-place senza ricostruzioni, gli indicatori `▲ OTHER WS` / `HIST` / stato, e la coerenza con `data-fit` e PF-001. Applicata una rifinitura minore su `workspace?.trim()` in `src/webview/sidebar.ts` per coerenza con `workspaceLabel()` sui valori composti da soli spazi.
- **Smoke test su sessioni locali reali (`workspace: f:\Sentra`):** osservati tutti e tre i provider (`codex` `mismatched` + `HIST`/`IDLE`, `claude` `mismatched` + `RT-IDL`, `antigravity` `matched` + `REC`) con identità sincronizzata alle metriche.
- **Evidenza per PF-003:** su Claude Code con 10 candidate locali, la selezione `activity_recent` aggancia una sessione `runtime_idle` di un workspace diverso (`f:\Agentic-Development-Framework`) pur con `f:\Sentra` aperto; PF-002 rende ora il mismatch immediatamente visibile nella Sidebar.
- **Build, test e packaging:** `npm run typecheck`, `npm run build`, `npm test` (72/72 pass) e `npm run package` (`sentra-0.1.0.vsix`, 75 file, 891.17 KB) superati senza errori né warning.
