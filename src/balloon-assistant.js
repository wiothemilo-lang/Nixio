// N05 + H-T13: Smart bubble-tail composition assistant.
// Proposes v6-compatible relative `tailX`/`tailY` coordinates from an existing balloon box and a
// user-specified normalized speaker anchor {x, y}. Validates page bounds, avoids sibling box
// collisions, never auto-assigns speakers, and never mutates live state on preview.

import { BALLOON_TAIL_LIMIT, hasBalloonTail, tailFromPagePoint } from "./balloon.js"
import { layerLocked, pageLayers } from "./layers.js"

// Exact Liang-Barsky segment vs axis-aligned rectangle intersection on t in [0, 1].
function segmentIntersectsRect(x1, y1, x2, y2, rect) {
  const minX = rect.x
  const maxX = rect.x + rect.w
  const minY = rect.y
  const maxY = rect.y + rect.h
  const dx = x2 - x1
  const dy = y2 - y1
  let t0 = 0
  let t1 = 1
  const checks = [
    [-dx, x1 - minX],
    [dx, maxX - x1],
    [-dy, y1 - minY],
    [dy, maxY - y1],
  ]
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false
    } else {
      const r = q / p
      if (p < 0) {
        if (r > t1) return false
        if (r > t0) t0 = r
      } else {
        if (r < t0) return false
        if (r < t1) t1 = r
      }
    }
  }
  return t0 <= t1
}

function insideBalloonEllipse(x, y, box) {
  const rx = Math.max(0.0001, (box.w || 0) / 2)
  const ry = Math.max(0.0001, (box.h || 0) / 2)
  const cx = box.x + rx
  const cy = box.y + ry
  const nx = (x - cx) / rx
  const ny = (y - cy) / ry
  return nx * nx + ny * ny <= 1.0
}

function pushOutsideEllipse(cx, cy, dx, dy, box) {
  const rx = Math.max(0.0001, (box.w || 0) / 2)
  const ry = Math.max(0.0001, (box.h || 0) / 2)
  const scale = Math.hypot(dx / rx, dy / ry)
  if (scale <= 1e-6) return { x: Math.min(0.99, cx + rx * 1.25), y: Math.min(0.99, cy + ry * 1.25) }
  const factor = 1.15 / scale
  return {
    x: Math.max(0.01, Math.min(0.99, cx + dx * factor)),
    y: Math.max(0.01, Math.min(0.99, cy + dy * factor)),
  }
}

function textLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
}

function directionLabel(dx, dy) {
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left"
  return dy >= 0 ? "down" : "up"
}

/**
 * Proposes balloon tail geometry from a user-supplied normalized speaker anchor `{x, y}`.
 * If no anchor is supplied, returns `{ ok: false, code: "NEEDS_ANCHOR" }` instead of guessing.
 */
export function proposeBalloonTail(page, box, speakerAnchor = null, { revision = undefined } = {}) {
  if (!page || !box) return { ok: false, code: "BOX_MISSING", error: "Box or page not found." }
  const shape = box.fillShape
  if (!hasBalloonTail(shape)) {
    return {
      ok: false,
      code: "UNSUPPORTED_SHAPE",
      error: `Fill shape "${shape || "rect"}" does not carry a tail (requires "speech" or "thought").`,
    }
  }
  if (!speakerAnchor || typeof speakerAnchor !== "object") {
    return {
      ok: false,
      code: "NEEDS_ANCHOR",
      error: "A user-specified speaker anchor {x, y} in [0..1] is required; never auto-assign speaker.",
    }
  }
  const rawX = speakerAnchor.x
  const rawY = speakerAnchor.y
  const validNum = (v) =>
    (typeof v === "number" && Number.isFinite(v)) ||
    (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)))
  if (!validNum(rawX) || !validNum(rawY)) {
    return {
      ok: false,
      code: "NEEDS_ANCHOR",
      error: "Speaker anchor {x, y} must contain finite numeric coordinates in [0, 1].",
    }
  }
  const ax = Number(rawX)
  const ay = Number(rawY)
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || ax < 0 || ax > 1 || ay < 0 || ay > 1) {
    return {
      ok: false,
      code: "OUT_OF_BOUNDS",
      error: "Speaker anchor must be within normalized page bounds [0, 1].",
    }
  }

  const width = page.image?.naturalWidth || 800
  const height = page.image?.naturalHeight || 1200
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2

  // Compute direction and distance in true pixel space so tall Webtoon aspect ratios stay accurate.
  const dx = ax - cx
  const dy = ay - cy
  const dxPx = dx * width
  const dyPx = dy * height
  const distPx = Math.hypot(dxPx, dyPx)
  const minStopDistPx = Math.min(width, height) * 0.08
  const stopFraction = distPx > minStopDistPx ? 0.85 : 1.0
  let tipX = Math.max(0.01, Math.min(0.99, cx + dx * stopFraction))
  let tipY = Math.max(0.01, Math.min(0.99, cy + dy * stopFraction))

  // Keep the tail tip outside the balloon body so it never collapses into an inward notch.
  if (insideBalloonEllipse(tipX, tipY, box)) {
    const pushed = pushOutsideEllipse(cx, cy, dx, dy, box)
    tipX = pushed.x
    tipY = pushed.y
  }

  // Check collisions with sibling boxes; shorten tail if it crosses a neighbor box without pulling inside the balloon.
  const siblings = (page.boxes ?? []).filter((other) => other.id !== box.id)
  let collidedBoxIds = siblings.filter((s) => segmentIntersectsRect(cx, cy, tipX, tipY, s)).map((s) => s.id)
  let shortenedForCollision = false
  if (collidedBoxIds.length) {
    for (const frac of [0.75, 0.65, 0.55, 0.45, 0.35, 0.28, 0.22, 0.16]) {
      const candX = Math.max(0.01, Math.min(0.99, cx + dx * frac))
      const candY = Math.max(0.01, Math.min(0.99, cy + dy * frac))
      if (insideBalloonEllipse(candX, candY, box)) continue
      const hits = siblings.filter((s) => segmentIntersectsRect(cx, cy, candX, candY, s)).map((s) => s.id)
      if (hits.length < collidedBoxIds.length) {
        tipX = candX
        tipY = candY
        collidedBoxIds = hits
        shortenedForCollision = true
        if (!hits.length) break
      }
    }
  }

  const relative = tailFromPagePoint(box, tipX * width, tipY * height, width, height)
  const clamped = Math.abs(relative.tailX) >= BALLOON_TAIL_LIMIT || Math.abs(relative.tailY) >= BALLOON_TAIL_LIMIT

  return {
    ok: true,
    pageId: page.id,
    boxId: box.id,
    ...(revision !== undefined ? { revision } : {}),
    fillShape: shape,
    anchor: { x: Math.round(ax * 1000) / 1000, y: Math.round(ay * 1000) / 1000 },
    direction: directionLabel(dxPx, dyPx),
    proposal: {
      tailX: relative.tailX,
      tailY: relative.tailY,
    },
    clamped,
    shortenedForCollision,
    collidedBoxIds,
    v6Compatible: true,
  }
}

export function applyBalloonTailProposal(page, proposalResult, { currentRevision = undefined, checkpoint = null } = {}) {
  if (!page || !proposalResult?.ok || proposalResult.pageId !== page.id) {
    return { ok: false, code: "INVALID_PROPOSAL" }
  }
  if (currentRevision !== undefined && proposalResult.revision !== undefined && proposalResult.revision !== currentRevision) {
    return { ok: false, code: "STALE_REVISION" }
  }
  if (textLayerLocked(page)) return { ok: false, code: "LAYER_LOCKED" }
  const box = (page.boxes ?? []).find((b) => b.id === proposalResult.boxId)
  if (!box || !hasBalloonTail(box.fillShape)) return { ok: false, code: "BOX_MISMATCH" }
  checkpoint?.()
  box.tailX = proposalResult.proposal.tailX
  box.tailY = proposalResult.proposal.tailY
  return { ok: true, code: null }
}
