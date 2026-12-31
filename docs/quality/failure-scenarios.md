# Failure injection matrix

M0–M2 rows below are critical for initial self-hosting, including simulated external effects; exercise the real adapter again when it ships. Each test controls the failure boundary and inspects durable and external results after restart. No live production target is permitted.

| ID / first gate | Inject | Required observation | Invariants |
|---|---|---|---|
| F01 M0 | Concurrent startup and stale socket | Exactly one owner, no deletion of live endpoint. | I03 |
| F02 M0 | Lose reply after DB commit; resend with same then different content | Original result once, conflict for different body. | I04 |
| F03 M0 | Interrupt transaction, fail migration or simulate full disk | Rollback or explicit recovery, no half-applied dispatch or silent data reset. | I11 |
| F04 M0 | Malformed or oversized frame, incompatible version, slow reader | Reject/disconnect offender, valid client still works, no mutation. | I03, I12 |
| F05 M1 | Child stalls, misses heartbeat or keeps tool alive after disconnect | Deadline, abort, owned-tree cleanup or fenced block, no overlapping writers. | I03, I07 |
| F06 M1 | Kill after checkpoint file rename, before DB commit; remove a referenced file | Previous valid checkpoint usable; missing committed content blocks recovery. | I09, I11 |
| F07 M1 | Prompt too large, auto-compaction or context overflow | No loss of mandatory fields; recover bounded or block. | I07, I08 |
| F08 M1 | Simultaneous last-slot claims, late duplicate usage, unpriced model | No double reservation or charge; uncertainty retained. | I06 |
| F09 M1 | User stop or pause concurrently with completion and restart | No unauthorized next attempt; user tree unchanged; partial work visible. | I09, I10 |
| F10 M2 | Kill after Git commit before receipt; external action outcome unavailable | Reconcile commit by tree and parent; unknown external state blocks. | I04, I05 |
| F11 M2 | Provider rate limit then outage; window rollover during retry | Only approved fallback or wait; reservations remain accountable. | I06, I07 |
| F12 M2 | Repeat reviewer rejection or attempted relaxation of acceptance | No false completion; finite escalation, independent work continues. | I01, I02 |
| F13 M2 | Fail a check, change revision mid-review, forge late worker success | Required current evidence missing; reject completion. | I02, I03 |
| F14 M2 | Simulate 12-hour sleep, process loss, pending pause and skipped heartbeat | Reconcile before dispatch; no duplicate goal run or orphan lease. | I03, I04, I10 |
| F15 M2 | Inject canary tokens into scripted message, tool, error and trace | No persisted secret or private-only content; diagnostics remain useful. | I12, I13 |
| F16 M3 | 32 missed ticks, overlap, backwards clock, exhausted window | Correct bounded counts, no duplicate keys or premature admission. | I04, I06, I15 |
| F17 M3 | Stale branch memory and identical keyword in another repository | No cross-project disclosure or invalid fact silently treated as current. | I08 |
| F18 M4 | Merge conflict, stale CI, duplicate PR event, ambiguous push result | Preserve work, refresh checks, no duplicate publication or unauthorized merge. | I02, I05, I14 |
| F19 M5 | UI reload, worker rotation during steering, event replay gap | Resnapshot, explicit delivery state, no silent retarget. | I10, I13 |
| F20 M6 | Parallel edits conflict; upstream artifact changes after checks | Serial integration and targeted invalidation; no stale promotion. | I02, I03, I11 |
| F21 M7 | Pin during GC, failed upgrade after migration, rejected rollback | No lost updates or protected files; recovery instructions survive. | I09, I11, I14 |
| F22 M8 | Index corruption or denied embedding provider | Lexical path still works; no disallowed data transfer. | I08, I13 |
