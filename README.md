# Looper

A local-first engine for long-running work with Pi agents. A per-user service remembers what to do; short-lived workers do the work. Closing the terminal does not end a loop.

**Design baseline only. No CLI, packages or service exist yet.** Commands below describe the target interface, not installation instructions.

```sh
looper start 'Fix the failing authentication tests'   # preview a goal
looper start --plan ./docs/plans/01_impl_first-loop.md
looper start --mode scheduled --interval 15m 'Check CI and fix failures'
looper start --mode continuous 'Improve test coverage in src/parser'
looper attach 001 --watch
looper pause 001
```

The same service will back `/loop` in Pi, a standalone dashboard and a scriptable CLI. Goals can be multilingual. The default creation path shows the contract, checks, limits and Git effects before starting.

**Trust boundary:** Use only with trusted repositories, models, tools and accounts. Workers can run commands with the user's host privileges. A worktree separates changes, not permissions. The target default can publish a branch and draft PR; automatic merge is opt-in. M1–M3 are explicitly local-only.

Start with the [documentation map](docs/README.md), [roadmap](docs/roadmap.md) or [contributor instructions](AGENTS.md). The independent repository belongs at `pi-stuff/extensions/looper` as a pinned submodule. Release and commit history belong here, not in the parent checkout.
