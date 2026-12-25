# ADR-002: Go-Native Harness v4, Multi-Agent Orchestrator & Centralized Permission Boundary

- **Status:** Accepted (Experimental on Go-native `main`; Electron `v1.4.4` remains public stable)
- **Date:** 2026-12-25
- **Supersedes:** Inline heuristic permission checks in Harness v3 `internal/agent`

## Context

Post-PR #229 audit (`e4fc26b`) identified structural limits in the Go-native Harness v3 runtime:
1. Review diffs only tracked 4 box fields (`Text`, `Size`, `Font`, `Color`) and overwrote `Controller.pendingReview` on subsequent turns.
2. `SendAIMessage` ran synchronously on the Gio event loop and dereferenced `snap.Project.Settings` without a nil-project guard.
3. Stale turns from Project A could finish after switching to Project B if `IsStale()` was not re-checked at publication.
4. Tool schemas were not compiled into typed provider JSON Schemas; OpenAI SSE streaming did not assemble fragmented `delta.tool_calls` or detect truncated streams; Anthropic lacked full `tool_use`/`tool_result` multi-turn correlation.
5. No supervised concurrency, DAG coordination, scoped spill isolation, or durable crash-recovery checkpoints existed for multi-page manga workflows.

## Decision

### 1. Single Centralized Policy Engine (`internal/agent/policy`)
- Every tool invocation in both `agent.Session.ExecuteCall` and `agent.RegistryExecutor.Execute` routes through `policy.Evaluate(Request, EffectivePolicy)`.
- Four user-facing modes (`ask`, `plan`, `propose`, `apply`) map deterministically to capability flags.
- Spawned child agents receive `policy.Intersect(parent, requested)`, mathematically preventing privilege escalation (write, direct apply, network, image upload, depth, tool allowlist, or page scope).
- Risky/destructive or web-tainted mutations require a single-use `ApprovalToken` stored in `ApprovalStore`, bound to `(RunID, AgentID, ToolName, ArgsDigest, Scope, BaseRevision)` with expiry and `GrantedBy == "user"`. Non-user approvers, mutated arguments, replays, and re-asking denied actions are rejected.

### 2. Typed Patch Operations & Versioned Review Queue (`internal/agent/review`)
- `PatchOp` captures exact typed `before`/`after` JSON payloads for all 25 box fields (preserving float64 precision), `OpAddBox`, `OpDeleteBox`, `OpAddRetouchStroke`, `OpUpdateLayer`, `OpRecordQA`, and `OpSetSetting`, keyed by stable `(PageID, EntityID)` so page reorders never corrupt target resolution.
- `AggregateProposals` merges outputs from multiple concurrent agents in a deterministic, completion-order-independent manner: identical operations deduplicate, disjoint fields merge, and incompatible edits on the same `(PageID, EntityID, Kind, Field)` surface as an explicit unresolved `ConflictGroup` (never silently overwritten).
- `ReviewQueue` queues versioned `ReviewBatch` records per project rather than overwriting prior unreviewed batches. `ApplyBatch` enforces `(ProjectID, ProjectGeneration)` fencing, locked-layer checks, manual-edit conflict preservation, single-step atomic Undo, and returns `document.ErrNoOp` with zero history entries when 0 operations apply.

### 3. Supervised Multi-Agent Orchestrator & COW Snapshots (`internal/agent/orchestrator`)
- `Supervisor.BeginRun` executes validated acyclic `TaskDAG` runs asynchronously behind bounded per-run (`MaxConcurrent`, default 2) and global (`GlobalConcurrent`, default 4) semaphores, with hard depth caps (default 1, hard ceiling 2) and parent-to-child context cancellation trees.
- Child agents clone only lightweight page/box metadata via copy-on-write (`ImageBytes` slices share the immutable base backing array — verified zero byte duplication in `BenchmarkMultiAgent50PagesCOW`).
- Inter-agent messages flow through a bounded, schema-validated `Mailbox` carrying untrusted-data framing (`UntrustedData: true`), blocking prompt-injection policy overrides.

### 4. Scoped Spill Isolation & Atomic Checkpoints (`internal/agent/session`)
- Oversized tool outputs spill into `SpillStore` scoped by `(ProjectID, RunID)` with secret redaction, UTF-8-safe rune truncation, and bounded LRU/TTL retention; cross-run or cross-project recall returns `ErrForeignRun`.
- `JournalStore` persists secret-free, SHA-256 checksummed run metadata and pending patch sets via atomic `0600` temp+fsync+rename writes. On startup, incomplete runs transition cleanly to `interrupted` without automatic paid replay, and `ExportRedactedDiagnostic` omits dialogue text, local paths, and credentials.

## Consequences

- **Positive:** Manual offline editing remains immediate and responsive; provider delays never freeze Gio frames; multi-agent workflows (Chapter Crew, Translation Duel, deterministic local QA, selective repair) share one auditable review and Undo pipeline.
- **Trade-offs:** 19 legacy tools tied to UI viewport/selection bridges, live KTR1 image calls, or outbound web access remain explicitly `StatusUnavailable` (`ERR_TOOL_UNAVAILABLE`) until safe native adapters exist.
- **Rollback:** Legacy Electron `v1.4.4` (`src/`, `desktop/`, `native/`) is untouched and passes `REQUIRE_NATIVE=1 npm test` (1782/1782) and `npm run eval:agent` (35/35).
