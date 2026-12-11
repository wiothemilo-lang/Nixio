// Editable comic balloons: three extra fill shapes beside rect/ellipse/rounded. All geometry here
// is pure (no canvas, no DOM) so the tail math is testable without a browser. A tail tip is stored
// as a percentage of the box's own width/height measured from its centre, in the box's rotated
// frame: dragging, resizing or rotating the box therefore carries the tail with it, and the tail
// scales with the box instead of staying at a stale page position.

export const BALLOON_SHAPES = Object.freeze(["speech", "thought", "shout"])

// Where the tail points when the user has not moved it yet: speech tails aim down-left at the
// speaker, thought trails reach a little further. tailX/tailY are percent of box w/h from centre,
// so 50 is the box edge and 100 is one full box-width past the centre.
export const BALLOON_TAIL_DEFAULTS = Object.freeze({
  speech: Object.freeze({ tailX: -18, tailY: 95 }),
  thought: Object.freeze({ tailX: -30, tailY: 135 }),
})

export const BALLOON_TAIL_LIMIT = 300

// The ink every balloon outline uses: the default lettering colour, independent of the text
// colour a box happens to carry (white SFX text would otherwise draw a white outline).
export const BALLOON_INK = "#171717"

// How much of the ellipse chord a balloon shape leaves for text: a shout star's spikes eat the
// corners, so its text area shrinks the most; speech stays close to a plain ellipse.
const textScales = Object.freeze({ speech: 0.94, thought: 0.9, shout: 0.74 })

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export function isBalloonShape(shape) {
  return BALLOON_SHAPES.includes(shape)
}

// Only speech and thought carry a tail; a shout balloon points with its jagged edge alone.
export function hasBalloonTail(shape) {
  return shape === "speech" || shape === "thought"
}

export function balloonTextScale(shape) {
  return textScales[shape] ?? 1
}

// The stored tail with per-shape defaults filled in and the values clamped to the legal range.
// A non-finite stored value falls back to the default rather than poisoning the geometry.
export function resolveTail(box) {
  const fallback = BALLOON_TAIL_DEFAULTS[box?.fillShape] ?? BALLOON_TAIL_DEFAULTS.speech
  const tailX = Number.isFinite(box?.tailX) ? clamp(box.tailX, -BALLOON_TAIL_LIMIT, BALLOON_TAIL_LIMIT) : fallback.tailX
  const tailY = Number.isFinite(box?.tailY) ? clamp(box.tailY, -BALLOON_TAIL_LIMIT, BALLOON_TAIL_LIMIT) : fallback.tailY
  return { tailX, tailY }
}

// Tail tip in the box's local pixel frame (origin at the centre, before rotation).
export function tailPoint(box, w, h) {
  const { tailX, tailY } = resolveTail(box)
  return { x: tailX / 100 * w, y: tailY / 100 * h }
}

// Outline width for a balloon of this size: proportional so a thumbnail balloon still shows a
// hairline and a full-page shout does not grow a cartoonish frame.
export function balloonBorderWidth(w, h) {
  return clamp(Math.min(w, h) * 0.022, 1, 7)
}

export function ellipsePoint(rx, ry, angle) {
  return { x: rx * Math.cos(angle), y: ry * Math.sin(angle) }
}

// Local bounds (relative to the centre) of everything a balloon paints, tail and thought trail
// included. Export crops start from these so a tail is never cut off at the box edge.
export function balloonExtent(box, w, h) {
  const extent = { minX: -w / 2, maxX: w / 2, minY: -h / 2, maxY: h / 2 }
  if (!hasBalloonTail(box?.fillShape)) return extent
  const tip = tailPoint(box, w, h)
  const pad = Math.min(w, h) * 0.13
  extent.minX = Math.min(extent.minX, tip.x - pad)
  extent.maxX = Math.max(extent.maxX, tip.x + pad)
  extent.minY = Math.min(extent.minY, tip.y - pad)
  extent.maxY = Math.max(extent.maxY, tip.y + pad)
  return extent
}

// Where the on-canvas tail handle sits inside the (rotated) outline, in percent: 50% is the
// outline centre, so a tail at the box edge (50) lands on the frame itself.
export function tailHandlePosition(box) {
  const { tailX, tailY } = resolveTail(box)
  return { left: 50 + tailX / 2, top: 50 + tailY / 2 }
}

export function tailHandleLabel() {
  return "Đuôi bong bóng"
}

// A page-space pixel point (natural image coordinates) turned into tail percentages: the point is
// moved into the box centre frame and un-rotated, so dragging the handle follows the pointer even
// on a tilted box.
export function tailFromPagePoint(box, px, py, width, height) {
  const w = Math.max(1, box.w * width)
  const h = Math.max(1, box.h * height)
  const angle = (box.rotation ?? 0) * Math.PI / 180
  const dx = px - (box.x + box.w / 2) * width
  const dy = py - (box.y + box.h / 2) * height
  const cos = Math.cos(-angle)
  const sin = Math.sin(-angle)
  return {
    tailX: Math.round(clamp((dx * cos - dy * sin) / w * 100, -BALLOON_TAIL_LIMIT, BALLOON_TAIL_LIMIT)) || 0,
    tailY: Math.round(clamp((dx * sin + dy * cos) / h * 100, -BALLOON_TAIL_LIMIT, BALLOON_TAIL_LIMIT)) || 0,
  }
}

// One arrow-key step for the focused tail handle. The step arrives as a page-space fraction (the
// same delta a box nudge uses) and is un-rotated into the box frame, then expressed in tail
// percent of the box size, so one press moves the tip one image pixel along the arrow.
export function nudgeTail(box, dx, dy, width, height) {
  const angle = (box.rotation ?? 0) * Math.PI / 180
  const stepX = dx * Math.max(1, width)
  const stepY = dy * Math.max(1, height)
  const cos = Math.cos(-angle)
  const sin = Math.sin(-angle)
  const localX = stepX * cos - stepY * sin
  const localY = stepX * sin + stepY * cos
  const current = resolveTail(box)
  return {
    tailX: Math.round(clamp(current.tailX + localX / Math.max(1, box.w * width) * 100, -BALLOON_TAIL_LIMIT, BALLOON_TAIL_LIMIT)) || 0,
    tailY: Math.round(clamp(current.tailY + localY / Math.max(1, box.h * height) * 100, -BALLOON_TAIL_LIMIT, BALLOON_TAIL_LIMIT)) || 0,
  }
}
