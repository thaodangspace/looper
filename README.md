# Looper

Looper is **one agent skill plus local scripts** for executing an approved Markdown implementation plan, one verified Git commit at a time. Pi or Claude Code runs the agents. Looper remembers which phase is active, what files were authorized, what the verifier reported and which commit landed.

There is no daemon, agent SDK, RPC adapter, model account, scheduler or installation service. Closing the harness stops progress. Reopening the same worktree lets a parent reconcile the run instead of repeating a commit.

## Use it

1. Use Node.js 24+ with built-in TypeScript execution and SQLite, Git, and a harness with native subagents. No package install or build is needed to run the skill.
2. Expose this directory as a skill named `looper`. For a one-session Pi trial, start `pi --skill /absolute/path/to/looper/SKILL.md` from a separate target repository. For Claude Code, place the skill directory under a supported skills location such as `~/.claude/skills/looper/`. Keep `SKILL.md`, `references/` and `scripts/` together. No parent repository setup is changed here.
3. On a clean branch, ask the parent to run a specific plan and authorize local commits. In Pi, for example: `/skill:looper Execute ./plans/01_impl_greeting.md, one verified local commit per phase.` To continue later, ask Looper to resume in the same worktree.

See [SKILL.md](SKILL.md) for the agent procedure and [the workflow reference](references/workflow.md) for an example plan, input schema and recovery steps. The controller is also directly inspectable:

```sh
node /absolute/path/to/looper/scripts/cli/looper.ts --help
node /absolute/path/to/looper/scripts/cli/looper.ts status
node /absolute/path/to/looper/scripts/cli/looper.ts next
```

## What Looper checks

A single claim authorizes an explicit file scope. The parent delegates the work and verification to different agents. The controller checks Git state against the claimed paths, records bounded evidence, seals the reviewed staged tree and accepts only a single direct commit with that tree. It never runs commands from Markdown, stages the user's index, makes a commit or pushes. The parent remains responsible for running the right checks, reviewing their results and making the local commit.

The private worktree ledger lives at `<git-dir>/looper-skill-v1.sqlite`. It is not committed or synced. Use trusted repositories, hooks and agents. This is coordination, not a sandbox or independent proof that an agent ran a test.

## Development

Node 24 and pnpm 10: `pnpm install --frozen-lockfile` then `pnpm check`. Tests use temporary Git repositories. See [architecture](docs/architecture/overview.md), [invariants](docs/quality/invariants.md), [roadmap](docs/roadmap.md) and [the decision record](docs/decisions/skill.md). The old service and its milestone plans were retired, not migrated. Existing service data is not read or changed by this skill.
