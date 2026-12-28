# Agent harness contracts (frozen for the feat/agent-workspace-refactor swarm)

Status: FROZEN at f5ddae8 + swarm process commits. Any change to this file is a contract
change: it requires orchestrator review, characterisation tests updated in the same slice,
and a note in SWARM_STATE.md. Consumers may rely on these shapes; writers must not redefine
them locally. Verified against source at f5ddae8; file:line references are to that SHA.

## 1. Module boundaries

- `src/controllers/chat.js` keeps exporting `setupChat({...})` as the single assembly point
  (signature at chat.js:152). Extracted modules must not change that export signature during
  the transition; a thin compatibility layer stays until the old path is removed and verified.
- Pure logic lives in `src/<module>.js`; DOM and wiring in `src/controllers/`; IPC/main in
  `desktop/`; strings in `locales/`. Controllers receive dependencies via one object, never
  import `src/main.js`, and keep no state outside the injected `shared`/`state`.
- No new global event bus. The single event flow is `runAgentTurn({ onEvent, recorder })` →
  timeline reducer (`src/agent-timeline.js`) → DOM, plus `createTurnRecorder` for replay.

## 2. Run identity (captured on send, pinned for the whole run)

Fields a run MUST pin at send time (brief 03.B): `projectId`, `conversationId`, `runId`,
`reviewSessionId`, target data version (project revision via `getProjectRevision`),
page/frame/layer IDs, `mode`, `scope`, provider/model, effort, permissions, effective budget.

- Derivation (P1-7 F-2): every new conversation mints `createConversationId(projectId)` =
  `conv_${projectId || "unsaved"}_${uuid}` (`crypto.randomUUID()`, base36/time fallback), stored
  on `agent-session` and exposed via `session.getConversationId()`. `runIdentity.conversationId`
  (chat.js `runIdentity` block) reads `session.getConversationId()`, so follow-up prompts and
  capped-turn continuations of the same conversation keep one id while two conversations in the
  same project never share one. `projectId` itself is still pinned separately per run.
- Storage versioning (`CHAT_SESSION_VERSION = 1` in `src/chat-storage.js`): active session entries
  in `khung-thoai-chat-sessions` keep the per-projectId slot and gain additive `version` and
  `conversationId` alongside `{ history, todos, updatedAt }`. Archive entries in
  `khung-thoai-chat-archive` keep their archive-local `id` (`conv-<base36>-<index>`), `{ title,
  history, updatedAt }` and gain additive `version` and `conversationId`. `agent-session` passes
  its current `conversationId` on every session save (`saveSession`/`saveTurnSession`) and archive.
- Lifecycle: `clearSession` ("New conversation") archives the open transcript under its current
  `conversationId` and mints a fresh one. `restoreConversation` (archive reopen) takes
  `{ history, conversationId }` via `takeProjectConversation(..., { withMeta: true })`, archives the
  outgoing conversation with its own `conversationId`, restores the target's `conversationId`,
  writes it to the active session slot, and subsequent turns continue under it. `loadSession`
  (project switch reopen) restores the active slot's stored `conversationId` (or mints a fresh one
  when the slot is empty).
- Migration and rollback: records with no `version`/`conversationId` read cleanly. A legacy active
  record without `conversationId` migrates on read to deterministic `conv_<projectId>`; a legacy
  archive entry without `conversationId` migrates to `conv_${projectId}_${archiveEntryId}` (stable,
  non-colliding). Legacy `takeProjectConversation(projectId, id, storage)` without options still
  returns the plain `history` array (or `null`); `{ withMeta: true }` opts into the metadata object.
  Rollback is lossless because storage keys and `{ history, todos, updatedAt }` layout are unchanged:
  pre-P1-7 readers ignore `version`/`conversationId` on both active and archive entries.
- Unsaved projects: falsy `projectId` (`null` or `""`) never writes session or archive records;
  `loadSession` on switch replaces in-memory `history` and mints a fresh `conversationId`, so two
  unsaved projects never share history or `conversationId`. Falsy origins scope to `conv_unsaved_`
  plus their unique discriminator, never a shared `conv_default`. Legacy `conv_<projectId>` and
  `conv_default` records remain readable by the storage APIs above.
- A → B switching mid-run: the turn keeps writing to its origin `turnProjectId`
  (chat.js:2817); `syncProjectSession` defers while a turn is active and flushes in `finally`
  (chat.js:2406, :3124). Async callbacks must check run validity (`isStale` → STALE_RUN,
  agent-harness.js:80-84) before touching UI or state.
- F-1 origin-project invariant: `resolveTurnProject()` returns the exact pinned `turnProjectId`
  for the whole active turn (tracked by an explicit turn-active flag, since `null`/`""` are valid
  unsaved origins, not "no turn"); `turnProjectId ?? getProjectId()` fallthrough during a turn is
  forbidden. When that origin `projectId` is falsy, persistence for the run is skipped and stays
  memory-only: `saveTurnSession` returns `false` without calling storage (session history and
  todos), `persistRecord` does not call `replay.save` (no replay turn record), and `recordDecisions`
  during the turn updates only the in-memory rejection log. No session, replay, or rejection write
  for a run may land in a project other than that run's origin `projectId`. At turn end the panel
  still flushes deferred sync (or syncs when `startedIn !== state.projectId`) so the open
  destination project's own transcript replaces the unsaved turn on screen.

## 3. Event contract (single flow: harness/pipeline → onEvent → reduceTimeline → DOM)

Harness-emitted event types (src/agent-harness.js): `compacted`, `usage`, `budget`,
`assistant`, `pruned`, `step`, `delta`, `retry`, `guard`.
Pipeline-emitted event types (src/agent-pipeline.js): `tool_start`, `tool_end`.
Timeline reducer cases (src/agent-timeline.js:156): `step`, `todos`, `tool_start`,
`tool_end`, `retry`, `guard`, `compacted`, `pruned`, `budget`, `usage`.

Frozen status vocabularies:
- `timelineStatuses` = running, completed, stalled, capped, budget, cancelled, failed
  (agent-timeline.js:15). Each run ends exactly once.
- `toolRowStatuses` = pending, running, ok, error, denied, cancelled, timed_out, skipped,
  interrupted (agent-timeline.js:16).
- `TURN_RECORD_STATUSES` = running, completed, stopped, failed, budget, capped, stalled
  (agent-replay.js:21). `TURN_RECORD_VERSION = 1` (agent-replay.js:17).
- Pipeline error codes (agent-pipeline.js:6-14): TOOL_ABORTED_BEFORE_DISPATCH,
  TOOL_APPROVAL_REJECTED, TOOL_APPROVAL_UNAVAILABLE, BAD_ARGS, TOOL_TIMED_OUT,
  TOOL_SKIPPED_BUDGET, TOOL_DUPLICATE_CALL_ID. Dispatch is fail-closed for unknown tools
  (tool-registry.js:365).

Run execution state, proposal review state, and dock display state are three separate
concerns (brief 03.A): closing the dock does not stop a run or lose a draft; a
tool-approval-pending / answer-pending state exists only while a real request waits; after
the model finishes, review can still be open.

## 4. Tool metadata schema (tool-registry.js is the single metadata source)

Descriptor shape (documented at tool-registry.js:1-22, validated in normalizeTool):
`{ name, title, description, parameters (JSON-schema object), category, group, timeoutMs,
outputBudget, isConcurrencySafe, requiresApproval(args), direct, forceManualReview,
previewSupported, environments, userConfigurable, sandbox: { network, dom, host }, run }`.

- `TOOL_CATEGORIES` = read, write, web, meta, plan, interaction (tool-registry.js:24).
- `TOOL_GROUPS` = inspect, lettering, translation, cleanup, layout, layers, qa, web, control
  (tool-registry.js:25).
- `TOOL_ENVIRONMENTS` = web, desktop; `TOOL_HOST_HOOKS` = askUser, ocr, undoReview.
- Defaults: DEFAULT_TOOL_TIMEOUT_MS = 12000, DEFAULT_TOOL_OUTPUT_BUDGET = 9000
  (tool-registry.js:34-35). timeoutMs 0 = waits for a human.
- The same table drives dispatch, the model-visible tool list, and the tool management
  screen. Schema validation (`validateToolArgs`, tool-registry.js:236) runs before dispatch;
  approved parameters are frozen (`deepFreezeSnapshot`, agent-pipeline.js:16); scope and
  permissions are re-checked before writes. Only reads declared `isConcurrencySafe` run in
  parallel (maxParallel = 4, clamped 1-8); dependent writes serialise; result order is
  preserved. Missing metadata or undetermined scope → refuse the write with an actionable
  reason.
- Tool groups already split out: `src/agent-canvas-tools.js`, `src/agent-manga-tools.js`,
  `src/agent-nextgen-tools.js`; remaining bundled groups inside `createAgentTools`
  (src/agent-tools.js:192) are split by domain in Phase 1 without changing descriptor shapes.

## 5. Mode contract (src/agent-composer.js, re-exported from controllers/chat.js; P1-3 moved the definition site, shape unchanged)

`agentModes` = ask, edit, agent, plan; persisted as `khung-thoai-agent-mode`.
- ask: read-only (allowEdits false).
- edit: proposals only within a clearly resolved scope.
- plan: read-only exploration; plan approval required before execution.
- agent: multi-step under current policy.
Plan approval, tool-call permission, and applying changes are three different decisions.
No additional mode set may be layered on top.

## 6. Budget contract (agent-harness.js:29-41)

- HARD_MAX_STEPS = 24, HARD_MAX_TOOL_CALLS = 100.
- EXECUTION_BUDGET_PRESETS: compact 6/20, balanced 10/40, thorough 18/80 (steps/toolCalls).
- `resolveExecutionBudget({ preset, maxSteps, maxToolCalls })` clamps to the hard caps;
  default preset "balanced". Pinned by test/agent-harness-budget.test.js (swarm SM-1).
- Other frozen caps: reviewConfirmThreshold = 20 (agent-review.js:836); TURN_RECORD_LIMITS
  steps 24 / tools 80 / events 160 (agent-replay.js:25); history slice(-20)
  (agent-harness.js:594); rejection log limit 120 (agent-review.js:720); maxRetries = 2
  (llm-retry.js:88).

## 7. Cancellation contract

Stop → `activeController.abort()` (chat.js:3146) → signal checked in harness `checkActive`
(agent-harness.js:238) → `provider.callStep` → `executeToolBatch` (unstarted calls skipped
with TOOL_ABORTED_BEFORE_DISPATCH, agent-pipeline.js:203-212) → per-tool `fuseSignals`
(AbortSignal.any with per-tool timeout, agent-pipeline.js:33). Late deltas are dropped;
resources clean up in `finally`; pending promises settle exactly once. Tasks without
physical cancellation are reported as such — already-happened side effects are never claimed
as rolled back. Retry/Continue must keep web-source traces, refusals, and completed
operations; a write command whose result is undetermined is never resent without a state
check.

## 8. Review contract (agent-review.js)

- `createReviewSession({ turnId, projectId, pages, at })` (agent-review.js:347) owns staged
  changes; write tools stage into the session via `tools.beginReview` (agent-tools.js:2273),
  they do not mutate live state (pinned by test/agent-review.test.js:165,:242).
- Apply path: `applyAcceptedChanges` (agent-review.js:635) + one `checkpoint` per successful
  apply batch (chat.js:1495); an empty batch creates no checkpoint. Undo restores exactly the
  applied batch (token-scoped, pinned by test/chat-controller.test.js:824,:850) and must not
  undo over manual operations that arose after the batch.
- Before apply: verify correct project, ID, original value, locked layers. A conflicting item
  preserves the manual edit and allows re-review. `rejectOthers` and the refusal-memory path
  (`recordRejections`/`isRejectedChange`, agent-review.js:696-746) keep their current
  semantics; bulk actions state their target set and never silently drop hidden items.
- Review UI selecting a row highlights the frame on canvas and vice versa without changing
  the running scope; temporary markers only — no layer/image/Undo-stack modification.

## 9. Provider / secrets contract (unchanged boundaries)

- Provider calls are built in main; renderer sends only provider/operation/model/payload/
  endpoint/timeoutMs; keys stay in main via safeStorage; `trusted()` + IPC allowlist + CSP +
  sandbox unchanged (AGENTS.md §2). No keys, headers, base64 images, private prompts, or raw
  payloads in logs, exported replays, screenshots, or error reports. Replay uses filtered,
  bounded data and never re-executes writes (agent-replay.js redaction + REPLAY_BLOCKED_CODES).
- model-config / provider-registry / provider-bridge / reasoning-effort stay shared modules;
  no second model-configuration store or second picker bar. The picker shows only the
  endpoint's real capabilities; unsupported effort fields are never sent; mid-run model
  changes apply to the next run only.
- Web-taint write gate, bulk-operation confirmation, disabled tools, per-environment limits,
  ID deduplication, A/B/C loop guards, bounded retry, context overflow handling,
  spill/recall_output, budget and accounting all keep current behavior.

## 10. Acceptance fixture (finish line)

Page-12 three-frame scenario, replayable in tests with the simulated provider only
(scripts/agent-eval.mjs:116 createSimulatedProvider pattern): select three frames on page 12
→ Ctrl/Cmd+I → "Shorten the dialogue so it fits the bubble, keep the forms of address and
the font size unchanged" → sender sees which three frames, which model, which scope →
proposal rows show old and new text on the correct bubbles including overflow → keep two,
drop one → apply exactly two with one confirmation → one undo restores exactly those two →
no change to font size, layers, background image, or the fourth frame → switching pages
midway does not retarget. Built as characterisation tests in Phase 0 before any refactor.
