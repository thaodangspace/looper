# Claude Code native delegation

Use the current session's native `Agent` tool and existing permission settings. Do not invoke a second CLI, read authentication files or choose a different model to avoid a restriction.

- **Implement:** delegate one phase to `implementer`, or `general-purpose` with the full implementer brief. Use the current repository, not a new isolated worktree. Give the child no authority to stage, commit, change branches or start another phase.
- **Collect:** when the call returns a report, inspect it. When it returns a background task ID, retain it and wait for native completion. Use the returned task/agent ID for the controller. If the harness exposes no ID, assign a distinct local dispatch label before each call and retain that association. Never invent a successful invocation. Relay permission decisions to the user.
- **Verify:** use a different fresh agent with the verifier brief, no code edits and no Git mutations. Use a separate read-only reviewer for integrated inspection when needed. Report the checks the verifier actually ran, not the writer's claims.
- **Close and resume:** synchronous agents end on return. Confirm that background work is finished before another claim. If cancellation is explicitly requested, use the native task stop control and confirm termination. A missing session is not evidence the worktree is safe. Resume from the controller ledger and Git.
