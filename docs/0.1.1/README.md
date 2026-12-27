# Sentra 0.1.1 — Maintenance & Post-Fixes (PF)

Indice degli interventi di manutenzione completati per la release `0.1.1`. Torna all'[indice delle versioni](../README.md).

## Proposte architetturali (`0.1.1`)

| ID | Titolo | Stato |
|---|---|---|
| [ADR-007](ADR-007-harness-context-optimization-llm-handshake.md) | Harness Context Optimization & LLM Handshake | Accepted (concluso; WS2/WS3 esclusi) |

Realizzato WS1: contesto iniziale dalle fonti native dei tre provider, Recent Utilization sulle ultime 50 sessioni e report Markdown compatto (ADR §15). WS2 e WS3 sono esclusi (ADR §16). La corrispondenza con la prima richiesta reale non è dimostrata.

## Lifecycle dei Post-Fix (PF)

Ogni intervento di manutenzione segue un ciclo di vita strutturato in tre fasi:

1. **Proposal** — Definizione del problema, perimetro, criteri di accettazione e creazione del documento `PF-XXX`.
2. **Implementation** — Sviluppo dell'intervento e dei relativi test nel perimetro approvato.
3. **Review, Validation & Closure** — Verifica, validazione end-to-end, aggiornamento dello stato del PF e chiusura dell'intervento.

## Indice dei PF (`0.1.1`)

| ID | Titolo | Stato |
|---|---|---|
| [PF-001](PF-001-dynamic-provider-discovery.md) | Dynamic Provider Discovery | Closed |
| [PF-002](PF-002-tracked-session-identity.md) | Tracked Session Identity | Closed |
| [PF-003](PF-003-claude-session-selection-stability.md) | Claude Session Selection Stability | Closed |
| [PF-004](PF-004-manual-context-capacity.md) | Manual Context Capacity | Closed |
| [PF-005](PF-005-sidebar-visual-motion-refinement.md) | Sidebar Visual & Motion Refinement | Closed |
| [PF-006](PF-006-agentic-activity-contextual-alerting.md) | Agentic Activity & Contextual Alerting | Closed |
