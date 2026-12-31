# ADR 0002 — Durable operations and distribution

Accepted baseline. Keep operational state local and runnable without Pi UI. Related: [persistence](../architecture/persistence.md), [memory](../architecture/memory.md), [service](../architecture/service-lifecycle.md), [protocol](../architecture/protocol.md).

| ID | Decision and reason | Alternative and consequence |
|---|---|---|
| 18 | SQLite owns orchestration; files hold large content and projections. One daemon writer. | Files alone lack atomic state transitions; DB-only bloats backups. Reconcile dangling file references. |
| 19 | Five memory layers with bounded assembly, provenance, invalidation and consolidation. | Rolling summaries lose detail; retrieval alone can miss required constraints. Reserve space for mandatory material first. |
| 20 | Structured and FTS5 retrieval first; optional semantic index later. | Vector-only adds cost and weakens exact identifier lookup. Maintain rebuildable rankings and a lexical fallback. |
| 21 | Global, project, loop, task and ephemeral worker scopes with controlled promotion. | Full isolation repeats work; uncontrolled sharing contaminates branches. Cross-project promotion requires user approval. |
| 22 | Trusted host execution, no per-command approval system, mandatory sandbox or command allowlist. | Less friction than strict gates but arbitrary commands can affect the entire host. Orchestration rules are not OS protections. |
| 23 | Always-on service per OS user: macOS LaunchAgent or Linux user service. | On-demand launch cannot recover unattended at login. User must explicitly install a persistent service. |
| 24 | Missed ticks configurable as skip, coalesce (default), bounded replay. | Full replay may flood a provider; skip may hide necessary work. Record suppressed counts. |
| 25 | Fixed rate by default with coalescing overlap. Also skip, bounded queue, isolated parallel; fixed delay is separate. | FIFO alone grows forever under overload. Keep run slots distinct from worker slots. |
| 26 | Accepted trigger creates a complete run with tasks and bounded iterations. | One tick per iteration ties progress to the clock; an endless session loses run-level accounting. |
| 27 | Auto delivery groups by goal, changed scheduled run, or continuous milestone. Allow explicit boundaries. | One PR forever grows unwieldy; one per attempt spams. Deduplicate, cap and track open deliveries. |
| 28 | Monitor CI, trusted review, conflicts and closure until delivery ends. | Fire-and-forget leaves broken PRs. Polling costs provider quota; remediation consumes bounded revision budget. |
| 29 | Hosting port with GitHub via `gh` first; local `git` separately. | Direct provider calls everywhere impede replacement. CLI availability and auth are explicit prerequisites for publication. |
| 30 | Product and binary named `looper`; `/loop`, CLI, reusable dashboard and client SDK. | Extension-only forces a Pi session; independent clients need protocol compatibility and reconnect. |
| 31 | Separate Looper history, pinned at `pi-stuff/extensions/looper` as a Git submodule. | Vendoring loses release independence; sibling-only loses integrated workflow. Publish commits before updating the parent pin. |
| 32 | Node.js 24 LTS baseline, strict TypeScript ESM, pnpm workspaces, Vitest, `node:sqlite`. | Prefer Pi compatibility over a second runtime; pnpm needs installation and SQLite features need probing. |
| 33 | Eight coarse packages, shared version, root Pi discovery entry. | One package weakens ownership; a package per policy overcomplicates builds. Fence dependencies with tests. |
| 34 | Separate stable releases and development runtime, each with its own home and socket. | Live sources or mutable build output can break a running daemon. Pay for release copies and compatibility checks. |
| 35 | Explicit drain, consistent backup, migrate, health-check and resume upgrade. | Hard restart interrupts work; rolling handover complicates ownership. Accept downtime; never silently discard newer state. |
