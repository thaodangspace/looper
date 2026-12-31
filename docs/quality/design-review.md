# Design baseline review

Scope: decisions 1–55, nine specifications and the M0–M2 phase dependency chain. Decision 56 approved documentation, not implementation, installation or release. This review checks consistency, not runtime correctness.

## Cross-checks and resolutions

| Tension | Resolution | Evidence required later |
|---|---|---|
| Long-running agents versus finite context | No model owns the scheduler. Bound handoff in M1; scope-aware selection and reuse in M3. Mandatory content that cannot fit blocks. | A1.2, A3.3–4, I08 |
| Trusted host versus immutable contract | The daemon rejects unauthorized transitions. No claim of sandbox protection against trusted arbitrary code. | I01, I14, F12 |
| Worktree isolation versus uncommitted local inputs | Confirm exact committed base and exclusion manifest; never copy the user's dirty changes implicitly. Dirty-checkout fixtures are not built from an uncommitted candidate. | A1.1–2, F06, F09 |
| Adaptive plan versus user-defined order | The M2 compiler previews before enabling execution. Only enable `--plan` dispatch after transactional ordered admission exists. Unknown syntax blocks. Freeze required edges. | A2.1, A6.2 |
| Crash recovery versus external side effects | Commit durable intents first, reconcile against observed identity and preserve ambiguous work. No universal exactly-once guarantee. | F02, F10, F18 |
| Default PR publication versus offline bootstrap | M1–M3 explicitly local-only. M4 defaults only new snapshots to PR mode, with preflight, visible target and no silent fallback. | A4.1–3 |
| Always-on service versus bootstrapping | M0 provides a separate foreground binary, M2 a manual isolated candidate, M7 supervised install and replacement. No self-upgrade. | A0.2, A2.5, A7.1–2 |
| Self-hosting after M2 versus M3–M7 requirements | M2 uses repeated goal fixtures, bounded fresh memory, local Git and basic controls; simulation does not replace live readiness. Later milestones requalify new features. | [Readiness](self-hosting-readiness.md) |
| Verification versus evidence commit | Pre-commit results name a base and diff, not a future SHA. Re-run against a committed clean candidate and store evidence separately. | [Candidate procedure](testing-strategy.md) |
| Execution complete versus PR pending | Keep separate aggregates. Revision work gets new evidence. A paused/stopped loop cannot silently keep writing remotely. | A4.4–5, I10 |
| Full history versus retention | Protect necessary references, mark expired payloads, retain compact historical summaries. Refuse unsafe deletion. | F21, A7.4–5 |
| Self-hosting versus arbitrary Markdown support | Plan-runner consumes the M0–M2 pairs. Looper's own importer initially accepts an ordered subset only. Normalize future plans explicitly before self-hosted use. | A2.1 and plan preview |

## Validate rather than assume

- The minimum Node target, SQLite features, OS ownership and process-tree behavior require actual builds on supported platforms. The local authoring machine is not proof of portability.
- Pin Pi SDK, verify selected extension headless support, actual token accounting, bounded tool outputs and cancellation against its declarations and examples. Some providers lack pricing or interruption guarantees.
- Select time zone, schema and lock implementations during their owning phases. Record measured boundaries and proposed numeric defaults before enabling them. Upgrade and restore require failure rehearsal outside a real user's home.
- Resolve GitHub protection and conditional merge capabilities per repository. Treat unprovable base freshness as manual merge. Do not test against a production project by default.
- M3–M8 are intentionally outlines. Do not run them as implementation plans until actual paths, commands, API versions, affected decisions and stop conditions have been reviewed.

## Repository handoff

The parent checkout can register a submodule only after the independent repository has a commit to pin. Review these documents, create and publish the initial Looper commit with user authorization, then register its reachable SHA at `extensions/looper` in `pi-stuff`. Verify a clean recursive clone and, when the package exists, the symlink-based Pi entry. Never stage a directory of copied sources as a substitute for a Git link.
