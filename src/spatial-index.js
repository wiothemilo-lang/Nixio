// Zero-allocation typed-array sweep-line spatial index for pairwise bounding-box collisions.
// Keeps exact deterministic pair ordering identical to the historical O(N^2) loop while avoiding
// object wrappers and array splices.

/**
 * Finds all overlapping pairs (i < j) where intersection area exceeds
 * `minOverlapRatio * min(areaA, areaB)`. Output is sorted deterministically by (i asc, j asc)
 * or (j asc, i asc) according to `orderBy`.
 */
export function findPairwiseCollisions(boxes, { minOverlapRatio = 0.08, maxPairs = 500, orderBy = "first" } = {}) {
  if (!Array.isArray(boxes) || boxes.length < 2) return []
  const n = boxes.length
  const xs = new Float64Array(n)
  const ys = new Float64Array(n)
  const rights = new Float64Array(n)
  const bottoms = new Float64Array(n)
  const areas = new Float64Array(n)
  const order = new Int32Array(n)

  for (let i = 0; i < n; i++) {
    const b = boxes[i]
    const rawX = Number(b?.x)
    const rawY = Number(b?.y)
    const rawW = Number(b?.w)
    const rawH = Number(b?.h)
    const x = Number.isFinite(rawX) ? rawX : 0
    const y = Number.isFinite(rawY) ? rawY : 0
    const w = Number.isFinite(rawW) && rawW > 0 ? rawW : 0
    const h = Number.isFinite(rawH) && rawH > 0 ? rawH : 0
    xs[i] = x
    ys[i] = y
    rights[i] = x + w
    bottoms[i] = y + h
    areas[i] = w * h
    order[i] = i
  }

  order.sort((a, b) => xs[a] - xs[b] || a - b)

  const active = new Int32Array(n)
  let activeLen = 0
  const pairs = []

  for (let k = 0; k < n; k++) {
    const i = order[k]
    const areaI = areas[i]
    if (areaI <= 0) continue
    const xI = xs[i]
    const yI = ys[i]
    const rI = rights[i]
    const bI = bottoms[i]

    let write = 0
    for (let m = 0; m < activeLen; m++) {
      const j = active[m]
      if (rights[j] <= xI) continue
      active[write++] = j
      const iw = (rI < rights[j] ? rI : rights[j]) - xI
      if (iw <= 0) continue
      const top = yI > ys[j] ? yI : ys[j]
      const bot = bI < bottoms[j] ? bI : bottoms[j]
      const ih = bot - top
      if (ih <= 0) continue
      const intersection = iw * ih
      const minArea = areaI < areas[j] ? areaI : areas[j]
      if (minArea > 0 && intersection > minArea * minOverlapRatio) {
        const first = i < j ? i : j
        const second = i < j ? j : i
        pairs.push({
          firstIndex: first,
          secondIndex: second,
          overlapArea: intersection,
          overlapRatio: intersection / minArea,
        })
      }
    }
    active[write++] = i
    activeLen = write
  }

  if (orderBy === "second") {
    pairs.sort((a, b) => a.secondIndex - b.secondIndex || a.firstIndex - b.firstIndex)
  } else {
    pairs.sort((a, b) => a.firstIndex - b.firstIndex || a.secondIndex - b.secondIndex)
  }
  const cap = Number.isFinite(Number(maxPairs)) ? Math.max(0, Math.trunc(Number(maxPairs))) : 500
  return pairs.slice(0, cap)
}

/**
 * Returns a Map from boxIndex `i` to the earliest prior colliding box index `j < i`,
 * matching visual-proof's historical first-collision behavior with typed arrays.
 */
export function firstPriorCollisions(boxes, minOverlapRatio = 0.08) {
  const firstByTarget = new Map()
  if (!Array.isArray(boxes) || boxes.length < 2) return firstByTarget
  const n = boxes.length
  const xs = new Float64Array(n)
  const ys = new Float64Array(n)
  const rights = new Float64Array(n)
  const bottoms = new Float64Array(n)
  const areas = new Float64Array(n)
  const order = new Int32Array(n)

  for (let i = 0; i < n; i++) {
    const b = boxes[i]
    const rawX = Number(b?.x)
    const rawY = Number(b?.y)
    const rawW = Number(b?.w)
    const rawH = Number(b?.h)
    const x = Number.isFinite(rawX) ? rawX : 0
    const y = Number.isFinite(rawY) ? rawY : 0
    const w = Number.isFinite(rawW) && rawW > 0 ? rawW : 0
    const h = Number.isFinite(rawH) && rawH > 0 ? rawH : 0
    xs[i] = x
    ys[i] = y
    rights[i] = x + w
    bottoms[i] = y + h
    areas[i] = w * h
    order[i] = i
  }

  order.sort((a, b) => xs[a] - xs[b] || a - b)

  const active = new Int32Array(n)
  let activeLen = 0
  const bestPrior = new Int32Array(n).fill(-1)

  for (let k = 0; k < n; k++) {
    const i = order[k]
    const areaI = areas[i]
    if (areaI <= 0) continue
    const xI = xs[i]
    const yI = ys[i]
    const rI = rights[i]
    const bI = bottoms[i]

    let write = 0
    for (let m = 0; m < activeLen; m++) {
      const j = active[m]
      if (rights[j] <= xI) continue
      active[write++] = j
      const iw = (rI < rights[j] ? rI : rights[j]) - xI
      if (iw <= 0) continue
      const top = yI > ys[j] ? yI : ys[j]
      const bot = bI < bottoms[j] ? bI : bottoms[j]
      const ih = bot - top
      if (ih <= 0) continue
      const minArea = areaI < areas[j] ? areaI : areas[j]
      if (minArea > 0 && iw * ih > minArea * minOverlapRatio) {
        const first = i < j ? i : j
        const second = i < j ? j : i
        if (bestPrior[second] < 0 || first < bestPrior[second]) bestPrior[second] = first
      }
    }
    active[write++] = i
    activeLen = write
  }

  for (let i = 0; i < n; i++) {
    if (bestPrior[i] >= 0) firstByTarget.set(i, bestPrior[i])
  }
  return firstByTarget
}
