# SWARM_STATE.md — Nixio agent harness refactor & AI workspace redesign

System of record for the swarm run. Updated after every merge and at least every 30 min.
Orchestrator: Mistral Vibe / mistral-5-0-flash (thinking=max, mode=auto-approve, runtimeMode=full-access).
Integration branch: `feat/agent-workspace-refactor` (== main @ f5ddae8 at run start).

---

# FINAL HANDOVER — Phase 3 complete (thread 4, 2026-12-25T~16:50Z)

## What the user can do right now

The refactored agent harness and redesigned AI workspace dock are integrated on
`feat/agent-workspace-refactor` @ `2f820af` (local only — nothing pushed, no PR opened).
To try it: check out the branch, `npm ci && npm run build`, then run the app. The page-12
three-frame scenario (select 3 frames → Ctrl/Cmd+I → shorten dialogue → review old/new on
correct bubbles → keep 2, drop 1 → apply exactly 2 with one confirmation → one undo restores
exactly those 2 → page switch does not retarget) is pinned green by
`test/agent-acceptance-page12.test.js` (5/5 pass).

## Final gate (orchestrator-run at 2f820af)

| Check | Result |
|---|---|
| npm test | **1947 tests / 1900 pass / 0 fail / 47 pre-existing skips** ✓ (run-start baseline: 1782/1735/47/0; +165 tests added by the swarm, all passing) |
| npm run build | exit 0, 641ms ✓ (pre-existing >500kB agent-chunk warning only) |
| npm run eval:agent | **35/35 cases passed** ✓ |
| npm run test:coverage | **83.86% total** (floor 25%); chat.js 80.32%; all 6 extracted modules 100% lines ✓ |
| git diff --check | exit 0 ✓ |
| Independent verifier reproduction | Same numbers independently reproduced by fresh Mistral verifier at 13bc34a ✓ |

## Phase 3 verification summary

**Technical verifier** (fresh Mistral 5 Flash Max, read-only, worktree-isolated, read diff+spec
directly, reran all checks): **0 MATERIAL, 3 MINOR, 3 PASS** across 6 lenses.
- Lens A (P1-2 unguarded acquire): PASS — theoretical non-issue (synchronous guard path)
- Lens B (P1-4 falsy frame-handle): PASS — theoretical non-issue (W3C spec: rAF never returns 0)
- Lens C (history-labels scan gap): MINOR → FIXED in P3-F2 (4880318)
- Lens D (IME keyCode 229): MINOR → FIXED in P3-F2 (4880318), pre-fix red proof
- Lens E (P2-4a deviations): MINOR — accepted, documented (effort hidden at 300px, no JS popover-flip)
- Lens F (finish-line scenario): PASS — 5/5 acceptance tests drive real setupChat→harness→registry→review→apply

**Frontend/UX reviewer** (Mistral 5 Flash Max replacing quota-blocked Hy): **2 MATERIAL, 6 MINOR, 2 COSMETIC**.
- MATERIAL-1/2 (hardcoded VI aria-labels): FIXED in P3-F1 (cb2693e + glue d3bd818)
- MINOR: 3 more i18n aria gaps (FIXED in P3-F1), hardcoded "Tools"/"Think" (FIXED in P3-F1),
  visual token deviations (pre-existing, deferred), textarea focus outline (valid pattern, deferred),
  global Ctrl+I IME guard (edge case, deferred)
- COSMETIC: .chat-jump shadow, nested bordered diffs (deferred)

**Hy 4.1 Flash review**: QUOTA-BLOCKED (second quota event of the run, ~15:43Z). Recorded per
Artur's standing decision; replaced by fresh Mistral frontend reviewer. Hy wrote zero slices and
reviewed zero slices this run.

## Swarm accounting

### Slices by model (integrated, gate-passing)

| Model | Slices | Count |
|---|---|---|
| Kimi K3.2 Flash Max (Codebuddy) | SM-1, CH-1, CH-2, CH-3, P1-1, P1-6, P1-7, P1-7b, F-10 | 9 |
| Mistral 5 Flash Max | P1-2, P1-3, P1-4, P1-5, P2-1, P2-2, P2-3, P2-4a, P2-4b, P3-F1, P3-F2 | 11 |
| Hy 4.1 Flash free (OpenCode) | none (quota-blocked on both attempts) | 0 |

### Quota events and fallback switches

1. **2026-12-25T12:04Z**: Kimi 429 quota → circuit-broken until 15:20:43Z. Fallback rung 2
   activated: Mistral writers for P1-2 through P2-4b. Zero commits lost.
2. **2026-12-25T~14:56Z**: Hy free tier exhausted → P2-4a re-routed from Hy to Mistral.
   Zero commits lost.
3. **2026-12-25T15:20:43Z**: Kimi quota reset passed → F-10 dispatched to Kimi (first Kimi
   slice after reset, hard slice per §4 routing).
4. **2026-12-25T~15:43Z**: Hy free tier still exhausted → Phase 3 Hy review quota-blocked.
   Replaced by Mistral frontend reviewer per Artur's standing decision.

### Merge queue history (Phase 3)

| # | Branch | SHA | Slice | Gate |
|---|---|---|---|---|
| 16 | swarm/p3-f1-i18n | cb2693e (+glue d3bd818, test fix 50964fb) | P3-F1: i18n hardening (6 findings) | 1945/1898/0/47, build 770ms, eval 35/35, coverage 83.86% ✓ |
| 17 | swarm/p3-f2-ime-scan | 4880318 | P3-F2: IME 229 + history-labels scan | 1947/1900/0/47, build 606ms, eval 35/35, coverage 83.86% ✓ |

### Review/verification share

Phase 3 dispatched 4 review/verify tasks (technical verifier, Hy review [failed-quota],
Mistral frontend reviewer, plus 2 fix writers). Review threads: 3 of 4 completed (Hy quota-blocked).
Fix slices: 2 (P3-F1, P3-F2), both gate-green. No review chains — one material pass per coherent
change, findings consolidated before fixes dispatched.

### Resource incidents

None. No builds terminated, no memory/swap pressure, no concurrency changes needed.
Writer concurrency held at machine cap (2) throughout; chat.js-adjacent slices kept sequential.

### Wrong-model / wrong-permission incidents

None. All delegates verified against live catalog at dispatch time.

## Held items (with reasons)

| Item | Reason |
|---|---|
| npm run test:visual | Needs Node 24 per test/visual/config.json; environment has Node 22. Ad-hoc Playwright screenshots taken instead (5 viewports, zero errors, zero horizontal scroll). |
| npm run test:desktop | No Electron environment in this sandbox. |
| npm run test:onboarding | Pre-existing environment failure (9 fail, 'fetch failed' — no browser/server), verified identical at run-start baseline f5ddae8. |
| Hy 4.1 Flash frontend review | Free-tier quota exhausted (2nd event). Replaced by Mistral frontend reviewer. |
| Effort-into-model-menu at 300px (P2-4a deviation) | CSS-only cannot relocate a select into a menu; needs JS slice. Accepted, documented in CSS comments. Value still applies and is settable in Settings. |
| Vertical popover flip near top edge (P2-4a deviation) | No JS getBoundingClientRect flip logic; CSS anchors + max-height caps bound clipping. Accepted, documented. |
| Visual token deviations (--ap-r-xs:2px, 10-14px glyphs, 2/5/6px spacing) | Pre-existing tokens, not refactor regressions. Deferred. |
| Global Ctrl+I IME guard (workbench.js:947) | Edge case: Ctrl+I during active IME composition. Pre-existing, narrow exposure. Deferred. |
| SQ-1: npm audit 2 vulnerabilities | Dependency upgrades out of scope per run rules. |
| Overflow measurement on real canvas | Headless tests assert honest "Not checked"; real canvas 2d measurement awaits browser run (Node 24). |

## How to re-check

```bash
git checkout feat/agent-workspace-refactor  # at 2f820af
npm ci
npm test                                    # expect 1947/1900/0/47
npm run build                               # expect exit 0
npm run eval:agent                          # expect 35/35
npm run test:coverage                       # expect 83.86% total
npx node --test test/agent-acceptance-page12.test.js  # expect 5/5 (finish-line scenario)
```

## Rollback

See docs/architecture.md §9 for per-slice revert commits. Full rollback:
`git revert --no-commit f5ddae8..HEAD`.

---

### Thread 4 takeover record (2026-12-25T15:39Z)

- Thread 4 (this thread) took over from thread 3 (mcp:1ee3c178-e0d7-4445-905b-0823231ecfc9) per the
  §7 hand-off seed at the Phase 2 gate. Verified before dispatching: head `6c925ad`, working tree
  clean, on branch `feat/agent-workspace-refactor`. Both local branches (`feat/agent-workspace-refactor`
  and `feat/agent-workspace-refactor-2`) synced at `6c925ad`. Three worktrees present (main @ f5ddae8,
  this worktree, -2 worktree). Nothing pushed; no PR; local only.
- Live catalog re-verified at takeover: `acpRegistry_mistral_vibe` / `mistral-5-0-flash`
  (canRunChild=true), `acpRegistry_codebuddy_code` / `kimi-k3.2-flash` (canRunChild=true, quota reset
  passed 15:20:43Z), `opencode` / `opencode/hy4-flash-free` (canRunChild=true, free-tier quota
  exhausted ~14:56Z — may be quota-blocked for review). Parent runtimeMode: full-access.
- Artur's standing decisions (already made, not re-asked): Phase 2 gate passed; next is Phase 3
  independent verification + final review per §7, including the escalations recorded there. Fix only
  verified material findings through the merge queue; do not start review chains. Writer routing by
  difficulty (§4): Kimi = hard slices, Mistral = light/medium, Hy = frontend-only. Hy final review
  may be quota-blocked: try it, record if blocked, rely on fresh Mistral verification. Muse checks
  every 30 min; outcome-based status in this file; escalate only Artur-level decisions. No push, no
  PR, no merge to main, no version bump/tag/release without Artur's separate approval. When Phase 3
  is complete, write the final handover in this file and stop.
- Phase 3 plan (from §7): (1) dispatch fresh Mistral read-only verifier with 5 named lenses;
  (2) try Hy frontend/UX advisory review; (3) visual/perf measurement; (4) fix only verified material
  findings through merge queue; (5) docs update; (6) final handover in this file.

- 2026-12-25T15:41Z (Phase 3 dispatch): **Verifier + Hy review dispatched in parallel**, both
  worktree-isolated, both read-only briefs. Verifier: `acpRegistry_mistral_vibe` /
  `mistral-5-0-flash` (thinking=max, mode=auto-approve), taskId
  `…delegate-task:p3-verifier-r1`, 6 named lenses (A: P1-2 unguarded acquire; B: P1-4 falsy
  frame-handle; C: P1-5 history-labels scan gap; D: P2-4b IME keyCode 229; E: P2-4a effort-menu +
  popover-flip deviations; F: finish-line scenario end-to-end). Hy: `opencode` /
  `opencode/hy4-flash-free` (variant=high), taskId `…delegate-task:p3-hy-review-r1`, 5 lenses
  (visual design, responsive 300/380/720, i18n, a11y, IME/keyboard) — Hy ACCEPTED the task (no
  immediate quota error; free-tier quota may have recovered since ~14:56Z). Integration head
  13bc34a. Merge queue empty. No writers running. Semaphores respected: no orchestrator-run
  builds/tests while both reviewers hold their worktree lanes.

- 2026-12-25T15:43Z **QUOTA EVENT — Hy 4.1 Flash free circuit-broken (second event of the run).**
  The Hy frontend/UX review task (`…delegate-task:p3-hy-review-r1`, opencode/hy4-flash-free,
  variant=high) FAILED immediately with "Free usage limit reached. Connect a provider or subscribe
  to OpenCode Go to keep going, or switch models." Failure classification: EXTERNAL (provider
  quota), not incorrect code. Impact: zero — the reviewer died before reading any files. **Per
  Artur's standing decision (try Hy, if quota-blocked record and rely on fresh Mistral verification
  rather than stalling): recorded here, and a replacement Mistral 5 Flash Max frontend/UX reviewer
  dispatched** (`…delegate-task:p3-frontend-review-r1`, acpRegistry_mistral_vibe /
  mistral-5-0-flash, thinking=max, worktree-isolated, same 5 frontend lenses Hy was briefed on).
  The technical verifier (`…delegate-task:p3-verifier-r1`) remains running. Hy played no role in
  writing or reviewing any slice this run (P2-4a was re-routed from Hy to Mistral after the first
  Hy quota event §5).

- 2026-12-25T~15:55Z (Phase 3 frontend/UX review RESULT — Mistral reviewer, replacing Hy):
  **2 MATERIAL, 6 MINOR, 2 COSMETIC findings.** Full report in reviewer handoff; consolidated here:
  * **MATERIAL-1 (i18n)**: index.html:1058 panel landmark `aria-label="Trợ lý AI Harness"` hardcoded
    Vietnamese, no `data-i18n` — en/ja screen readers get Vietnamese. Violates brief §04.7 ("Every
    string goes through locales/vi.js, en.js, ja.js").
  * **MATERIAL-2 (i18n)**: index.html:1099 sr-only input label "Tin nhắn cho trợ lý AI" hardcoded
    Vietnamese, no `data-i18n`.
  * MINOR: index.html:1107/1125/1128 (`#chat-composer-more-menu`, `#chat-composer-more-btn`,
    `#chat-stop`) lack `data-i18n-aria-label` despite key `agent.composer.more` existing;
    chat.js:615-616 hardcode `"Tools"`/`"Think"`; visual token deviations (`--ap-r-xs:2px` vs 4-6px
    rule, 10-14px glyphs vs 16px, 2/5/6px spacing vs 4/8/12/16 — pre-existing tokens, not
    refactor regressions); composer textarea `outline:none` relying on parent `:focus-within`
    (valid pattern, non-standard); global Ctrl+I handler at workbench.js:947 lacks `isComposing`
    check (edge case: Ctrl+I during active IME composition toggles panel mid-composition).
  * COSMETIC: `.chat-jump` popover shadow on a button; nested bordered diffs in cards.
  * Responsive (300/380/720px): PASS — effort hidden at 300px, composer wraps by design at 380px,
    side-by-side diffs at 720px, no horizontal scroll. i18n key consistency across 3 locales: PASS
    (447 `agent.*` keys each). A11y patterns (focus-visible, aria-live, radiogroup arrows, Esc
    order, reduced-motion): PASS.
  * Reviewer could not run build (node_modules absent in its worktree) — all verdicts static
    analysis. Orchestrator will verify MATERIAL findings against source before dispatching fixes.

- 2026-12-25T~15:58Z (Phase 3 fix dispatch): **P3-F1 i18n hardening slice dispatched** to Mistral
  5 Flash Max writer (routing per §4: i18n/mechanical = light slice). taskId
  `…delegate-task:p3-f1-i18n-fix-r1`, worktree-isolated. Scope: 6 verified findings —
  index.html:1058 (panel aria-label), :1099 (sr-only input label), :1107 (composer-more-menu
  aria-label), :1125 (composer-more-btn aria-label+title), :1128 (stop aria-label), chat.js:615-616
  (hardcoded "Tools"/"Think" cap badges). Writer owns index.html + chat.js only; locale files stay
  orchestrator-owned — writer hands new key strings (agent.panel.label, agent.input.label,
  agent.cap.tools, agent.cap.think) to orchestrator for separate locale commit. Orchestrator
  verified all 6 findings against source at ed8d3e7 before dispatch.

- 2026-12-25T~16:05Z (Phase 3 technical verifier RESULT — fresh Mistral 5 Flash Max, read-only,
  worktree-isolated, read diff+spec directly, reran all checks itself):
  **0 MATERIAL, 3 MINOR, 3 PASS across 6 lenses. Gate numbers independently reproduced.**
  * **Lens A (P1-2 unguarded acquire): PASS** — theoretical non-issue. acquire() returns null (does
    not throw) on double-acquire (agent-turn.js:45-48); runTurn's call site guarded by isActive()
    + synchronous guard→acquire path makes double-acquire unreachable (JS run-to-completion).
    Hardening opportunity at most (null-check would make invariant explicit).
  * **Lens B (P1-4 falsy frame-handle): PASS** — theoretical non-issue. W3C spec: rAF handle is
    "integer greater than zero"; real browsers never return 0. Old code had identical sync-flush
    else-branch. Spec-unreachable divergence.
  * **Lens C (history-labels scan gap): ISSUE-FOUND, MINOR** — test/history-labels.test.js scans
    only main.js+controllers/; moved apply-batch call at src/agent-review-ui.js:152 is compliant
    (dynamic label + kind:"ai") but unscanned. Fix caution: bare checkpoint() in src/agent-*-tools.js
    are injected turnCheckpoint (false-positive risk on naive scan extension).
  * **Lens D (IME keyCode 229): ISSUE-FOUND, MINOR** — chat.js:1484 (ask-user custom answer) checks
    only isComposing; 3 other sites (676, 1316, 2586) check isComposing || keyCode===229. Confirmed.
    Real exposure: Safari/WebKit + CJK IME (compositionend fires before confirming keydown). Not
    manifest in Chromium/Electron. Test gap: no IME test drives the ask-user input.
  * **Lens E (P2-4a deviations): ISSUE-FOUND, MINOR (accepted)** — effort hidden (not relocated) at
    300-379px; no JS popover-flip logic. Both honestly documented in CSS comments. Acceptable
    degradations; not browser-measured (visual run held: Node 24 needed).
  * **Lens F (finish-line scenario): PASS** — test/agent-acceptance-page12.test.js 5/5 pass, drives
    REAL setupChat → harness → registry → review → apply path with simulated provider. All steps
    verified: select 3 frames, Ctrl/Cmd+I, frames+model+scope visible, 3 proposals on correct
    bubbles, keep 2/drop 1, apply exactly 2 + 1 checkpoint, one undo restores exactly 2, page
    switch does not retarget, size/font/color/align unchanged, b4+p13 untouched. Gaps noted:
    overflow asserted only as "Not checked" (no canvas 2d headless); layers-untouched not explicitly
    asserted.
  * **Independent gate reproduction at 13bc34a**: npm test 1945/1898/0/47 ✓, build 590ms ✓,
    eval 35/35 ✓, coverage 83.86% total / chat.js 78.41% / all 6 extracted modules 100% lines ✓,
    diff-check ✓. (Pre-npm-ci run showed 13 fail — environmental, jszip/ag-psd unresolvable; after
    npm ci all green.)
  * **Actionable for merge queue**: (D) add keyCode===229 to chat.js:1484 + IME test for ask-user
    input; (C) extend history-labels scan to src/agent-review-ui.js carefully. (E) remains accepted
    deviation. Batching C+D into one small fix slice P3-F2 after P3-F1 merges (chat.js sequential).

- 2026-12-25T~16:15Z (P3-F1 MERGED): **P3-F1 i18n hardening integrated at cb2693e + orchestrator
  glue d3bd818 + test fix 50964fb, gate GREEN on merged result.** Writer (Mistral 5 Flash Max)
  applied findings 3-6 (index.html:1107/:1125/:1128 data-i18n-aria-label, chat.js:615-616 t()
  capability badges); stop-conditioned on findings 1&2 (index.html:1058/:1099) because
  test/i18n.test.js requires locale keys to exist first — correct behavior. Orchestrator committed
  4 new locale keys (agent.panel.label, agent.input.label, agent.cap.tools, agent.cap.think) × 3
  locales + applied findings 1&2 as glue commit d3bd818. Writer branch rebased conflict-free,
  fast-forward merged. One test regex fix needed (test/live-region-wiring.test.js:78 — label regex
  expected tag to close immediately after for="chat-input"; updated to [^>]* for the new data-i18n
  attribute; test intent unchanged). Orchestrator gate on merged result: npm test 1945/1898/0/47 ✓,
  build 770ms ✓, eval 35/35 ✓, coverage 83.86% total / chat.js 78.41% / all 6 modules 100% lines ✓,
  diff-check ✓. Integration head 50964fb. Merge queue empty.

- 2026-12-25T~16:20Z (P3-F2 dispatched): **IME keyCode 229 + history-labels scan extension** to
  Mistral 5 Flash Max writer (routing per §4: well-specified pattern-match + test infra = light
  slice). taskId `…delegate-task:p3-f2-ime-scan-r1`, worktree-isolated. Scope: (1) chat.js:1484
  add \`&& e.keyCode !== 229\` to ask-user IME guard (matches existing 3-site pattern at :676/
  :1316/:2586) + new IME tests for ask-user input; (2) test/history-labels.test.js extend scan to
  include src/agent-review-ui.js ONLY (not all of src/ — tool files have injected bare checkpoint()
  calls that would false-positive). Integration head d37c7f8.

- 2026-12-25T~16:30Z (P3-F2 MERGED): **IME keyCode 229 + history-labels scan integrated at
  4880318, gate GREEN on merged result.** Writer (Mistral 5 Flash Max) applied both fixes:
  chat.js:1484 now `\!e.isComposing && e.keyCode !== 229` (matches 3-site pattern); 2 new IME
  tests in test/agent-ime.test.js driving the real ask-user custom input through the fake-DOM
  harness (pre-fix red proof: keyCode-229 test failed before the fix, passes after); history-labels
  scan extended to src/agent-review-ui.js with explanatory comment (tool files deliberately
  excluded — injected bare checkpoint() calls). Rebase conflict-free, fast-forward merge.
  Orchestrator gate: npm test 1947/1900/0/47 ✓ (+2 new), build 606ms ✓, eval 35/35 ✓, coverage
  83.86% total / chat.js 80.32% (up from 78.41% — new IME tests cover more) / all 6 modules 100%
  lines ✓, diff-check ✓. Integration head 4880318. Merge queue empty.

- 2026-12-25T~16:40Z (Phase 3 visual/perf measurement — orchestrator-run, ad-hoc Playwright):
  **5 screenshots captured, zero JS errors, zero horizontal scroll at all viewports.**
  Screenshots in artifacts/phase3/ (gitignored): 1366×768 default + panel-open, 1920×1080,
  1024×768, 800×768 narrow (overlay mode below 1200px breakpoint confirmed). Panel opens at
  380px default width via Ctrl+I; composer fully usable; effort selector truncates with ellipsis
  as designed. Visual baseline comparison NOT run (needs Node 24 per test/visual/config.json;
  environment has Node 22 — same hold as Phase 0/1/2).
  **Perf metrics** (headless Chromium, 1366×768, local vite preview): dock-open latency avg
  53.6ms (min 24.3, max 110.5, 5 samples); typing latency avg 31.2ms (min 26.2, max 38.0,
  10 samples); DOM nodes after 20 open/close cycles: 2791 (identical to initial — no DOM
  leak); long tasks during 2s interaction window: 0. Environment: 4-core/7.8GB sandbox, not
  the 2-core/8GB target laptop — numbers are directional, not target-machine claims.

### Thread 3 takeover record (2026-12-25T13:39Z)

- Thread 3 (this thread) took over from thread 2 (mcp:386f4351-fe22-4e88-8fdd-d0ee59d7e0f4) per the
  §7 hand-off seed at the Phase 1 gate. Verified before dispatching: head `d3387be`, working tree
  clean, on branch `feat/agent-workspace-refactor` (the integration branch directly — thread 2's
  `-2` suffix branch is fully merged and synced; this thread integrates on `feat/agent-workspace-refactor`
  in its own worktree). Nothing pushed; no PR; local only.
- Live catalog re-verified at takeover: `acpRegistry_mistral_vibe` / `mistral-5-0-flash` (canRunChild=true),
  `acpRegistry_codebuddy_code` / `kimi-k3.2-flash` (in catalog, quota still down until 15:20:43Z),
  `opencode` / `opencode/hy4-flash-free` (canRunChild=true). Parent runtimeMode: full-access.
- Quota status at takeover: **Kimi quota reset has NOT yet passed** (now 13:39Z, reset 15:20:43Z).
  Fallback rung 2 remains active: Mistral 5 Flash Max writers for harness/controller logic,
  Hy 4.1 Flash free high for frontend/CSS/i18n/mechanical only. Writers return to Kimi after reset.
- Artur's standing decisions (already made, not re-asked): Phase 1 gate passed; next is Phase 2
  dock slice 1 (review strip + F-7 overflow marker), then F-8 scope visibility, progress line/composer,
  responsive/i18n, then Phase 3 independent verification + Hy review. F-10 low deferred to Phase 2
  refusal-memory review (rides with dock slice 1). Three residual items named for the Phase 3 verifier.
  Muse checks every 30 min; outcome-based status in this file; escalate only Artur-level decisions.
  No push, no PR, no merge to main, no version bump/tag/release without Artur's separate approval.

### Thread 2 takeover record (2026-12-25T11:45Z)

- Thread 2 (this thread) took over from thread 1 (mcp:63ff1b2d-4c17-40df-88e5-a99dee63be4d) per the
  §7 hand-off seed. Verified before dispatching: head `54c1884`, working tree clean, on branch
  `feat/agent-workspace-refactor-2` (same SHA as `feat/agent-workspace-refactor` at takeover).
- Thread 2 integrates on `feat/agent-workspace-refactor-2` in its own worktree;
  `feat/agent-workspace-refactor` is fast-forwarded to the same SHA at each phase gate
  (it stays checked out in thread 1's worktree). Nothing pushed; no PR; local only.
- Writer model re-verified against the live catalog at takeover: `acpRegistry_codebuddy_code` /
  `kimi-k3.2-flash` (thought_level=max, mode=fullAccess) and `opencode` / `opencode/hy4-flash-free`
  (variant=high) both canRunChild=true. No quota events since run start.
- Artur's standing decisions for this thread (already made, not re-asked):
  1. P1-7 approved (F-1 identity fix): unsaved-project history must NOT leak into the destination
     project; contract §2 update + test updates in the SAME slice, as thread 1 scoped it (F-1+F-2).
  2. Then P1-2..P1-5 sequential chat.js extractions, then Phase 2 dock slices, then Phase 3
     independent verification + Hy review, per §7.
  3. Muse checks every 30 min; outcome-based status in this file; escalate only Artur-level decisions
     (Muse provider is disabled in this environment — escalations go to the user directly in-thread).
  4. No push, no PR, no merge to main without Artur's separate approval.

## 0. Preflight record (measured, not assumed)

### Roles / models / effort (verified via orchestrator_capabilities live catalog)

| Role | Assignment | Verified provider instance | Verified model | Options | Status |
|---|---|---|---|---|---|
| Orchestrator | Mistral 5 Flash Max, Mistral Vibe | `acpRegistry_mistral_vibe` | `mistral-5-0-flash` | thinking=max, mode=auto-approve | OK (this thread) |
| Writer (hard slices) | Kimi K3.2 Flash Max, Codebuddy | `acpRegistry_codebuddy_code` | `kimi-k3.2-flash` | thought_level=max, mode=fullAccess | OK in catalog; quota reset 15:20:43Z |
| Writer (light/medium slices) | Mistral 5 Flash Max | `acpRegistry_mistral_vibe` | `mistral-5-0-flash` | thinking=max | OK in catalog; deliberate load balancing per §4 (Artur 2026-12-25) |
| Writer (frontend/CSS/mechanical only) | Hy 4.1 Flash free high, OpenCode | `opencode` | `opencode/hy4-flash-free` | variant=high | OK in catalog |
| Verifier | fresh Mistral 5 Flash Max, read-only | `acpRegistry_mistral_vibe` | `mistral-5-0-flash` | thinking=max | OK in catalog |
| Final review (frontend/UX, advisory) | Hy 4.1 Flash free high, OpenCode | `opencode` | `opencode/hy4-flash-free` | variant=high | OK in catalog |
| Scout (read-only) | Mistral 5 Flash | `acpRegistry_mistral_vibe` | `mistral-5-0-flash` | thinking=high | dispatched |

Disabled providers (cannot run children): claudeAgent, cursor, grok, antigravity, muse, pi.
Muse escalation path is therefore NOT available in this environment; escalations go to the user directly in-thread.

### Permission modes

- Parent runtimeMode: `full-access`; inherited option mode=auto-approve.
- Delegates inherit parent modes unless overridden; writers get Codebuddy `mode=fullAccess` to match parent full-access. Verified per delegate_task result at dispatch time; any mismatch stops the lane.

### Machine (measured)

- Node v22.24.0 (engines: >=22.12.0 OK), npm 12.2.3
- CPU: 4 cores → writers = min(4, floor(4/2)) = 2; RAM 7.8 GiB < 16 GiB → **writer concurrency capped at 2**
- RAM: 7.8 GiB total, 6.2 GiB free at start; Swap: 0 B (none) — memory pressure rule applies: halve concurrency on any build termination/swap sign
- Heavy-job semaphores: max 2 concurrent npm test/build, max 1 Playwright/browser run, max 1 install/lockfile change

### Repo state

- Main checkout `/data/workspace/Nixio`: branch `main` @ f5ddae8, **uncommitted modification to `package-lock.json`** (someone's local npm install artifact: adds engines field, bumps @isaacs/nonrecursive-glob-match 1.1.0→1.1.11). NOT ours — preserved, untouched, not committed/stashed.
- Orchestrator worktree: `/data/home/.t3-instabox/48c120360e08d9bf40f082028158cd08/worktrees/Nixio/feat-agent-workspace-refactor`, branch `feat/agent-workspace-refactor` @ f5ddae8, clean, == origin/main.
- Remote: https://github.com/wiothemilo-lang/Nixio
- Reference point 143ae72 (PR #226) is the parent of HEAD f5ddae8 (PR #227, Go-first native desktop workstation). Brief's file references verified against HEAD: src/controllers/chat.js = 3215 lines, src/agent-tools.js = 2357 lines — matches brief.
- Stable app line is Electron + C#/.NET worker; Go-native desktop (Gio) is a separate in-development branch, NOT cutover. This run targets the Electron/vanilla-ESM line only.

### Baseline commands (Phase 0, measured at f5ddae8)

- `npm ci`: exit 0, 84 packages, 2s. npm audit reports 2 vulnerabilities (1 low, 1 critical) — deferred side quest SQ-1.
- `npm test`: **1782 tests, 1735 pass, 47 skipped, 0 fail**, duration 10.4s. Matches AGENTS.md baseline exactly (47 skips = 46 native/worker + 1 benchmark fixture, expected without .NET worker). No pre-existing failures.
- `npm run build`: exit 0, built in 611ms. Pre-existing warning: agent chunk 1062 kB > 500 kB (recorded, not a failure).
- `npm run eval:agent`: **35/35 cases passed**, all fixture gates passed, simulated tokens reported (59430 prompt + 2097 output), $0.00678180 at fixture test rates (synthetic, not real pricing).
- Baseline verdict: GREEN. All green numbers above are the reference for every later gate.

### Ports / cleanup procedure

- No dev servers needed for unit/eval runs (node:test). Playwright/visual runs: assigned per-worktree port namespace 4200+worktreeIndex when needed.
- Cleanup: writers commit per slice (never stash); worktrees removed via `git worktree remove` after merge; background processes stopped via process tools; temp files under worktree tmp/ removed at slice end.

## 1. Plan (short version)

Finish line: page-12 three-frame scenario works end-to-end with simulated provider (select 3 frames → Ctrl/Cmd+I → shorten dialogue → review old/new on correct bubbles incl. overflow → keep 2, drop 1 → apply exactly 2 with one confirmation → one undo restores exactly those 2 → page switch does not retarget), contracts preserved, verification set green or held with reasons.

- **Phase 0 (now)**: preflight ✓(mostly), baseline suite, 3 read-only scouts (harness flow map, test inventory, UI audit), smoke slice through full pipeline, characterisation tests + page-12 fixture with simulated provider, contract freeze.
- **Phase 1**: harness split — session mgmt, run lifecycle, pipeline, tools by group; max 2 writers (machine cap), disjoint file ownership, merge queue with integration gate per slice.
- **Phase 2**: one complete flow (select→send→draft→preview→review→undo), then dock slices (shell/composer, review strip, progress line, responsive/i18n/IME). Locale files orchestrator-owned.
- **Phase 3**: verification lenses (contracts, test gaps, security/secrets, UX/i18n/a11y, performance), docs update, final review (Mistral verifier + Hy advisory).

## 2. Survey findings (3 scouts, completed, handoffs in orchestrator scratchpad)

- **S-A flow map**: setupChat (chat.js:152, 3215 ln giant closure) → sendPrompt:2703 → runTurn:2811 → runAgentTurn (agent-harness.js:204) → step loop → executeToolBatch (agent-pipeline.js:190) → registry dispatch (tool-registry.js:251, fail-closed). Review via createReviewSession (agent-review.js:347) + applyAcceptedChanges:635 + checkpoint. History via chat-storage.js:58. Replay via agent-replay.js. Cancellation: stop → activeController.abort() → signal → checkActive → provider → pipeline fuseSignals. Panel close does NOT abort turn (correct per brief). Caps: HARD_MAX_STEPS=24, HARD_MAX_TOOL_CALLS=100; presets compact 6/20, balanced 10/40, thorough 18/80; maxParallel=4; reviewConfirmThreshold=20.
- **KEY contract finding**: conversationId = `conv_${turnProjectId || "default"}` (chat.js:2944) — derived only from projectId; two conversations in one project are NOT distinguishable. Confirms brief 03.B hypothesis; fix planned in Phase 1/2 with migration + tests.
- **S-B test inventory**: strong existing coverage (chat-controller 45 tests, agent-harness, agent-review, tool-registry, agent-replay, provider suite). Eval corpus 35 cases (29 agent + 6 translate) via createSimulatedProvider (fetch swap + scripted replies + stub registry, scripts/agent-eval.mjs:116). Coverage floor 25% per controller file. GAPS to fill with characterisation tests BEFORE refactor: (1) A→B→A switch mid-stream, (2) two live conversations in one project, (3) retry not repeating writes, (4) controller-level cancellation mid-SSE sequence, (5) page-switch not retargeting review. COVERED already: duplicate-send, undo of apply batch.
- **S-C UI audit**: #chat-panel = header (36px, MET) + chat-log (empty state has 7 suggestions; target ≤3 context-dependent) + status row (4 spans; target single progress line) + composer (mode radiogroup + model + effort selects; target compact final row). Review UI = full card in log (renderReviewCard chat.js:1611-1740); persistent review strip MISSING. agent-panel.css 2177 ln, ZERO container queries (target requires them). workbench-layout: agentMin 300 / default 380 / max 720, canvasMin 420, overlay below 1200. Ctrl/Cmd+I in workbench.js:968. IME guard exists (chat.js:1217 etc.). Esc closes popovers first.

## 2a. Task board

| ID | Slice | Owner | Model | Status | Branch/SHA | Gate |
|---|---|---|---|---|---|---|
| S-A | Scout: harness flow map | scout-a | mistral-5-0-flash/high | completed | — | read-only handoff received |
| S-B | Scout: test inventory | scout-b | mistral-5-0-flash/high | completed | — | read-only handoff received |
| S-C | Scout: UI audit | scout-c | mistral-5-0-flash/high | completed | — | read-only handoff received |
| SM-1 | Smoke slice = characterisation test: resolveExecutionBudget + caps (new test file only) | writer-1 | kimi-k3.2-flash/max | MERGED 79d6a80 | swarm/sm1-budget-char | GREEN (test+build+eval+diff-check) |
| CH-1 | Characterisation: A→B→A switch mid-stream + two conversations in one project (new test file) | writer-1 | kimi-k3.2-flash/max | MERGED f1d2092 | swarm/ch1-switching | GREEN |
| CH-2 | Characterisation: controller-level cancel mid-SSE + retry-not-repeating-writes (new test file) | writer-2 | kimi-k3.2-flash/max | MERGED 1ecccae | swarm/ch2-cancel-retry | GREEN |
| CH-3 | Page-12 three-frame acceptance fixture with simulated provider (finish-line scenario) | writer-1 | kimi-k3.2-flash/max | MERGED e7b3d9a | swarm/ch3-page12-fixture | GREEN (incl. coverage gate) |
| P1-1 | Phase 1: session-store extraction from chat.js (pure src/agent-session.js + thin wiring; setupChat signature unchanged) | writer-1 | kimi-k3.2-flash/max | MERGED 8f484ba | swarm/p1-1-session | GREEN |
| P1-6 | Phase 1 parallel lane: agent-tools.js domain split with registry parity (facade signature unchanged; does not touch chat.js) | writer-2 | kimi-k3.2-flash/max | MERGED b32841f | swarm/p1-6-tools-split | GREEN |
| P1-2 | Phase 1: turn-coordination extraction from chat.js (new pure src/agent-turn.js + thin wiring; setupChat signature, session-store API, runIdentity shape, event contract unchanged; ALL existing tests byte-identical) | writer-p1-2 | **mistral-5-0-flash/max (FALLBACK rung 2 writer** — attempt 1 on kimi-k3.2-flash FAILED 12:04Z on 429 quota, zero commits, external failure) | MERGED 1e75c6f | swarm/p1-2-turn-coordination | GREEN (orchestrator gate on merged result: 1839/1792/0/47, build 582ms, eval 35/35, coverage 83.27% total / chat.js 75.37% / agent-turn.js 100% / agent-session.js 100%, diff-check ✓) |
| P1-3 | Phase 1: composer/picker state extraction from chat.js (new pure module + thin wiring; localStorage keys byte-compatible; setupChat/session-store/agent-turn APIs, runIdentity shape, event contract unchanged; ALL existing tests byte-identical) | writer-p1-3 | **mistral-5-0-flash/max (FALLBACK rung 2 writer** — Kimi quota down until 16:20:43 CET) | MERGED a34c215 | swarm/p1-3-composer-picker | GREEN (orchestrator gate on merged result: 1858/1811/0/47, build 684ms, eval 35/35, coverage 83.44% total / chat.js 75.91% / agent-composer.js 100%, diff-check ✓); budget overage 881 vs 600 cap accepted as recorded deviation (§4) |
| P1-4 | Phase 1: transcript/streaming state extraction from chat.js (new pure module + thin wiring; event contract §3 + cancellation §7 + F-3/F-4 pin behavior preserved exactly; APIs unchanged; ALL existing tests byte-identical) | writer-p1-4 | **mistral-5-0-flash/max (FALLBACK rung 2 writer** — Kimi quota down until 16:20:43 CET) | MERGED 877560f | swarm/p1-4-transcript-streaming | GREEN (orchestrator gate on merged result: 1871/1824/0/47, build 776ms, eval 35/35, coverage 83.41% total / chat.js 75.69% / agent-transcript.js 100%, diff-check ✓); budget overage 795 vs 600 cap accepted as recorded deviation (§4) |
| P1-5 | Phase 1: change-review UI extraction from chat.js (new pure module + thin wiring; review contract §8 + F-9 refusal + F-7/F-10 behavior preserved exactly; APIs unchanged; ALL existing tests byte-identical incl. CH-3 fixture; LAST Phase 1 slice) | writer-p1-5 | **mistral-5-0-flash/max (FALLBACK rung 2 writer** — Kimi quota down until 16:20:43 CET) | MERGED 1311ffc | swarm/p1-5-review-ui | GREEN (orchestrator gate on merged result: 1899/1852/0/47, build 606ms, eval 35/35, coverage 83.39% total / chat.js 75.54% / agent-review-ui.js 100% lines, diff-check ✓, CH-3+F-9 pins 17/17 explicit rerun ✓); source-changed 500 within cap (§4 convention); history-labels scan gap accepted + named for Phase 3 (§3 row 12) |
| P1-7 | F-1+F-2 run-identity & unsaved-project safety fix (contract §2 update + pin-test updates in same slice; brief 03.B pre-authorizes; Artur approved 2026-12-25) | writer-p1-7 | kimi-k3.2-flash/max | MERGED ba97d17 (F-1 aa3e99b + F-2 ba97d17) | swarm/p1-7-identity | GREEN (orchestrator gate on merged result: 1826/1779/0/47, build 552ms, eval 35/35, coverage 83.33% total / chat.js 75.62% / agent-session.js 100% / chat-storage.js 96.70%, diff-check ✓) |
| P1-7b | F-9 fix: post-turn review decisions must write rejections to the review session's pinned origin project, never the current project (implements frozen §2 invariant; found by P1-7 writer, reproduced) | writer-p1-7b | kimi-k3.2-flash/max | MERGED 3e89177 | swarm/p1-7b-review-origin | GREEN (orchestrator gate on merged result: 1832/1785/0/47, build 677ms, eval 35/35, coverage 83.28% total / chat.js 75.39% / agent-session.js 100%, diff-check ✓) |
| P2-1 | Phase 2 dock slice 1: persistent review strip ("N proposals · M still overflowing" + View changes) + F-7 per-proposal overflow/fit marker on staged text (or honest "Not checked" when canvas 2d unavailable) + F-10 refusal-memory advisory review. Authorized pin flip: CH-3 F-7 DELIBERATE CHANGE marker → new behavior assertion | writer-p2-1 | **mistral-5-0-flash/max (FALLBACK rung 2 writer** — Kimi quota down until 15:20:43Z, dispatched 13:39Z; pre-dates Artur's difficulty-routing decision §4, stays on Mistral per slice-boundary rule) | MERGED 47ba2e9 (+ i18n 5f3ef36) | swarm/p2-1-review-strip (worktree t3-c3de3257, rebased conflict-free) | GREEN (orchestrator gate on merged result: 1903/1856/0/47, build 598ms, eval 35/35, coverage 83.53% total / chat.js 76.53% / agent-review-ui.js 100% lines, diff-check ✓, CH-3+F-9 pins 18/18 ✓); source 307 within cap; F-10 new finding recorded §3b |
| P2-2 | Phase 2 dock slice 2: F-8 scope/model visibility — turn target bar shows which frame IDs + model + scope before send (currently page + count only). Authorized pin flip: CH-3 F-8 DELIBERATE CHANGE marker → new behavior assertion | writer-p2-2 | **mistral-5-0-flash/max** (routing per Artur's difficulty decision §4: light/medium slice — display-only wiring of already-captured identity data, well-pinned by CH-3; Kimi quota still down until 15:20:43Z at dispatch 14:10Z) | MERGED 78057f3 (+ i18n 120af3e) | swarm/p2-2-scope-visibility (worktree t3-414a9bd2, rebased conflict-free) | GREEN (orchestrator gate on merged result: 1910/1863/0/47, build 639ms, eval 35/35, coverage 83.54% total / chat.js 76.64% / agent-turn-target.js 100% all metrics, diff-check ✓, pins 56/56 ✓); source 70 within cap; deviation: model on turn bar only (composer context bar pinned by unowned test) |
| P2-3 | Phase 2 dock slice 3: single progress line (expandable, groups read tools) + composer final row (mode/model/effort/Send-Stop compact) + empty-state suggestions ≤3 context-dependent | writer-p2-3 | **mistral-5-0-flash/max** (routing per §4: UI wiring slice, well-specified targets) | MERGED ce6259f (+ i18n 930f884) | swarm/p2-3-progress-composer (worktree t3-6a6f51f2, rebased conflict-free) | GREEN (orchestrator gate on merged result: 1925/1878/0/47, build 627ms, eval 35/35, coverage 83.43% total / chat.js 76.62% / agent-composer.js+agent-transcript.js 100% lines, diff-check ✓, pins 71/71 ✓); source 445 within cap; deviations: progress line additive not replacement (full consolidation → slice 4), composer wraps at 380px (→ slice 4 container queries) |
| P2-4a | Phase 2 dock slice 4a: container queries + responsive CSS for agent panel (300/380/720 breakpoints, composer wrap fix, no horizontal scrollbar). CSS-only slice. | writer-p2-4a | **mistral-5-0-flash/max** (re-routed from Hy — Hy free tier quota exhausted §5; CSS work is well-specified, Mistral sufficient per balance rule §4) | MERGED 825c229 | swarm/p2-4a-container-queries (worktree t3-4f693839, rebased conflict-free) | GREEN (orchestrator gate on merged result: 1925/1878/0/47, build 570ms, diff-check ✓; CSS-only — no eval/coverage needed); source 90 lines (under 200 floor — recorded deviation: concise pinned-send approach); also fixed pre-existing popover top-inheritance bug |
| F-10 | F-10 refusal-memory hardening: (1) add PROJECT_MISMATCH guard to rejectIds (mirroring applyReviewChanges F-9 pattern); (2) scope in-memory rejectionLog per projectId (currently session-global, causes cross-project contamination). Pre-fix red proof required. | writer-f10 | **kimi-k3.2-flash/max** (routing per §4: HARD slice — touches review/apply semantics + cross-project data integrity; FIRST Kimi slice after quota reset 15:20:43Z) | MERGED c3e3e14 | swarm/f10-refusal-memory (worktree t3-7f1b3b45, rebased conflict-free) | GREEN (orchestrator gate on merged result: 1930/1883/0/47, build 607ms, eval 35/35, coverage 83.43% total / agent-session.js 100% lines / agent-review-ui.js 100% lines, diff-check ✓, pins 70/70 ✓); pre-fix red proof: 4 tests fail on unfixed code, all pass after; source 28 lines (focused bug fix, under floor — recorded); no new i18n keys |
| P2-4b | Phase 2 dock slice 4b: IME behavior verification + hardening (Enter during vi/ja IME composition must not send) + progress-line consolidation (replace #chat-status plain text during runs, not additive). LAST Phase 2 slice before gate. | writer-p2-4b | **mistral-5-0-flash/max** (routing per §4: IME guard is well-pinned existing behavior; progress consolidation is UI wiring) | MERGED d5c5ac0 | swarm/p2-4b-ime-progress (worktree) | GREEN (Phase 2 gate §3f) |
| P3-F1 | Phase 3 fix: i18n hardening for agent panel — 6 verified MATERIAL/MINOR findings from frontend review (hardcoded VI aria-labels at index.html:1058/:1099/:1107/:1125/:1128, hardcoded "Tools"/"Think" at chat.js:615-616). Locale files orchestrator-owned; writer hands new key strings. | writer-p3-f1 | **mistral-5-0-flash/max** (routing per §4: i18n/mechanical = light slice) | MERGED cb2693e (+ glue d3bd818 + test fix 50964fb) | swarm/p3-f1-i18n (worktree t3-ba1613cf, rebased conflict-free) | GREEN (orchestrator gate: 1945/1898/0/47, build 770ms, eval 35/35, coverage 83.86%, diff-check ✓); writer stop-conditioned on findings 1&2 pending locale keys (correct); 1 test regex fix by orchestrator |
| P3-F2 | Phase 3 fix: IME keyCode 229 hardening (chat.js:1484 ask-user guard) + history-labels scan extension (test/history-labels.test.js → src/agent-review-ui.js). Batched verifier Lens C+D minors. | writer-p3-f2 | **mistral-5-0-flash/max** (routing per §4: well-specified pattern-match + test infra = light slice) | MERGED 4880318 | swarm/p3-f2-ime-scan (worktree t3-0ad1cfde, rebased conflict-free) | GREEN (orchestrator gate: 1947/1900/0/47, build 606ms, eval 35/35, coverage 83.86% / chat.js 80.32%, diff-check ✓); pre-fix red proof on new IME test |

## 3. Merge queue history

| # | Branch | SHA | Slice | Gate result | Merged at |
|---|---|---|---|---|---|
| 1 | swarm/sm1-budget-char | 79d6a80 | SM-1 smoke: budget characterisation test (new file, 60 ln) | npm test 1787/1740/0/47 ✓, build ✓ 556ms, eval 35/35 ✓, diff-check ✓ | ff to 79d6a80 |
| 2 | swarm/ch1-switching | f1d2092 | CH-1: project-switch + conversation identity characterisation (new file, 531 ln, 6 tests) | npm test 1793/1746/0/47 ✓, build ✓ 638ms, eval ✓, diff-check ✓ | ff to f1d2092 |
| 3 | swarm/ch2-cancel-retry | 1ecccae (rebased from d673c45) | CH-2: cancel mid-SSE + retry characterisation (new file, 509 ln, 4 tests) | npm test 1797/1750/0/47 ✓, build ✓ 586ms, eval ✓, diff-check ✓ | ff to 1ecccae |
| 4 | swarm/ch3-page12-fixture | e7b3d9a | CH-3: page-12 three-frame acceptance fixture (new file, 577 ln, 4 tests) | npm test 1801/1754/0/47 ✓, build ✓ 780ms, eval ✓, coverage ✓ 83.35% vs 25% floor, diff-check ✓ | ff to e7b3d9a |
| 5 | swarm/p1-1-session | 8f484ba | P1-1: session store extraction — src/agent-session.js (new, 161 ln, pure) + test/agent-session.test.js (new, 13 tests) + chat.js +38/-75; setupChat signature unchanged | npm test 1814/1767/0/47 ✓, 59/59 characterisation tests unmodified ✓, build ✓, eval ✓, coverage ✓ (chat.js 75.61%, agent-session.js 100%, total 83.33%), diff-check ✓ | ff to 8f484ba |
| 6 | swarm/p1-6-tools-split | b32841f (rebased from 1859d6e) | P1-6: tool catalog domain split — agent-tools.js 2357→1026 ln + 4 new domain modules (web/editor/lettering/qa) + parity test (4 tests, goldens recorded by running pre-split code: 75 tools ordered triples + SHA-256 + metadata) | npm test 1818/1771/0/47 ✓ (combined with P1-1), build ✓ 525ms, eval 35/35 ✓, coverage ✓, diff-check ✓ | ff to b32841f |
| 7 | swarm/p1-7-identity | ba97d17 (F-1 aa3e99b + F-2 ba97d17; rebased from 03df0fd/eb63310 onto d719cbb, conflict-free) | P1-7: F-1 origin-project invariant (explicit turn-active flag; falsy origin → memory-only, no fallthrough; replay.save guarded) + F-2 per-conversation conversationId (`conv_<scope>_<uuid>`) with additive versioned storage records, legacy migration on read, lossless rollback; contract §2 rewritten; 4 pin tests flipped to fixed-behavior assertions + new test/chat-storage-identity.test.js (141 ln). Source +98/−24 across agent-session.js, chat-storage.js, chat.js, contracts §2 — all within owned paths; no test.skip/only/todo; setupChat signature unchanged | Orchestrator gate on MERGED result: npm test 1826/1779/0/47 ✓ (+8 new), build ✓ 552ms, eval 35/35 ✓, coverage ✓ 83.33% total (chat.js 75.62% ≈ pre-slice 75.61%, agent-session.js 100%, chat-storage.js 96.70%; floor 25%), diff-check ✓. Diff review: pin flips keep equivalent-or-better coverage; F-3 pins untouched | ff to ba97d17 |
| 8 | swarm/p1-7b-review-origin | 3e89177 (rebased from 082b8fc onto 7768bf4, conflict-free) | P1-7b: F-9 fix — recordDecisions gains explicit origin projectId (undefined → legacy resolveTurnProject fallback; falsy → memory-only); applyReviewChanges refuses cross-project applies pre-side-effect ({refused:true, reason:"PROJECT_MISMATCH"} + existing i18n status); origin passed by construction to applyAcceptedChanges; both rememberDecisions call sites (applyReviewChanges + rejectIds ~1833) thread review.projectId. Source +17/−9; contracts untouched (implements frozen §2 invariant); 6 new tests incl. pre-fix red proof | Orchestrator gate on MERGED result: npm test 1832/1785/0/47 ✓ (+6 new), build ✓ 677ms, eval 35/35 ✓, coverage ✓ 83.28% total (chat.js 75.39%, agent-session.js 100%; floor 25%), diff-check ✓. Diff review: minimal fail-closed guard, no skip/only/todo, all paths owned | ff to 3e89177 |
| 9 | swarm/p1-2-turn-coordination | 1e75c6f (rebased from c8b6b6c onto 75805f5, conflict-free) | P1-2 Written by FALLBACK writer mistral-5-0-flash/max (rung 2; Kimi attempt died on 429 with zero commits). Turn-coordination extraction: new pure src/agent-turn.js (+123, createAgentTurn: isActive/acquire/release/stop/isAborted/mintRunId/captureIdentity/beginTurn/endTurn — owns the active-run lock, runIdentity capture, exactly-once settlement incl. shouldFlush decision, session-store pairing); chat.js 33+/36− (3186→3183, wiring 1:1 — ownership centralization, not line-count win; zero activeController refs remain); new test/agent-turn.test.js (+231, 7 tests, module 100% line coverage); ALL existing test files byte-identical; setupChat signature/runIdentity shape/event contract/session-store API unchanged; contracts untouched | Orchestrator gate on MERGED result: npm test 1839/1792/0/47 ✓ (+7 new), build ✓ 582ms, eval 35/35 ✓, coverage ✓ 83.27% total (chat.js 75.37%, agent-turn.js 100%, agent-session.js 100%; floor 25%), diff-check ✓. Diff review: endReview ordering change verified unobservable (endReview = pure in-memory tools-state cleanup, no session/lock/syncPending reads — checked src/agent-tools.js:951-958); consumeSyncPending called exactly once, same flush condition. RESIDUAL RISK named for Phase 3 verifier: runTurn's turns.acquire() has no null-check (runCompact has one); old code silently overwrote activeController, new code would throw on the unreachable double-acquire edge (guarded by synchronous-slice argument + passing characterisation tests) | ff to 1e75c6f |
| 10 | swarm/p1-3-composer-picker | a34c215 (rebased from b9375d1 onto 22a319b, conflict-free) | P1-3 Written by FALLBACK writer mistral-5-0-flash/max (rung 2). Composer/picker state extraction: new pure src/agent-composer.js (+285, createAgentComposer: getMode/setMode + agentModes/agentModeOptions moved here and re-exported from chat.js, search config, skill prefs via agent-skills.js, recents/favorites caps 6/12, blockedModel delegating to model-config.js selectedUnavailableModel, resolveComposerEffort, assembleAgentSettings); chat.js +59/−150 (3183→3092, net −91); new test/agent-composer.test.js (+387, 19 tests, module 100% line coverage); localStorage keys byte-compatible (khung-thoai-agent-mode, -search-config, -agent-recent-models, -agent-favorite-models); ALL existing tests byte-identical; no stale `mode` closure readers (7 composer.getMode() sites); contracts doc §5 reference updated by orchestrator post-merge (definition site moved, shape unchanged). Budget overage 881 vs 600 cap — writer stop-and-reported; orchestrator accepted as recorded deviation (§4) | Orchestrator gate on MERGED result: npm test 1858/1811/0/47 ✓ (+19 new), build ✓ 684ms, eval 35/35 ✓, coverage ✓ 83.44% total (chat.js 75.91% up from 75.37%, agent-composer.js 100% lines, agent-turn.js 100%, agent-session.js 100%; floor 25%), diff-check ✓. Diff review: resolveComposerEffort verified final-DOM-state-identical in all cases (supported×effort-set matrix; only redundant-assignment frequency differs); setMode persist-ordering change unobservable in practice (localStorage independent of DOM, renderAttachments stays last, suite green); delegation not duplication (model-config/agent-skills/reasoning-effort reused); no skip/only/todo | ff to a34c215 |
| 11 | swarm/p1-4-transcript-streaming | 877560f (rebased from a7a8a72 onto 410787d, conflict-free) | P1-4 Written by FALLBACK writer mistral-5-0-flash/max (rung 2). Transcript/streaming extraction: new pure src/agent-transcript.js (+246: createTailFollower — followingTail state, auto-follow vs explicit-jump decisions, TAIL_SLACK_PX=40 pinned; createStreamPreview — accumulated text/thought, rAF handle, one-flush-per-frame scheduling, think/tool_call stripping regexes identical, clear/drop semantics, F-4 preserved with no cancellation check added; planPersistedSession/classifyHistoryEntry/nextHistoryIndex/planEditResend/planRestoredTodos); chat.js +80/−107 (3092→3065, net −27; renderReviewCard untouched — P1-5's region); new test/agent-transcript.test.js (+362, 13 tests, module 100% line coverage); ALL existing tests byte-identical incl. CH-1/CH-2/CH-3 pins (66/66 unmodified); event contract §3 + cancellation §7 unchanged; no localStorage keys touched. Budget overage 795 vs 600 cap (source 433 within cap; overage is mandated test file) — accepted as recorded deviation (§4) | Orchestrator gate on MERGED result: npm test 1871/1824/0/47 ✓ (+13 new), build ✓ 776ms, eval 35/35 ✓, coverage ✓ 83.41% total (chat.js 75.69% — covered lines moved to the 100%-covered module; agent-transcript.js/composer/turn/session all 100% lines; floor 25%), diff-check ✓. Diff review: onFlush ends with followTail (as old flush), onClear mirrors old clearStreamPreview, delta→handleDelta with no cancellation check (F-4 preserved), all clear call sites remapped 1:1, scroll wiring injects raw write (no double-toggle), regexes identical. RESIDUAL RISK named for Phase 3 verifier: falsy frame-handle edge (real rAF never returns 0; CH-2 fakes start at 1) — new code flushes synchronously vs old storing 0 | ff to 877560f |
| 12 | swarm/p1-5-review-ui | 1311ffc (rebased from 803e1b7 onto 06bfc87, conflict-free) | P1-5 Written by FALLBACK writer mistral-5-0-flash/max (rung 2). LAST Phase 1 slice — change-review UI extraction: new pure src/agent-review-ui.js (+285: createAiApplyLog — remember/forget/undoLatest with NOTHING_TO_UNDO/UNDO_REFUSED, semantics identical to old inline; createAppliedBatchLog; createReviewDecisionFlow — owns F-9 PROJECT_MISMATCH refusal before side effects, busy refusal, one-checkpoint-per-batch, pinned origin; pure helpers planAcceptIds/reviewApplyRefusal/undoBatchRefusal/reviewBadgeDecision/reviewCardStateDecision etc.); chat.js +98/−117 (3065→3046, net −19; prompt*/renderPlanCard untouched); new test/agent-review-ui.test.js (+488, 28 tests, module 100% line coverage); source-changed 500 within cap per §4 convention; ALL existing tests byte-identical; CH-3 fixture + F-9 pins 17/17 unmodified; extra evidence: 13-scenario fake-DOM drive of real setupChat review flow byte-identical before/after | Orchestrator gate on MERGED result: npm test 1899/1852/0/47 ✓ (+28 new), build ✓ 606ms, eval 35/35 ✓, coverage ✓ 83.39% total (chat.js 75.54%; all five extracted modules 100% lines; floor 25%), diff-check ✓, CH-3+F-9 pins explicit rerun 17/17 ✓. Diff review: checkpoint call in module carries label+kind:"ai" identical to old (verified); undoBatchRefusal formalizes the per-card project check the OLD code already had (no behavior change); global undoLatest semantics identical; one wiring line outside nominal region (~2080, undoLastAiApply consumer) verified equivalent. ACCEPTED WITH RECORD: test/history-labels.test.js scans only main.js+controllers/ for bare checkpoint( — the apply-batch call moved to src/ so its scan coverage of that one call site decreased (call itself compliant); named for Phase 3 verifier: extend the scan to src/ | ff to 1311ffc |
| 13 | swarm/p2-1-review-strip | 47ba2e9 (rebased from a42e282 onto 2a611bb, conflict-free) + i18n 5f3ef36 (orchestrator) | P2-1 Written by FALLBACK writer mistral-5-0-flash/max (rung 2; pre-dates Artur's difficulty-routing decision §4, stays on Mistral per slice-boundary rule). FIRST Phase 2 slice — persistent review strip + F-7 overflow marker: new pure decisions in src/agent-review-ui.js (+63: stagedBoxAfterOpenChanges — staged box overlaid with still-open fields; rowOverflowDecision — overflow/fit/unknown marker per dialogue-text row; reviewStripDecision — strip content with overflow/unknown notes); chat.js +166/−2 (review-card region only: reviewMeasureContext canvas probe, overflowMeasurePass measuring STAGED after-text via textOverflows, per-row .agent-review-overflow markers, persistent .agent-review-strip wired at log/composer boundary via panel.insertBefore(strip, form), card collapse/expand behind strip, guarded MutationObserver for real browsers); src/agent-panel.css +77 (.agent-review-overflow data-state overflow/fit/unknown, .agent-review-strip + notes + button; 1px borders, var(--ap-*) tokens); test/agent-review-ui.test.js +104 (3 new pure tests); test/agent-acceptance-page12.test.js +52/−11 (F-7 pin flipped — authorized DELIBERATE CHANGE; +1 strip integration test; other 3 tests byte-identical); 7 new i18n keys committed by orchestrator (locales/vi.js, en.js, ja.js). Source 307 within 200-600 cap; tests +156/−11 accounted separately | Orchestrator gate on MERGED result: npm test 1903/1856/0/47 ✓ (+4 new), build ✓ 598ms, eval 35/35 ✓, coverage ✓ 83.53% total (chat.js 76.53% up from 75.54%; agent-review-ui.js 100% lines/98.05% branches; all five extracted modules 100% lines; floor 25%), diff-check ✓, CH-3+F-9 pins explicit rerun 18/18 ✓ (5 page12 + 13 switching). Diff review: pure decisions follow P1-5 pattern (no DOM, injected side effects); canvas probe try/catch returns null in headless → honest "not checked"; strip counts only OPEN dialogue-text rows; card collapse intentional per brief §04.4; no skip/only/todo; no Do-not-touch paths; F-10 advisory findings recorded §3b | ff to 47ba2e9 + i18n 5f3ef36 |
| 14 | swarm/p2-2-scope-visibility | 78057f3 (rebased from c646aa0 onto 5781b72, conflict-free) + i18n 120af3e (orchestrator) | P2-2 Written by mistral-5-0-flash/max (routing per Artur's difficulty decision §4: light/medium slice — display-only wiring, well-pinned by CH-3; Kimi quota still down at dispatch). SECOND Phase 2 slice — F-8 scope/model visibility: new pure src/agent-turn-target.js (+51: selectedFrameNumbers — 1-based frame numbers from selected box IDs; frameListLabel — number list via agent.target.frameList; modelLabel — provider badge via agent.target.model, blank badge → no part); chat.js +19/−5 (turn-target region only: contextLabels multi-select branch pushes frame number list instead of bare count; editorTarget({withModel}) appends model part; runTurn calls editorTarget({withModel:true})); test/agent-turn-target.test.js new (+82, 7 tests, module 100% all metrics); test/agent-acceptance-page12.test.js +33/−17 (F-8 pin flipped — authorized DELIBERATE CHANGE, scalar assertions only); 2 new i18n keys committed by orchestrator. CSS deliberately unchanged (existing flex+ellipsis patterns cover extra parts). Source 70 within cap. DEVIATION recorded: model part on turn bar only, not composer context bar (test/chat-controller.test.js:1298 pins that bar's exact parts — unowned test, stop condition c) | Orchestrator gate on MERGED result: npm test 1910/1863/0/47 ✓ (+7 new), build ✓ 639ms, eval 35/35 ✓, coverage ✓ 83.54% total (chat.js 76.64%; agent-turn-target.js 100% lines/branches/functions; agent-review-ui.js 100% lines; floor 25%), diff-check ✓, pins explicit rerun 56/56 ✓ (page12+switching+turn-target+review-ui). Diff review: pure module no DOM/i18n/provider imports (credential-safe by construction); model label uses providerLabel badge (same as refreshModelBadge, no credential read); frame numbers match review-row labels; no skip/only/todo; no Do-not-touch paths | ff to 78057f3 + i18n 120af3e |
| 15 | swarm/p2-3-progress-composer | ce6259f (rebased from 8f5e29b onto 0086a19, conflict-free) + i18n 930f884 (orchestrator) | P2-3 Written by mistral-5-0-flash/max (routing per §4: UI wiring slice). THIRD Phase 2 slice — progress line + composer final row + empty-state suggestions: index.html +21/−13 (chat panel only: #chat-progress details in status row, composer barcompact row, #chat-composer-more-menu, empty #chat-suggestions container); chat.js +220/−1 (status/progress region: catalogueText silent-key pattern, progressLine view reusing planProgressLine, composer overflow menu + Escape chain + setOpen + syncBusyControls, renderSuggestions; 1 line in runTurn onEvent); src/agent-transcript.js +48 (pure planProgressLine reusing groupTimelineTools); src/agent-composer.js +35 (pure planEmptySuggestions — max 3 context-dependent); src/agent-panel.css +121; 2 new test files (+193, 15 tests); 7 new i18n keys committed by orchestrator. Source 445 within cap. DEVIATIONS: progress line additive not replacement (#chat-status keeps pinned plain-text role; full consolidation → slice 4); composer bar wraps at 380px (→ slice 4 container queries); planEmptySuggestions placed in agent-composer.js (judgment call, pure) | Orchestrator gate on MERGED result: npm test 1925/1878/0/47 ✓ (+15 new), build ✓ 627ms, eval 35/35 ✓, coverage ✓ 83.43% total (chat.js 76.62%; agent-composer.js 100% lines; agent-transcript.js 100% lines; floor 25%), diff-check ✓, pins explicit rerun 71/71 ✓. Diff review: catalogueText pattern keeps uncommitted keys silent (no raw keys on screen); planProgressLine reuses groupTimelineTools (no disagreement with timeline); no fabricated percentages; pure helpers follow established pattern; no skip/only/todo; no Do-not-touch paths | ff to ce6259f + i18n 930f884 |

## 3f. PHASE 2 GATE — PASSED (at d5c5ac0, recorded by thread 3 at 2026-12-25T15:35Z)

Phase 2 (dock slices + F-10 hardening) is complete. Six slices integrated this phase, each through
the merge queue with an orchestrator-run gate on the merged result:

- P2-1 (47ba2e9): persistent review strip + F-7 staged-text overflow marker — Mistral writer
- P2-2 (78057f3): F-8 scope/model visibility on turn target bar — Mistral writer (§4 routing)
- P2-3 (ce6259f): progress line + composer final row + empty-state suggestions ≤3 — Mistral writer
- P2-4a (825c229): container queries + responsive CSS at 300/380/720 breakpoints — Mistral writer
  (re-routed from Hy after Hy free-tier quota event §5)
- P2-4b (d5c5ac0): IME characterisation (15 tests, guard verified correct) + progress/status
  consolidation — Mistral writer
- F-10 (c3e3e14): refusal-memory hardening (per-project rejection log + rejectIds PROJECT_MISMATCH
  guard) — **Kimi K3.2 Flash Max writer** (first Kimi slice after quota reset, hard slice per §4),
  pre-fix red proof 4/4

Gate evidence on the merged result (orchestrator-run at d5c5ac0):
- npm test: **1945 tests / 1898 pass / 47 pre-existing skips / 0 fail** ✓ (Phase 1 gate: 1899/1852;
  +46 tests this phase, all passing; run-start baseline: 1782/1735)
- npm run build: exit 0, 663ms ✓
- npm run eval:agent: **35/35 cases passed** ✓
- npm run test:coverage: **83.86% total** (floor 25%), chat.js 78.41% (up from 75.54% at Phase 1
  gate), all extracted modules at 100% lines ✓
- git diff --check: exit 0 ✓
- Pins explicit rerun: **101/101 pass** ✓ (page12 + switching + IME + progress-line + review-ui +
  turn-target + session)
- HELD with reasons (unchanged from Phase 1): test:onboarding (pre-existing environment failure),
  test:visual (Node 24 needed), test:desktop (no Electron)

Escalation recorded for Phase 3: P2-4b writer found the ask-user custom answer input checks only
`isComposing`, not `keyCode === 229` like the other three IME guard sites. Low risk (modern browsers
rely on isComposing; verified 15/15 IME tests pass). Named for Phase 3 verifier as a hardening
opportunity, not a confirmed bug.

## 3e. PHASE 1 GATE — PASSED (at 1311ffc, recorded by thread 2 at 2026-12-25T13:20Z)

Phase 1 (harness split) is complete: P1-1 + P1-6 (thread 1) and P1-7, P1-7b, P1-2, P1-3, P1-4,
P1-5 (thread 2) all integrated, each through the merge queue with an orchestrator-run gate on the
merged result. chat.js 3215 → 3046 lines; five pure extracted modules (agent-session.js,
agent-turn.js, agent-composer.js, agent-transcript.js, agent-review-ui.js), each at 100% line
coverage; setupChat signature, runIdentity shape, event contract, review contract, mode contract,
budget contract, cancellation contract all preserved (contracts doc updated only for moved
definition-site references, §2 rewritten by P1-7 as approved, §5 reference fixed by orchestrator).

Gate evidence on the merged result (orchestrator-run at 1311ffc):
- npm test: **1899 tests / 1852 pass / 47 pre-existing skips / 0 fail** ✓ (baseline at run start:
  1782/1735/47/0; +117 tests added by the swarm, all passing)
- npm run build: exit 0, 606ms ✓ (pre-existing >500 kB agent chunk warning only)
- npm run eval:agent: **35/35 cases passed**, all fixture gates passed ✓
- npm run test:coverage: **83.39% total** (floor 25%); chat.js 75.54%; all five extracted modules
  100% lines ✓
- npm run test:autosave: all browser checks passed ✓
- CH-3 page-12 acceptance fixture + F-9 pins explicit rerun: **17/17 pass** ✓ — the core
  finish-line scenario (select 3 frames → send → 3 staged proposals on correct boxes → reject 1 →
  apply exactly 2 with one confirmation → exactly 1 checkpoint → one undo restores exactly those
  2 → page switch does not retarget) remains PINNED GREEN through all twelve merges
- git diff --check: exit 0 ✓
- HELD with reasons (verification set §06): npm run test:onboarding — 9 fail, **pre-existing
  environment failure verified identical at run-start baseline f5ddae8 (0/9, all 'fetch failed':
  no browser/server in this sandbox)**; npm run test:visual — not runnable (needs Node 24 per
  test/visual/config.json; environment has Node 22, recorded in Phase 0); npm run test:desktop —
  not runnable (no Electron environment). No command was skipped silently; each hold has a reason
  and evidence.

## 3d. PHASE 1 WAVE 1 — INTEGRATED (at b32841f)

- chat.js 3215 → 3178 ln with session state (transcript, rejection log, sync-pending,
  turn-project resolution) extracted into pure src/agent-session.js (100% line coverage).
- agent-tools.js 2357 → 1026 ln; tool catalog split into domain factories following the
  existing pattern; registry parity proven by golden test recorded from running pre-split
  code; 9 turn-scoped tools deliberately left inline (recorded reason).
- Combined gate on merged result: 1818 tests / 1771 pass / 47 pre-existing skips / 0 fail;
  build ✓; eval 35/35 ✓; coverage floors hold ✓. No semantic conflicts between slices.
- F-1 deliberately preserved by P1-1 (marked in code + tests); P1-7 owns the fix.

## 3c. PHASE 0 GATE — PASSED (at e7b3d9a)

- Preflight ✓ (roles/models/machine/repo recorded above), baseline ✓ (1782/1735/47/0),
  feedback-loop proof ✓ (simulated-provider eval 35/35, eval case, build, Playwright
  screenshot artifacts/swarm-baseline-1366.png), smoke slice ✓ (SM-1), characterisation ✓
  (SM-1 budget, CH-1 switching/identity, CH-2 cancel/retry, CH-3 page-12 acceptance
  fixture), contract freeze ✓ (docs/agent-contracts.md @ b38835c).
- Suite at gate: **1801 tests, 1754 pass, 47 skip (pre-existing native/benchmark), 0 fail**;
  build ✓; eval 35/35 ✓; coverage 83.35% vs 25% floor ✓; git diff --check ✓.
- **Acceptance fixture status (CH-3)**: core finish-line scenario PINNED GREEN on current
  code — select 3 frames on p12 → send → 3 staged update_box proposals on the correct boxes
  with old→new word diffs → reject 1, apply exactly 2 with one click (below confirm
  threshold 20) → exactly 1 checkpoint → one undo restores exactly those 2 → page switch
  before apply does NOT retarget (apply resolves by change.pageId). Gaps pinned as
  DELIBERATE CHANGE: no overflow display/"Not checked" marker in review card; turn target
  shows page + frame count but not frame ids/model (F-7, F-8 below).

Merge-queue mechanics note: slice branches are rebased onto the integration head after the
writer's worktree is removed (task terminal, tree clean); rebases so far were conflict-free
(disjoint new files). Any real conflict goes back to the writer — never resolved on the
integration branch. Diff review before every merge: both CH diffs = 1 new file each, 0
deletions, no existing file touched, no test.skip/todo/only, no goldens weakened.

## 3b. Findings register (pinned by characterisation tests — candidates for named fix slices)

- **F-1 DATA CORRUPTION (high)**: unsaved project (projectId null) + mid-stream switch →
  `turnProject()` = `turnProjectId ?? state.projectId` (chat.js:1487) falls through to the
  DESTINATION project at save time; session history (chat.js:2996) AND replay.save
  (chat.js:2853) are written into the wrong project and render in its panel. Pinned by
  test/chat-controller-switching.test.js:499 with DELIBERATE CHANGE marker. Fix needs
  contract §2 change (unsaved-project id strategy) + test update. ESCALATION: data-integrity
  boundary — flagged to user in-thread (Muse provider disabled in this environment). Not
  fixed silently inside the swarm.
- **F-2**: conversationId = `conv_<projectId>` only (chat.js:2944); storage records lack
  version/discriminator; two falsy-projectId unsaved sessions share `conv_default`. Pinned
  CH-1 :383,:474. Fix = contract §2 mandated target (Phase 1/2 slice with migration).
- **F-3**: A→B→A mid-stream: turn never aborted (chat.js passes no isStale, :2926-2952);
  deferred finally re-sync REPLACES the live turn timeline DOM with persisted bubbles and
  overwrites the completion status. Pinned CH-1 :323. UX fix candidate in Phase 2.
- **F-4**: late SSE deltas after Stop are still rendered into the transient streaming
  preview on non-cancelling transports (dropped from final transcript). Pinned CH-2 :260,
  DELIBERATE CHANGE §7.
- **F-5**: inline retry after a failed turn resends the prompt without the failed turn's
  tool results and re-dispatches a repeated write tool call (completed writes not tracked
  across turns). Within-turn withLlmRetry does NOT repeat writes (correct). Pinned CH-2
  :400,:450, DELIBERATE CHANGE §7.
- **F-6**: aborted turns persist no partial assistant output to session history
  (saveTurnSession only on success, chat.js:2996); partial steps live only in replay record
  + review card. Pinned CH-2.
- **F-7**: review card computes no overflow/fit on staged text and shows no "Not checked"
  marker (overflow measurement exists only in read tools inspect_layout/list_boxes via
  canvas 2d). Pinned CH-3 :415. Target §10: show overflow incl. still-overflowing part, or
  "Not checked".
- **F-8**: turn target bar shows page label + "N frames selected" count only — not which
  frame ids, not the model (model rides on composer controls/request URL). Pinned CH-3 :377.
  Target §10/04.5: sender clearly sees which frames, which model, which scope.
- **F-9 (found by P1-7 writer, reproduced, NOT yet fixed — slice P1-7b)**: post-turn review
  decisions can write rejections into the wrong project. `endTurn()` clears the turn-active
  flag, so `resolveTurnProject()` falls back to the CURRENT `getProjectId()`;
  `rememberDecisions` (chat.js ~1493) calls `session.recordDecisions` without the review
  session's pinned `projectId` (the review session itself pins `turnId`/`projectId` at
  chat.js ~2880). Reproduced inline: after an A→B switch, a late `recordDecisions` wrote
  B's rejection storage. Exposure is narrow (main.js ~3001 `syncProjectSession` on switch
  normally removes A's review-card DOM; the leak needs a detached/late callback or an
  unnotified projectId change) but real. Violates the frozen §2 invariant ("no session,
  replay, or rejection write for a run may land in a project other than that run's origin
  projectId") — fix is a bug fix against the frozen contract, NOT a contract change.
  Smallest fix: thread the review session's pinned origin projectId into
  `rememberDecisions`/`applyReviewChanges` → `session.recordDecisions` (chat.js ~1457-1524
  + agent-session.js signature + regression test in chat-controller-switching.test.js).
  → FIXED in P1-7b (3e89177): explicit origin param + PROJECT_MISMATCH refusal guard.
- **F-10 (low, deferred — found by P1-7b writer)**: the in-memory `rejectionLog` is session-global
  and reloaded per project on `loadSession`; a late post-switch decision for origin A merges into
  the in-memory log (which may hold B's loaded rejections) and saves that whole log to A's slot.
  B's storage never receives it (P1-7b fix holds); impact is nuisance-level cross-flagging of
  proposals in A's review card, not user-data corruption. Deferred: home is the Phase 2
  review-strip / refusal-memory work (brief §05 "examine rejectOthers and the refusal-memory path
  carefully"), which re-examines this path with the review UI extraction (P1-5). Recorded, not a
  new slice now.
  **UPDATE 2026-12-25 (P2-1 writer advisory review)**: P1-7b holds (late origin-A decision saves
  to A's slot, never directly to B's). F-10 reproduces as recorded. **NEW finding**: on the next
  legitimate B decision, `recordDecisions` persists the whole polluted in-memory log to B's slot —
  so A's entry does reach B's storage indirectly, contradicting the earlier "B's storage never
  receives it" assessment. Also: `rejectIds` has no PROJECT_MISMATCH refusal (unlike
  `applyReviewChanges`) — it is the live vector for late post-switch decisions. Impact still
  nuisance-level cross-flagging (keys include pageId), not corruption. Not fixed in P2-1 per
  brief; candidate for a dedicated refusal-memory hardening slice (Kimi routing per §4 — touches
  review/apply semantics).

Smoke slice verdict: PIPELINE PROVEN. Brief format, worktree isolation, writer model
(kimi-k3.2-flash, thought_level=max, mode=fullAccess — verified in delegate result), commit,
handoff format (≤30 lines, exact commands + exit codes), merge queue, and integration gate
all worked end to end on the first slice. Writer stayed inside owned paths (verified by diff
review: 1 new file, no existing file touched, no goldens weakened).

### Feedback-loop proof (Phase 0 harness proof, all four kinds executed)

- Simulated-provider fixture: `npm run eval:agent` runs the real harness against
  createSimulatedProvider — 35/35 cases passed (baseline and re-verified at every gate).
- One eval case: included in the 35/35 run above (e.g. openai-agent-duplicate-call-id-guard).
- One build: `npm run build` exit 0 (556-638ms across gate runs).
- One Playwright screenshot: chromium installed via `npx playwright install chromium`
  (chromium-1255); built app served via `vite preview` on port 4199; headless capture at
  1366×768 produced artifacts/swarm-baseline-1366.png (110 KB, title "Nixio — Biên tập trang
  truyện", body 55822 chars — real render verified by eye: project panel, canvas, welcome
  screen, status bar all present). Screenshot script was temp-only, removed after capture;
  artifacts/ is gitignored. NOTE: visual-baseline comparison gate needs Node 24 per
  test/visual/config.json canonical env (we have Node 22) — baseline comparison not run;
  ad-hoc screenshot proof only.

## 3a. Contract freeze

- docs/agent-contracts.md committed (orchestrator-owned): module boundaries, run identity
  (incl. conversationId gap + mandated target), event contract (all event types + status
  vocabularies + error codes), tool metadata schema, mode contract, budget contract,
  cancellation contract, review contract, provider/secrets boundaries, acceptance fixture
  definition. All constants verified against source at f5ddae8.
- Frozen BEFORE the characterisation wave and all Phase 1 consumer work.

## 4. Decisions / deferred side quests

- 2026-12-25T~13:55Z (Muse relay of Artur's standing decision — QUOTA ROUTING BY DIFFICULTY,
  effective from the next slice boundary): Kimi K3.2 Flash Max quota is the scarce resource;
  route by difficulty to maximize it where it matters:
  * **Kimi K3.2 Flash Max** → harder slices: harness logic, behavior-sensitive extractions,
    anything touching permissions, identity, review/apply semantics, state contracts, or code
    where a subtle behavioral change is the risk. Max effort stays.
  * **Mistral 5 Flash Max** → lighter/medium slices: mechanical extractions with characterisation
    tests already pinning behavior, straightforward UI wiring, i18n strings, test additions, docs,
    small well-specified changes. This is now DELIBERATE load balancing, not only fallback.
  * **Hy 4.1 Flash free high** → unchanged: frontend/CSS/visual review and mechanical frontend
    only, never harness logic.
  * Balance rule: well-pinned + tight brief → Mistral is enough, Kimi quota stays for the next
    hard slice. If a Mistral slice fails verification or behavior risk turns out higher than the
    brief assumed → escalate that slice to Kimi rather than retrying Mistral repeatedly.
  * After the 16:20 CET reset, do NOT dump the whole queue on Kimi; assign per slice by difficulty
    and note the routing reason in the dispatch record.
  * Writer concurrency cap and merge queue rules unchanged.
  * P2-1 (already running on Mistral at the time of this decision) stays on Mistral per the
    slice-boundary rule; the new routing applies from P2-2 onward. If P2-1 fails verification,
    escalate to Kimi per the balance rule.

- SQ-1: npm audit 2 vulnerabilities (1 low, 1 critical) in devDependency tree. Deferred: dependency upgrades out of scope per run rules; smallest-fix comparison to be written if a slice needs it.
- Main checkout's uncommitted package-lock.json change: preserved, not ours, excluded from all slices.
- 2026-12-25 (thread 2): P1-7 merged at ba97d17. Writer surfaced F-9 (post-turn rejection-write
  leak, reproduced). Smallest-fix comparison, decided by orchestrator under Artur's standing
  decision #1 (identity fix / no-leak invariant, already approved for this boundary):
  (a) fix now as small slice P1-7b — threads the review session's pinned origin projectId into
  recordDecisions; ~small diff, removes a reproduced data-integrity path BEFORE P1-2..P1-5 churn
  moves the same chat.js region (avoids rework/conflict), implements the already-frozen §2
  invariant so no contract change and no new Artur decision is required;
  (b) defer to Phase 2 — leaves a reproduced leak on the integration branch while four chat.js
  slices land on top of the unfixed code;
  (c) fold into P1-2 — mixes a bug fix with a refactor extraction, violating one-acceptance-check
  per slice and delaying the fix.
  Decision: (a) P1-7b dispatched immediately after this state commit, ahead of P1-2. Flagged here
  and in thread status so Artur can countermand at the next Muse check; the slice is a separate
  branch and drops cleanly if vetoed.
- 2026-12-25T12:09Z (Muse relay of Artur's standing instruction): Kimi 429 quota event (see §5) →
  quota fallback rung 2 activated for this phase: Mistral 5 Flash Max writes already-specced
  frozen-contract slices (P1-2 re-dispatched on it); Hy 4.1 Flash free high remains frontend/CSS/
  i18n/mechanical only, never harness logic. Writer concurrency lowered to 1 to reserve Mistral
  budget for orchestration + Phase 3 verification. Mistral 429 → pause + escalate, no further
  degradation. Kimi quota reset 16:20:43 CET → writers return to Kimi K3.2 Flash Max. Recorded as
  a quota/fallback switch with reason; every rung gets the same brief format and the same gate.
- 2026-12-25 (orchestrator decision, P1-3): budget overage accepted as recorded deviation. The
  P1-3 writer stop-and-reported 881 changed lines vs the 600 cap (285 module + 387 tests +
  59/150 chat.js). Source-changed lines ≈ 494 are within cap; the overage is test + doc-header
  lines on a green, coherent, single-commit slice. Splitting post-hoc would cost more rework
  than the overage risks. Future extraction briefs keep the 600 cap and the stop-and-report rule.
- 2026-12-25 (orchestrator decision, P1-4): second budget overage accepted as recorded deviation
  (795 total vs 600 cap; source-changed 433 within cap; overage is the mandated new-test file).
  Convention recorded for future briefs: the 200-600 changed-line cap is applied to SOURCE-changed
  lines; mandated new-test suites are accounted separately and flagged in the handoff. Per-slice
  deviations remain recorded here rather than silently absorbed.

## 5. Blockers / quota / incidents

- 2026-12-25T15:12Z (post-P2-4a merge): **P2-4a MERGED at 825c229, gate GREEN** (orchestrator-run:
  npm test 1925/1878/0/47, build 570ms, diff-check ✓; CSS-only slice — no eval/coverage needed).
  Written by Mistral writer (re-routed from Hy after quota event). Fourth Phase 2 slice integrated:
  container queries live at 300/380/720 breakpoints, composer wrap fixed, pre-existing popover
  bug fixed. Source 90 lines (under 200 floor — recorded deviation: concise approach). Integration
  head 825c229 (+ state commits). Merge queue empty. Kimi quota reset at 15:20:43Z (~8min away).
  Next: F-10 refusal-memory hardening slice → Kimi routing per §4 (touches review/apply semantics
  = hard slice). Then P2-4b (IME verification + progress consolidation) → Mistral. Then Phase 2
  gate + Phase 3.

- 2026-12-25T~14:56Z **QUOTA EVENT — Hy 4.1 Flash free (OpenCode) circuit-broken.** The P2-4a
  writer (opencode/hy4-flash-free, variant=high, taskId `…delegate-task:p2-4a-container-queries-r1`)
  FAILED with "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep
  going, or switch models." Failure classification: EXTERNAL (provider quota), not incorrect code.
  Impact: zero — the writer died before any commits (CSS-only slice, no work entered the merge
  queue). **Re-routing P2-4a to Mistral 5 Flash Max** per the balance rule (§4): CSS container
  queries are well-specified, mechanical frontend work — Mistral is sufficient. Hy remains
  available for Phase 3 frontend/UX review (advisory) if its quota recovers by then; otherwise
  Phase 3 Hy review is held with reason recorded. This is the first Hy quota event of the run.

- 2026-12-25T14:51Z (management check correction): A management check reported this thread as
  "cancelled since 14:42Z" with P2-2/P2-3 "not integrated." **Verified against git: this is
  incorrect.** Branch `feat/agent-workspace-refactor` @ `a118df8` contains P2-1 (47ba2e9), P2-2
  (78057f3 + i18n 120af3e), and P2-3 (ce6259f + i18n 930f884), all merged via the merge queue with
  full orchestrator gates. Files verified on disk (src/agent-turn-target.js,
  test/agent-progress-line.test.js, test/agent-empty-suggestions.test.js all present). Test suite
  re-run at handoff head: **1925/1878/0/47** — matches the recorded gate. Both local branches
  synced at `a118df8`. The management thread-list view was stale. Thread 3 remains active and
  resumes orchestration: next is P2-4 (responsive/container queries + IME).

- 2026-12-25T14:41Z (post-P2-3 merge): **P2-3 MERGED at ce6259f + i18n 930f884, gate GREEN**
  (orchestrator-run: npm test 1925/1878/0/47, build 627ms, eval 35/35, coverage 83.43% total /
  chat.js 76.62% / agent-composer.js+agent-transcript.js 100% lines, diff-check ✓, pins 71/71 ✓).
  Written by Mistral writer per §4 routing. Third Phase 2 slice integrated: progress line +
  composer final row + empty-state suggestions ≤3 live. Integration head 930f884. Merge queue
  empty. No blockers, no new quota events, no resource incidents. Kimi quota reset at 15:20:43Z
  (~40min away). Next: P2-4 (responsive/container queries + i18n/IME) — CSS portions route to Hy
  per §4; IME behavior logic routes by sensitivity. F-10 refusal-memory hardening slice candidate
  for Kimi after reset (touches review/apply semantics = hard slice per §4).

- 2026-12-25T14:20Z (post-P2-2 merge): **P2-2 MERGED at 78057f3 + i18n 120af3e, gate GREEN on the
  merged result** (orchestrator-run: npm test 1910/1863/0/47, build 639ms, eval 35/35, coverage
  83.54% total / chat.js 76.64% / agent-turn-target.js 100% all metrics, diff-check ✓, pins 56/56 ✓).
  Written by Mistral writer per Artur's difficulty routing §4 (light/medium slice). Second Phase 2
  slice integrated: F-8 scope/model visibility live — turn bar now names frames ("Khung 1, 2, 3")
  + model before send. Integration head 120af3e. Merge queue empty. No blockers, no new quota
  events, no resource incidents. Kimi quota reset at 15:20:43Z (~1h away). Next: P2-3 (progress
  line + composer final row) — routing per §4.

- 2026-12-25T~14:30Z (post-P2-1 merge): **P2-1 MERGED at 47ba2e9 + i18n 5f3ef36, gate GREEN on the
  merged result** (orchestrator-run: npm test 1903/1856/0/47, build 598ms, eval 35/35, coverage
  83.53% total / chat.js 76.53% / agent-review-ui.js 100% lines / all five modules 100% lines,
  diff-check ✓, CH-3+F-9 pins 18/18 ✓). Written by the FALLBACK Mistral writer (rung 2) — recorded
  for swarm accounting. First Phase 2 slice integrated: persistent review strip + F-7 staged-text
  overflow marker live. F-10 advisory review returned a NEW finding (indirect cross-project
  rejection-log pollution via rejectIds, nuisance-level) recorded §3b. Integration head 5f3ef36.
  Merge queue empty. No blockers, no new quota events since 12:04Z, no resource incidents. Kimi
  quota reset still pending at 15:20:43Z. Next: P2-2 (F-8 scope/model visibility) — routing per
  Artur's difficulty decision §4.

- 2026-12-25T13:39Z (thread 3 takeover + P2-1 dispatch): Thread 3 verified head `d3387be` clean on
  `feat/agent-workspace-refactor`, read §7 seed, surveyed the review-card region (chat.js:1487-1647,
  call sites :2862/:2925), overflow measurement (src/canvas.js:673 textOverflows, :660 measureContext
  — unavailable in fake-DOM tests), CH-3 F-7 pin (test/agent-acceptance-page12.test.js:415-483), and
  the extracted pure decision layer (src/agent-review-ui.js). Dispatched **P2-1** (review strip +
  F-7 overflow marker + F-10 advisory) to Mistral 5 Flash Max writer (fallback rung 2; Kimi quota
  still down until 15:20:43Z). taskId `…delegate-task:p2-1-review-strip-r1`, worktree isolation,
  model/options verified in delegate result (acpRegistry_mistral_vibe / mistral-5-0-flash / thinking=max).
  Integration head 3c10f6b (state commit). Merge queue empty. Writer concurrency 1 of cap 2
  (chat.js-adjacent slices stay sequential). No blockers, no new quota events, no resource incidents.

(None. No quota events, no fallback switches, no wrong-model incidents, no resource
incidents; writer concurrency held at the machine cap of 2 throughout.)

- 2026-12-25T11:48Z (Muse check, 12:48 CET): P1-7 writer RUNNING (taskStatus workState=working,
  model/options still verified kimi-k3.2-flash/max+fullAccess). Branch swarm/p1-7-identity created
  in worktree t3-a524714e; uncommitted edits so far confined to Own paths (docs/agent-contracts.md,
  src/agent-session.js, src/controllers/chat.js, test/agent-session.test.js,
  test/chat-controller-switching.test.js). Outcome: no merges yet this thread; integration head
  0e261b4; merge queue empty; no blockers, no quota events. Orchestrator is waiting on the writer
  handoff and will not end its turn while the writer runs.
- 2026-12-25T~12:05Z (post-merge status): **P1-7 MERGED at ba97d17, gate GREEN on the merged
  result** (orchestrator-run: npm test 1826/1779/0/47, build 552ms, eval 35/35, coverage 83.33%
  total / chat.js 75.62% / agent-session.js 100% / chat-storage.js 96.70%, diff-check ✓).
  Integration head ba97d17. Merge queue empty. F-1 data-corruption path (unsaved-origin history +
  replay leaking into destination project) is now fixed and pinned; F-2 per-conversation identity
  landed with additive versioned records + legacy migration + rollback tests. New finding F-9
  (post-turn rejection-write leak, reproduced) recorded in §3b; fix slice P1-7b queued next per
  §4 decision. No blockers, no quota events, no resource incidents; writer concurrency 1 of cap 2
  (dependency-aware queue: P1-7b and P1-2..P1-5 all touch chat.js → sequential).
- 2026-12-25T~12:20Z (post-P1-7b status): **P1-7b MERGED at 3e89177, gate GREEN on the merged
  result** (orchestrator-run: npm test 1832/1785/0/47, build 677ms, eval 35/35, coverage 83.28%
  total / chat.js 75.39% / agent-session.js 100%, diff-check ✓). Integration head 3e89177 (+ state
  commits). Merge queue empty. F-9 (post-turn rejection-write leak) fixed and pinned with pre-fix
  red proof; F-10 (low, in-memory rejectionLog cross-project carry) recorded deferred to Phase 2
  refusal-memory review. Thread-2 integrated so far: P1-7 + P1-7b, both gate-green. Next: P1-2
  turn-coordination extraction (Artur decision #2). No blockers, no quota events, no resource
  incidents; writer concurrency 1 of cap 2 (chat.js slices remain sequential).
- 2026-12-25T12:04Z **QUOTA EVENT — Kimi circuit-broken for this phase.** The P1-2 writer
  (kimi-k3.2-flash / acpRegistry_codebuddy_code, taskId `…delegate-task:p1-2-turn-coordination-r1`)
  FAILED with `Quota exceeded: 429 usage exceeds frequency limit … reset at 2026-12-25 23:20:43
  UTC+8` (= 2026-12-25T15:20:43Z = 16:20:43 CET). Failure classification: EXTERNAL (provider
  quota), not incorrect code. Impact: zero — the writer died during exploration with NO commits
  and a clean tree (verified: worktree t3-65707b05 status/diff empty, HEAD = base 46212c9);
  worktree removed, dead branch deleted (fully merged, no unique commits). No work entered the
  merge queue from the failed lane.
- 2026-12-25T12:09Z (Muse check 13:08 CET) **FALLBACK ACTIVE per Artur's standing instruction**:
  Kimi quota exhausted until 16:20:43 CET → writer fallback rung 2 in effect: Mistral 5 Flash Max
  (acpRegistry_mistral_vibe / mistral-5-0-flash, thinking=max, mode=auto-approve) takes
  already-specced slices with frozen contracts (harness logic — NEVER Hy); Hy 4.1 Flash free high
  (opencode) stays frontend/CSS/i18n/mechanical-renames only. P1-2 re-dispatched to a fresh
  Mistral writer with the same brief and same gate (taskId `…delegate-task:p1-2-turn-coordination-r2`).
  Writer concurrency held at 1 (not the cap of 2) to reserve Mistral budget for orchestration and
  Phase 3 verification. If the Mistral writer also 429s: pause the slice and escalate to Artur via
  this file — do not degrade to Hy for non-frontend code. When Kimi quota resets (16:20:43 CET),
  writers return to Kimi K3.2 Flash Max in Codebuddy per Artur's standing instruction. Same brief
  format and same gate on every rung (fallback model = different product).
- 2026-12-25T12:25Z (post-P1-2 status): **P1-2 MERGED at 1e75c6f, gate GREEN on the merged result**
  (orchestrator-run: npm test 1839/1792/0/47, build 582ms, eval 35/35, coverage 83.27% total /
  chat.js 75.37% / agent-turn.js 100% / agent-session.js 100%, diff-check ✓). Written by the
  FALLBACK Mistral writer (rung 2) — recorded for swarm accounting. Integration head 1e75c6f
  (+ state commits). Merge queue empty. Thread-2 integrated: P1-7, P1-7b, P1-2 — all gate-green.
  Residual risk from P1-2 diff review (unguarded acquire() in runTurn, unreachable edge) named for
  the Phase 3 verifier. Next: P1-3 composer/picker extraction (Mistral writer while Kimi quota is
  down; concurrency held at 1). No blockers; no further quota events since 12:04Z; no resource
  incidents.
- 2026-12-25T12:45Z (post-P1-3 status): **P1-3 MERGED at a34c215, gate GREEN on the merged result**
  (orchestrator-run: npm test 1858/1811/0/47, build 684ms, eval 35/35, coverage 83.44% total /
  chat.js 75.91% / agent-composer.js 100% / agent-turn.js 100% / agent-session.js 100%, diff-check
  ✓). Written by the FALLBACK Mistral writer (rung 2) — recorded for swarm accounting. Contract
  §5 doc reference updated by orchestrator (agentModes definition site moved to
  src/agent-composer.js, re-exported; shape unchanged). Integration head a34c215 (+ state commits).
  Merge queue empty. Thread-2 integrated: P1-7, P1-7b, P1-2, P1-3 — all gate-green. chat.js now
  3092 lines (from 3215 at run start). Next: P1-4 transcript/streaming extraction. No blockers; no
  quota events since 12:04Z; Kimi reset still pending at 16:20:43 CET; no resource incidents.
- 2026-12-25T13:00Z (post-P1-4 status): **P1-4 MERGED at 877560f, gate GREEN on the merged result**
  (orchestrator-run: npm test 1871/1824/0/47, build 776ms, eval 35/35, coverage 83.41% total /
  chat.js 75.69% / agent-transcript.js 100% lines / agent-composer.js 100% / agent-turn.js 100% /
  agent-session.js 100%, diff-check ✓). Written by the FALLBACK Mistral writer (rung 2) — recorded
  for swarm accounting. Second budget overage accepted as recorded deviation (§4 convention:
  cap applies to source-changed lines). Integration head 877560f (+ state commits). Merge queue
  empty. Thread-2 integrated: P1-7, P1-7b, P1-2, P1-3, P1-4 — all gate-green; all four extracted
  modules at 100% line coverage. chat.js now 3065 lines (from 3215 at run start, −150). Next:
  P1-5 change-review UI extraction (last Phase 1 slice), then Phase 1 gate + Phase 2 dock slices.
  No blockers; no quota events since 12:04Z; Kimi reset pending 16:20:43 CET; no resource incidents.
- 2026-12-25T13:20Z (Phase 1 gate): **P1-5 MERGED at 1311ffc and the PHASE 1 GATE PASSED**
  (§3e). Orchestrator-run on the merged result: npm test 1899/1852/0/47, build 606ms, eval 35/35,
  coverage 83.39% total with all five extracted modules at 100% lines, test:autosave all pass,
  CH-3+F-9 pins 17/17 explicit rerun, diff-check ✓. Held with reasons: test:onboarding 9 fail —
  pre-existing environment failure verified identical at baseline f5ddae8 (0/9 'fetch failed');
  test:visual (Node 24 needed) and test:desktop (no Electron) not runnable here. P1-5 written by
  the FALLBACK Mistral writer (rung 2) — recorded for swarm accounting. Integration head 1311ffc
  (+ state commits). Merge queue empty; no writers running; no slices awaiting integration.
  Thread-2 integrated total: P1-7, P1-7b, P1-2, P1-3, P1-4, P1-5 — six slices, all gate-green.
  **Thread 2 hands off at context budget at this phase gate** — see §7 for the exact next step.

## 7. Hand-off seed for the next orchestrator thread (THREAD 3 HANDS OFF HERE at 2026-12-25T15:35Z, at the PHASE 2 GATE)

**Handoff note:** thread 3 ends its turn at context budget at the Phase 2 gate. **PHASE 2 GATE
PASSED (§3f).** All Phase 2 slices integrated: P2-1, P2-2, P2-3, P2-4a, P2-4b, F-10 — all
gate-green. Merge queue empty, no writers running, no slices awaiting integration. Both local
branches synced. A fresh orchestrator thread seeds from this file for Phase 3.

Current head: see git log (state commits on top of `d5c5ac0`) on feat/agent-workspace-refactor
(local only — nothing pushed, no PR opened, per hard rules; feat/agent-workspace-refactor-2
fast-forwarded in sync). Thread 3 took over at 2026-12-25T13:39Z from thread 2
(mcp:386f4351-fe22-4e88-8fdd-d0ee59d7e0f4).

**Phase 2 integrated (all gate-green, §3f):**
- P2-1 (47ba2e9): review strip + F-7 overflow marker — Mistral writer
- P2-2 (78057f3): F-8 scope/model visibility — Mistral writer (§4 routing)
- P2-3 (ce6259f): progress line + composer + suggestions — Mistral writer
- P2-4a (825c229): container queries + responsive CSS — Mistral writer (re-routed from Hy quota)
- P2-4b (d5c5ac0): IME characterisation (15 tests) + progress consolidation — Mistral writer
- F-10 (c3e3e14): refusal-memory hardening — **Kimi writer** (first Kimi slice after reset)

Suite at Phase 2 gate: **1945 tests / 1898 pass / 0 fail / 47 pre-existing skips** (run-start
baseline: 1782/1735/47/0; +163 tests added by the swarm, all passing). Coverage 83.86% total,
chat.js 78.41%. chat.js ~3450 lines (from 3215 at run start).

**Quota status:** Kimi quota reset PASSED at 15:20:43Z. Hy free tier quota EXHAUSTED (§5, ~14:56Z) —
Hy may not be available for Phase 3 review; if so, record as held with reason. Route per §4:
Kimi = hard slices, Mistral = light/medium, Hy = frontend-only (if quota recovers).

**Next actions (Phase 3):**
1. **Phase 3 independent verification** — dispatch a fresh Mistral 5 Flash Max read-only verifier
   thread. Named lenses: (a) residual risks from P1-2 (unguarded turns.acquire in runTurn) and
   P1-4 (falsy frame-handle edge) diff reviews; (b) history-labels scan extension from P1-5
   (test/history-labels.test.js scans only main.js+controllers/, apply-batch checkpoint call moved
   to src/); (c) P2-4b escalation: ask-user custom answer input lacks keyCode===229 IME fallback
   (low risk, hardening opportunity); (d) P2-4a deviations: effort-into-model-menu needs JS slice,
   vertical popover flip near top edge needs JS; (e) verify the full finish-line scenario
   end-to-end. Verifier reads diff + spec directly, reruns checks itself, never the orchestrator's
   summary.
2. **Hy 4.1 Flash frontend/UX review** (advisory only) — if Hy quota has recovered; otherwise
   record as held with reason. Hy is never sole reviewer of a slice it wrote (P2-4a was re-routed
   to Mistral, so no Hy-written slices exist).
3. **Visual/perf measurement** — Playwright screenshots at 1366×768, 1920×1080, 1024×768, panel
   widths 300/380/720, light/dark, vi/en/ja. Measure dock-open latency, typing latency, time to
   preview, DOM updates pumping 1000 deltas, resources after 20 open/close cycles.
4. **Docs update** — README.md, DESIGN.md, docs/architecture.md. Rollback instructions per part.
5. **Final handover to user** — PR description with Verification section, swarm accounting
   (slices per model, quota events, merge queue history, review share). Push/PR only if Artur
   asks separately.

Mechanics that worked (keep): writer briefs with Own/Read-only/Do-not-touch paths + ≤30-line
handoff + stop condition; worktree isolation per writer; diff review before every merge; rebase
slice branch after removing writer's worktree (remember: `git rebase <upstream> <branch>` leaves
HEAD on <branch> — switch back before merging); gate on the MERGED result; commit SWARM_STATE.md
so writer worktrees see it; commit i18n keys separately after merge; poll writers with bounded
bash-sleep + task_status cycles; sync the -2 branch from its own worktree after each state commit.

## 6. Evidence table

| Slice | Verified problem → change | Files | Evidence (orchestrator-run gate on merged result) | Status |
|---|---|---|---|---|
| P1-7 (ba97d17) | F-1: unsaved-origin turn's history + replay record leaked into destination project on mid-turn switch → explicit turn-active flag pins exact origin; falsy origin = memory-only, no fallthrough; replay.save guarded. F-2: conversationId derived only from projectId (two conversations indistinguishable, falsy ids collapse to conv_default) → per-conversation `conv_<scope>_<uuid>` id minted per conversation, persisted additively with versioned records, legacy records migrate on read, rollback lossless | src/agent-session.js, src/chat-storage.js, src/controllers/chat.js, docs/agent-contracts.md §2, test/agent-session.test.js, test/chat-controller-switching.test.js, test/chat-storage-identity.test.js (new) | npm test 1826/1779/0/47 ✓ · build ✓ 552ms · eval:agent 35/35 ✓ · coverage 83.33% total, chat.js 75.62%, agent-session.js 100%, chat-storage.js 96.70% (floor 25%) ✓ · git diff --check ✓ · diff review: 4 pin tests flipped to fixed-behavior assertions with equivalent-or-better coverage, no skip/only/todo, all paths owned | MERGED, gate GREEN |
| P1-7b (3e89177) | F-9: post-turn review decisions wrote rejections into the current (destination) project after a switch; cross-project apply targeted current pages → explicit origin projectId threaded into recordDecisions (both call sites); applyReviewChanges refuses on project mismatch before any side effect ({refused:true, reason:"PROJECT_MISMATCH"}); origin passed by construction to applyAcceptedChanges | src/agent-session.js, src/controllers/chat.js (change-review region + rejectIds call site), test/agent-session.test.js, test/chat-controller-switching.test.js | npm test 1832/1785/0/47 ✓ (+6 new, pre-fix red proven) · build ✓ 677ms · eval:agent 35/35 ✓ · coverage 83.28% total, chat.js 75.39%, agent-session.js 100% ✓ · diff-check ✓ · diff review: minimal fail-closed guard, contracts untouched, no skip/only/todo | MERGED, gate GREEN |
| P1-2 (1e75c6f) — FALLBACK writer (mistral-5-0-flash/max) | Turn coordination scattered as inline closure state in chat.js (activeController lock, runIdentity literal, flush condition, session pairing) → extracted into pure src/agent-turn.js with small owned API (isActive/acquire/release/stop/isAborted/mintRunId/captureIdentity/beginTurn/endTurn), exactly-once settlement, shouldFlush decision centralized; chat.js left with thin 1:1 wiring, zero activeController refs | src/agent-turn.js (new), test/agent-turn.test.js (new, 7 tests), src/controllers/chat.js (turns region + lock references only) | npm test 1839/1792/0/47 ✓ (+7 new) · build ✓ 582ms · eval:agent 35/35 ✓ · coverage 83.27% total, chat.js 75.37%, agent-turn.js 100%, agent-session.js 100% ✓ · diff-check ✓ · all existing test files byte-identical · diff review: endReview reordering verified unobservable; residual risk (unguarded acquire in runTurn, unreachable edge) named for Phase 3 verifier | MERGED, gate GREEN |
| P1-3 (a34c215) — FALLBACK writer (mistral-5-0-flash/max) | Composer/picker state inline in chat.js (mode persistence, search config, skill prefs, model recents/favorites, effort decisions, blocked-model) → extracted into pure src/agent-composer.js with small owned API; agentModes/agentModeOptions moved + re-exported (import surface preserved); localStorage keys byte-compatible; chat.js net −91 lines with thin wiring; delegation to existing model-config/agent-skills/reasoning-effort modules, not duplication | src/agent-composer.js (new), test/agent-composer.test.js (new, 19 tests), src/controllers/chat.js (composer/picker region only), docs/agent-contracts.md §5 reference (orchestrator glue) | npm test 1858/1811/0/47 ✓ (+19 new) · build ✓ 684ms · eval:agent 35/35 ✓ · coverage 83.44% total, chat.js 75.91%, agent-composer.js 100% lines ✓ · diff-check ✓ · all existing test files byte-identical · diff review: effort logic final-state-identical (case matrix), setMode reordering unobservable, no stale mode readers · budget overage 881/600 accepted as recorded deviation | MERGED, gate GREEN |
| P1-4 (877560f) — FALLBACK writer (mistral-5-0-flash/max) | Transcript/streaming state inline in chat.js (followingTail flag + scroll decisions, streaming preview accumulation/rAF scheduling, message-list index bookkeeping) → extracted into pure src/agent-transcript.js (createTailFollower, createStreamPreview, plan* functions); F-3/F-4 pin behavior preserved exactly (no cancellation check added); event contract §3 unchanged; chat.js net −27 with thin wiring; renderReviewCard untouched (P1-5 region) | src/agent-transcript.js (new), test/agent-transcript.test.js (new, 13 tests), src/controllers/chat.js (scroll/follow + streaming + message-bookkeeping regions only) | npm test 1871/1824/0/47 ✓ (+13 new) · build ✓ 776ms · eval:agent 35/35 ✓ · coverage 83.41% total, chat.js 75.69%, agent-transcript.js 100% lines ✓ · diff-check ✓ · CH-1/CH-2/CH-3 pins byte-identical (66/66) · diff review: onFlush/followTail + onClear + delta wiring verified equivalent; residual risk (falsy frame-handle edge, unreachable) named for Phase 3 verifier · budget overage 795/600 accepted as recorded deviation | MERGED, gate GREEN |
| P1-5 (1311ffc) — FALLBACK writer (mistral-5-0-flash/max) | Change-review UI state inline in chat.js (aiApplies bookkeeping, accept/reject/apply decision flow, review card display decisions) → extracted into pure src/agent-review-ui.js (createAiApplyLog, createAppliedBatchLog, createReviewDecisionFlow owning the F-9 refusal + one-checkpoint rule + pinned origin, pure display/decision helpers); review contract §8 unchanged, agent-review.js engine read-only; F-7/F-10 preserved not fixed; chat.js net −19 with thin wiring; prompt*/renderPlanCard untouched | src/agent-review-ui.js (new), test/agent-review-ui.test.js (new, 28 tests), src/controllers/chat.js (change-review region + one wiring line) | npm test 1899/1852/0/47 ✓ (+28 new) · build ✓ 606ms · eval:agent 35/35 ✓ · coverage 83.39% total, chat.js 75.54%, agent-review-ui.js 100% lines ✓ · diff-check ✓ · CH-3+F-9 pins 17/17 explicit rerun ✓ · 13-scenario before/after drive byte-identical · diff review: checkpoint call label+kind verified identical; undo semantics verified unchanged; history-labels scan gap accepted + named for Phase 3 · source 500 within cap | MERGED, gate GREEN — Phase 1 gate PASSED (§3e) |
| P2-1 (47ba2e9 + i18n 5f3ef36) — FALLBACK writer (mistral-5-0-flash/max) | F-7: review card showed old→new text diffs but never measured whether staged after-text still overflows its bubble, no "Not checked" marker → per-row overflow/fit/unknown marker computed from STAGED after-text via textOverflows (canvas 2d), honest "Not checked" when measurement unavailable. Review card rendered inline in chat log with no persistent summary → persistent review strip at log/composer boundary ("N proposals · M still overflowing" + View changes), card collapses behind strip until expanded | src/agent-review-ui.js (+63 pure decisions), src/controllers/chat.js (+166/−2 review-card region + strip wiring), src/agent-panel.css (+77), locales/vi.js+en.js+ja.js (+7 keys each, orchestrator), test/agent-review-ui.test.js (+104), test/agent-acceptance-page12.test.js (+52/−11, authorized F-7 pin flip + 1 strip test) | npm test 1903/1856/0/47 ✓ (+4 new) · build ✓ 598ms · eval:agent 35/35 ✓ · coverage 83.53% total, chat.js 76.53%, agent-review-ui.js 100% lines, all 5 modules 100% lines (floor 25%) ✓ · git diff --check ✓ · CH-3+F-9 pins 18/18 ✓ · diff review: pure decisions follow P1-5 pattern, canvas probe try/catch → honest null, strip counts only OPEN rows, no skip/only/todo, no Do-not-touch paths · source 307 within cap · F-10 new finding recorded §3b | MERGED, gate GREEN |
| P2-2 (78057f3 + i18n 120af3e) — Mistral writer (difficulty routing §4) | F-8: turn target bar showed only page label + frame count ("Tr.12 · 12.png / 3 khung đã chọn"), no frame identities, no model → multi-selection now names the frames themselves ("Khung 1, 2, 3" — 1-based numbers matching review-row labels) and the transcript turn bar appends the model badge ("Mô hình: Gemini (gemini-2.5-flash)"), captured at send time | src/agent-turn-target.js (new, +51 pure), src/controllers/chat.js (+19/−5 turn-target region), locales/vi.js+en.js+ja.js (+2 keys each, orchestrator), test/agent-turn-target.test.js (new, +82), test/agent-acceptance-page12.test.js (+33/−17, authorized F-8 pin flip) | npm test 1910/1863/0/47 ✓ (+7 new) · build ✓ 639ms · eval:agent 35/35 ✓ · coverage 83.54% total, chat.js 76.64%, agent-turn-target.js 100% all metrics (floor 25%) ✓ · git diff --check ✓ · pins 56/56 ✓ · diff review: pure module credential-safe by construction (no provider imports), model label via providerLabel badge (no credential read), deviation: model on turn bar only (composer context bar pinned by unowned test) · source 70 within cap | MERGED, gate GREEN |
| P2-3 (ce6259f + i18n 930f884) — Mistral writer (difficulty routing §4) | Status area was a single plain-text <p>; composer had mode/model/effort/send spread across the form; empty state offered 7 static suggestions → expandable progress line in status row (groups consecutive read tools via groupTimelineTools, separates writes/errors/questions, no fabricated percentage, additive to #chat-status); compact composer final row (mode/model-picker/effort/more-menu/Send-Stop) with detailed config behind overflow menu; empty-state suggestions ≤3 context-dependent (shorten selected / glossary check / overflow check) with guidance pointers for no-page and no-model states | index.html (+21/−13 chat panel), src/controllers/chat.js (+220/−1 status+composer+empty-state regions), src/agent-transcript.js (+48 pure planProgressLine), src/agent-composer.js (+35 pure planEmptySuggestions), src/agent-panel.css (+121), locales/vi.js+en.js+ja.js (+7 keys each, orchestrator), test/agent-progress-line.test.js (new, +112), test/agent-empty-suggestions.test.js (new, +81) | npm test 1925/1878/0/47 ✓ (+15 new) · build ✓ 627ms · eval:agent 35/35 ✓ · coverage 83.43% total, chat.js 76.62%, agent-composer.js+agent-transcript.js 100% lines (floor 25%) ✓ · git diff --check ✓ · pins 71/71 ✓ · diff review: catalogueText silent-key pattern, planProgressLine reuses groupTimelineTools, no fabricated percentages, pure helpers follow pattern · source 445 within cap · deviations: progress additive (full consolidation → P2-4), composer wraps at 380px (→ P2-4) | MERGED, gate GREEN |
| (earlier slices SM-1..P1-6) | see §3 merge queue history rows 1-6 | — | gates recorded per row in §3 | MERGED |
