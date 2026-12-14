// Exponential backoff with jitter and cancellable delay for transient LLM errors,
// inspired by DeepSeek Harness `packages/llm/llm-retry`.

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

export function isRetryableStatus(status) {
  return RETRYABLE_STATUSES.has(Number(status))
}

export function parseRetryAfterMs(headerValue, maxMs = 15000) {
  if (!headerValue) return null
  const text = String(headerValue).trim()
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Math.min(maxMs, Math.max(0, Math.round(Number(text) * 1000)))
  }
  const dateMs = Date.parse(text)
  if (Number.isFinite(dateMs)) {
    return Math.min(maxMs, Math.max(0, dateMs - Date.now()))
  }
  return null
}

export function computeBackoffDelay(
  attempt,
  { initialDelayMs = 800, maxDelayMs = 8000, jitterRatio = 0.25, random = Math.random } = {},
) {
  const exp = Math.min(Math.max(0, attempt - 1), 16)
  const base = Math.min(initialDelayMs * 2 ** exp, maxDelayMs)
  const factor = 1 - jitterRatio + 2 * jitterRatio * random()
  return Math.max(50, Math.round(Math.min(base * factor, maxDelayMs)))
}

export function cancellableDelay(delayMs, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve(true)
    }, Math.max(0, delayMs))
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

// The provider answered, but the answer could not be read as the shape the caller asked for: the body
// was not JSON, the model wrote prose instead of the object, a required line was missing, or a
// requested translation came back empty. The next attempt usually differs, so these share the bounded
// retry with a 5xx instead of ending a whole batch. Each throw site marks this explicitly; nothing is
// inferred from a message.
export function retryableContentError(message) {
  const error = new Error(message)
  error.retryable = true
  return error
}

export function isRetryableError(error) {
  if (!error) return false
  // A cancellation is a decision, not a fault: it surfaces on the first attempt.
  if (error.name === "AbortError" || error.aborted === true) return false
  // A provider status is authoritative. An authentication, access, payload or quota refusal is
  // deterministic, so it wins over the content flag below and is never retried.
  if (Number.isFinite(error.status)) return isRetryableStatus(error.status)
  if (error.retryable === true) return true
  if (error.name === "TimeoutError" || error.name === "TypeError") return true
  const msg = String(error.message || "")
  return /network|failed to fetch|timeout|429|502|503|504/i.test(msg)
}

const OVERFLOW_PATTERN = /context[ _-]?(?:length|window)|maximum context|too many tokens|context_length_exceeded|prompt is too long|input token count|reduce the length|token limit|request too large/i

// Providers report an oversized prompt as a 400 or 413 with free-form wording, so the status gates
// the match and the message decides it. A cancellation never counts.
export function isContextOverflowError(error) {
  if (!error) return false
  if (error.name === "AbortError" || error.aborted === true) return false
  const status = Number(error.status)
  if (Number.isFinite(status) && status !== 400 && status !== 413) return false
  if (error.code === "context_length_exceeded") return true
  return OVERFLOW_PATTERN.test(String(error.message || ""))
}

export async function withLlmRetry(
  operation,
  {
    maxRetries = 2,
    initialDelayMs = 800,
    maxDelayMs = 8000,
    jitterRatio = 0.25,
    signal,
    random = Math.random,
    delayFn = cancellableDelay,
    onRetry,
  } = {},
) {
  // A fractional budget (2.5) used to round the loop up to four attempts while `onRetry` reported
  // "2", and NaN silently disabled every retry. The budget is whole retries, computed once.
  const budget = Number.isFinite(Number(maxRetries)) ? Math.max(0, Math.floor(Number(maxRetries))) : 2
  let attempt = 0
  while (true) {
    signal?.throwIfAborted()
    try {
      return await operation(attempt)
    } catch (error) {
      if (signal?.aborted || attempt >= budget || !isRetryableError(error)) {
        throw error
      }
      attempt++
      const delayMs = Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
        ? Math.min(error.retryAfterMs, maxDelayMs)
        : computeBackoffDelay(attempt, { initialDelayMs, maxDelayMs, jitterRatio, random })
      onRetry?.({ attempt, maxRetries: budget, delayMs, error })
      const waited = await delayFn(delayMs, signal)
      if (!waited) signal?.throwIfAborted()
    }
  }
}
