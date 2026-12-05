import { rectifyScan } from "./scan-geometry.js"
import { spatialFilter } from "./spatial-filter.js"
import { applyPageTone } from "./page-tone.js"
import { applyAlphaExpand, featherMask, maskFromBytes, maskToBytes } from "./mask-ops.js"
import { magicWand } from "./wand.js"
import { rankFilter } from "./rank-filter.js"

export function transformPixels(operation, options, bytes) {
  const { width, height } = options
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      width * height > 28_000_000 || bytes.length !== width * height * 4) throw new Error("Invalid pixel dimensions.")
  if (operation === "scan_geometry") return rectifyScan(bytes, options)
  if (operation === "rank_filter") return rankFilter(bytes, width, height, options)
  if (operation === "spatial_filter") return spatialFilter(bytes, width, height, options)
  const data = new Uint8ClampedArray(bytes)
  if (operation === "tone") applyPageTone(data, options.mode, options)
  else if (operation === "wand") {
    const coverage = magicWand(data, width, height, options.seedX, options.seedY, options)
    data.fill(255)
    for (let i = 0; i < coverage.length; i++) data[i * 4 + 3] = Math.round(coverage[i] * 255)
  } else if (operation === "mask_adjust") {
    let alpha = Uint8Array.from({ length: width * height }, (_, i) => data[i * 4 + 3])
    alpha = applyAlphaExpand(alpha, width, height, options.expand ?? 0)
    if (options.feather) alpha = maskToBytes(featherMask(maskFromBytes(alpha), width, height, options.feather))
    for (let i = 0; i < alpha.length; i++) data[i * 4 + 3] = alpha[i]
  } else if (operation === "despeckle") return rankFilter(data, width, height, { radius: options.radius, shape: "disc", percentile: 50 })
  else throw new Error("Unknown pixel operation.")
  return data
}
