const pixelLimit = 28_000_000
export const fullQuad = () => [[0, 0], [1, 0], [1, 1], [0, 1]]
const clamp = (n, min, max) => Math.min(max, Math.max(min, n))

export function validScanQuad(quad) {
  return Array.isArray(quad) && quad.length === 4 && quad.every(point =>
    Array.isArray(point) && point.length === 2 && point.every(v => Number.isFinite(v) && v >= 0 && v <= 1),
  ) && quad.every(([ax, ay], i) => {
    const [bx, by] = quad[(i + 1) % 4], [cx, cy] = quad[(i + 2) % 4]
    return (bx - ax) * (cy - by) - (by - ay) * (cx - bx) > 1e-7
  })
}

export function scanGeometry(quad, width, height, turns = 0, angle = 0) {
  // The quarter-turn count arrives from a counter that can be tampered with by a saved session;
  // a fractional or negative value would swap the output axes without rotating the sample quad.
  if (!Number.isInteger(turns) || turns < 0 || turns > 3) throw new Error("Invalid scan geometry.")
  if (!validScanQuad(quad) || !Number.isFinite(angle) || Math.abs(angle) > 45) throw new Error("Invalid scan geometry.")
  const orientedWidth = turns % 2 ? height : width
  const orientedHeight = turns % 2 ? width : height
  let points = quad
  if (angle) {
    const radians = angle * Math.PI / 180
    const c = Math.cos(radians), s = Math.sin(radians)
    const x = quad.reduce((sum, p) => sum + p[0], 0) / 4
    const y = quad.reduce((sum, p) => sum + p[1], 0) / 4
    const offsets = quad.map(([u, v]) => [
      (u - x) * c - (v - y) * s * orientedHeight / orientedWidth,
      (u - x) * s * orientedWidth / orientedHeight + (v - y) * c,
    ])
    // Fit the rotated source region inside the scan so the output has no empty corners.
    const scale = Math.min(1, ...offsets.flatMap(([u, v]) => [
      u > 0 ? (1 - x) / u : u < 0 ? -x / u : Infinity,
      v > 0 ? (1 - y) / v : v < 0 ? -y / v : Infinity,
    ]))
    points = offsets.map(([u, v]) => [clamp(x + u * scale, 0, 1), clamp(y + v * scale, 0, 1)])
  }
  const distance = (a, b) => Math.hypot((a[0] - b[0]) * orientedWidth, (a[1] - b[1]) * orientedHeight)
  const [tl, tr, br, bl] = points
  const w = (distance(tl, tr) + distance(bl, br)) / 2
  const h = (distance(tl, bl) + distance(tr, br)) / 2
  const scale = Math.min(1, Math.sqrt(pixelLimit / (w * h)))
  let outputWidth = Math.max(1, Math.floor(w * scale + 0.5))
  const outputHeight = Math.max(1, Math.floor(h * scale + 0.5))
  outputWidth = Math.min(outputWidth, Math.floor(pixelLimit / outputHeight))
  const sourceQuad = points.map(([u, v]) => {
    if (turns === 1) return [v, 1 - u]
    if (turns === 2) return [1 - u, 1 - v]
    if (turns === 3) return [1 - v, u]
    return [u, v]
  })
  return { width, height, outputWidth, outputHeight, quad: sourceQuad, outline: points }
}

export function rectifyScan(bytes, { width, height, outputWidth, outputHeight, quad }) {
  if (![width, height, outputWidth, outputHeight].every(n => Number.isInteger(n) && n > 0) ||
      width * height > pixelLimit || outputWidth * outputHeight > pixelLimit ||
      bytes.length !== width * height * 4 || !validScanQuad(quad)) throw new Error("Invalid scan geometry.")
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3
  const determinant = dx1 * dy2 - dx2 * dy1
  const g = (dx3 * dy2 - dx2 * dy3) / determinant
  const h = (dx1 * dy3 - dx3 * dy1) / determinant
  const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3
  const c = y1 - y0 + g * y1, d = y3 - y0 + h * y3
  const out = new Uint8ClampedArray(outputWidth * outputHeight * 4)
  for (let j = 0; j < outputHeight; j++) {
    const v = (j + .5) / outputHeight
    for (let i = 0; i < outputWidth; i++) {
      const u = (i + .5) / outputWidth
      const z = g * u + h * v + 1
      const x = clamp((a * u + b * v + x0) / z * width - .5, 0, width - 1)
      const y = clamp((c * u + d * v + y0) / z * height - .5, 0, height - 1)
      const left = Math.floor(x), top = Math.floor(y)
      const f = x - left, e = y - top
      const p = (top * width + left) * 4
      const q = p + (left + 1 < width ? 4 : 0)
      const r = p + (top + 1 < height ? width * 4 : 0)
      const s = r + q - p
      const w0 = (1 - f) * (1 - e) * bytes[p + 3]
      const w1 = f * (1 - e) * bytes[q + 3]
      const w2 = (1 - f) * e * bytes[r + 3]
      const w3 = f * e * bytes[s + 3]
      const alpha = w0 + w1 + w2 + w3
      const offset = (j * outputWidth + i) * 4
      out[offset + 3] = alpha
      if (out[offset + 3]) for (let channel = 0; channel < 3; channel++) {
        out[offset + channel] = (w0 * bytes[p + channel] + w1 * bytes[q + channel] +
          w2 * bytes[r + channel] + w3 * bytes[s + channel]) / alpha
      }
    }
  }
  return out
}
