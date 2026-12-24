// Tool registry (Nixio #69).
//
// One descriptor per tool the agent may call:
//
//   {
//     name, title, description, parameters, // model schema + UI metadata
//     category, group,                      // read | write | web | meta | plan | interaction
//     timeoutMs, outputBudget,              // execution & output bounds (0 = waits for human)
//     isConcurrencySafe,                    // may share one batch with other reads
//     requiresApproval(args),               // bulk or destructive operation
//     direct, forceManualReview,            // direct history action / manual review gate
//     previewSupported, environments,       // preview capability & supported runtimes
//     userConfigurable,                     // false for mandatory security/control tools
//     sandbox: { network, dom, host },      // what the tool needs from the host runtime
//     run(args, { signal }),                // the handler
//   }
//
// Construction validates every entry, so a descriptor that cannot work fails here with the tool named
// instead of at the first model call. `definitions`, `categoryOf`, `timeoutMs` and the dispatch path
// read the same table, which is why the agent loop never branches per tool. A name that is not
// registered is never guessed: lookups fall back to the conservative defaults the pipeline already
// used and `dispatch` answers fail-closed.

export const TOOL_CATEGORIES = Object.freeze(["read", "write", "web", "meta", "plan", "interaction"])
export const TOOL_GROUPS = Object.freeze([
  "inspect", "lettering", "translation", "cleanup", "layout", "layers", "qa", "web", "control",
])
export const TOOL_ENVIRONMENTS = Object.freeze(["web", "desktop"])

// Host callbacks a tool cannot run without; the registry only exposes such a tool when the caller
// registered the hook.
export const TOOL_HOST_HOOKS = Object.freeze(["askUser", "ocr", "undoReview"])

export const DEFAULT_TOOL_TIMEOUT_MS = 12000
export const DEFAULT_TOOL_OUTPUT_BUDGET = 9000

const SANDBOX_KEYS = new Set(["network", "dom", "host"])
const MANDATORY_CATEGORIES = new Set(["meta", "plan", "interaction"])

function registryError(message) {
  return new Error("Tool registry: " + message)
}

function normalizeSandbox(name, raw) {
  const sandbox = raw ?? {}
  if (typeof sandbox !== "object" || Array.isArray(sandbox)) {
    throw registryError(`tool "${name}" has an invalid sandbox description.`)
  }
  for (const key of Object.keys(sandbox)) {
    if (!SANDBOX_KEYS.has(key)) throw registryError(`tool "${name}" declares unknown sandbox need "${key}".`)
  }
  const host = sandbox.host ?? []
  if (!Array.isArray(host)) throw registryError(`tool "${name}" sandbox.host must be a list.`)
  for (const hook of host) {
    if (!TOOL_HOST_HOOKS.includes(hook)) throw registryError(`tool "${name}" needs unknown host hook "${hook}".`)
  }
  return Object.freeze({
    network: sandbox.network === true,
    dom: sandbox.dom === true,
    host: Object.freeze([...new Set(host)]),
  })
}

function defaultGroup(category) {
  if (category === "web") return "web"
  if (MANDATORY_CATEGORIES.has(category)) return "control"
  return category === "write" ? "lettering" : "inspect"
}

function normalizeEnvironments(name, raw, sandbox) {
  const list = raw === undefined
    ? (sandbox.host.includes("ocr") ? ["desktop"] : ["web", "desktop"])
    : raw
  if (!Array.isArray(list) || !list.length) {
    throw registryError(`tool "${name}" environments must be a non-empty list.`)
  }
  for (const env of list) {
    if (!TOOL_ENVIRONMENTS.includes(env)) throw registryError(`tool "${name}" has unknown environment "${env}".`)
  }
  return Object.freeze([...new Set(list)])
}

function normalizeTool(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw registryError("every entry must be an object.")
  }
  const name = String(entry.name ?? "").trim()
  if (!name) throw registryError("every tool needs a name.")
  if (typeof entry.run !== "function") throw registryError(`tool "${name}" has no handler.`)
  const category = entry.category ?? "read"
  if (!TOOL_CATEGORIES.includes(category)) throw registryError(`tool "${name}" has unknown category "${category}".`)
  const description = String(entry.description ?? "").trim()
  if (!description) throw registryError(`tool "${name}" needs a description for the model.`)
  const parameters = entry.parameters
  if (!parameters || typeof parameters !== "object" || parameters.type !== "object") {
    throw registryError(`tool "${name}" needs a JSON-schema object for parameters.`)
  }
  const timeoutMs = entry.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw registryError(`tool "${name}" has an invalid timeout.`)
  const outputBudget = entry.outputBudget ?? DEFAULT_TOOL_OUTPUT_BUDGET
  if (!Number.isInteger(outputBudget) || outputBudget < 500) {
    throw registryError(`tool "${name}" has an invalid outputBudget.`)
  }
  if (entry.requiresApproval !== undefined && typeof entry.requiresApproval !== "function") {
    throw registryError(`tool "${name}" requiresApproval must be a function.`)
  }
  const sandbox = normalizeSandbox(name, entry.sandbox)
  // A web tool that cannot reach the network and an interaction tool without a host hook would both
  // be offered to the model and then fail on every call.
  if (category === "web" && !sandbox.network) throw registryError(`web tool "${name}" must declare sandbox.network.`)
  if (category === "interaction" && !sandbox.host.length) {
    throw registryError(`interaction tool "${name}" must declare the host hook it needs.`)
  }
  // A direct write acts on already-applied editor history, so it cannot be staged in a draft and
  // always needs a human decision first.
  if (entry.direct !== undefined && (typeof entry.direct !== "boolean" || (entry.direct && category !== "write"))) {
    throw registryError(`tool "${name}" direct must be a boolean on a write tool.`)
  }
  const group = entry.group ?? defaultGroup(category)
  if (!TOOL_GROUPS.includes(group)) throw registryError(`tool "${name}" has unknown group "${group}".`)
  const environments = normalizeEnvironments(name, entry.environments, sandbox)
  const title = String(entry.title ?? "").trim() || name
  const labelKey = String(entry.labelKey ?? "").trim() || `agent.tool.${name}`
  const direct = entry.direct === true
  const previewSupported = typeof entry.previewSupported === "boolean"
    ? entry.previewSupported
    : (category === "write" && !direct)
  // Mandatory control/security tools cannot be disabled through the Tool Manager.
  const userConfigurable = typeof entry.userConfigurable === "boolean"
    ? entry.userConfigurable
    : (!MANDATORY_CATEGORIES.has(category) && !direct && name !== "recall_output")
  return Object.freeze({
    name,
    title,
    labelKey,
    description,
    parameters,
    category,
    group,
    access: category === "write" ? "write" : "read",
    timeoutMs,
    outputBudget,
    isConcurrencySafe: entry.isConcurrencySafe === true,
    requiresApproval: entry.requiresApproval,
    direct,
    forceManualReview: entry.forceManualReview === true,
    previewSupported,
    environments,
    userConfigurable,
    sandbox,
    run: entry.run,
  })
}

function matchesType(type, value) {
  switch (type) {
    case "string": return typeof value === "string"
    case "integer": return Number.isInteger(value)
    case "number": return typeof value === "number" && Number.isFinite(value)
    case "boolean": return typeof value === "boolean"
    case "array": return Array.isArray(value)
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value)
    default: return true
  }
}

function validateValue(rule, value, path) {
  if (!rule || value === undefined || value === null) return { ok: true }
  if (rule.type && !matchesType(rule.type, value)) {
    return { ok: false, field: path, message: `Argument "${path}" must be of type ${rule.type}.` }
  }
  if (Array.isArray(rule.enum) && !rule.enum.includes(value)) {
    return { ok: false, field: path, message: `Argument "${path}" must be one of: ${rule.enum.join(", ")}.` }
  }
  if (typeof value === "number") {
    if (typeof rule.minimum === "number" && value < rule.minimum) {
      return { ok: false, field: path, message: `Argument "${path}" must be >= ${rule.minimum}.` }
    }
    if (typeof rule.maximum === "number" && value > rule.maximum) {
      return { ok: false, field: path, message: `Argument "${path}" must be <= ${rule.maximum}.` }
    }
  }
  if (typeof value === "string") {
    if (typeof rule.minLength === "number" && value.length < rule.minLength) {
      return { ok: false, field: path, message: `Argument "${path}" must have length >= ${rule.minLength}.` }
    }
    if (typeof rule.maxLength === "number" && value.length > rule.maxLength) {
      return { ok: false, field: path, message: `Argument "${path}" must have length <= ${rule.maxLength}.` }
    }
  }
  if (Array.isArray(value)) {
    if (typeof rule.minItems === "number" && value.length < rule.minItems) {
      return { ok: false, field: path, message: `Argument "${path}" must have at least ${rule.minItems} item(s).` }
    }
    if (typeof rule.maxItems === "number" && value.length > rule.maxItems) {
      return { ok: false, field: path, message: `Argument "${path}" must have at most ${rule.maxItems} item(s).` }
    }
    if (rule.items && typeof rule.items === "object") {
      for (let i = 0; i < value.length; i++) {
        const itemCheck = validateValue(rule.items, value[i], `${path}[${i}]`)
        if (!itemCheck.ok) return itemCheck
      }
    }
  }
  if (rule.type === "object" && value && typeof value === "object" && !Array.isArray(value) && rule.properties) {
    return validateObject(rule, value, path)
  }
  return { ok: true }
}

function validateObject(schema, input, prefix = "") {
  const properties = schema?.properties ?? {}
  for (const field of schema?.required ?? []) {
    if (input[field] === undefined || input[field] === null) {
      const path = prefix ? `${prefix}.${field}` : field
      return { ok: false, field: path, message: `Missing required argument "${path}".` }
    }
  }
  for (const [field, value] of Object.entries(input)) {
    const path = prefix ? `${prefix}.${field}` : field
    const rule = Object.hasOwn(properties, field) ? properties[field] : undefined
    if (!rule) {
      if (schema?.additionalProperties === false) {
        return { ok: false, field: path, message: `Unknown argument "${path}".` }
      }
      continue
    }
    const check = validateValue(rule, value, path)
    if (!check.ok) return check
  }
  return { ok: true }
}

// Strict validation of tool arguments against a JSON schema, including nested objects, array items,
// numeric ranges, and string/array length limits. Names the exact field path so the model can repair it.
export function validateToolArgs(schema, args) {
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
    return { ok: false, field: "", message: "Tool arguments must be a JSON object." }
  }
  const input = args && typeof args === "object" ? args : {}
  return validateObject(schema, input)
}

function disabledSetOf(disabledTools) {
  if (!disabledTools) return null
  if (disabledTools instanceof Set) return disabledTools
  if (Array.isArray(disabledTools)) return new Set(disabledTools)
  return null
}

export function createToolRegistry(entries = [], { host = {} } = {}) {
  const tools = (Array.isArray(entries) ? entries : []).map(normalizeTool)
  const byName = new Map()
  for (const tool of tools) {
    if (byName.has(tool.name)) throw registryError(`duplicate tool "${tool.name}".`)
    byName.set(tool.name, tool)
  }
  const registeredHost = host && typeof host === "object" ? host : {}

  function get(name) {
    return byName.get(String(name ?? "")) ?? null
  }

  function availabilityReason(tool, flags = {}) {
    const { allowEdits = true, allowWebSearch = true, planMode = false, disabledTools = null } = flags
    for (const hook of tool.sandbox.host) {
      if (!registeredHost[hook]) return hook === "ocr" ? "desktop_ocr_required" : `host_${hook}_missing`
    }
    const disabled = disabledSetOf(disabledTools)
    if (tool.userConfigurable && disabled?.has(tool.name)) return "disabled_by_user"
    if (tool.category === "web" && !allowWebSearch) return "web_disabled"
    if (tool.category === "write" && planMode) return "plan_mode"
    if (tool.category === "write" && !allowEdits) return "ask_mode"
    if (tool.category === "plan" && !planMode) return "requires_plan_mode"
    return null
  }

  function isAvailable(tool, flags = {}) {
    return availabilityReason(tool, flags) === null
  }

  function denial(tool, flags = {}) {
    const reason = availabilityReason(tool, flags)
    let error = `Công cụ "${tool.name}" đang bị tắt bởi thiết lập quyền của người dùng.`
    if (reason === "plan_mode") {
      error = `Công cụ "${tool.name}" đang bị khóa trong Chế độ Kế hoạch (Plan Mode). Hãy dùng submit_plan trước.`
    } else if (reason === "disabled_by_user") {
      error = `Công cụ "${tool.name}" đang bị tắt trong Trình quản lý công cụ.`
    } else if (reason === "desktop_ocr_required") {
      error = `Công cụ "${tool.name}" chỉ khả dụng trên bản Desktop có OCR cục bộ.`
    }
    return { ok: false, category: tool.category, reason, error }
  }

  function resolve(toolOrName) {
    return typeof toolOrName === "string" ? get(toolOrName) : (toolOrName ?? null)
  }

  return {
    size: tools.length,
    names() {
      return tools.map((tool) => tool.name)
    },
    get,
    has(name) {
      return byName.has(String(name ?? ""))
    },
    definitions(flags = {}) {
      return tools
        .filter((tool) => isAvailable(tool, flags))
        .map(({ name, description, parameters }) => ({ name, description, parameters }))
    },
    // Structured capability inventory for the Tool Manager UI and documentation parity checks.
    inspect(flags = {}) {
      const disabled = disabledSetOf(flags?.disabledTools)
      return tools.map((tool) => {
        const reason = availabilityReason(tool, flags)
        const hostMissing = tool.sandbox.host.filter((hook) => !registeredHost[hook])
        return {
          name: tool.name,
          title: tool.title,
          labelKey: tool.labelKey,
          description: tool.description,
          category: tool.category,
          group: tool.group,
          access: tool.access,
          timeoutMs: tool.timeoutMs,
          outputBudget: tool.outputBudget,
          isConcurrencySafe: tool.isConcurrencySafe,
          hasApprovalGate: Boolean(tool.requiresApproval || tool.direct),
          direct: tool.direct,
          forceManualReview: tool.forceManualReview,
          previewSupported: tool.previewSupported,
          environments: tool.environments,
          userConfigurable: tool.userConfigurable,
          sandbox: tool.sandbox,
          hostMissing,
          enabled: !(tool.userConfigurable && disabled?.has(tool.name)),
          available: reason === null,
          reason,
        }
      })
    },
    isAvailable(toolOrName, flags) {
      const tool = resolve(toolOrName)
      return tool ? isAvailable(tool, flags) : false
    },
    denial(toolOrName, flags) {
      const tool = resolve(toolOrName)
      return tool && !isAvailable(tool, flags) ? denial(tool, flags) : null
    },
    categoryOf(name) {
      return get(name)?.category ?? "read"
    },
    timeoutMs(name) {
      return get(name)?.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
    },
    outputBudgetOf(name) {
      return get(name)?.outputBudget ?? DEFAULT_TOOL_OUTPUT_BUDGET
    },
    isConcurrencySafe(name) {
      return get(name)?.isConcurrencySafe === true
    },
    requiresApproval(name, args) {
      const tool = get(name)
      return Boolean(tool?.direct || tool?.requiresApproval?.(args) === true)
    },
    forceManualReviewOf(name) {
      return get(name)?.forceManualReview === true
    },
    sandboxOf(name) {
      return get(name)?.sandbox ?? null
    },
    parametersOf(name) {
      return get(name)?.parameters ?? null
    },
    // Fail-closed dispatch: an unregistered name, a tool the user's permissions hide and a handler
    // that throws all come back as `ok: false`, so a model that invents a tool never reaches code.
    // `run` replaces the handler call for callers that must wrap it, such as the AI review draft.
    async dispatch(name, args, { flags = {}, signal, run } = {}) {
      const tool = get(name)
      if (!tool) return { ok: false, error: `Công cụ không tồn tại: ${name}` }
      if (!isAvailable(tool, flags)) return denial(tool, flags)
      try {
        const result = await (run ? run(tool, args ?? {}, { signal }) : tool.run(args ?? {}, { signal }))
        return { ok: true, category: tool.category, ...result }
      } catch (error) {
        return {
          ok: false,
          category: tool.category,
          ...(error?.code ? { code: String(error.code) } : {}),
          error: error?.message || String(error),
        }
      }
    },
  }
}
