import test from "node:test"
import assert from "node:assert/strict"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "../scripts/native-worker.mjs"
import { rankFilter } from "../src/rank-filter.js"

const { available, executable } = nativeWorker()
test("native rank matches every shape, extreme and fractional percentile, borders and alpha", { skip: !available }, async t => {
  const worker = new native.NativeWorker(executable)
  t.after(() => worker.close())
  for (const [width, height] of [[1, 1], [2, 7], [19, 13], [257, 256]]) {
    const input = Uint8Array.from({ length: width * height * 4 }, (_, i) => (i * 73 + (i >> 4)) % 256)
    const before = input.slice()
    for (const shape of ["disc", "square", "diamond"]) for (const radius of width > 100 ? [3] : [0, 1, 8, 16]) {
      for (const percentile of [0, 25.5, 50, 100]) {
        const options = { width, height, shape, radius, percentile }
        const { data } = await worker.call("rank_filter", options, input)
        assert.deepEqual(new Uint8ClampedArray(data), rankFilter(input, width, height, options), JSON.stringify(options))
      }
    }
    assert.deepEqual(input, before)
  }
  for (const extra of [{ radius: -1 }, { radius: 17 }, { radius: 1.5 }, { shape: "bad" }, { percentile: -1 }, { percentile: 101 }]) {
    await assert.rejects(worker.call("rank_filter", { width: 1, height: 1, ...extra }, new Uint8Array(4)), /Invalid/)
  }
  const reply = await worker.call("rank_filter", { width: 1, height: 1 }, Uint8Array.of(1, 2, 3, 128))
  assert.deepEqual([...reply.data], [1, 2, 3, 128])
  assert.ok((await worker.call("capabilities")).result.operations.includes("rank_filter"))
})
