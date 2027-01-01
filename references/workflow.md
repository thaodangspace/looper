# Controller contract

`L` is shorthand for `node /absolute/path/to/looper/scripts/cli/looper.ts`, not an installed command. Use the same Git worktree for the whole run. No build or dependencies are needed. stdout is one JSON result; errors go to stderr with nonzero status. The controller never executes a test or a command from the plan. The parent and independent verifier run approved commands using native harness tools.

[Research](research.md), [specification](specification.md), [planning](planning.md) and [user review](review.md) are native parent procedures, not CLI commands. `init` is the boundary: the parent confirms approval and commits to fixed input bytes. `status: ready` is not proof of approval. The controller does not store draft progress, review policy or user consent.

## Plan input

Use an approved UTF-8 Markdown file up to 1 MiB. An `NN_impl_name.md` input requires `NN_spec_name.md` beside it or an explicit spec argument. Other plans can be standalone. Pin the paths and contents. Read preamble, constraints and `## Phase order` separately. Sections use consecutive `## Phase N — Title` headings from 1, up to 100. `-`, `:`, `.` and an en dash also work. Fenced examples are ignored. Each phase needs `Verification:` or `### Verification`. Numbers determine execution order; the parent must check that prose, dependencies and numbering agree. No locked phases, draft or blocked plans, arbitrary DAGs, empty commits or inline lock edits. For partially executed external plans reconcile Git first and obtain an approved remaining-phase plan.

```markdown
# Add a greeting
## Phase 1 — Implement
Files: src/greet.ts, tests/greet.test.ts
Export greet(name) and cover empty input.
Verification: run the greeting tests and inspect the public API.

## Phase 2 — Document
Files: README.md
Document the verified signature and example.
Verification: run the full suite and check the example.
```

The [implementation template](../templates/impl.md) starts with `status: draft`, which the parser rejects. Complete it and follow [planning](planning.md) before execution. The parent must check for legacy Markdown bullets and lock markers even if the parser accepts a file. For example, `- **Verification**:` is not a recognized gate and `- **Locked at**:` is not reliably detected as a prior lock. Use [a separate reviewed revision](recovery.md#revisions-and-external-plans), not an in-place edit of an active input.

File lists and prose are not mechanically interpreted. The parent translates them to an exact reviewed scope (1–256 unique repository-relative file paths, no globs, directories or traversal). Quote each argument separately. The controller checks changed paths against that claim, not against natural language.

## Transactions

- `init PLAN [SPEC]` starts one run in a clean, named branch with a commit. `status` returns ledger state, including recorded SHA/date receipts, and observed Git identity. `next` reconciles the active phase with Git. Neither starts a child. On a new run after completion or authorized abandonment the previous events remain in the private ledger.
- `claim TICKET FILE...` reserves the phase. Only the invocation returning `implement` may dispatch a writer. A second caller sees `await-worker`, not permission to dispatch. Every successful mutation replaces the ticket. Never reuse a ticket for a new decision.
- `submit TICKET WORKER_ID` reads a short UTF-8 handoff on stdin after settlement. Include API names, deviations and next-phase constraints. Up to 2,000 bytes. No staging. The controller constructs a Git tree through a temporary index and returns `candidate.files` and `candidate.tree`.
- `review TICKET VERIFIER_ID` reads exactly the JSON below on stdin. The verifier must be distinct from the implementer. Supply 1–32 unique check names (at most 240 bytes each), `pass`, `fail` or `missing` per check and an overall `pass` or `fail`. Use a fail verdict for a substantive finding even when all tests pass. Include concrete findings in the summary (up to 2,000 bytes). Missing checks block approval. The last review must include the integrated checks.

```json
{"verdict":"pass","checks":[{"name":"greeting tests","result":"pass"}],"summary":"Verified normal and empty input; inspected the exported signature."}
```

- Use bounded, sanitized input (16 KiB transport limit), for example redirect a private temporary file **outside** the repository using `<`. Never interpolate report content into shell code. Do not save tokens, private reasoning, raw logs or transcripts. The controller rejects some obvious credentials; that is not general secret detection.
- A passing verifier report permits the `seal` action but does not authorize staging. Apply the [parent review gate](review.md#before-staging) first. On approval, inspect the exact diff and run `git --literal-pathspecs add -- <explicit files>` as the parent. Run `L seal TICKET`. Only the winning caller receives `commit`; `next` now returns `await-commit` until HEAD advances. Confirm `git write-tree` still matches the candidate. Use a reviewed local commit message. If the caller disappears before committing, do not race or retry: confirm the owner stopped, inspect the sealed tree with the user, and have them explicitly authorize completing that exact commit or abandoning the run. `record TICKET` accepts only a clean tree and one direct commit with the approved tree and prior HEAD as its sole parent. If interrupted after committing, `next` returns `record`. Do not amend or duplicate a commit. The ledger substitutes for `Locked at:` lines; do not run against a workflow requiring edits to pinned documents during the run.
- `retry TICKET` takes a short reason on stdin and invalidates outstanding evidence. A failed review or authorized retry uses the same scope. Four claims per phase maximum, including the initial writer. `abandon TICKET` takes a user-approved reason on stdin and ends the run without undoing any work. Neither command can terminate a child. Preserve all files and ask the user if state is unclear.

## Trust boundary

Use trusted repositories and checks. No automatic cleanup, publication, scheduling or background service. The controller guards its own transitions, not all host access. It does not authenticate agent IDs, check whether tests actually ran, police ignored files, sandbox Git filters or prevent out-of-band edits. Do not use sparse checkouts, dirty submodules, nested repositories, hidden index changes or concurrent writers. Check for unexpected state before every Git mutation. When a session ends, the ledger survives; no further action happens without a parent.
