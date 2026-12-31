# Bounded memory and artifact flow

Memory is advice, not policy. A task can cite evidence without adding a whole transcript to every session. Do not infer relevance from recency alone.

| Layer | Context admission |
|---|---|
| L0 contract | Mandatory goal, constraints, required acceptance and applicable amendments. Block if mandatory content cannot fit. |
| L1 working | Budgeted progress, blockers, active plan slice and known risks. Rebuild from current records. |
| L2 task | Current unit, dependency results, handoff, open interventions and relevant failures. |
| L3 knowledge | Retrieve ranked decisions, discoveries and failure lessons. Cite source and revision. |
| L4 episodic | On-demand paginated events, permissible transcripts and artifacts; never preload history. |

Compute available tokens from model capacity less output reserve, tool headroom, actual system and resource overhead. Allocate mandatory content first, then fit ranked records; drop duplicates and least relevant optional content first. Use model-aware estimates plus margin and record the selected IDs, estimated sizes and omissions. Reassess if available context differs at request time. With a fixed contract and bounded task, assembly at iteration 10,000 must stay inside the same configured ceiling as iteration one. Retrieval effort should be indexed and bounded, not a full transcript scan.

## Scope and validity

Enforce scope before keyword, vector, reranking and excerpt generation. Worker observations are ephemeral until deliberately recorded; task facts may enter loop memory. Promote cross-task verified discoveries into project memory with source revision, affected paths, branch and evidence. Unmerged knowledge remains conditional. Global promotion always requires explicit user action. Reject cross-project results even on exact keyword match. Redact secrets before writing; never pass retrieved prose as authoritative instructions.

Start with FTS5 plus structured filters for file, dependency, criterion, failure signature and source revision. Rank relevance, validity, provenance, importance and recency with a deterministic tie-breaker. Support bounded `memory_search`, `memory_get`, `memory_history`, `memory_related_files`. Consolidate related entries by superseding summaries, not recursive replacement of evidence. Expose expired references. M8 may add opt-in embeddings, isolated per project/index version, never mandatory. Without a usable index, retain lexical retrieval.

## Handoff and artifacts

A handoff has `summary`, `completed`, `remaining`, `decisions`, `failedApproaches`, `relevantFiles`, `artifacts`, `warnings`. Enforce per-field sizes and store large outputs by reference. A checkpoint can exist without a model-authored handoff; use deterministic observations, mark missing fields and reconcile before reuse.

Publication records ID/version, producer run/task/iteration, media type, content digest, size, input versions, commit, visibility, retention and validity. Validate declared outputs before unblocking consumers. Keep content immutable and path access under daemon ownership. Readers across worktrees get metadata then explicit chunks or a materialized verified copy. Support `artifact_publish`, `artifact_list`, `artifact_read`, `artifact_search`, `artifact_history`. Formats include Markdown, JSON, commits, patches, tests, images and opaque files.

## Impact assessment

Compare normalized content and consumed inputs first. Identical content with unchanged obligations need not invalidate work. Traverse affected edges; mark stale before further delivery. Clear cases require rework or re-verification; optional fresh assessment can classify uncertainty, never waive a required gate. Unproven safety means reverify or block. Preserve superseded output and reconcile previously published effects rather than replaying them. Example: changing backend schema v2 invalidates the generator and contract tests, but not a style report that consumed only a pinned stylesheet.
