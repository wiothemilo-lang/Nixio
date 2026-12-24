// The explorer marks each page with one production state. It is derived from data the project
// already stores (boxes, cleanup, the translation job, unplaced script lines), never saved, so the
// file format does not change and an old project shows its real state on open.

export const PAGE_STATUSES = Object.freeze([
  "empty",
  "text",
  "translated",
  "cleaned",
  "done",
  "review",
  "processing",
  "failed",
])

// Severity orders the dots in the status bar summary: failures and review items first.
export const PAGE_STATUS_SEVERITY = Object.freeze({
  failed: "error",
  review: "warning",
  processing: "info",
  empty: "none",
  text: "none",
  translated: "none",
  cleaned: "none",
  done: "success",
})

function hasText(box) {
  return typeof box?.text === "string" && box.text.trim().length > 0
}

function isCleaned(page) {
  if (page?.retouchStrokes?.length) return true
  return (page?.boxes ?? []).some((box) => box?.cleanup === true || box?.cleanupStrokes?.length)
}

// `signature` is the current translation settings signature; a finished job made under other
// settings needs review, the same rule the preflight report applies.
export function derivePageStatus(page, { signature = null, openIssues = 0 } = {}) {
  const job = page?.translationJob
  if (job?.state === "error") return "failed"
  if (job?.state === "running" || job?.state === "pending") return "processing"
  const boxes = page?.boxes ?? []
  const stale = job?.state === "done" && signature !== null && job.signature !== signature
  if (stale || openIssues > 0 || page?.unplaced?.length) return "review"
  const translated = job?.state === "done"
  const cleaned = isCleaned(page)
  // A page with no boxes has nothing left to translate, so a finished job and a cleanup make it
  // done; requiring a box would leave an intentionally empty page stuck on "translated".
  if (translated && cleaned && (!boxes.length || boxes.every(hasText))) return "done"
  if (cleaned) return "cleaned"
  if (translated) return "translated"
  if (boxes.some(hasText)) return "text"
  return "empty"
}

export function summarizePageStatuses(pages = [], options = {}) {
  const counts = Object.fromEntries(PAGE_STATUSES.map((status) => [status, 0]))
  for (const page of pages) {
    // `openIssuesFor` answers per page, because the number of open findings is only known per page.
    counts[derivePageStatus(page, { ...options, openIssues: options.openIssuesFor?.(page) ?? options.openIssues ?? 0 })]++
  }
  return {
    counts,
    errors: counts.failed,
    warnings: counts.review,
    processing: counts.processing,
    done: counts.done,
  }
}
