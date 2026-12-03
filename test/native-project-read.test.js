import test from "node:test"
import assert from "node:assert/strict"

const bridge = {
  projectOpen: async () => ({ id: "reader", name: "project.khungthoai", size: 3 }),
  projectRead: async () => new Uint8Array([1, 2, 3]),
  projectCancelRead: async () => { throw new Error("cleanup failed") },
  projectDiscardOpen: async () => {},
}
globalThis.khungThoaiDesktop = bridge
const { openDesktopProject } = await import("../src/native.js")

test("a reader cleanup failure preserves a completely read project", async () => {
  const file = await openDesktopProject("recovery")
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array([1, 2, 3]))
  assert.equal(file.nativeOpenId, "reader")
})

test("reader cleanup does not replace the original read error", async (t) => {
  const read = bridge.projectRead
  t.after(() => { bridge.projectRead = read })
  bridge.projectRead = async () => { throw new Error("original read failure") }
  await assert.rejects(openDesktopProject("recovery"), { message: "original read failure" })
})
