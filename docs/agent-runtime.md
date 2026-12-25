# Nixio Go-Native Agent Runtime (Harness v4 & Multi-Agent)

This document describes the Go-native Harness v4 and multi-agent orchestrator shipped on `main` (`internal/agent/`, `internal/agent/policy/`, `internal/agent/review/`, `internal/agent/session/`, `internal/agent/orchestrator/`, `internal/provider/`, `internal/appcore/`, `internal/ui/agent_dock.go`).

## 1. Execution Lifecycle & State Machines

- **RunState (`orchestrator`):** `created` → `planning` → `queued` → `running` → (`paused` | `waiting_children` | `waiting_approval` | `aggregating`) → terminal (`awaiting_review`, `completed`, `failed`, `capped`, `canceled`, `stale`, `interrupted`).
- **AgentState:** `spawned` → `queued` → `running` → (`waiting_tool` | `waiting_approval` | `waiting_dependency`) → terminal (`completed`, `failed`, `canceled`, `capped`, `interrupted`).
- **TaskState:** `pending` → `ready` → `claimed` → `executing` → (`verified` → `returned` | `failed` | `skipped` | `canceled`).
- **TurnState (`agent.RunTurn`):** `preparing` → `contacting` / `streaming` → `executing_tools` → (`awaiting_review` | `completed` | `capped` | `stalled` | `stopped` | `stale` | `failed`).

Exhausting `maxSteps` while the model is still issuing tool calls never reports false `completed`; it returns `StateCapped` (`StopReason: "max_steps"`). Switching or closing a project cancels active runs and fences publication on `(ProjectID, Generation)`.

## 2. Layered Prompt Builder & Built-in Roles

`agent.BuildHarnessV4Prompt` composes prompts from versioned trusted layers (`LayerPromptVersion = "4.0"`) with strict escaping of untrusted project/OCR/subagent data:

1. `[TRUSTED CORE]` — factual tool grounding, zero fabricated dialogue/IDs/observations.
2. `[POLICY]` — effective permissions, allowed tool set, run identity, revision, budget, untrusted-data boundary.
3. `[ROLE CONTRACT]` — scoped objective, stable page/box IDs, allowed tools, limits, deliverable format.
4. `[COORDINATION]` — single-agent default, bounded delegation, conflict exposure, user-only approval.
5. `[OUTPUT]` — concise user summary + verifiable evidence without hidden chain-of-thought.
6. `[UNTRUSTED CONTEXT]` — source-labeled, content-hashed escaped data blocks.

Eight built-in role contracts are supported: `coordinator`, `planner`, `translator`, `lettering`, `ocr_inspector`, `cleanup`, `qa`, and `export_auditor`.

## 3. Budgets, Concurrency & Rate Limiting

- **Desktop-safe defaults (`DefaultRunBudget`):** `MaxAgents: 6`, `MaxConcurrent: 2` (global supervisor cap `4`), `MaxDepth: 1` (hard ceiling `2`), `MaxProviderCall: 40`, `MaxStepsPerAg: 8`, `MaxWallTime: 5m`.
- **Shared rate limiting (`internal/provider/ratelimit.go`):** per-`(provider, endpointHandle)` rate limiter honors `Retry-After` headers across concurrent agents.
- **Race-safe budget reservation (`TokenLedger`):** atomic `Reserve`/`Reconcile`/`Release` prevents concurrent agents from overshooting configured token or call budgets and tracks `UnknownUsageCalls` honestly when providers omit usage.

## 4. Approvals, Review Queue & Undo

- Single-agent mode is the default; **AI Crew (`Nhóm AI`)** is opt-in with 3 presets: **Translate** (`translate`), **Letter & QA** (`letter_proof`), and **Full Chapter** (`full_chapter`), all ending with a zero-API deterministic QA pass.
- Risky/destructive operations wait on an inline Gio **Approval Card** (`Allow Once` / `Deny`) bound to an immutable `ArgsDigest`; child agents cannot self-approve.
- Proposed edits stage into versioned `review.ReviewBatch` entries (`ReviewQueue`), showing operation counts, conflict counts, and stale-revision warnings. Accepting commits all selected edits as **one atomic Undo transaction** (`ErrNoOp` with zero history if nothing applies).

## 5. Persistence, Recovery & Privacy

- Checkpoints save atomically (`0600` temp+fsync+rename, schema v1 + SHA-256) under `<UserDataDir>/agent-runs/<runId>.json` containing metadata and pending patch sets only — **never** raw page images or API keys.
- Startup transitions active crash states to `interrupted` without automatic paid replay. Users can inspect/restore pending proposals for the matching project, clear logs, or export redacted JSON diagnostics (`ExportRedactedDiagnostic` strips dialogue, paths, and credentials).
- Oversized tool outputs spill into `(ProjectID, RunID)`-scoped `SpillStore` with secret redaction and UTF-8-safe truncation.

## 6. Provider Compatibility Matrix

| Provider | Adapter / Endpoint | Tool Schemas | Streaming | Reasoning Effort | Verification |
|---|---|---|---|---|---|
| **Gemini** | `generateContent` (`functionCall` / `functionResponse`) | Compiled JSON Schema (`CompileGeminiTools`) | Non-stream verified (`ExecuteJSON`) | Model-capability mapped (`SupportsReasoningEffort`) | Local `httptest` / offline golden & Wave E tests |
| **OpenAI-compatible / Local LLM** | `chat/completions` (`tool_calls`) | Compiled JSON Schema (`CompileOpenAITools`) | Full SSE `openAIStreamAssembler` (multi-index fragments, Unicode, usage, `ErrStreamTruncated`) | Capability mapped (`o1`/`o3`/`o4`/`gpt-5`/`deepseek-r1`/`deepseek-v4`) | Local `httptest` non-stream + stream + `FuzzOpenAISSEAssembler` |
| **Anthropic Claude** | `messages` (`tool_use` / `tool_result` + `thinking`) | Compiled JSON Schema (`CompileAnthropicTools`) | Non-stream verified (`ExecuteJSON`) | Capability mapped (`claude-3-7+`, `claude-4+`) | Multi-turn `httptest` contract test (`TestH05AnthropicMultiTurnToolUseAndResult`) |
| **OpenAI Responses API** | `responses` | Capability-aware transport | Transport streaming supported | Capability mapped | Transport & capability tests (`internal/provider`) |

*Note:* Default CI runs strictly against local `httptest` servers and deterministic offline fixtures (zero paid live API calls). Live provider verification requires user-supplied credentials in OS Keyring or session-only memory vault.
