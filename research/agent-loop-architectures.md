# Agent loop architectures: where Looper differs and what to test

**Historical research.** All Looper paths and recommendations below refer to the former service at `001c218`. The [skill decision](../docs/decisions/skill.md) supersedes that architecture; no old milestone is active.

**Baseline:** Looper `001c218` (M1 code and evidence), compared with the M2, M3 and M6 specifications.

**The first question to test is whether a worker can see why its last edit failed.** Looper gives the daemon responsibility for proving that a change is correct. That does not require withholding test feedback from the worker until its session ends. Improving that feedback path may prevent more wasted attempts than adding another planner, reviewer or memory layer.

This note compares published engineering experience from Anthropic, OpenAI, Stripe and Cursor. Their workloads range from a single application build to hundreds of agents working on a new codebase. None is a controlled comparison against Looper. [M1 live acceptance A1.5](https://github.com/thaodangspace/looper/blob/001c218/docs/quality/m1-evidence.md) remains unproven at this baseline.

## Where the designs differ

| Question | Looper baseline | Counterexample | Implication |
|---|---|---|---|
| When does the author see a failure? | M1 verifies after worker settlement. | OpenAI makes runtime behavior observable during editing; Stripe loops on local lint. | Test earlier feedback without changing who accepts the result. |
| When should a session end? | M1–M2 use fresh attempts. M3 adds reuse and hybrid policies. | Codex preserves a conversation prefix and compacts; Anthropic changed reset policy across models. | Measure rotation costs. This is a sequencing difference, not a permanent conflict. |
| How often should a model review? | M2 requires independent review per imported phase and again for the integrated goal. | Anthropic moved from sprint evaluations to one final evaluation in a later experiment. | Measure the additional defects each review catches. |
| How long should repair continue? | Looper escalates repeated non-progress through five levels. | Stripe allows at most two full CI rounds, with local repair first. | Distinguish cheap local retries from expensive escalation. |
| Who owns planning? | The daemon validates changes to a plan with fixed user obligations. | Cursor delegates planning recursively and wakes planners on handoff. | Consider delegation for generated tasks, not authority to rewrite user intent. |
| Must every intermediate revision pass? | Looper verifies before accepting commits and integrates serially. | Cursor tolerated temporarily broken intermediate states at scale. | Keep unfinished work distinct from accepted revisions. |
| Where is tool access constrained? | M1 uses a trusted host and refuses SDK Bash. | Stripe gives agents broad access inside isolated devboxes. | Compare containment boundaries, not just tool lists. |

## 1. Close the feedback loop before adding more retries

[OpenAI's harness engineering report](https://openai.com/index/harness-engineering/) describes an application bootable per worktree, with browser inspection, logs, metrics and actionable lint feedback. [Stripe's Minions blueprint](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2) puts a deterministic lint step inside the development loop so the agent can repair failures before pushing. Neither pattern requires the model to decide that the final change is valid.

### What the M1 code shows

At `001c218`, the [runner](https://github.com/thaodangspace/looper/blob/001c218/packages/daemon/src/runner.ts) records a checkpoint (line 2572) before it verifies the candidate (2803). For some failures it continues if attempts remain (2863). The next dispatch reads the checkpoint handoff (1967) and builds the worker assignment (2163) from it.

That path does not visibly add the subsequent check failure or reviewer finding to the next assignment. A worker can therefore inherit a summary saying the change is ready without learning which assertion failed afterward. This is a **static inspection finding**, not a reproduced provider failure. The [M2 specification](https://github.com/thaodangspace/looper/blob/001c218/docs/plans/02_spec_autonomous-engine.md) calls for remediation and failure tracking; the question is what the next worker actually receives.

**First experiment:** make a scripted check fail with a unique diagnostic absent from the repository and the first worker's handoff. Inspect the next assignment, not just the event log. Repeat with a reviewer rejection. Check that the worker receives the applicable criterion, failure class, candidate identity and bounded diagnostic, but not a secret canary, unrelated task evidence or a stale finding presented as current.

### Separate feedback from acceptance

```text
Daemon: confirm contract → reserve budget → dispatch
                                            │
Worker:                  observe → edit → request approved check
                            ↑                    │
                            └── bounded result ──┘
                                            │ handoff
Daemon: verify exact candidate → required review → accept or remediate
```

Two proposals can be evaluated independently:

1. **Between attempts:** attach a typed, redacted failure record to the next assignment. Treat check output and reviewer prose as untrusted observations, never executable instructions.
2. **Within an attempt:** let the worker request a pre-authorized check by ID. The daemon selects the command, captures an isolated snapshot, enforces time and resource limits, and returns a bounded result tied to that snapshot. A later edit makes the result historical. A diagnostic pass cannot replace final verification.

Start with the first proposal. It tests the main hypothesis without introducing a second execution path. The second needs explicit handling of edits during snapshot capture, cancellation, uncertain process ownership and check costs. The [worker runtime](https://github.com/thaodangspace/looper/blob/001c218/docs/architecture/worker-runtime.md) explains why simply enabling SDK Bash would not solve those problems.

## 2. Treat session length and review frequency as separate choices

[Anthropic's earlier harness](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) relied on fresh sessions, progress files, Git history and incremental feature work. Its [later experiments](https://www.anthropic.com/research/harness-design-long-running-apps) distinguish two changes:

- With Sonnet 4.5, compaction alone did not reliably prevent premature wrap-up as context filled. With Opus 4.5, the author could drop explicit resets and continue with automatic compaction.
- With Opus 4.6, the author removed sprints and moved evaluation to the end. Evaluation still helped near the generator's capability limit, but added little for some easier work.

[Codex's agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/) also appends new information where possible to preserve exact prefix cache hits, then compacts when necessary. Cache reuse is a performance optimization, not a recovery mechanism.

Looper already distinguishes session continuity from durable state in [D3 and D9](https://github.com/thaodangspace/looper/blob/001c218/docs/decisions/0001-runtime.md). The [M3 specification](https://github.com/thaodangspace/looper/blob/001c218/docs/plans/03_spec_long-running.md) introduces `reuse` and `hybrid`. Compare those strategies on the **same assignment** before treating the proposed 60% context or five-iteration rotation triggers as optimal. Always rotate on incompatible scope, role or contract. Recovery must work without a surviving session.

Review frequency is a different decision. Under [M2 AUT3](https://github.com/thaodangspace/looper/blob/001c218/docs/plans/02_spec_autonomous-engine.md), three changed imported phases with one writer each require at least **seven model attempts**: three writers, three phase reviewers and one integrated reviewer, before planning or repairs. This is a count, not a cost estimate. Ordinary task review under [D7](https://github.com/thaodangspace/looper/blob/001c218/docs/decisions/0001-runtime.md) is configurable; imported phase obligations are stricter.

Measure which defects the phase reviewers catch that checks miss, and which would be costly to discover only after integration. A final-only comparison belongs in a separately authorized evaluation fixture, never as a silent downgrade of an imported plan. Anthropic's application-building experiments do not establish that mandated independent review is redundant.

## 3. Classify failures before escalating

[Stripe Part 1](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents) and [Part 2](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2) describe local fixes, an initial CI run, at most one further push and CI run, then human inspection. The limit is on **full CI rounds**, not all model calls or local checks.

Looper's [escalation ladder](https://github.com/thaodangspace/looper/blob/001c218/docs/architecture/execution-engine.md) addresses repeated comparable non-progress: rotate, diagnose, vary authorized strategy, replan, then block. The two policies can coexist if the engine distinguishes the cause and cost of failure.

| Observation | First response worth testing |
|---|---|
| Specific type error or failed assertion | Return a small diagnostic and allow a bounded repair. |
| Required executable missing from the environment | Report the unmet prerequisite rather than rotating models. |
| Same rejected criterion despite materially different edits | Request an independent diagnosis before spending on another rewrite. |
| Contradictory user requirements | Ask for an amendment; do not weaken acceptance. |
| Provider throttling | Use scoped backoff, not the logical failure counter. |
| Uncertain external effect or process ownership | Reconcile or block. Never treat uncertainty as an ordinary retry. |

The last three rules already follow from Looper's design. Count all roles against applicable [budgets](https://github.com/thaodangspace/looper/blob/001c218/docs/architecture/scheduling.md); changing strategy must not reset a task's history.

## 4. Delegate planning without delegating authority

Cursor's [Scaling long-running autonomous coding](https://cursor.com/blog/scaling-agents) reports that shared-file coordination and locks reduced 20 agents to the throughput of roughly two or three. Optimistic concurrency reduced contention but did not solve poor task ownership. [Self-driving codebases](https://cursor.com/blog/self-driving-codebases) describes another failure: a single model responsible for planning, implementation, review, merging and completion became unreliable. Recursive planners with narrowly assigned workers and handoff-driven updates worked better for that workload.

Neither failed design is equivalent to Looper's deterministic daemon. A single transactional writer does not mean one model must make every decision. Keep [D5, D6](https://github.com/thaodangspace/looper/blob/001c218/docs/decisions/0001-runtime.md) and [D38, D47](https://github.com/thaodangspace/looper/blob/001c218/docs/decisions/0003-product.md): wake planners on evidence, preserve user-defined edges and let generated work change within scope. Consider subplanners only if measurements show a single planner misses dependencies or delays independent work.

Cursor also removed a central integrator and tolerated temporarily broken revisions to improve throughput. Its agents could rely on other active owners to fix errors. A local Looper run may instead exhaust its budget or stop immediately after a commit. That difference matters. Use checkpoints for unfinished work, retain [verified commits](https://github.com/thaodangspace/looper/blob/001c218/docs/architecture/git-lifecycle.md), and measure integration queue time and rework when [M6 parallelism](https://github.com/thaodangspace/looper/blob/001c218/docs/plans/06_spec_workflows.md) becomes relevant. Removing an LLM integrator is not evidence against a serialized Git transaction.

## 5. Match tool access and delivery to the environment

Stripe's quarantined devboxes make broad tool access practical. Looper's [D22](https://github.com/thaodangspace/looper/blob/001c218/docs/decisions/0002-operations.md) assumes trusted host execution. A Git worktree separates files, not host permissions. M1 refuses SDK Bash because its detached descendants escape verified process-group ownership. A future isolated execution backend could change the trade-off, but only after demonstrating cancellation, artifact transfer, resource accounting and recovery under failure.

OpenAI also reports minimal blocking merge gates and agents merging their own changes in its particular repository. That is a delivery policy, not a prerequisite for fast feedback. Looper can adopt earlier diagnostics without changing its [publication and human authorization rules](https://github.com/thaodangspace/looper/blob/001c218/docs/architecture/git-lifecycle.md).

## Evaluation order

| Priority | Comparison | Primary evidence |
|---|---|---|
| 1 | Existing retry vs typed failure feedback | Does the next assignment contain the right finding? How often does the same failure recur? |
| 2 | Post-attempt checks vs bounded in-attempt diagnostics | Time and attempts to first verified fix; check cost; cancellation and stale-result failures. |
| 3 | Fresh vs compatible reuse vs hybrid | Verified completion, repeated file reads, billed input/cache usage, latency and recovery after interruption. |
| 4 | Per-phase vs final-only review in research fixtures | Unique confirmed defects, false rejections, repair cost and defects escaping the final gate. |
| 5 | Sequential vs isolated parallel execution | Verified changes per hour, integration wait, conflicts and rework, not raw commit count. |

Use matched repository snapshots, tasks, model versions, budgets and independent acceptance oracles. Include a small fix, a multi-file regression and a change with a cross-phase dependency. Repeat runs and report failures, blocked outcomes and total spend alongside cost per verified success. Change one policy at a time.

Start offline with scripted observations and negative controls for stale evidence, secret leakage, pause, restart and exhausted budgets. Simulation can prove routing and accounting behavior, not model quality or savings. Real-provider trials require separate explicit authorization and caps. No experiment in this note changes the [invariants](https://github.com/thaodangspace/looper/blob/001c218/docs/quality/invariants.md), grants [self-hosting readiness](https://github.com/thaodangspace/looper/blob/001c218/docs/quality/self-hosting-readiness.md) or supersedes an accepted decision.
