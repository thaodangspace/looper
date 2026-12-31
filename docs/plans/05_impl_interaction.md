---
title: Looper M5 interaction
milestone: M5
spec: 05_spec_interaction.md
status: outline-only
---
# M5 outline — not executable

## Phase order

1. Finalize config schema/provenance and consent UX. Gate: A5.1 via CLI and test client.
2. Extend protocol, receipt storage and impact handling for interventions. Gate: A5.3 against old revisions and lost acknowledgements.
3. Add budgeted supervisor and worker attachment, bounded logs, CLI ask/watch. Gate: A5.4 and zero idle inference.
4. Build reusable TUI over client projections and integrate Pi extension, tool registry and optional statusbar. Gate: A5.2/F19, resize/reconnect, actual isolated Pi discovery.
5. Add persistent local inbox, deduplication and OS notifier adapters. Gate: A5.5 plus full CLI/Pi equivalence and offline regression.

## Cross-cutting rules

Read matching installed Pi docs and complete extension/TUI examples before refining. Verify the actual parent symlink pattern without modifying the parent. Scope CLI and worker credentials separately. Do not assume a UI is available in daemon or RPC contexts. [Spec](05_spec_interaction.md).
