// N05 + H-T13: Smart bubble-tail composition assistant.
// Proposes v6-compatible relative `tailX`/`tailY` coordinates from an existing balloon box and a
// user-specified normalized speaker anchor {x, y}. Validates page bounds, avoids sibling box
// collisions, never auto-assigns speakers, and never mutates live state on preview.

import { BALLOON_TAIL_LIMIT, hasBalloonTail, tailFromPagePoint } from "./balloon.js"
import { layerLocked, pageLayers } from "./layers.js"

function segmentIntersectsRect(x1, y1, x2, y2, rect) {
  const minX = Math.min(x1, x2)
  const maxX = Math.max(x1, x2)
  const minY = Math.min(y1, y2)
  const maxY = Math.max(y1, y2)
  if (maxX < rect.x || minX > rect.x + rect.w || maxY < rect.y || minY > rect.y + rect.h) return false
  // Sample 8 interior points along the tail segment for fast conservative overlap detection.
  for (let i = 1; i <= 7; i++) {
    const t = i / 8
    const px = x1 + (x2 - x1) * t
    const py = y1 + (y2 - y1) * t
    if (px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h) return true
  }
  return false
}

function directionLabel(dx, dy) {
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left"
  return dy >= 0 ? "down" : "up"
}

/**
 * Proposes balloon tail geometry from a user-supplied normalized speaker anchor `{x, y}`.
 * If no anchor is supplied, returns `{ ok: false, code: "NEEDS_ANCHOR" }` instead of guessing.
 */
export function proposeBalloonTail(page, box, speakerAnchor = null) {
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
  const ax = Number(speakerAnchor.x)
  const ay = Number(speakerAnchor.y)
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

  // Stop the tail slightly before the speaker anchor so it points at the speaker without covering face/mouth.
  const dx = ax - cx
  const dy = ay - cy
  const dist = Math.hypot(dx, dy)
  const stopFraction = dist > 0.08 ? 0.85 : 1.0
  let tipX = Math.max(0.01, Math.min(0.99, cx + dx * stopFraction))
  let tipY = Math.max(0.01, Math.min(0.99, cy + dy * stopFraction))

  // Check collisions with sibling boxes; shorten tail if it crosses a neighbor box.
  const siblings = (page.boxes ?? []).filter((other) => other.id !== box.id)
  let collidedBoxIds = siblings.filter((s) => segmentIntersectsRect(cx, cy, tipX, tipY, s)).map((s) => s.id)
  let shortenedForCollision = false
  if (collidedBoxIds.length) {
    for (const frac of [0.65, 0.5, 0.35]) {
      const candX = Math.max(0.01, Math.min(0.99, cx + dx * frac))
      const candY = Math.max(0.01, Math.min(0.99, cy + dy * frac))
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
    fillShape: shape,
    anchor: { x: Math.round(ax * 1000) / 1000, y: Math.round(ay * 1000) / 1000 },
    direction: directionLabel(dx, dy),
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

export function applyBalloonTailProposal(page, proposalResult, { checkpoint = null } = {}) {
  if (!page || !proposalResult?.ok || proposalResult.pageId !== page.id) {
    return { ok: false, code: "INVALID_PROPOSAL" }
  }
  const textLayer = pageLayers(page).find((l) => l.kind === "text")
  if (!textLayer || layerLocked(textLayer)) return { ok: false, code: "LAYER_LOCKED" }
  const box = (page.boxes ?? []).find((b) => b.id === proposalResult.boxId)
  if (!box || !hasBalloonTail(box.fillShape)) return { ok: false, code: "BOX_MISMATCH" }
  checkpoint?.()
  box.tailX = proposalResult.proposal.tailX
  box.tailY = proposalResult.proposal.tailY
  return { ok: true, code: null }
}
