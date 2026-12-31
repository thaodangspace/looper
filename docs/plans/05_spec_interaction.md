# M5 specification — Interaction and supervision

**Outcome:** The user can control multiple loops from Pi or a terminal, ask questions without creating a permanent supervisor and return after a disconnect without losing interventions. Requires M4 execution/delivery separation.

## Contracts

1. Expose the [interaction matrix](../architecture/interaction.md) via typed client and CLI, Pi `/loop` and reusable dashboard. Root extension discovery must work through a `pi-stuff` symlink without duplicate registration. Pi reload detaches clients, not workers. Statusbar integration is optional. No client accesses SQLite or starts a background service implicitly.
2. Complete layered schema validation, profile selection, JSON Schema generation, field provenance, inspectable resolved config and `--grill`. Analyze discoverable facts first, ask one unresolved decision per turn and suggest a recommendation. Preview remains default; noninteractive clients must never wait indefinitely for a reply. Confirm the exact resolved digest, including proposed acceptance and Git effects.
3. Persist steering, follow-up, notes, contract amendments, replans and lifecycle commands with source, target, expected version and receipt. Show queued versus applied. Stale targets must fail explicitly. Contract edit creates a new immutable revision; re-evaluate affected evidence conservatively before accepting further completion. M6 refines selection using artifact edges.
4. Provide watch, direct worker, one-shot ask and on-demand supervisor modes. Supervisor consumes normal capacity and scoped state, cites supporting IDs, reports in user language, has independent replaceable conversation history and cannot bypass daemon authority. The existing Pi session may supervise through Looper tools. Passive watch has no billed agent.
5. Dashboard shows identity, loop/run/worker progress, context, cost provenance, queue, PR and local alerts. Support keys and text fallbacks, resizing, unavailable daemon, reconnect, cursor gaps, bounded logs and commands with explicit targets. Local persistent notification inbox, desktop and Pi notifications only. Deduplicate events and retain unread messages when OS delivery fails.

## Acceptance and evidence

| ID | Required result |
|---|---|
| A5.1 | CLI and Pi submit equivalent validated requests to one daemon. Preview editing invalidates confirmation. A noninteractive ambiguous request fails without hanging. |
| A5.2 | Disconnect or reload during a live task; no worker is killed. Replay from a cursor and force `GAP`; list and unread counts converge without duplicates. |
| A5.3 | Exercise F19, a stale amendment, duplicate steering, an unauthorized skip and a valid scope amendment. Old evidence cannot complete the revised contract. |
| A5.4 | Watch without model calls, separately target two workers using simulated assignments, ask in Vietnamese and inspect scoped evidence. No silent cross-target delivery. |
| A5.5 | Snapshot narrow and wide dashboard layouts and test unavailable desktop/statusbar. No remote notification traffic. Confirm actual Pi discovery in an isolated fixture before claiming integration. |

Use mocked UI and provider tests plus an isolated interactive smoke record. [Outline](05_impl_interaction.md).
