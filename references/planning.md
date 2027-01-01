# Planning

Confirm the exact spec and its approval before drafting. If the user supplied only a spec path, review its goal, scope and acceptance criteria with them unless already approved. Use the [document location rules](specification.md#document-location). Resolve the companion name before writing; do not replace an existing plan without permission.

Give a read-only architect the approved spec path, repository conventions and the [plan template](../templates/impl.md). Include the [child brief rule](../SKILL.md#child-brief-rule). Request an ordered phase breakdown, not edits. Collect the report and close the child. The parent reviews it against actual files and writes the draft.

## Before presenting the plan

- Replace all placeholders. Trace every requirement to a phase objective and evidence. Each phase must be independently testable, leave a buildable tree and produce one nonempty commit. Split oversized work, not a single change into artificial phases.
- Use the [controller input format](workflow.md#plan-input). Keep `## Phase order`, `## Cross-cutting rules` and consecutive titled `## Phase N` sections starting at 1. Use `### Verification` inside **each** phase, not `- **Verification**:`. Repeat the phase structure as needed. Do not add `Locked at` fields, phase zero, or a separate heading that ends a phase prematurely.
- List exact repository-relative file paths, including additions, tests and deletions. Specify dependencies, public names/defaults, exclusions and numbered steps. Resolve unknowns before approval. Put the narrow gates, expected results, edge cases and negative controls in each phase. Put the full offline suite and integrated diff review in the last phase before commit. Mark unavailable or manual checks explicitly; do not silently waive required evidence.
- Check that the pair fits the size and phase limits. Keep `status: draft` while editing. When ready to present, change it to `status: ready` **before** asking for approval. Ready means reviewable, not approved. Revert to draft for edits and repeat review. Do not change approved bytes to log decisions.

### Adaptive manifests (opt-in)

Only when the user approves adaptive execution, embed exactly one fenced `looper-phase` JSON block (version 1) in **each** phase and start the run with `init --adaptive`; see the [manifest format](workflow.md#adaptive-mode-protocol-v1). Trace every objective to checks, keep limits within the hard ceilings (the manifest may lower, never raise them), and include `suite` plus `integrated-review` checks in the last phase. The parent checks prose/manifest agreement, mandatory methods and exclusions before approval; a missing or malformed block in any phase must fail closed, never fall back to legacy execution.

Present exact paths, phase order, dependencies, changed areas and verification policy. Wait for the user's approval. Stop after `plan`. For `build`, confirm any outstanding execution policy, target, branch and local commit authority, then enter [execution](execution.md). Never call `init` merely to validate a draft.
