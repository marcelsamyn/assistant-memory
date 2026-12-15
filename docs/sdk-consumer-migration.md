# SDK Consumer Migration Notes

Running record of SDK / REST / MCP changes that consumers (Petals, future
chat hosts, internal tooling) need to react to. Newest-first. Each entry is
concrete: what to delete, what to add, and what stays the same.

When in doubt, the plan
(`docs/2026-04-24-claims-implementation-plan.md`) has the _why_; this file
has the _what to change_.

---

## Conversion-only file API

`POST /convert/file` and `MemoryClient.convertFile` return `{ markdown, title }` without ingestion or persistence. Send multipart `file` bytes with a filename and optional `mimeType`. Configure the server's `MEMORY_API_KEY` and pass it as the Bearer credential. The endpoint returns 503 when the key is unset and 401 for missing or incorrect credentials. It accepts PDF, DOCX, PPTX, XLSX, JSON, and `text/*`, up to the smaller of 10 MiB and `INGEST_FILE_MAX_BYTES`. The complete multipart body is limited to the file limit plus 64 KiB. MIME parameters and letter case are normalized before conversion. Sidecar conversions have a 120-second timeout; converted Markdown is limited to 10 Mi characters. Existing ingestion calls retain their behavior. See [conversion without ingestion](sdk/ingestion.md#conversion-without-ingestion).

---

## Extracted self assignments

Conversation ingestion now resolves the user's self node in the conversation's partition, creating it when missing, and gives it to the extraction model as the author of `role: "user"` messages. A task the user takes on in a conversation is assigned to that node, so commitment reads return `owner: null`. Transcript extraction applies the same rule to the user-self speaker. The dedup sweep no longer merges the self node into an older node with the same label.

No request or response shape changes. Tasks extracted before this change keep their stored owner. See [self assignment](sdk/commitments.md#self-assignment).

---

## Invalid requests return 400

Every REST route now rejects an invalid request body with `400 Invalid request body` instead of an unhandled `500`. The response `message` lists each problem with its field path, and `data.issues` holds the Zod issues. An ID of the wrong kind names the kind that was sent. For example, a source ID passed as `nodeId` returns `Expected a node ID starting with "node_", but received a source ID. Use a source operation for this ID instead.`

Show this message to the model that made the call so it can correct the call. Do not retry the same request. `MemoryClient` already includes the response body in its error message.

---

## Commitment self assignment

Commitment create, owner-change, open, candidate, list, and detail responses now return `owner: null` for assignments to owned Person nodes explicitly marked with `isUserSelf: true`. Treat this as the user's work. A contact with the same label remains an external owner unless it has that marker.

Render ownership from the response, including mutation confirmations. Do not infer an external owner from the submitted `ownedBy` ID. A self assignment still creates an `ASSIGNED_TO` claim; a null response does not mean the claim was cleared. Claim IDs, detail history, and graph reads preserve it. `ownedBy` and `unowned` filters retain their stored-assignment meaning.

This server fix also covers existing assignments without a data migration or SDK shape change. Deploy the server to activate it. See [self assignment](sdk/commitments.md#self-assignment).

---

## 2.6.0 — user-wide workspace access

Upgrade the Memory server before enabling workspace access in a client.
`MemoryClient` keeps strict partition access by default. Use
`client.withWorkspaceAccess()` for ordinary access to the user's complete
workspace. The derived client sends `x-memory-access-scope: workspace`;
HTTP clients can send that header directly. No partition key is needed.

Workspace reads include the user's active partitions. Legacy rows with a NULL
partition remain visible until migration completes. Inactive partitions and
other users' rows remain excluded. An explicit `partitionKey` still restricts
the request to that partition, including on a workspace client.

New root content uses the Memory-owned `memory:personal` partition after
migration. Child sources inherit their parent's partition. Existing-object
mutations resolve the object's partition and retain strict mutation checks;
cross-partition merges and edges remain prohibited. This release does not
move existing data or require a database migration.

Keep partition-limited evidence and automated preparation on the default
strict client. The AI graph cleanup engine now confines its reads, model
context, and writes to one active `partitionKey`. Partitioned and workspace
cleanup remain disabled at the request and worker boundaries. Do not enable or
run cleanup in production until the deployed partition-isolation checks pass
and the owner gives explicit approval. Scratchpads remain user-global
assistant workspace, not partitioned evidence.

Processing status reads use the same public projection through HTTP, SDK 2.6,
and MCP. If the exact retained queue job is terminally failed while its
durable receipt remains `queued` or `processing`, the response reports
`status: "failed"` and `errorCode: "PROCESSING_INTERRUPTED"`. This is a
read-only projection with no automatic retry or receipt write. It preserves
the existing user, strict, workspace, and explicit-partition checks. A Redis
outage remains an error, not a failed status. The existing SDK response schema
already accepts this string error code, so no SDK republish is required. Use
the retry path only when the retained operation is appropriate to retry; it
rechecks the current source and source version and can return a lifecycle
conflict.

---

## 2.5.0 — contextual ingestion and exact processing receipts

This is a general Memory contract, available to HTTP, SDK, and MCP clients. Existing document/file calls can omit `sourceContext`; conversation and transcript input formats are unchanged. There is no mandatory ingestion rewrite.

- Optionally supply known source provenance on documents and files: origin namespace, source kind, authorship/recipient relationship, chronology, linked sources, and completeness. The current contract also accepts `sourceKind: "message"` with required `messageId`, `threadId`, and `authoredAt`, and participants identified by email or `providerId`. Transcript ingestion accepts an optional origin `sourceKind`. Keep content in the document/file payload. Context cannot grant permissions or prove acceptance of a task.
- Retain `sourceId` and `ingestionOperationId` from acceptance. Use `getSourceProcessing` for exact revision completion, and `retrySourceProcessing` for a failed retained operation. Source metadata versions are not processing identities.
- If queue acceptance fails after the receipt is stored, resubmit the same ingestion request with source-preserving defaults to restore its queued job. `retrySourceProcessing` can also restore queued jobs from retained conversion settings; older document sources may require the original request. Legacy `updateExisting: true` document replacements intentionally tombstone and recreate the source, so use the retry endpoint or replay with `updateExisting: false` when preserving the orphaned receipt matters.
- A revision includes content and meaningful extraction inputs. Corrected context can re-extract unchanged bytes and remove stale inferred requests while preserving explicit confirmations/dismissals. Display-only updates reuse processing. Omitted timestamps reuse the first stored value, including concurrent first ingestion. Retrying a known failed initial upload keeps the same file ID; an unknown upload outcome stays blocked for investigation.
- Source corrections also remove later inferred status and deadline claims that depend on the corrected request evidence. Manual decisions and independent evidence remain. Request-history prompts use a 32,000-character serialized window, with active and dismissed state first and an explicit omitted-record count; deterministic match validation keeps the complete history. Dutch bare “voor” or “tegen” dates stay undated unless the source supplies explicit deadline wording.
- Use a stable raw document/file ID for revisions. Contextual ingestion namespaces it on the server; identity retirement uses the exported `contextualSourceExternalId` helper. Partition reclassification preserves the logical source and updates its canonical identity. After a move, use the destination partition for receipt reads and ingestion.
- Identity retirement also blocks conversation and transcript parent creation. Display-only document/file title replays refresh the linked Document label and embedding without extraction. Purged receipts keep their status and internal references but erase external identities and content hashes; clients can continue to use `getSourceProcessing` after purge.
- MCP `save_memory` now honors `updateExisting`. Its text content block contains the JSON acceptance response, replacing the literal `Memory saved`; update clients that parse that old string. New MCP tools are `get_source_processing`, `retry_source_processing`, and `get_source`.
- Preserve complete source material. Do not pre-extract tasks in client code or label ordinary notes as email. Direct incoming mail can also yield [cited terms and reservation details](sdk/ingestion.md#source-content-and-derived-memory) as `HAS_ATTRIBUTE` claims on the source Document. Existing clients can read these through the usual claim and citation APIs. Keep these passages separate from tentative tasks. Previously processed mail stays unchanged unless reprocessed.
- Link readable email attachments to the parent source with `parentSourceId`. Memory converts them, re-runs the parent email extraction with the attachment as supporting evidence, and keeps the parent message as the only source for actionable request and deadline citations. Late or corrected attachments refine existing request labels and statements without changing status or manual decisions. Incoming lifecycle updates require a known matching original requester; authenticated outgoing owner updates remain supported.
- Explicit removal wording in a matched email revision can clear an earlier inferred deadline. English and Dutch removal phrases are supported; omitted dates and unsupported replacements preserve the previous date. User-set dates remain intact. Render presentation excerpts with `presentation.source`, because their original source can differ from the latest task status source.
- Parent extraction uses attachment prefixes of at most 4,000 characters across the first 100 sources, within a shared 32,000-character serialized section limit. Truncated or omitted passages remain available through source reads. Processing completion does not mean every passage was examined. Refinements refresh canonical labels and search embeddings; identical file replays refresh Document labels from titles or filename fallbacks without another extraction.
- Deploy the server and additive migrations before relying on the new methods. SDK publication alone does not add backend or MCP capabilities.

See [Ingestion](sdk/ingestion.md) for examples, transport support, and failure handling.

---

## Recent changes — change timestamps

`queryRecentChanges` now includes `changedAt` on each claim and node. Use it
to rank recent changes. `statedAt` retains the claim's authored time, and
`firstSeenAt` retains the node's creation time.

- Claims use the latest of `createdAt` and `updatedAt`, matching their sort key.
  Selection still accepts either timestamp within `[since, until]`; this is
  a current-state display query, not a historical snapshot.
- Added nodes use their creation time. Updated nodes use the newest change
  among the returned claims that touch them. These claims are already capped
  by `limit`; this timestamp is not a complete node modification history.
- `changedAt` is optional in the SDK to accept older servers. An absent value
  means the exact change time is unavailable.

## SDK addition — lossless lifecycle change feed

- **NEW REST:** `POST /query/change-feed` and **NEW SDK methods**
  `MemoryClient.queryChangeFeed(payload)` / `getChangeFeed(payload)`.
- Request: `{ userId, partitionKey?, cursor?, startAt?, limit? }`. The opaque cursor is
  a keyset cursor over a stable per-user/partition sequence; it is never an
  effective-time or bare-identity cursor. The first page freezes
  `throughSequence`; send `nextCursor` unchanged until `complete` is `true`.
- For a new consumer that needs only future changes, use `startAt: "head"`.
  The response has no historical events and supplies a completed checkpoint
  at the current partition head. Later polls with that checkpoint return
  only subsequent changes. Omit `startAt` or use `"beginning"` to replay all
  retained events. Supplying both `startAt` and `cursor` is invalid.
- Completed pages retain `nextCursor: null` and now include an opaque
  `checkpointCursor`. Save that checkpoint after applying the page, then send
  it as `cursor` on the next poll. The next sweep starts after the consumed
  sequence and captures a new watermark. Empty polls also return a checkpoint.
  Incomplete pages return `checkpointCursor: null`; continue with `nextCursor`
  so events added during a sweep remain outside its frozen watermark.
  `checkpointCursor` is optional in the SDK for older servers. Its absence
  means incremental tail polling is unavailable; do not construct a cursor
  from sequence fields or interpret an absent checkpoint as a fresh start.
- Response events retain the memory authority's stable `eventId`, feed epoch,
  sequence/tie-breaker, opaque partition, effective change time, source and
  provenance references, freshness/status coverage, and a typed lifecycle
  kind. The union includes source, ingestion, claim, commitment, node,
  provenance, redirect, deletion tombstone, freshness, and status transitions.
  Alias rows are intentionally not a separate feed kind: aliases are derived
  identity labels, while node and redirect lifecycle events are the authoritative
  identity boundary. A consumer that materializes alias labels should refresh
  that read model after the related node/redirect event (or during a shadow
  resync); it must not infer identity changes from a capped recent-changes page.
- `cursorInvalid` is a typed recovery signal (`malformed`, user/partition
  mismatch, epoch mismatch, or unavailable sequence). A consumer must keep its
  prior projection, build a shadow projection from a fresh first page, verify
  completeness through the frozen watermark, then atomically swap. Never
  advance a checkpoint before the inbox event and projection commit together.
- Feed events are append-only and allocated transactionally behind a locked
  per-(user, partition, feed-epoch) head. Reclassification emits an old-
  partition tombstone and a new-partition snapshot in the same database
  transaction. Deletion is represented as a tombstone even when the source or
  node row is gone. Consumers identify tombstones by `action: "tombstone"`
  plus `entityType`, not by `kind`: ordinary source/claim/commitment deletes
  retain their entity-family kind, while partition retractions and
  cascade-owned rows use `kind: "deletion"`.
- **Compatibility:** `queryRecentChanges` remains the capped display API. Hosts
  that need replay safety should use the lifecycle feed and treat
  `ChangeFeedUnavailableError` as an explicit capability state while an older
  Memory server is being upgraded; no local package links are supported.

---

## Opaque memory partitions and migration fencing

- Before migration, update every active ingestion flow to use an explicit
  `partitionKey` for partition-limited content, or the workspace header for
  ordinary user-wide content on a 2.6.0 server. Old unscoped requests fail
  closed after migration starts.
- Configure a dedicated server credential of at least 32 characters as `PARTITION_MAINTENANCE_TOKEN` in Memory. Construct the operator client with `partitionMaintenanceToken`; the general `apiKey` is deliberately not used for maintenance calls. A missing server credential returns `503`, an invalid credential returns `401`, and the SDK fails locally with `PartitionMaintenanceUnavailableError` when its credential is absent.
- Add `partitionKey` to partition-aware ingestion, search, context, digest, and commitment requests. The value is an opaque caller-owned identifier; Memory stores and compares it but does not interpret it.
- Start migration with `setPartitionMigrationState({ expectedState: "unmigrated", expectedVersion: 0, nextState: "migrating" })`. From that point onward, legacy unpartitioned reads and writes for the user fail closed.
- Reclassify each source with `reclassifySourcePartition`. Persist and reuse `bindingGeneration` when retrying the same intent. The response is replay-safe and includes the incremented `sourceVersion` plus any node split mappings. Memory owns `sourceVersion`: partition, parent, scope, type, external identity, metadata, ingestion time, status, deletion, and content-descriptor mutations increment it exactly once in PostgreSQL. Pass the enqueue-time version when fencing delayed work.
- A `PartitionConflictError` with `SOURCE_VERSION_CONFLICT`, `SOURCE_PARTITION_CONFLICT`, or a migration-state code includes the current authoritative state. Reload it before issuing a new generation; do not retry stale intent under a different generation. `getPartitionProgress` returns the migration fence and optional source partition/version. `getPartitionInventory` paginates durable mappings, quarantines, and derivative-artifact receipts.
- Finish with a compare-and-set transition to `migrated` only after every source and claim is assigned. Supply `unassignedPartitionKey` as the caller-owned destination for evidence-free legacy nodes that have no deterministic source provenance. Rollback is forward repair: issue a newer reclassification command; do not decrement versions or delete the ledger.
- Temporal rollup state is partition-scoped. Legacy user-global rollups are discarded at migration completion and rebuilt from partitioned evidence; copying them would mix provenance. Scratchpads remain intentionally user-global assistant workspace and are not evidence memory.

---

## `queryTimeline` bounds renamed to `since` / `until` (breaking)

- `MemoryClient.queryTimeline({ ... })` no longer accepts `startDate` / `endDate`.
  Use `since` (earliest day, inclusive) and `until` (latest day, inclusive).
  Both optional; omit a bound for an open window. There is no implicit default
  window anymore.
- Semantics are now conventional (`since <= until`). The old `startDate` was the
  newest edge and `endDate` the oldest — the reverse — which collapsed one-sided
  windows. Concretely: a "today and older" feed is now `{ until: today }`
  (was, incorrectly, `{ endDate: today }`); a "tomorrow and newer" feed is
  `{ since: tomorrow }`.
- `includePeriods: true` returns the week/month/year rollups for the days in
  range (open bounds included), so past-period summaries now appear in a
  `{ until: today }` feed.

---

## SDK source content lookup and metadata-only node sources

- `MemoryClient.getSource({ userId, sourceId, includeContent: true })` now
  returns the source summary plus `content: { text, format } | null`.
  `content` is omitted unless requested. The endpoint returns only memory's
  stored textual representation; it never decodes or returns raw binary blobs.
  Conversion retains the original source payload separately; content reads still return converted Markdown when available.
- `MemoryClient.getNodeSources(...)` no longer returns `content` or reads
  source payloads. It returns linked-source metadata only. Call `getSource`
  explicitly for the individual source whose content is needed.

---

## SDK addition — commitment due-date lifecycle, write-time enums, atomic node bootstrap

Driven by Petals integration feedback. Five changes; all additive, no breaking changes to existing endpoints.

### 1. New endpoint: `POST /commitments/due` — set / clear a Task's due date

- **NEW SDK method:** `MemoryClient.setCommitmentDue(payload)` → `SetCommitmentDueResponse`. Symmetric with the `dueOn` field on `getOpenCommitments` (read).
- Request: `{ userId, taskId, dueOn: "YYYY-MM-DD" | null, note?, assertedByKind? }`.
  - `dueOn: "YYYY-MM-DD"` resolves/creates the canonical Temporal node server-side, asserts a new `DUE_ON` claim, and lets the predicate-policy override (`Task` subject) supersede the prior date automatically.
  - `dueOn: null` retracts every active `DUE_ON` claim on the task. No new claim is asserted.
  - `note` is optional and lands in the new claim's `description` (parity with how Petals' commitment tools propagate notes).
- Response: `{ taskId, dueOn, claimId, retractedClaimIds }`. `claimId` is the new active `DUE_ON` claim (or `null` on the clear path); `retractedClaimIds` only populates on the explicit clear path.
- Wrong type / cross-user calls throw a typed `TaskNotFoundError` and the route returns `404` with `data: { name, taskId }`.
- **NEW exports:** `SetCommitmentDueRequest`, `SetCommitmentDueResponse`, `setCommitmentDueRequestSchema`, `setCommitmentDueResponseSchema`.

### 2. Canonical task-status enum exposed; write-time validation enforced

- **NEW exports** (re-exported from `~/types/graph` so SDK callers don't reach into `types/`): `TaskStatusEnum`, `AssertedByKindEnum`, `ClaimStatusEnum`, `NodeTypeEnum`, `PredicateEnum`, `AttributePredicateEnum`, `RelationshipPredicateEnum`, `ScopeEnum`, plus their inferred types.
- `TaskStatusEnum` is the canonical vocabulary: `"pending" | "in_progress" | "done" | "abandoned"`. Note: this **differs** from the `["pending", "in_progress", "completed", "cancelled"]` set Petals' integration drafted — please align Petals' tool schemas to the SDK enum (the open-commitments read view filters to `pending | in_progress`; `done` and `abandoned` are the terminal vocabulary, not `completed`/`cancelled`).
- `POST /claim/create` now validates `objectValue` against `TaskStatusEnum` when `predicate === "HAS_TASK_STATUS"` and rejects anything else with `400`. Error shape: `data: { name: "InvalidObjectValueError", predicate, objectValue, allowedValues }`. The error class is exported as `InvalidObjectValueError` so callers can pattern-match instead of string-matching.
- `HAS_STATUS` is intentionally not yet validated — its vocabulary is broader and not pinned. Same approach can be added there later if needed.

### 3. `createClaim` accepts explicit `assertedByKind` / `assertedByNodeId`

- `POST /claim/create` now accepts optional `assertedByKind` and `assertedByNodeId` on the request body. Defaults preserve the historical contract (`assertedByKind: "user"`, `assertedByNodeId: null`).
- Use `"user_confirmed"` when the user explicitly affirmed the assertion (e.g. "yes, remember that I prefer X"); `"assistant_inferred"` when the assistant proactively asserts without direct confirmation (e.g. closing a commitment from inferred signal). Cleanup / dedup / dream passes use `assertedByKind` to decide what to consolidate vs. preserve, so feeding it accurately makes those passes smarter.
- `assertedByNodeId` is only meaningful for participant-provenance claims (transcripts, document authorship). For typical user/assistant claims, leave it unset.
- The previous comment in `lib/claim.ts` claimed the manual API "must NOT accept arbitrary `assertedByKind` from callers" — that constraint is lifted; trusted SDK callers (with their own auth) opt in.

### 4. `getNode` accepts a server-side claim filter

- `POST /node/get` now accepts an optional `claimFilter: { predicates?, statuses? }`. Default behaviour (no filter) is unchanged — only `active` claims are returned.
  - `predicates: [...]` narrows the response to claims with those predicates (subject _or_ object side, same as today).
  - `statuses: [...]` overrides the implicit `active` default. Pass `["active", "superseded"]` to see lifecycle history; pass `[]` (empty array) to drop the status filter entirely.
- Concrete win for Petals' `setCommitmentStatus`: replace `getNode(taskId)` + client-side filtering with `getNode({ taskId, claimFilter: { predicates: ["HAS_TASK_STATUS"] } })`.
- **NEW exports:** `getNodeClaimFilterSchema`, `GetNodeClaimFilter`.

### 5. `createNode` accepts `initialClaims` for atomic bootstrap

- `POST /node/create` now accepts an optional `initialClaims: Array<{ predicate, statement, objectNodeId? | objectValue?, description?, assertedByKind?, assertedByNodeId? }>`.
- Claims are written sequentially after the node insert. If any claim fails (validation, FK, lifecycle), the node is deleted (FK `ON DELETE CASCADE` removes already-created claims) and the original error re-throws — no half-bootstrapped record survives.
- Response now also returns `initialClaimIds: TypeId<"claim">[]` in the order claims were supplied. Empty array when no `initialClaims` were sent, so existing callers see `node` exactly as before plus an empty array.
- Concrete win for Petals' `createCommitment`: collapse the three-call sequence (`createNode(Task)` → `createClaim(HAS_TASK_STATUS)` → `createClaim(ASSIGNED_TO)`) into one `createNode` call where the Task is never observable without its required status claim. Validation errors (e.g. an invalid `HAS_TASK_STATUS` value) surface as `400 InvalidObjectValueError` and the node is rolled back automatically.
- **NEW exports:** `createNodeInitialClaimSchema`, `CreateNodeInitialClaim`.

### Notes on items NOT shipped from the feedback

- **Standalone `resolveTemporalNode` helper** (alternate proposal in feedback #1): not added. `setCommitmentDue` is the right level of abstraction for due dates; if `OCCURRED_ON` / `OCCURRED_AT` need a similar lift later, we'll revisit. Petals should not call `createNode({ nodeType: "Temporal", ... })` directly — Temporal nodes are deduped server-side by `YYYY-MM-DD` label, but that invariant is not part of the public contract. Use `setCommitmentDue` for due dates; for arbitrary date references, file a follow-up.
- **`HAS_STATUS` write-time vocabulary**: deliberately not pinned yet (no canonical enum exists for it the way `TaskStatusEnum` does for `HAS_TASK_STATUS`). If Petals needs this, propose an enum and we'll add it the same way.
- **Generic `batchCreateClaims` endpoint**: skipped in favour of `initialClaims` on `createNode`, which covers the concrete bootstrap case. If a non-bootstrap batching need surfaces (e.g. `setCommitmentDue`-style retract+assert wrappers for other predicates), we'll add a dedicated endpoint with a typed shape rather than a generic batch.

---

## SDK addition — commitments and deterministic dedup

- **NEW SDK method:** `MemoryClient.getOpenCommitments(payload)` → `OpenCommitmentsResponse`. Wraps `POST /commitments/open`. Use this for lifecycle-aware pending/in-progress work; do not infer open work from semantic search.
- **NEW SDK method:** `MemoryClient.dedupSweep(payload)` → `DedupSweepResponse`. Wraps `POST /cleanup/dedup-sweep`. `MemoryClient.cleanup(...)` already runs this internally before LLM cleanup, so call `dedupSweep` directly only for cheap/admin-only exact-label hygiene.
- **NEW exports:** `OpenCommitmentsRequest`, `OpenCommitmentsResponse`, `openCommitmentsRequestSchema`, `openCommitmentsResponseSchema`, plus the existing dedup sweep types from `cleanup`.

---

## SDK addition — orphan node pruning

- **NEW REST:** `POST /maintenance/prune-orphan-nodes` — deterministic maintenance for broken blob-backed sources and evidence-free legacy/entity nodes. It first removes source rows whose blob payload no longer exists, then prunes nodes made evidence-free by that repair. A node candidate has no claims as subject/object/speaker and no aliases; source links alone do not keep it alive. Request: `{ userId, olderThanDays?, limit?, sourceScanLimit?, sampleLimit?, dryRun?, nodeTypes? }`. `dryRun` defaults to `true`; response includes `hasMore` for node batches and `sourceScanHasMore` when the source scan hit its cap.
- **NEW SDK method:** `MemoryClient.pruneOrphanNodes(payload)` → `PruneOrphanNodesResponse`.
- **NEW exports:** `PruneOrphanNodesRequest`, `PruneOrphanNodesResponse`, `pruneOrphanNodesRequestSchema`, `pruneOrphanNodesResponseSchema`.
- Default scanned node types are entity/task-like only: `Person`, `Organization`, `Location`, `Event`, `Object`, `Emotion`, `Concept`, `Media`, `Feedback`, `Idea`, `Task`. Generated/structural node types (`Conversation`, `Document`, `Temporal`, `Atlas`, `AssistantDream`) are excluded unless explicitly passed in `nodeTypes`.
- `MemoryClient.cleanup(...)` now runs orphan pruning first by default with `{ dryRun: false, olderThanDays: 7, limit: 10000, sampleLimit: 0 }`. Pass `pruneOrphanNodes: false` only for diagnostics or if an operator is running the standalone endpoint separately.

---

## SDK addition — `bootstrapMemory`

- **NEW REST:** `POST /context/bootstrap` — same `ContextBundle` shape as MCP `bootstrap_memory`. Request: `{ userId, forceRefresh? }`. Response: `{ sections, assembledAt }`. Cached 6h per user; pass `forceRefresh: true` to bypass.
- **NEW SDK method:** `MemoryClient.bootstrapMemory(payload)` → `ContextBundle`. Bumps the SDK surface — pin to a version that includes it.
- The MCP `bootstrap_memory` tool is unchanged; this just exposes the same data via REST/SDK for hosts that prefer to render the startup bundle server-side rather than letting the model call the MCP tool.

---

## PR 4-iii — Eval harness, observability, placeholder cleanup

**Commits:** `7f5055d`, `36008eb`, `b86ede0`.

### REST

- **NEW:** `POST /maintenance/cleanup-placeholders` — surfaces placeholder `Person` nodes (`nodeMetadata.additionalData.unresolvedSpeaker = true`) older than `olderThanDays` for cleanup-pipeline review. Request: `{ userId, olderThanDays?, limit?, triggerCleanup? }`. Response: `{ placeholderCount, candidatesFound, placeholders, seededCleanupJob, jobId? }`. Surfacing is read-only by default; pass `triggerCleanup: true` to also enqueue an iterative `cleanup-graph` job with the surfaced ids as `seedIds`.

### SDK (`@marcelsamyn/memory`)

- **NEW method:** `MemoryClient.cleanupPlaceholders(payload)` → surfacing payload.
- **NEW exports:** `CleanupPlaceholdersRequest`, `CleanupPlaceholdersResponse`, `cleanupPlaceholdersRequestSchema`, `cleanupPlaceholdersResponseSchema`.

### Server-side observability

No consumer impact, but worth knowing if hosts tail logs from this service:

- Eight structured events now emit as one JSON line per occurrence: `claim.inserted`, `claim.superseded`, `claim.contradicted`, `claim.retracted`, `identity.resolved` (with `decision` + `signal` + `scopeBounded`), `atlas.derived`, `profile.synthesized`, `bootstrap_context.assembled`, `transcript.ingested`. All include `userId` plus event-specific fields. If you ship logs to a downstream sink (Datadog, OpenTelemetry, etc.), you can now consume these directly without parsing free-text log lines.

### Internal: regression harness

A `src/evals/memory/` test harness pins eleven memory stories deterministically. CLI runners: `pnpm run eval:memory` (full suite, JSON + Markdown artifact in `eval-output/`) and `pnpm run eval:identity-thresholds` (calibration sweep). Vitest gate: `RUN_EVALS=1 pnpm run test`. Internal-only — not relevant to host integration but a useful signal that the claims contract is stable across PRs.

### Migration checklist for Petals

No host code changes required for PR 4-iii. If you want to proactively triage placeholder Persons created by transcript ingestion (recommended once you ship transcripts to real users), wire a periodic call to `cleanupPlaceholders({ userId, triggerCleanup: true })` — daily or weekly is fine.

---

## PR 4-ii — Transcript ingestion + userSelfAliases

**Commits:** `b4ac6e1`, `7a13dfe`.

### REST

- **NEW:** `POST /user/self-aliases` — set the labels by which the user appears in transcripts. Request: `{ userId, aliases: string[] }`. Response: `{ aliases: string[] }`. Replaces the full list each call (no granular add/remove). Persisted on `user_profiles.metadata.userSelfAliases`.
- **NEW:** `POST /transcript/ingest` — ingest a multi-party transcript with per-utterance speaker provenance. Request:

  ```ts
  {
    userId: string;
    transcriptId: string;          // stable external id (re-ingest is no-op)
    occurredAt: string;             // ISO date
    scope?: "personal" | "reference"; // default "personal"
    knownParticipants?: { label: string; nodeId: TypeId<"node"> }[];
    userSelfAliasesOverride?: string[]; // overrides stored aliases for this call only
    content:
      | { kind: "raw"; text: string }
      | { kind: "segmented"; utterances: { speakerLabel: string; content: string; timestamp?: string }[] };
  }
  ```

  Response: `{ message, jobId, transcriptSourceId, utteranceCount, resolvedSpeakers, unresolvedSpeakers }`. Job is async — caller must wait for the worker before searching against the new claims.

  Speaker resolution priority: `userSelfAliasesOverride` (or stored `userSelfAliases`) → `knownParticipants` → existing alias system → placeholder `Person` node with `additionalData.unresolvedSpeaker = true`. Placeholder Persons currently accumulate; sweep job lands in PR 4-iii.

### SDK (`@marcelsamyn/memory`)

- **NEW methods:**
  - `MemoryClient.setUserSelfAliases(payload)` → `{ aliases }`.
  - `MemoryClient.ingestTranscript(payload)` → ingestion ack.
- **NEW exports:** `SetUserSelfAliasesRequest`, `SetUserSelfAliasesResponse`, `IngestTranscriptRequest`, `IngestTranscriptResponse`, `userProfileMetadataSchema`.

### Schema additions (additive, no migration impact for consumers)

- `claims.assertedByKind = "participant"` is now reachable in real data (previously rejected by extraction). When you read raw claims, `participant`-kind rows always have `assertedByNodeId` populated — that node is the speaker.
- `sources.metadata` for transcript child rows now carries `speakerLabel: string` and `speakerNodeId: TypeId<"node">`. Optional fields; old conversation/document sources unchanged.
- New source `type` value `"meeting_transcript"` (parent rows of transcripts). Children remain `type: "conversation_message"` and link via `parentSource`.
- `nodeMetadata.additionalData` may carry `unresolvedSpeaker: true` (placeholder Persons created from unresolvable transcript labels) or `isUserSelf: true` (the user's own Person node, bootstrapped lazily on first transcript ingest). Treat these as informational hints.

### MCP — no changes

No MCP tool surface changes in this PR. Transcript ingestion is host-driven (the host decides when a chunk of transcript is "ready"); the assistant doesn't call the ingest API itself.

### Migration checklist for Petals

1. Bump SDK to a build at or after commit `7a13dfe`.
2. If you support meeting/transcript imports in the host UI, wire the new `ingestTranscript` SDK method. Pre-segmented input is the easier path if you already have utterance objects (e.g., from Otter / Granola / Zoom transcripts).
3. Surface a "your aliases" setting in the host so users can register the labels they appear under in transcripts. Persist via `setUserSelfAliases`. The plan recommends defaulting to `[user.displayName, user.email.split('@')[0]]` and letting the user edit.
4. If you render raw claim data anywhere (debug panels, graph viz), be aware `assertedByKind` may now be `"participant"` for transcript-derived claims; render `assertedByNodeId` as the speaker.
5. No backfill required — existing conversation/document sources and claims are untouched.

---

## PR 4-i — Cleanup pipeline rewrite

- `dedupSweep` REST response gains `crossScopeCollisionsSkipped: number` (additive, non-breaking).
- Cleanup pipeline now emits the operation vocabulary `{ operations: [...] }` (`merge_nodes`, `delete_node`, `retract_claim`, `contradict_claim`, `add_claim`, `add_alias`, `remove_alias`, `promote_assertion`, `create_node`). The legacy `{ merges, deletes, additions, newNodes }` proposal shape is gone. Internal-only — no public REST/MCP surface ships cleanup directly today, but if a host invokes it, this is the new payload.
- `mergeNodes` SDK method now throws on cross-scope merge attempts. Catch as `CrossScopeMergeError` if your SDK build re-exports it; otherwise match on `error.name === "CrossScopeMergeError"` or the message prefix `"Cross-scope merge refused:"`.
- `OneHopNode` (returned by `/query/search` `connections` and `/query/graph`) gains additive fields `claimId`, `scope`, `assertedByKind`. Existing callers ignoring unknown fields are unaffected.

---

## PR 3-iii — Card-shaped reads + snake_case MCP tools

**Commits:** `ed2fcf8`, `ff9e6f0`, `af6a15a`.

### REST

- **NEW:** `POST /context/search` returns `{ query, cards: NodeCard[], evidence: ClaimEvidence[] }`. Request: `{ userId, query, limit?, scope?: "personal" | "reference", excludeNodeTypes? }`. Default scope is `personal`. Reference results never blend with personal results in a single response.
- **UNCHANGED:** `POST /query/search` keeps its raw `{ similarNodes, similarClaims, connections }` shape. Use it only for visualization / debugging. Assistant-facing reads should migrate to `/context/search`.
- **UNCHANGED endpoints, NEW optional fields:** `POST /ingest/document` accepts `document.author` and `document.title` (both optional, both `string.min(1)`). They flow into `sources.metadata` and surface on `NodeCard.reference` for reference-scope nodes. Personal-scope ingests may still pass them; they're stored but currently unused for personal cards.

### SDK (`@marcelsamyn/memory`)

- **NEW method:** `MemoryClient.contextSearch(payload)` → `Promise<ContextSearchResponse>`. Bumps the SDK surface — pin to a version that includes it before depending on `cards`/`evidence` in consumer code.
- **NEW exports:** `ContextSearchRequest`, `ContextSearchResponse`, `NodeCard`, `NodeCardCurrentFact`, `NodeCardPreferenceGoal`, `NodeCardRecentEvidence`, `NodeCardReference`, `ContextBundle`, `ContextSection`, `ClaimEvidence`, `BootstrapMemoryRequest`, `GetEntityRequest`, `cardSearchToolInputSchema`. All from the package root.
- **NO breaking renames** in this PR. `querySearch` still works for the raw shape.

### MCP tool surface — **breaking**

The legacy space-named tool is gone. Consumers that registered prompts or hard-coded tool names need to update.

| Removed (old)                                                                   | Add (new)                                                          | Notes                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"search memory"` (returned XML string of raw similar nodes/claims/connections) | `search_memory` (snake_case; returns JSON `ContextSearchResponse`) | Default personal scope; never returns reference-derived cards.                                                                                                                                                                                                                                                |
| —                                                                               | `search_reference` (new)                                           | Reference-scope only. Required when the prompt asks the model to cite curated material rather than the user's own memory.                                                                                                                                                                                     |
| —                                                                               | `bootstrap_memory` (new)                                           | Call **once** at conversation start. Returns the `ContextBundle` (pinned, atlas, open_commitments, recent_supersessions, preferences sections). Cached 6h per user; pass `forceRefresh: true` to bypass. Hosts that already render their own startup section may skip this and tell the model not to call it. |
| —                                                                               | `get_entity` (new)                                                 | Single-entity card lookup by `nodeId`. Use after the model has an id from `search_memory` / `bootstrap_memory` and needs the full picture.                                                                                                                                                                    |

`save_memory`, `list_open_commitments`, `query_day_memories`, `read_scratchpad` / `write_scratchpad` / `edit_scratchpad`, and the `get_node` / `update_node` / `delete_node` tools are **unchanged**.

#### Tool-description text is part of the contract

`bootstrap_memory`, `search_memory`, `search_reference`, `get_entity`, and `list_open_commitments` descriptions are pinned via inline snapshots in `src/lib/mcp/tool-descriptions.test.ts`. The exact strings drive when the model decides to call each tool — if a host fine-tunes routing prompts or system messages, mirror this language so the assistant's behavior stays predictable.

#### Response shapes (MCP)

Old `"search memory"` returned an XML string in `content[0].text`. New tools return JSON-stringified payloads:

- `bootstrap_memory` → `JSON.stringify(ContextBundle)` (sections + assembledAt). Empty sections are omitted.
- `search_memory` / `search_reference` → `JSON.stringify(ContextSearchResponse)` (`{ query, cards, evidence }`).
- `get_entity` → `JSON.stringify(NodeCard)`, or text `"Entity not found"` with `isError: true` if missing.

Hosts that did string-match on the old XML output need to switch to JSON parsing.

### Migration checklist for Petals

1. Bump the `@marcelsamyn/memory` SDK to a build that includes commit `ff9e6f0`.
2. Replace any calls to `MemoryClient.querySearch(...)` used for assistant context with `MemoryClient.contextSearch(...)`. Keep `querySearch` for the visualization layer (graph view, debug panels).
3. If the assistant config registers MCP tools statically, replace `"search memory"` with `search_memory`, and add `bootstrap_memory`, `search_reference`, `get_entity` if you want them available.
4. Update the system prompt / routing rules:
   - Call `bootstrap_memory` once on first user turn (or render its sections server-side and skip the tool).
   - Use `search_memory` for personal recall — never `search_reference` for that.
   - Use `search_reference` only for curated material; render it as "the user has saved …", never as personal facts.
   - Use `get_entity` to fetch a full card when the model already has a node id.
5. If you ingest reference documents (books, papers, manuals) and want them attributed in cards, start sending `document.author` / `document.title` on `POST /ingest/document`. Backfill is unnecessary — old reference docs simply won't have a `reference` field on their cards.

---

## Phase 3-i / 3-ii — Profile synthesis + identity upgrade + Atlas rewrite

**Commits:** `42fcc2b`, `c4eb446`, `3f78288`, `1436046`, `28f1fbe`, `fe0ad01`, `43119f3`.

Mostly internal quality improvements; consumer surface mostly stable.

- `3f78288` — **Atlas is now claim-derived.** REST shape (`POST /query/atlas`) unchanged but content quality changed materially. Consumers caching Atlas output should evict on deploy.
- `1436046` — `(predicate, subjectType)` cardinality axis. No SDK change; consumers reading Task ownership now see at most one current `ASSIGNED_TO` / `DUE_ON` per Task at any time.
- `c4eb446` — Identity resolution rewritten with four-signal trace (canonical label / alias / embedding / claim profile) and is scope-bounded — cross-scope merges no longer happen. Visible only in extraction outcomes; no API change.
- `42fcc2b` — Profile synthesis job rewrites node descriptions from active claims. `nodeMetadata.description` content quality changes; shape is unchanged.
- `28f1fbe`, `fe0ad01` — Internal `ContextBundle` and `NodeCard` synthesis layers. Exposed externally in PR 3-iii.
- `43119f3` — SDK build/exports fix. Pin to a build at or after this commit; earlier builds had missing type re-exports.

---

## Phase 2b — Registry + scope + provenance + tasks foundation

**Commits:** `397724c`, `f65d982`, `34b78ea`, `7df0102`, `e29f49f`, `245f1ce`, `c709e68`, `6f6a58e`, `8c69e9d`, `c8fd55e`, `30f50d1`.

This phase introduced the columns and read paths that PRs 3-iii / 4-\* build on. Several **default-behavior changes** that existing consumers may notice:

### REST

- **NEW:** `POST /commitments/open` — returns the user's currently open Tasks with `HAS_TASK_STATUS in ('pending', 'in_progress')`. Request: `{ userId, ownedBy?, dueBefore? }`. Response: `[{ taskId, label, owner, dueOn, statedAt, sourceId }]`. Use this instead of inferring open work from search hits — the read model is lifecycle-aware.
- **CHANGED (additive but behavior-shifting):** `POST /query/search` default response now **excludes** claims with `assertedByKind = "assistant_inferred"` and **excludes** reference-scope nodes/claims unless explicitly opted in. Existing callers that relied on broader defaults will see fewer results. To restore prior behavior, pass `includeAssistantInferred: true` and/or `includeReference: true`. This is the recommended default — assistant-fabricated content was always low-confidence — but worth knowing if you are doing diff-based regression on search output.
- **CHANGED:** `POST /ingest/document` accepts `scope: "personal" | "reference"`. Default is `personal`; reference-scope ingestion is required for curated material (books, papers) to keep it isolated from personal context.
- **NEW raw-claim columns** visible on `/node/get`, `/node/neighborhood`, `/query/graph`, `/query/timeline`, `/query/search`: `scope`, `assertedByKind`, `assertedByNodeId`, `supersededByClaimId`, `contradictedByClaimId`, `validFrom`, `validTo`. Additive; old callers ignoring unknown fields are unaffected.

### MCP

- **NEW tool:** `list_open_commitments` (description pinned in `tool-descriptions.test.ts`). Use it before answering about "open / pending / in-progress / next / outstanding / completed / abandoned" work. The model is instructed to skip the call if a host already rendered an `open_commitments` section.

### Schema additions

- `claims.scope` (`personal` | `reference`). Defaults to `personal`. All existing rows backfilled.
- `claims.assertedByKind` (`user` | `user_confirmed` | `participant` | `document_author` | `assistant_inferred` | `system`). Backfilled.
- `claims.assertedByNodeId` (nullable, FK to `nodes`). Required when `assertedByKind = 'participant'` (CHECK constraint). Used in PR 4-ii.
- `claims.supersededByClaimId`, `claims.contradictedByClaimId` (nullable, FK to `claims`). Set by lifecycle/cleanup paths.
- New predicates: `HAS_TASK_STATUS` (attribute, single-current-value with supersede), `DUE_ON` (relationship, single-current-value on Task subjects).
- New node type: `Task`.
- `aliases.normalized_alias_text` column with `(userId, normalized_alias_text, canonical_node_id)` unique constraint. Migration is forward-only; existing alias rows backfilled.

### Migration checklist for Petals

1. If any host code reads search/claim output and depends on seeing `assistant_inferred` content, pass `includeAssistantInferred: true` explicitly. Otherwise, no change needed — the new defaults are stricter and safer.
2. If you ingest reference material (books, papers, curated docs), pass `scope: "reference"` on `POST /ingest/document` so it doesn't pollute personal recall.
3. If you render task/commitment UI, prefer `POST /commitments/open` over scraping search results. The endpoint returns lifecycle-aware data.
4. If you render raw claim data anywhere, the new columns above are additive — display them or ignore them; nothing breaks.

---

## Phase 1 — Claims table + typeid rewrite + /claim/\* and /alias/\* routes

**Commits:** `0f0e04d`, `b598d59`, `a4d23fd`, `f5d7181`.

Foundational schema cutover from the old `edges`/`nodes` model to a `claims`/`nodes`/`aliases` model. If you are integrating with a build at or after PR 3-iii (which is the current SDK floor), you already have these. Recorded here for completeness:

- **REMOVED:** `POST /edge/create`, `POST /edge/update`, `POST /edge/delete`, `POST /edge/get`. Calls return 404.
- **NEW:** `POST /claim/create`, `POST /claim/update`, `POST /claim/delete` and `POST /alias/create`, `POST /alias/delete`. Manual write APIs for claims/aliases. The `/claim/create` route hard-codes `assertedByKind = 'user'` and `scope = 'personal'` — manual API callers cannot inject other provenance kinds.
- **Schema:** all entity ids are now `typeid`-prefixed strings (`nod_*`, `clm_*`, `src_*`, `als_*`, etc.). Old numeric ids are gone. Migration `0009` performs the rename + backfill in a single transactional step per user.
- **Extraction:** Phase 2a (`f5d7181`) made the LLM emit `relationshipClaims`, `attributeClaims`, and `aliases` directly. Source-ref threading is via formatted XML; source-scoped replacement makes re-ingestion idempotent. Internal change; the public `/ingest/conversation` and `/ingest/document` request shapes are unchanged.

---
