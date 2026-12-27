# Sentra

**Local, passive telemetry, preventive monitoring, and read-only harness auditing for Codex, Claude Code, and Antigravity.**

Sentra is a VS Code extension that observes your active AI coding sessions directly from local provider artifacts—without proxies, wrappers, cloud sync, or modifying any provider files.

---

## Telemetry HUD (Sidebar)

Sentra automatically detects locally available providers (**Codex**, **Claude Code**, and **Antigravity**) and lets you switch between them directly from the Activity Bar to inspect tracked session identity (workspace, status, model, and short session ID), live context usage, personal context limits, 5-minute processing rate, subscription quota, and active preventive alerts.

<table>
  <tr>
    <td align="center"><img src="docs/images/01-sidebar-codex.png" alt="Sentra Sidebar HUD — Codex" width="320" /></td>
    <td align="center"><img src="docs/images/02-sidebar-antigravity.png" alt="Sentra Sidebar HUD — Antigravity with active alerts" width="320" /></td>
  </tr>
  <tr>
    <td align="center"><sub><strong>Codex (01/03)</strong> — Context sparkline, personal limit, burn rate, and 5h/7d quota</sub></td>
    <td align="center"><sub><strong>Antigravity (03/03)</strong> — Active preventive alerts, multi-model quota, and over-limit indicator</sub></td>
  </tr>
</table>

---

## Observatory & Context Analysis

Open the full Dashboard (`Sentra: Open Dashboard`) to analyze per-inference context growth across the session, including **compaction events (`C`)**, **model switches (`M`)**, **cache read traces**, and the theoretical input impact of your **Personal Limit**.

![Sentra Dashboard — Context Analysis](docs/images/03-dashboard-observatory.png)

### Preventive Rules Ledger

Six deterministic rules with hysteresis continuously evaluate each provider snapshot without LLM calls or guesswork:

- **Context window nearly full** (`context_pressure` — requires manual `sentra.contextCapacity.<provider>`; `not_evaluable` when unconfigured)
- **Context growing quickly** (`context_growth`)
- **Large context processed repeatedly** (`repeated_context_processing`)
- **High inference count** (`agentic_intensity`)
- **Processing rate accelerating** (`consumption_acceleration`)
- **Quota running low** (`quota_pressure`)

![Sentra Dashboard — Preventive Rules Ledger](docs/images/04-dashboard-preventive-ledger.png)

---

## Harness Auditor

Run an on-demand audit (`Sentra: Open Harness Auditor` or `Sentra: Run Harness Audit`) across **Codex**, **Claude Code**, and **Antigravity** simultaneously or individually:

- **7 Component Categories:** `agent`, `hook`, `instruction_file`, `mcp_server`, `plugin`, `provider_routing`, `skill`
- **Initial Context Estimate:** what each harness loads before your first prompt, split into the same categories for every provider. Obtained from the provider CLIs without sending a prompt to a model; partial estimates, not a measurement of a real request
- **Per-component Cost and Recent Use:** estimated tokens, usage in the latest 50 local sessions, and origin for each skill, agent and instruction file
- **3 Separated Footprint Axes (JSON export):** Static filesystem bytes, declared configuration counts/bytes, and observed runtime signals
- **Overlap Detection:** Identifier collisions and verified structural equivalences across scopes
- **Exportable Reports:** Open full JSON or compact Markdown directly in VS Code. Select one provider before exporting to hand a small report to a coding agent

Sentra does not modify your harness configuration. The provider CLIs it runs may update their own logs and caches.

![Sentra Dashboard — Harness Auditor](docs/images/05-dashboard-auditor.png)

---

## Supported Providers

| Provider | Telemetry Source | Subscription Quota | Harness Audit |
|---|---|---|---|
| **Codex** (`CDX`) | Local JSONL session rollouts & subagents | Observed `5h` / `7d` rate-limit windows | `~/.codex` + workspace configs |
| **Claude Code** (`CLD`) | Local JSONL session transcripts | Cached & observed rate-limit signals | `~/.claude` + workspace configs |
| **Antigravity** (`AGY`) | Hybrid `transcript.jsonl` + read-only `node:sqlite` | Local `agy -p "/quota"` CLI polling | `~/.gemini/antigravity`, `~/.agents` + workspace |

---

## Commands

| Command | Description |
|---|---|
| `Sentra: Open Dashboard` | Open the Observatory & Harness Auditor Dashboard |
| `Sentra: Open Harness Auditor` | Open the Dashboard directly on the Harness Auditor tab |
| `Sentra: Run Harness Audit` | Run an on-demand read-only audit and open the Markdown report |
| `Sentra: Verify Installation` | Verify extension activation and environment readiness |

## Settings

| Setting | Type | Default | Description |
|---|---|---|---|
| `sentra.contextCapacity.codex` | `integer \| null` | `null` | Manual context window capacity in tokens for Codex (`1000`–`10000000`; `null` leaves `context_pressure` as `not_evaluable`) |
| `sentra.contextCapacity.claude` | `integer \| null` | `null` | Manual context window capacity in tokens for Claude Code (`1000`–`10000000`; `null` leaves `context_pressure` as `not_evaluable`) |
| `sentra.contextCapacity.antigravity` | `integer \| null` | `null` | Manual context window capacity in tokens for Antigravity (`1000`–`10000000`; `null` leaves `context_pressure` as `not_evaluable`) |
| `sentra.contextBudget.codex` | `number \| null` | `null` | Personal per-inference context token ceiling for Codex (min `1000`, `null` disables) |
| `sentra.contextBudget.claude` | `number \| null` | `null` | Personal per-inference context token ceiling for Claude Code (min `1000`, `null` disables) |
| `sentra.contextBudget.antigravity` | `number \| null` | `null` | Personal per-inference context token ceiling for Antigravity (min `1000`, `null` disables) |
| `sentra.subscriptionQuota.enabled` | `boolean` | `true` | Enable Subscription Quota monitoring and display globally (disabling also stops Antigravity CLI `/quota` polling) |

**Context Capacity vs. Context Budget:** `sentra.contextCapacity.*` defines the model's context window ceiling used to compute context occupancy, evaluate `context_pressure` (no automatic detection or fallback is performed), scale the Sidebar context meter, and bound increases to `sentra.contextBudget.*` when configured. Both update live without restarting the extension.

---

## Privacy & Architecture

- **100% Local & Read-Only:** Reads local provider files passively; never mutates transcripts, configs, or databases.
- **Zero Extension Network Calls:** Webviews run under a strict `connect-src 'none'` CSP with bundled local fonts and zero external assets.
- **In-Memory Session State:** Telemetry is scoped to the current/most recent session per provider with no background database or cloud telemetry.
- **Minimal Dependencies:** Single runtime dependency (`smol-toml`).

Documentation is organized by release version in [`docs/README.md`](docs/README.md) (initial release ADRs in [`docs/0.1.0/README.md`](docs/0.1.0/README.md), maintenance post-fixes in [`docs/0.1.1/README.md`](docs/0.1.1/README.md), release history in [`CHANGELOG.md`](CHANGELOG.md)).

---

## Development

Requires **Node.js 22+** and **VS Code 1.101+**.

```bash
npm install
npm run typecheck
npm run build
npm test
npm run package
```
