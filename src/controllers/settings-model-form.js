import { modelConfigProvider } from "../model-config.js"

const levels = ["low", "medium", "high"]
const capabilities = ["toolCalling", "vision", "streaming"]
const limits = ["context", "output"]
const modelId = model => typeof model === "string" ? model : model.id

export function setupModelForm({ byId, t, option, readConfig, save, saveModelKey, select, setStatus }) {
  const form = byId("model-form")
  const field = name => byId("model-form-" + name)
  const provider = () => modelConfigProvider(readConfig(), field("provider").value)
  const variants = () => levels.filter(level => field(level).checked)
  let editing = null

  function renderVariants(selected = field("defaultVariant").value) {
    field("variants").hidden = !field("custom").checked
    const choices = variants()
    field("defaultVariant").replaceChildren(
      option("", t("modelForm.providerDefault")),
      ...choices.map(level => option(level, t("settings.effort." + level))),
    )
    field("defaultVariant").value = choices.includes(selected) ? selected : ""
  }

  function render() {
    const selected = field("provider").value
    field("provider").replaceChildren(
      option("", t("modelForm.new")),
      ...readConfig().providers.map(entry => option(entry.id, entry.label)),
    )
    field("provider").value = selected
    field("title").textContent = t(editing ? "modelForm.edit" : "modelForm.add")
    renderVariants()
  }

  function fillProvider() {
    const current = provider()
    field("endpoint").hidden = field("url").disabled = current?.type === "gemini"
    field("url").value = current?.baseUrl ?? ""
    field("provider-id").value = current?.id ?? ""
    field("provider-id").readOnly = Boolean(current)
    field("label").value = current?.label ?? ""
    field("key").value = ""
    field("default").checked = !current?.models.length || current.defaultModel === editing
    field("default").disabled = field("default").checked
  }

  function show(visible) {
    form.hidden = !visible
    byId("model-config-picker").hidden = visible
    byId("model-config-advanced").hidden = visible
    field("key").value = ""
    setStatus("")
  }

  function open(current = null, id = "") {
    const model = current?.models.find(item => modelId(item) === id)
    editing = model ? id : null
    show(true)
    render()
    field("provider").disabled = Boolean(editing)
    field("provider").value = current?.id ?? ""
    fillProvider()
    field("id").value = id
    for (const key of ["name", "apiId", ...limits, ...capabilities]) {
      field(key).value = String(model?.[key] ?? "")
    }
    field("custom").checked = Array.isArray(model?.variants)
    for (const level of levels) field(level).checked = model?.variants?.includes(level) ?? false
    renderVariants(model?.defaultVariant ?? "")
    field("advanced").open = false
    form.scrollIntoView?.({ block: "start" })
    field(current ? "id" : "url").focus()
  }

  function close() {
    show(false)
    byId(editing ? "model-config-edit" : "model-config-add").focus()
  }

  function readModel(id) {
    const model = { id }
    for (const key of ["name", "apiId"]) {
      const value = field(key).value.trim()
      if (value) model[key] = value
    }
    for (const key of capabilities) {
      if (field(key).value) model[key] = field(key).value === "true"
    }
    for (const key of limits) {
      if (field(key).value) model[key] = Number(field(key).value)
    }
    if (field("custom").checked) {
      model.variants = variants()
      if (field("defaultVariant").value) model.defaultVariant = field("defaultVariant").value
    }
    return model
  }

  function invalid(name, message) {
    setStatus(message, true)
    field(name).focus()
  }

  async function submit(event) {
    event.preventDefault()
    if (field("save").disabled) return
    const config = readConfig()
    const current = provider()
    const providerId = field("provider-id").value.trim().toLowerCase()
    const id = field("id").value.trim()
    if (!current && modelConfigProvider(config, providerId)) {
      return invalid("provider-id", t("modelForm.duplicateProvider"))
    }
    if (id !== editing && current?.models.some(item => modelId(item) === id)) {
      return invalid("id", t("modelForm.duplicateModel"))
    }
    const models = [...(current?.models ?? [])]
    const model = readModel(id)
    if (editing) models[models.findIndex(item => modelId(item) === editing)] = model
    else models.push(model)
    const entry = {
      id: providerId,
      type: current?.type ?? "openai",
      label: field("label").value.trim() || providerId,
      ...(current?.type !== "gemini" && { baseUrl: field("url").value.trim() }),
      models,
      defaultModel: field("default").checked ? id : current?.defaultModel,
    }
    const providers = config.providers.map(item => item === current ? entry : item)
    if (!current) providers.push(entry)
    // Bind the key to the validated, persisted endpoint, never to fields read after an await.
    const key = field("key").value.trim()
    field("key").value = ""
    field("save").disabled = field("cancel").disabled = true
    try {
      const saved = await save(JSON.stringify({ ...config, providers }))
      if (!saved) return
      const target = saved.providers[providers.indexOf(entry)]
      const stored = !key || await saveModelKey(target, key).then(result => result.ok, () => false)
      select(target.id, id)
      close()
      setStatus(stored ? t("modelForm.saved", { provider: target.label, model: model.name || id }) : t("modelForm.keyFailed"), !stored)
    } finally {
      field("save").disabled = field("cancel").disabled = false
    }
  }

  field("provider").onchange = fillProvider
  field("url").oninput = () => { field("key").value = "" }
  field("url").onchange = () => {
    if (field("provider-id").value) return
    try {
      field("provider-id").value = new URL(field("url").value).hostname.slice(0, 40)
    } catch {
      // Native URL validation handles incomplete addresses.
    }
  }
  field("cancel").onclick = close
  for (const key of ["custom", ...levels]) field(key).onchange = () => renderVariants()
  byId("settings-dialog")?.addEventListener("close", () => { field("key").value = "" })
  form.onsubmit = submit
  return { open, render }
}
