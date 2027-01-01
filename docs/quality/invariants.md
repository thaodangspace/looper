# Skill invariants

These are local workflow guarantees, not the old service's host-level promises. IDs retain the themes of the historical checks. See [decisions](../decisions/skill.md) and the [controller contract](../../references/workflow.md).

| ID | Rule |
|---|---|
| I01 | Pin the user-approved plan and spec. The parent validates obligations and translates prose into explicit paths and checks. The controller rejects input drift and changed repair scope. |
| I02 | No phase receipt without a nonempty candidate, distinct reported verifier, passing evidence and exact commit. The parent must check that all required tests actually ran. |
| I03 | One run per worktree, one successful claim per ticket. The parent must establish that the previous writer stopped before recovery. |
| I04 | Consume each mutation ticket once. Stale callers reread state. |
| I05 | A sealed commit is not replayed. Reconcile Git history or block. |
| I06 | No provider billing authority. Limits and account access remain with the host. |
| I07 | Four writer claims per phase maximum. Timeouts and cancellation of actual agents are native harness responsibilities. |
| I08 | Bound inputs, index phases and provide only the current section and previous handoff on the normal path. |
| I09 | Never clean, stash, rewrite or roll back user files. Require a clean start; block unexpected changes. |
| I10 | Do not continue when the user stops the parent. Abandonment records a decision, not process termination. |
| I11 | Preserve plan identity, ordered phase receipts, branch and commit chain. Never infer success from session history. |
| I12 | Tests use isolated disposable repositories, no live accounts or remote writes. |
| I13 | Store only bounded, sanitized reports and metadata. The parent must withhold secrets and private reasoning. The evidence filter refuses private-key blocks, known key prefixes, JWTs, bearer values and thinking blocks, and refuses a `password`/`api_key`/`token` pair only when `=` binds a nontrivial value or the value after `:` looks secret-like by length and character mix; type names such as `token: string`, CSS variables such as `--color-warning`, and ordinary dictionary-word prose pass. Refusals name the matched rule and never echo the matched value; this is not general secret detection. |
| I14 | No script commits, pushes, deploys or promotes. A local commit requires an authorized parent. |
| I15 | No idle execution or inference. A new command is required to advance. |
| I16 | Drafts are editable before pinning only. The parent must distinguish spec approval, plan approval and execution/commit authority. Never infer approval from documents. |
| I17 | Interactive is the default. The parent must obtain consent for the exact verified candidate before staging unless continuous execution was explicitly authorized. Both policies retain every evidence gate. |
| I18 | A revision preserves pinned inputs and completed receipts. Require explicit reconciliation and approval of the remaining work; never silently transfer authority between runs. |
| I19 | Adaptive mode is explicit (`init --adaptive`) with one strict versioned manifest per phase; mixed, malformed or unsupported manifests fail closed, and mixed legacy/adaptive ledger events are rejected on replay. Task operations are claim/phase/operation-bound and idempotent under lost acknowledgements only for the active claim, checkpoints bind snapshot deltas to task paths, each adaptation needs a new finding observation, retry preserves holds/decisions while recording the prior writer and consuming task quota and never transitions blocked tasks, fresh claims and starts are blocked by unresolved blocking findings, parent decisions are recorded with actor `parent` and a `repair` cannot clear an open blocker, a failed review preserves its verifier/candidate tree/summary as `lastRejection`, ready-stage inspected drift recovers only through a carry-`none` retry under the previous claim, duplicate acknowledgements return the original operation's committed outcome, a failed adaptive review invalidates all successes, and adaptive approval requires exact objective/check coverage on the same candidate from a verifier distinct from every phase writer. |
