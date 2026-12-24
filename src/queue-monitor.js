// E02: Queue monitor & job recovery manager.
// Tracks background jobs across native tasks and chapter workflows with honest ETA (only after
// >= 2 measured samples), typed error codes, safe pause boundaries, isolated cancellation, and
// failed-page-only retry keyed by snapshot revision so completed pages are never re-billed.

export const JOB_STATES = Object.freeze([
  "queued",
  "running",
  "paused",
  "cancelling",
  "done",
  "failed",
  "cancelled",
])

export const ACTIVE_JOB_STATES = Object.freeze(["queued", "running", "paused", "cancelling"])
export const TERMINAL_JOB_STATES = Object.freeze(["done", "failed", "cancelled"])

export const JOB_ERROR_HINTS = Object.freeze({
  OCR_UNAVAILABLE: "Cài Tesseract hoặc kiểm tra đường dẫn KHUNG_THOAI_TESSERACT.",
  OCR_LANGUAGE_UNAVAILABLE: "Cài gói ngôn ngữ Tesseract tương ứng rồi thử lại.",
  BUDGET_EXCEEDED: "Đã chạm hạn mức chi phí/token; tăng hạn mức hoặc chạy phần ngoại tuyến.",
  STALE_REVISION: "Dự án đã thay đổi sau khi tạo mốc; lưu hoặc tạo lượt mới thay vì tiếp tục mốc cũ.",
  WORKER_CRASHED: "Tiến trình xử lý ảnh đã dừng bất ngờ; thử lại chỉ các trang chưa hoàn tất.",
  CANCELLED: "Tác vụ đã được hủy theo yêu cầu; các tệp khác không bị ảnh hưởng.",
  STORAGE_FAILED: "Không ghi được trạng thái lưu tạm cục bộ; kiểm tra dung lượng bộ nhớ.",
  UNKNOWN_ERROR: "Tác vụ thất bại; kiểm tra chi tiết trang lỗi trước khi thử lại.",
})

const MAX_TRACKED_JOBS = 40

export function explainJobError(code) {
  const clean = typeof code === "string" ? code.trim() : ""
  return JOB_ERROR_HINTS[clean] ?? JOB_ERROR_HINTS.UNKNOWN_ERROR
}

export function createQueueMonitor({ now = () => Date.now() } = {}) {
  const jobs = new Map()
  const listeners = new Set()

  function emit() {
    const snap = snapshot()
    for (const listener of listeners) {
      try { listener(snap) } catch { /* Listener errors must not break queue state. */ }
    }
  }

  function trimTerminal() {
    if (jobs.size <= MAX_TRACKED_JOBS) return
    for (const [id, job] of jobs) {
      if (TERMINAL_JOB_STATES.includes(job.state)) {
        jobs.delete(id)
        if (jobs.size <= MAX_TRACKED_JOBS) break
      }
    }
  }

  function computeEtaSeconds(job) {
    if (job.state !== "running") return null
    if (job.sampleDurationsMs.length < 2) return null
    const remaining = Math.max(0, job.totalSteps - job.completedSteps)
    if (remaining === 0) return 0
    const avgMs = job.sampleDurationsMs.reduce((sum, d) => sum + d, 0) / job.sampleDurationsMs.length
    return Math.max(1, Math.ceil((avgMs * remaining) / 1000))
  }

  function formatJob(job) {
    const elapsedMs = job.startedAt !== null
      ? Math.max(0, (job.finishedAt ?? now()) - job.startedAt)
      : 0
    const failedPageIds = Object.entries(job.pageStates)
      .filter(([, entry]) => entry.state === "failed")
      .map(([pageId]) => pageId)
    const unfinishedPageIds = Object.entries(job.pageStates)
      .filter(([, entry]) => entry.state !== "done")
      .map(([pageId]) => pageId)
    const donePageIds = Object.entries(job.pageStates)
      .filter(([, entry]) => entry.state === "done")
      .map(([pageId]) => pageId)
    return {
      id: job.id,
      kind: job.kind,
      stage: job.stage,
      projectId: job.projectId,
      snapshotRevision: job.snapshotRevision,
      state: job.state,
      progress: job.progress,
      completedSteps: job.completedSteps,
      totalSteps: job.totalSteps,
      elapsedMs,
      etaSeconds: computeEtaSeconds(job),
      cancellable: job.state === "queued" || job.state === "running" || job.state === "paused",
      pausable: job.state === "running",
      retryableFailedPages: job.state === "failed" && unfinishedPageIds.length > 0,
      failedPageIds,
      donePageIds,
      errorCode: job.errorCode,
      errorExplanation: job.errorCode ? explainJobError(job.errorCode) : null,
      pauseRequested: job.pauseRequested,
    }
  }

  function snapshot(filterState = null) {
    const all = [...jobs.values()].map(formatJob)
    const filtered = filterState && JOB_STATES.includes(filterState)
      ? all.filter((j) => j.state === filterState)
      : all
    return {
      activeCount: all.filter((j) => ACTIVE_JOB_STATES.includes(j.state)).length,
      runningCount: all.filter((j) => j.state === "running").length,
      failedCount: all.filter((j) => j.state === "failed").length,
      jobs: filtered,
    }
  }

  return {
    register({
      id = crypto.randomUUID(),
      kind = "task",
      stage = "",
      projectId = null,
      snapshotRevision = 0,
      pageIds = [],
      totalSteps = Math.max(1, pageIds.length),
      onCancel = null,
    }) {
      if (jobs.has(id)) throw new Error(`Duplicate job id "${id}".`)
      const pageList = Array.isArray(pageIds) ? pageIds : []
      const pageStates = Object.create(null)
      for (const pageId of pageList) pageStates[String(pageId)] = { state: "queued", errorCode: null }
      const effectiveTotal = totalSteps === undefined || totalSteps === null
        ? Math.max(1, pageList.length)
        : Math.max(1, Math.trunc(totalSteps) || 1)
      jobs.set(id, {
        id,
        kind: String(kind),
        stage: String(stage),
        projectId,
        snapshotRevision,
        state: "queued",
        progress: 0,
        completedSteps: 0,
        totalSteps: effectiveTotal,
        pageStates,
        sampleDurationsMs: [],
        createdAt: now(),
        startedAt: null,
        finishedAt: null,
        errorCode: null,
        pauseRequested: false,
        onCancel,
      })
      trimTerminal()
      emit()
      return id
    },

    start(id, stage = null) {
      const job = jobs.get(id)
      if (!job || TERMINAL_JOB_STATES.includes(job.state) || job.state === "cancelling") return false
      job.state = "running"
      job.pauseRequested = false
      if (job.startedAt === null) job.startedAt = now()
      if (stage !== null) job.stage = String(stage)
      emit()
      return true
    },

    recordStep(id, { pageId = null, status = "done", durationMs = null, stage = null, errorCode = null, progress = null } = {}) {
      const job = jobs.get(id)
      if (!job || job.state !== "running") return false
      if (stage !== null) job.stage = String(stage)
      let newlyDone = status === "done"
      if (pageId) {
        const key = String(pageId)
        const prev = job.pageStates[key]
        if (prev?.state === "done" && status === "done") newlyDone = false
        job.pageStates[key] = { state: status, errorCode: status === "failed" ? (errorCode || "UNKNOWN_ERROR") : null }
      }
      if (newlyDone) {
        job.completedSteps = Math.min(job.totalSteps, job.completedSteps + 1)
        if (Number.isFinite(durationMs) && durationMs >= 0) {
          job.sampleDurationsMs.push(durationMs)
          if (job.sampleDurationsMs.length > 20) job.sampleDurationsMs.shift()
        }
      }
      if (Number.isFinite(progress)) {
        job.progress = Math.max(job.progress, Math.min(100, Math.round(progress)))
      } else {
        job.progress = Math.max(job.progress, Math.min(100, Math.round((job.completedSteps / job.totalSteps) * 100)))
      }
      if (job.pauseRequested && job.state === "running") {
        job.state = "paused"
        job.pauseRequested = false
      }
      emit()
      return true
    },

    requestPause(id) {
      const job = jobs.get(id)
      if (!job || job.state !== "running") return false
      job.pauseRequested = true
      emit()
      return true
    },

    markPausedAtBoundary(id) {
      const job = jobs.get(id)
      if (!job || job.state !== "running") return false
      job.state = "paused"
      job.pauseRequested = false
      emit()
      return true
    },

    async cancel(id) {
      const job = jobs.get(id)
      if (!job || TERMINAL_JOB_STATES.includes(job.state) || job.state === "cancelling") return false
      const prevState = job.state
      if (prevState === "queued" || (prevState === "paused" && !job.onCancel)) {
        job.state = "cancelled"
        job.finishedAt = now()
        job.errorCode = "CANCELLED"
        emit()
        return true
      }
      job.state = "cancelling"
      emit()
      try {
        await job.onCancel?.(id)
      } catch {
        // Cancellation failure leaves the job back in its prior active state until settled or retried.
        if (job.state === "cancelling") {
          job.state = prevState
          emit()
        }
        return false
      }
      if (job.state === "cancelling") {
        job.state = "cancelled"
        job.finishedAt = now()
        job.errorCode = "CANCELLED"
        emit()
      }
      return true
    },

    complete(id, stage = null) {
      const job = jobs.get(id)
      if (!job || TERMINAL_JOB_STATES.includes(job.state)) return false
      // A cancelling or cancelled job can never falsely flip to done.
      if (job.state === "cancelling") return false
      job.state = "done"
      job.progress = 100
      job.completedSteps = job.totalSteps
      job.finishedAt = now()
      if (stage !== null) job.stage = String(stage)
      emit()
      return true
    },

    fail(id, errorCode = "UNKNOWN_ERROR", stage = null) {
      const job = jobs.get(id)
      if (!job || TERMINAL_JOB_STATES.includes(job.state) || job.state === "cancelling") return false
      job.state = "failed"
      job.errorCode = String(errorCode || "UNKNOWN_ERROR")
      job.finishedAt = now()
      if (stage !== null) job.stage = String(stage)
      emit()
      return true
    },

    /**
     * Builds a failed-pages-only retry plan verified against the live project & revision.
     * Completed pages are explicitly skipped so paid steps are never double-billed.
     */
    planFailedRetry(id, { projectId, currentRevision }) {
      const job = jobs.get(id)
      if (!job) return { ok: false, code: "NOT_FOUND", pageIds: [], skippedDonePageIds: [] }
      if (!projectId || !job.projectId || job.projectId !== projectId || job.snapshotRevision !== currentRevision) {
        return { ok: false, code: "STALE_REVISION", pageIds: [], skippedDonePageIds: [] }
      }
      if (job.state !== "failed") {
        return { ok: false, code: "NOT_FAILED", pageIds: [], skippedDonePageIds: [] }
      }
      const failed = []
      const done = []
      for (const [pageId, entry] of Object.entries(job.pageStates)) {
        if (entry.state === "done") done.push(pageId)
        else failed.push(pageId)
      }
      if (!failed.length) return { ok: false, code: "NO_FAILED_PAGES", pageIds: [], skippedDonePageIds: done }
      return { ok: true, code: null, pageIds: failed, skippedDonePageIds: done }
    },

    hasActiveJobs() {
      for (const job of jobs.values()) {
        if (ACTIVE_JOB_STATES.includes(job.state)) return true
      }
      return false
    },

    get(id) {
      const job = jobs.get(id)
      return job ? formatJob(job) : null
    },

    snapshot,

    subscribe(listener) {
      if (typeof listener !== "function") return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
