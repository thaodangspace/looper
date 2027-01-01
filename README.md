# Looper

Looper is **one portable skill for spec-driven development** in Pi or Claude Code. Start with an idea, a spec or an approved Markdown plan. The parent coordinates research and document review, then delegates one independently verified change at a time. Local scripts track the execution phase, authorized files, reported evidence and commit receipts.

There is no daemon, agent SDK, RPC adapter, model account, scheduler or installation service. Closing the harness stops progress. Reopening the same worktree lets a parent reconcile the run instead of repeating a commit.

## Use it

Use a harness with native subagents. Execution needs Git and Node.js 24+ with built-in TypeScript execution and SQLite. No package install or build is needed. Keep `SKILL.md`, `references/`, `templates/` and `scripts/` together. For a one-session Pi trial, start `pi --skill /absolute/path/to/looper/SKILL.md` from a separate target repository. Claude Code can discover the same directory under a supported skills location such as `~/.claude/skills/looper/`.

Choose one starting point. These examples are Pi skill requests, not shell commands:

```text
/skill:looper research offline sync options
/skill:looper spec offline sync for notes
/skill:looper plan ./plans/01_spec_sync.md
/skill:looper build offline sync for notes
/skill:looper run ./plans/01_impl_sync.md interactive
/skill:looper status
/skill:looper resume
```

`research`, `spec` and `plan` stop at their respective deliverables. `build` takes an idea through separate spec and plan approvals. A direct `run` uses an already approved plan. Both execution paths require a clean worktree and authority to implement and commit locally. **Interactive** review pauses before staging each phase. Choose **continuous** explicitly to proceed through passing phases without those prompts. Neither mode bypasses checks or resolves scope changes automatically.

Drafts live in user-selected Markdown files. After execution starts, the spec and plan are immutable. Use [recovery](references/recovery.md) for draft review, interruption or a new revision. Older plans with inline locks need reconciliation, not automatic import. No separate planning or plan-running skill is required.

See [SKILL.md](SKILL.md) for the agent procedure and [the workflow reference](references/workflow.md) for an example plan, input schema and recovery steps. The controller is also directly inspectable:

```sh
node /absolute/path/to/looper/scripts/cli/looper.ts --help
node /absolute/path/to/looper/scripts/cli/looper.ts status
node /absolute/path/to/looper/scripts/cli/looper.ts next
```

## What Looper checks

A single claim authorizes an explicit file scope. The parent delegates the work and verification to different agents. The controller checks Git state against the claimed paths, records bounded evidence, seals the reviewed staged tree and accepts only a single direct commit with that tree. It never runs commands from Markdown, stages the user's index, makes a commit or pushes. The parent remains responsible for running the right checks, reviewing their results and making the local commit.

A phase may instead declare `Kind: evidence` (a read-only probe or external check on the unchanged tree, receipted at the checked HEAD with no commit) or `Kind: gate` (stops for an explicit user approval in both review policies, receipted with the decision text and date), and may declare `Depends on:` earlier phases whose handoffs (up to 8 KiB each) `next` returns alongside the last phase's.

An approved plan may instead opt into **adaptive execution** with `init --adaptive`: each phase carries one strict `looper-phase` manifest (objectives, checks, limits), and the single writer checkpoints a bounded task graph through claim-fenced, idempotent task commands while the parent keeps lifecycle, decisions and Git. Legacy plans are unchanged and mixed or malformed manifests fail closed. See [the workflow reference](references/workflow.md#adaptive-mode-protocol-v1).

The private worktree ledger lives at `<git-dir>/looper-skill-v1.sqlite`. It is not committed or synced. Use trusted repositories, hooks and agents. This is coordination, not a sandbox or independent proof that an agent ran a test.

## Development

Node 24 and pnpm 10: `pnpm install --frozen-lockfile` then `pnpm check`. Tests use temporary Git repositories. See [architecture](docs/architecture/overview.md), [invariants](docs/quality/invariants.md), [roadmap](docs/roadmap.md) and [the decision record](docs/decisions/skill.md). The old service and its milestone plans were retired, not migrated. Existing service data is not read or changed by this skill.
