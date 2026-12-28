/**
 * Pure turn-target label decisions for the agent panel (F-8 scope/model visibility, swarm P2-2).
 *
 * The turn target bar must tell the sender, before they send, which page, which frames and which
 * model the turn will run against. This module owns the pure label decisions behind that:
 *
 * - "Which frames are selected?" — `selectedFrameNumbers` maps the selected box ids to their
 *   1-based frame numbers in page order, the same numbering `frameLabel` and the review rows use
 *   ("Khung 1"), so the names on the bar match the names on the proposals that follow.
 * - "How does a multi-selection read?" — `frameListLabel` renders that number list through the
 *   injected translator (`agent.target.frameList`) instead of a bare count.
 * - "Which model runs the turn?" — `modelLabel` wraps the provider badge string the composer
 *   already shows (`agent.target.model`); a blank badge means no model part at all.
 *
 * No DOM, no i18n import, no main.js import, no provider access: the caller injects the
 * translator and the already-resolved badge string, so no credential material can reach this
 * module. DOM creation and the bar wiring stay in the controller (contract §1).
 */

/**
 * The 1-based frame numbers of the selected boxes, in page order. Ids that are not on the page
 * are ignored, exactly like the count the bar used to show. A missing selection set means no
 * numbers at all.
 */
export function selectedFrameNumbers(boxes, boxIds) {
  if (!boxIds) return []
  const numbers = []
  for (const [index, box] of (boxes ?? []).entries()) {
    if (boxIds.has(box?.id)) numbers.push(index + 1)
  }
  return numbers
}

/**
 * The multi-selection frame label: the number list rendered through `agent.target.frameList`
 * (e.g. "Khung 1, 2, 3"). An empty list renders no label, so the caller can skip the part.
 */
export function frameListLabel(numbers, t) {
  const list = (numbers ?? []).join(", ")
  return list ? t("agent.target.frameList", { list }) : ""
}

/**
 * The model part of the turn bar: the provider badge string (e.g. "Gemini (gemini-2.5-flash)")
 * wrapped in `agent.target.model`. A blank badge renders no part — the bar never claims a model
 * it was not given.
 */
export function modelLabel(badge, t) {
  const model = String(badge ?? "").trim()
  return model ? t("agent.target.model", { model }) : ""
}
