// Consecutive identical tool-call loop guard with escalating reminders,
// inspired by DeepSeek Harness `packages/guard/repeat-tool-reminder`.

const stallWindowSize = 8
const stallCycleRepeats = 2
const stallFailureRun = 3

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === "object") {
    const sorted = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortJsonValue(value[key])
    }
    return sorted
  }
  return value
}

export function canonicalizeArgs(args) {
  try {
    return JSON.stringify(sortJsonValue(args ?? {}))
  } catch {
    return String(args ?? "")
  }
}

function previewArgs(canonical, maxChars = 400) {
  if (canonical.length <= maxChars) return canonical
  return `${canonical.slice(0, maxChars)}… (+${canonical.length - maxChars} ký tự)`
}

export class RepeatToolGuard {
  constructor({ thresholds = [2, 4], previewChars = 400, exclude = ["todo_write"] } = {}) {
    this.thresholds = [...new Set(thresholds.filter((n) => Number.isInteger(n) && n >= 2))].sort((a, b) => a - b)
    if (!this.thresholds.length) this.thresholds = [2, 4]
    this.thresholdSet = new Set(this.thresholds)
    this.previewChars = Math.max(40, Math.floor(Number(previewChars) || 400))
    this.exclude = new Set(exclude)
    this.lastKey = ""
    this.consecutive = 0
    this.window = []
    this.stallStage = 0
  }

  // Sliding-window stall detection: identical-call repeats are caught by `consecutive`, while this
  // catches the loops that alternate (A,B,A,B), rotate (A,B,C,A,B,C) or keep failing the same tool.
  // Each detection clears the window, so the next escalation needs fresh evidence.
  detectStall(toolName, canonical, ok) {
    const key = `${toolName}::${canonical}::${ok ? 1 : 0}`
    this.window.push({ key, toolName, ok })
    if (this.window.length > stallWindowSize) this.window.shift()

    const keys = this.window.map((entry) => entry.key)
    let kind = ""
    const tail = this.window.slice(-stallFailureRun)
    if (tail.length === stallFailureRun && tail.every((entry) => !entry.ok && entry.toolName === toolName)) {
      kind = "failures"
    }
    for (const period of [2, 3]) {
      if (kind || keys.length < period * stallCycleRepeats) continue
      const span = keys.slice(-period * stallCycleRepeats)
      const cycle = span.slice(0, period)
      if (new Set(cycle).size < 2) continue
      if (span.every((entry, index) => entry === cycle[index % period])) kind = "cycle"
    }
    if (!kind) return null

    this.window = []
    this.stallStage++
    const stage = this.stallStage
    const what = kind === "cycle"
      ? "Bạn đang lặp lại một chuỗi lệnh gọi công cụ theo vòng mà không có tiến triển."
      : `Công cụ \`${toolName}\` đã thất bại liên tiếp ${stallFailureRun} lần.`
    if (stage === 1) {
      return {
        level: "stall",
        stage,
        kind,
        toolName,
        count: stage,
        reminder: `<system-reminder>\n${what} Hãy đọc lại lỗi, đổi tham số hoặc dùng công cụ khác.\n</system-reminder>`,
      }
    }
    if (stage === 2) {
      return {
        level: "stall",
        stage,
        kind,
        toolName,
        count: stage,
        reminder: `<system-reminder>\n${what} Đây là cảnh báo cuối: hãy THAY ĐỔI hẳn cách tiếp cận, hoặc gọi \`ask_user\` để hỏi người dùng. Nếu còn lặp lại, lượt chạy sẽ bị dừng.\n</system-reminder>`,
      }
    }
    return { level: "stop", stage, kind, toolName, count: stage, reminder: "" }
  }

  observe(toolName, args, ok = true) {
    if (!toolName || this.exclude.has(toolName)) return null
    const canonical = canonicalizeArgs(args)
    const stall = this.detectStall(toolName, canonical, ok !== false)
    const repeat = this.observeRepeat(toolName, canonical)
    return stall ?? repeat
  }

  observeRepeat(toolName, canonical) {
    const key = `${toolName}::${canonical}`
    if (key === this.lastKey) {
      this.consecutive++
    } else {
      this.lastKey = key
      this.consecutive = 1
    }
    if (!this.thresholdSet.has(this.consecutive)) return null
    if (this.consecutive === this.thresholds[0]) {
      return {
        level: "gentle",
        toolName,
        count: this.consecutive,
        reminder:
          `<system-reminder>\nBạn vừa gọi lặp lại đúng công cụ \`${toolName}\` với tham số giống hệt nhau (${this.consecutive} lần liên tiếp). Hãy đọc kỹ kết quả vừa nhận, đổi hướng xử lý hoặc đổi tham số thay vì gọi lặp lại.\n</system-reminder>`,
      }
    }
    return {
      level: "detailed",
      toolName,
      count: this.consecutive,
      reminder:
        `<system-reminder>\nCảnh báo lặp vòng công cụ:\n- Công cụ: ${toolName}\n- Số lần liên tiếp: ${this.consecutive}\n- Tham số: ${previewArgs(canonical, this.previewChars)}\nCác lệnh lặp này không tạo thêm tiến triển. Tuyệt đối KHÔNG gọi lại \`${toolName}\` với tham số y hệt này nữa; hãy dùng công cụ khác hoặc tổng kết kết quả hiện có cho người dùng.\n</system-reminder>`,
    }
  }

  reset() {
    this.lastKey = ""
    this.consecutive = 0
    this.window = []
    this.stallStage = 0
  }
}
