import assert from "node:assert/strict"
import test from "node:test"
import JSZip from "jszip"
import { writeProject, projectSettingIds } from "../src/project.js"
import { validateDirectory, packageLimit, readHandoff, buildHandoff, handoffCopy } from "../src/handoff.js"
import { readProject } from "../src/project.js"
const secret = "DONT_PACKAGE_THIS"
const state = { projectId: crypto.randomUUID(), currentPage: -1, queue: ["雪"], fit: true, pages: [],
  settings: { ...Object.fromEntries(projectSettingIds.map(k => [k, ""])), "gemini-key": secret, oauth: secret },
  chat: [secret], path: "C:\\private\\" + secret }
const project = writeProject(state)
const zipOf = async names => {
  const zip = new JSZip()
  for (const name of names) zip.file(name,"x",{ createFolders: false })
  return new Blob([await zip.generateAsync({ type: "uint8array" })])
}

test("portable backups are deterministic, scoped and reopen under a new identity", async () => {
  const pack = await buildHandoff("backup", project, { fonts: [], qa: { open: 0, total: 0 } })
  const again = await buildHandoff("backup", project, { qa: { open: 0, total: 0 }, fonts: [] })
  assert.deepEqual(await pack.arrayBuffer(), await again.arrayBuffer())
  assert.ok(!(await pack.text()).includes(secret))
  const opened = await readHandoff(pack)
  assert.deepEqual(opened.project.queue, state.queue)
  const copy = await readProject(handoffCopy(opened.project))
  assert.notEqual(copy.projectId, state.projectId)
  assert.deepEqual(copy.queue, state.queue)
  await assert.rejects(buildHandoff("backup", project, { chat: [secret] }))
  await assert.rejects(buildHandoff("backup", writeProject({ ...state, queue: ["C:\\Users\\john"] })))
  await assert.rejects(buildHandoff("backup", project, { fonts: [{ family: "Arial", source: "system", state: "loaded", key: secret }] }))
})

test("reject traversal, extra names, oversized files, compression, duplicates and corrupt payloads", async () => {
  const directory = async names => new Uint8Array(await (await zipOf(["manifest.json", "chapter.khungthoai", ...names])).arrayBuffer())
  assert.equal(validateDirectory(await directory(["fonts.json"])).size, 3)
  for (const name of ["../fonts.json","/fonts.json","e.js","c:\\x"]) {
    const invalid = await directory([name])
    assert.throws(() => validateDirectory(invalid))
  }
  await assert.rejects(readHandoff({ size: packageLimit+1 }))
  const zip = await buildHandoff("translator", project, { fonts: [] })
  const bytes = new Uint8Array(await zip.arrayBuffer())
  const original = await JSZip.loadAsync(bytes)
  await assert.rejects(readHandoff(new Blob([await original.generateAsync({ type: "uint8array", compression: "DEFLATE" })])))
  const damaged = bytes.slice()
  damaged[50] ^= 1
  await assert.rejects(readHandoff(new Blob([damaged])))
  const doubled = await zipOf(["manifest.json","chapter.khungthoai","fonts.json","other.json"])
  const copy = new Uint8Array(await doubled.arrayBuffer())
  const text = new TextDecoder().decode(copy)
  for (let i = 0; i < copy.length - 10; i++) {
    if (String.fromCharCode(...copy.slice(i,i+10)) === "other.json") copy.set(new TextEncoder().encode("fonts.json"), i)
  }
  assert.ok(text.includes("other.json"))
  assert.throws(() => validateDirectory(copy))
  for (let i = 1; i < bytes.length; i += 29) await assert.rejects(readHandoff(new Blob([bytes.slice(0,i)])))
})

test("verify image signatures, reject credential-shaped notes and require bundled font notices", async () => {
  const page = { name: "test.png", boxes: [], unplaced: [], file: new File(["invalid"], "test.png", { type: "image/png" }) }
  const file = writeProject({ ...state, pages: [page], currentPage: 0 })
  await assert.rejects(buildHandoff("backup", file))
  for (const text of ["Authorization: Bearer example", "github_pat_" + "A".repeat(32), "/Users/person/info", "api-key=private"]) {
    await assert.rejects(buildHandoff("backup", writeProject({ ...state, queue: [text] })), /private/)
  }
  await assert.rejects(buildHandoff("backup", project, {}, { "mali-400-latin.woff2": new Uint8Array(2) }))
})
