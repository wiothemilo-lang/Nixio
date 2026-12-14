// Best-effort repair of tool-call arguments that a model emitted as almost-JSON (fenced, truncated,
// trailing commas, single quotes). Repair never invents data: it only fixes syntax, and anything it
// cannot parse into an object is reported as a failure so the model can retry.

const fencePattern = /^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*(?:```\s*)?$/

function failure() {
  return { ok: false, value: undefined, repaired: false }
}

function tryParseObject(text) {
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

// A single-quoted string only ends at a quote that is followed by structure, so an apostrophe inside
// the text ("it's") does not cut it short.
function closesSingleQuote(source, index) {
  let next = index + 1
  while (next < source.length && /\s/.test(source[next])) next++
  return next >= source.length || ",:}]".includes(source[next])
}

function rebuild(source) {
  const out = []
  const stack = []
  let i = 0
  while (i < source.length) {
    const char = source[i]
    if (char === "\"" || char === "'") {
      const quote = char
      let body = ""
      i++
      let closed = false
      while (i < source.length) {
        const current = source[i]
        if (current === "\\" && i + 1 < source.length) {
          const escaped = source[i + 1]
          // `\'` is not a JSON escape.
          body += escaped === "'" ? "'" : current + escaped
          i += 2
          continue
        }
        if (current === quote && (quote === "\"" || closesSingleQuote(source, i))) {
          closed = true
          i++
          break
        }
        if (current === "\n") body += "\\n"
        else if (current === "\r") body += "\\r"
        else if (current === "\t") body += "\\t"
        else if (current === "\"") body += "\\\""
        else body += current
        i++
      }
      // A dangling backslash at the very end would escape the closing quote we add.
      if (!closed && body.endsWith("\\") && !body.endsWith("\\\\")) body = body.slice(0, -1)
      out.push(`"${body}"`)
      continue
    }
    if (char === "{" || char === "[") {
      stack.push(char === "{" ? "}" : "]")
      out.push(char)
      i++
      continue
    }
    if (char === "}" || char === "]") {
      while (out.length && /^\s*$/.test(out[out.length - 1])) out.pop()
      if (out[out.length - 1] === ",") out.pop()
      if (stack.length && stack[stack.length - 1] === char) {
        stack.pop()
        out.push(char)
      }
      i++
      // Everything after the object that opened first is chatter, not arguments.
      if (!stack.length) return out.join("")
      continue
    }
    out.push(char)
    i++
  }
  while (out.length && /^\s*$/.test(out[out.length - 1])) out.pop()
  if (out[out.length - 1] === ",") out.pop()
  if (out[out.length - 1] === ":") out.push("null")
  while (stack.length) out.push(stack.pop())
  return out.join("")
}

export function repairJson(text) {
  try {
    if (text !== null && typeof text === "object") {
      return Array.isArray(text) ? failure() : { ok: true, value: text, repaired: false }
    }
    let source = String(text ?? "").trim()
    if (!source) return { ok: true, value: {}, repaired: true }

    const direct = tryParseObject(source)
    if (direct) return { ok: true, value: direct, repaired: false }

    const fenced = fencePattern.exec(source)
    if (fenced) source = fenced[1].trim()
    // Tool arguments are an object. A bracket that is still open when the first object begins wraps
    // that object (`[{"a":1}]`), so the model sent a list and unwrapping it would invent arguments.
    // A bracket that closes before the object (`Arguments [JSON]: {"a":1}`, `[note]`) is chatter,
    // and the object behind it is still recovered.
    const start = source.indexOf("{")
    if (start < 0) return failure()
    const firstBracket = source.indexOf("[")
    if (firstBracket >= 0 && firstBracket < start && !source.slice(firstBracket, start).includes("]")) {
      return failure()
    }

    const value = tryParseObject(rebuild(source.slice(start)))
    return value ? { ok: true, value, repaired: true } : failure()
  } catch {
    return failure()
  }
}
