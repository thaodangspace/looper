# ADR 0003 — User control, workflows and delivery of Looper

Accepted baseline. Humans own intent and promotion; automation owns bounded execution. Related: [interaction](../architecture/interaction.md), [configuration](../architecture/configuration.md), [roadmap](../roadmap.md), [readiness](../quality/self-hosting-readiness.md).

| ID | Decision and reason | Alternative and consequence |
|---|---|---|
| 36 | Preview and confirm by default; instant `--yes`, interactive `--grill`, explicit contract or plan. | Instant-only amplifies misunderstandings. Refinement costs tokens; unattended clients cannot wait for prompts. |
| 37 | Persist steer, follow-up, note, amend, replan, skip, retry and lifecycle commands. | Pause/edit alone loses conversational flow; undifferentiated chat blurs authority. Amendments trigger impact analysis. |
| 38 | On-demand supervisor, direct worker attachment, watch and Pi tool access. | One worker lacks loop context; a permanent agent consumes resources. Persist supervisor history separately. |
| 39 | Local only: Pi, statusbar, desktop and persistent inbox. | No webhook or remote channel means users away from the machine may see issues later. |
| 40 | Hierarchical traces and full observable, redacted transcripts with usage and quality metrics. | Basic logs cannot explain a decision. Full history needs sensitive-data handling and retention. |
| 41 | Tiered retention, pinning, compression, disk thresholds, dry-run and safe GC. | Forever fills disk; age-only misses spikes. Pause rather than destroy recovery or unpublished evidence. |
| 42 | Weighted fair dispatch with aging, provider controls and host load backpressure. | FIFO can starve other loops. Resource sampling is advisory; do not preempt active work for priority. |
| 43 | Passive power management; reconcile on wake. | Keeping awake drains power; battery-based automation adds policy the user did not request. No guarantees during sleep. |
| 44 | Schema-validated layered YAML, named profiles, provenance and immutable snapshots. | Global-only is inflexible; unmanaged layering obscures origins. Hard limits cannot be raised by project inputs. |
| 45 | Loop as Code: typed reusable global/project definitions, preview, export. | Imperative prompts are hard to reproduce. No arbitrary expression engine or execution on discovery. |
| 46 | Compile goals, imported phases and composable workflows into one DAG. | Multiple runtimes diverge; sequential-only prevents independent work. Validate graph complexity and cycles. |
| 47 | User DAG and required phases are fixed; allow adaptive subtasks where permitted. | Rigid details impede recovery, fully adaptive graphs can silently omit review. Structural changes require amendment. |
| 48 | Versioned typed artifacts and structured handoff across worktrees. | Summaries alone lose evidence; loose files lack provenance. Maintain registry integrity and bounded reads. |
| 49 | Incremental impact analysis with checks first and optional model assistance for uncertainty. | Full reruns waste time; matching only by path misses semantic dependencies. Preserve history and reverify uncertainty. |
| 50 | Ship M0–M8 incrementally; after M2 use gated self-hosting to help develop later milestones. | Big bang postpones feedback. Self-development must never self-promote. |
| 51 | Deterministic simulation plus local integration, fault injection, real E2E, soak and dogfooding. | Mocks alone miss SDK failures; model-only gates are expensive and flaky. Maintain both. |
| 52 | Explicit reliability gates and human-controlled trust levels. | Feature completion or elapsed time alone is not evidence. Failed or missing checks defer promotion. |
| 53 | Master architecture, ADRs, per-milestone spec/plan pairs and quality references. | One huge document burdens fresh agents. Cross-links and review prevent drift between files. |
| 54 | Full requirements for M0–M8; executable M0–M2, later outlines refined against actual releases. | Upfront file-level guesses age poorly; just-in-time-only misses dependencies. Revisit after each milestone. |
| 55 | English repository and technical output; multilingual input, supervisor dialogue and user reports. | English-only interaction excludes users; maintaining parallel specs risks translation drift. |
