# M8 specification — Optional semantic retrieval

**Outcome:** Improve discovery of differently phrased knowledge without requiring an embedding service or changing the meaning of stored evidence. Requires M3 lexical retrieval and scope rules plus M7 operational controls. This milestone is optional and must not block M0–M7.

## Contracts

- Disabled by default. Preserve exact FTS5 and structured behavior without embedding configuration, with no background model requests. Allow explicitly selected local or remote providers. Disclose target, permitted scopes, estimated cost and data path before remote indexing. No implicit provider fallback or credential embedding in documents.
- Index only eligible, redacted, scoped content. Eligibility and deletion propagate to derived data. A lookup cannot cross project, branch validity or task visibility limits. Never send raw sessions or credentials for indexing. Record source/version, content digest, provider/model revision, dimensions, eligibility and indexing time. Embeddings are disposable derived data, not authoritative memory.
- Persist an idempotent low-priority background cursor and bounded batches. Apply storage, usage and provider limits. Support pause, resume, status, reindex and removal. Rebuild on model or dimension change without mixing incompatible indexes. Handle partial indexes, missing provider, corruption or rejected remote consent by reverting to lexical retrieval with an explicit diagnostic.
- Combine lexical and semantic candidates with metadata, deduplication and deterministic tie-breaking. Maintain provenance, preserve mandatory contract admission, enforce the same context budget and support explanation of ranking sources. Do not let similarity confer authority or revive stale evidence.

## Acceptance and evidence

| ID | Required result |
|---|---|
| A8.1 | Disabled and unavailable modes produce the lexical baseline without unauthorized network traffic. A denied project never enters an embedding request. |
| A8.2 | Replay interrupted batches and replace a provider/model. No duplicates, mixed dimensions or stale/deleted entries. Purge removes derived data without removing canonical memory. |
| A8.3 | Evaluate a pinned corpus with exact identifiers, paraphrases, multilingual queries and cross-project decoys. Report recall at a fixed K, latency, storage and cost versus M3. No cross-scope result or context overrun is acceptable. |
| A8.4 | F22 forces cancellation, provider denial, corruption and disk pressure. Lexical queries and running goals remain available. No inference when caps or consent forbid it. |

Define the corpus and improvement threshold before testing a provider. Do not advertise a quality improvement without measured evidence. Extra integrations require a new decision, not an implicit expansion of this milestone. [Outline](08_impl_retrieval.md).
