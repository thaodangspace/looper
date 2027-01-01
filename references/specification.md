# Specification

## Document location

Use the user's chosen location or an established project convention. If neither exists, ask for a durable directory outside the target worktree. For an existing dated collection use its `YYYY/Mon/DD/` convention. Reserve the next unused two-digit prefix across both filenames, with a short snake_case topic, e.g. `01_spec_offline_sync.md` and `01_impl_offline_sync.md`. Check both paths before writing. Never overwrite an unrelated file. For revisions use a new pair. Keep the pair together across restarts.

If the user wants tracked documents, agree on the documentation baseline separately. Before `init` the worktree must be clean; never hide drafts, stage unrelated work or silently commit them.

## Review a draft

The parent fills [the spec template](../templates/spec.md) from the agreed research. Replace all placeholders. Write short, testable requirements with stable identifiers. Include user-visible examples, interfaces, failure behavior and measurable constraints. State what is deliberately excluded. Make unresolved risks visible instead of inventing decisions.

Present the path, proposal, trade-offs, requirements and open questions. Invite corrections. Revise the draft and present the changes until the user approves this exact version. Approval applies only to the reviewed contents. A change requires fresh approval and a check of any dependent plan. Do not treat an agent recommendation, document label or silence as approval.

Stop after `spec`. For `build`, continue to [planning](planning.md) only after approval. No execution ledger or production edits at this stage.
