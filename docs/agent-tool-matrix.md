# Nixio Go-Native Agent Tool Matrix

Authoritative counts queried directly from the production `appcore.NewController` registry (`agent.NewRegistry()` + `orchestrator.RegisterOrchestrationTools`):

- **Total registered tools:** **84**
- **Active implemented tools:** **65** (`56/75` canonical tools + `9` orchestration/runtime tools)
- **Explicitly unavailable tools:** **19** (advertised as `StatusUnavailable`; direct calls return typed `ERR_TOOL_UNAVAILABLE`, never dummy `{ok:true}` stubs)

Every active tool compiles typed JSON Schema definitions (`internal/agent/schema.go`), validates required/typed arguments before mutation (`BAD_ARGS`), and routes through centralized `policy.Evaluate` (`internal/agent/policy/`).

## 1. Orchestration & Runtime Tools (11 Supervisor-Backed Handlers)

Two canonical inspection tools (`inspect_task_queue`, `inspect_resource_budget`) were upgraded from `StatusUnavailable` to real Supervisor-backed handlers, and nine new orchestration/runtime tools were added:

| Tool | Category | Scope | Schema / Guards | Verification |
|---|---|---|---|---|
| `list_agents` | `read` | Run-scoped | Lists active/completed agents & states for `runId` | `orchestrator_test.go` |
| `inspect_agent` | `read` | Run-scoped | Returns single agent record; rejects foreign `runId` (`FOREIGN_RUN`) | `orchestrator_test.go` |
| `cancel_agent` | `coord` | Run-scoped | Cancels one child agent without killing sibling tasks | `orchestrator_test.go` |
| `send_agent_message` | `coord` | Run-scoped | Bounded anti-injection `Mailbox`; blocks cross-run & overflow | `orchestrator_test.go` |
| `get_task_graph` | `read` | Run-scoped | Returns DAG tasks, dependencies, and states | `orchestrator_test.go` |
| `get_task_result` | `read` | Run-scoped | Returns verified task result, evidence, and patch summary | `orchestrator_test.go` |
| `merge_agent_proposals` | `read` | Run-scoped | Runs deterministic `AggregateProposals` preview without commit | `orchestrator_test.go` |
| `checkpoint_run` | `read` | Run-scoped | Saves atomic checksummed secret-free checkpoint to `JournalStore` | `orchestrator_test.go` |
| `inspect_provider_capabilities` | `read` | Global | Queries `provider.ResolveModelCapabilities` (no brand guessing) | `orchestrator_test.go` |
| `inspect_task_queue` *(canonical)* | `read` | Run-scoped | Live Supervisor DAG queue counts (`ready`/`executing`/`returned`/`failed`) | `orchestrator_test.go`, `eval_test.go` |
| `inspect_resource_budget` *(canonical)* | `read` | Run-scoped | Live `TokenLedger` + `RunBudget` usage & `UnknownUsageCalls` | `orchestrator_test.go`, `eval_test.go` |

## 2. Canonical Active Tools (54 Base Handlers in `internal/agent`)

- **Project & Dialogue Read (`read`, 29 tools):** `get_project_state`, `list_chapter_pages`, `list_boxes`, `search_chapter_text`, `query_terminology`, `read_script_excerpt`, `list_todos`, `inspect_style_guide`, `lint_chapter`, `inspect_qa_review`, `inspect_translation_memory`, `recall_tool_output` *(scoped to `(ProjectID, RunID)` via `session.SpillStore`)*, `inspect_fonts`, `inspect_webtoon_slices`, `inspect_comic_layout`, `inspect_dialogue_order`, `inspect_balloon_tails`, `inspect_glossary_coverage`, `inspect_speaker_consistency`, `inspect_box_collisions`, `inspect_export_preflight`, `inspect_chapter_readiness`, `inspect_project_health`, `inspect_translation_delta`, `plan_export_dry_run`, `inspect_handoff_contents`, `propose_lettering_variants`, `inspect_reading_rhythm`, `inspect_continuity_board`, `propose_balloon_tail`, `plan_style_blueprint`, `inspect_accessibility_proof`, `build_support_diagnostic` (33 read tools including `list_todos`, `recall_tool_output`, `build_support_diagnostic`).
- **Planning (`plan`, 2 tools):** `set_plan`, `update_todo`.
- **Draft-Staged Mutations (`write`, 19 tools):** `update_box`, `create_box`, `delete_box` *(approval + destructive)*, `replace_box_text_exact`, `replace_chapter_text` *(approval)*, `autofit_page`, `align_boxes`, `distribute_boxes`, `apply_style_preset`, `update_glossary`, `update_layer`, `add_layer`, `remove_layer` *(approval + destructive)*, `add_retouch_stroke`, `update_style_guide`, `record_qa_decision`, `nudge_boxes`, `rotate_box`, `place_unplaced_lines`.

*Proof tests:* `TestOfflineGoldenCorpus35CasesRealRunner`, `TestEvalRunnerFailsOnDeliberatelyWrongExpectations`, `TestHonestToolMatrixSchemaValidationAndMultiPageLockIsolation`, `TestExtendedAgentToolsBehaviorLockAndValidation`, `TestWaveE15ScenariosRealTransportAndNoMockFallback`, `TestH03SchemaCompilationAndH06StepCap`, `TestH09ScopedSpillIsolationAndRedaction`.

## 3. Explicitly Unavailable Tools (19 Tools — `ERR_TOOL_UNAVAILABLE`)

These tools remain intentionally disabled until safe Go-native UI/KTR1/network adapters are implemented and verified:

| Group | Count | Tool Names | Reason |
|---|---:|---|---|
| **Canvas / UI / History Bridge** | 7 | `inspect_page_image`, `inspect_editor_state`, `read_edit_history`, `undo_last_ai_apply`, `inspect_canvas_viewport`, `select_boxes`, `preview_compare_split` | Requires explicit consent & bounded Gio viewport/history bridge |
| **Live KTR1 Image / OCR Agent Bridge** | 6 | `run_ocr`, `adjust_cleanup_mask`, `detect_bubbles`, `inspect_cleanup_quality`, `inspect_page_tone`, `inspect_scan_geometry` | Live KTR1 OCR & Redraw work in Gio UI/appcore (`RunPageOCR`, `PreviewPageRedraw`), not yet bridged as autonomous agent tools |
| **Appcore / Workflow Inspection Bridges** | 4 | `inspect_source_import_plan`, `inspect_ocr_review`, `propose_layout_scenario`, `inspect_recipe_replay` | Pending direct read-only appcore state bridge into tool executor |
| **Optional Outbound Web** | 2 | `web_search`, `fetch_url` | Disabled by default for offline safety & SSRF protection; offline editing never depends on them |
