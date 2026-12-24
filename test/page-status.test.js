import assert from "node:assert/strict"
import test from "node:test"
import { PAGE_STATUS_SEVERITY, PAGE_STATUSES, derivePageStatus, summarizePageStatuses } from "../src/page-status.js"

const box = (extra = {}) => ({ id: crypto.randomUUID(), text: "Xin chào", ...extra })

test("a page with nothing on it is unprocessed and boxes with text count as extracted text", () => {
  assert.equal(derivePageStatus({ boxes: [] }), "empty")
  assert.equal(derivePageStatus({ boxes: [box({ text: "   " })] }), "empty")
  assert.equal(derivePageStatus({ boxes: [box()] }), "text")
})

test("translation, cleanup and their combination map to distinct production states", () => {
  const job = { state: "done", signature: "sig" }
  assert.equal(derivePageStatus({ boxes: [box()], translationJob: job }, { signature: "sig" }), "translated")
  assert.equal(derivePageStatus({ boxes: [box({ cleanup: true })] }), "cleaned")
  assert.equal(derivePageStatus({ boxes: [], retouchStrokes: [{}] }), "cleaned")
  assert.equal(derivePageStatus({ boxes: [], translationJob: job, retouchStrokes: [{}] }, { signature: "sig" }), "done",
    "a page with no boxes left to fill is finished once translation and cleanup are done")
  assert.equal(derivePageStatus({ boxes: [box({ cleanup: true })], translationJob: job }, { signature: "sig" }), "done")
  assert.equal(
    derivePageStatus({ boxes: [box({ cleanup: true }), box({ text: "" })], translationJob: job }, { signature: "sig" }),
    "cleaned",
    "an empty box keeps a translated and cleaned page from counting as done",
  )
})

test("failures, running jobs and stale or unfinished work outrank progress", () => {
  assert.equal(derivePageStatus({ boxes: [box()], translationJob: { state: "error", error: "x" } }), "failed")
  assert.equal(derivePageStatus({ boxes: [], translationJob: { state: "running" } }), "processing")
  assert.equal(derivePageStatus({ boxes: [], translationJob: { state: "pending" } }), "processing")
  assert.equal(derivePageStatus({ boxes: [box()], translationJob: { state: "done", signature: "old" } }, { signature: "new" }), "review")
  assert.equal(derivePageStatus({ boxes: [box()], unplaced: ["line"] }), "review")
  assert.equal(derivePageStatus({ boxes: [box()] }, { openIssues: 2 }), "review")
})

test("the summary counts every state and names errors and warnings for the status bar", () => {
  const pages = [
    { boxes: [] },
    { boxes: [box()], translationJob: { state: "error" } },
    { boxes: [box()], unplaced: ["x"] },
    { boxes: [box({ cleanup: true })], translationJob: { state: "done", signature: "s" } },
  ]
  const summary = summarizePageStatuses(pages, { signature: "s" })
  assert.equal(summary.errors, 1)
  assert.equal(summary.warnings, 1)
  assert.equal(summary.done, 1)
  assert.equal(summary.counts.empty, 1)
  for (const status of PAGE_STATUSES) assert.ok(PAGE_STATUS_SEVERITY[status], `${status} has a severity`)
})

test("the summary counts a page with open QA findings as needing review", () => {
  const job = { state: "done", signature: "s" }
  const clean = { boxes: [box({ cleanup: true })], translationJob: job }
  const flagged = { boxes: [box({ cleanup: true })], translationJob: job }
  const settled = summarizePageStatuses([clean, flagged], { signature: "s" })
  assert.equal(settled.done, 2)
  assert.equal(settled.warnings, 0)

  const summary = summarizePageStatuses([clean, flagged], { signature: "s", openIssuesFor: (page) => (page === flagged ? 3 : 0) })
  assert.equal(summary.counts.review, 1)
  assert.equal(summary.counts.done, 1)
  assert.equal(summary.warnings, 1, "the status bar warns about the page that still has findings")
})
