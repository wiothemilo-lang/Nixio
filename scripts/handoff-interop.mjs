import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { buildHandoff, handoffCopy, readHandoff } from "../src/handoff.js"
import { projectSettingIds, readProject, writeProject } from "../src/project.js"
import { scriptData } from "../src/script-sync.js"

const projectId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const pageId = "11111111-2222-4333-8444-000000000001"
// One grayscale pixel (201) with partial alpha (103), also decoded by Go.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGM4mQ4AAfwBMcxkng8AAAAASUVORK5CYII=", "base64")
const fontNames = ["mali-400-latin.woff2", "mali-OFL.txt"]
const fontAssets = async () => Object.fromEntries(await Promise.all(fontNames.map(async name =>
  [name, await readFile(new URL(`../src/assets/fonts/${name}`, import.meta.url))])))
const [operation, path, profile, fontsOption, sourcePath] = process.argv.slice(2)
const withFonts = fontsOption === "font-files"

const settings = {
  ...Object.fromEntries(projectSettingIds.map(key => [key, ""])),
  "direction": "rtl",
  "source-language": "Japanese",
  "target-language": "Vietnamese",
}
const state = {
  projectId, settings, currentPage: 0, fit: true, queue: ["Việt 日本語 🐈 <&\u2028"],
  pages: [{
    id: pageId, name: "trang-雪.png", boxes: [], unplaced: [],
    file: new File([png], "trang-雪.png", { type: "image/png" }),
    translationJob: { kind: "translate", state: "pending", signature: "file:///private/provider" },
    translationContext: { signature: "file:///private/context", lines: [] },
  }],
}
const series = {
  version: 1, id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", title: "雪", source: "Japanese",
  target: "Vietnamese", direction: "rtl", glossary: "", typography: "", notes: "", summary: "", characters: [],
}
const script = scriptData(state)
const qa = { open: 1, total: 2 }
const fonts = [{ family: "Mali", state: "missing", source: "bundled" }]
const extrasByKind = {
  translator: { script, series }, redrawer: { qa }, letterer: { script, fonts }, reviewer: { qa, script },
  backup: { script, qa, series, fonts: [] },
}
const extras = extrasByKind[profile]
assert.ok(extras)

if (operation === "write") {
  const project = writeProject(state)
  const blob = await buildHandoff(profile, project, extras, withFonts ? await fontAssets() : {})
  await writeFile(path, new Uint8Array(await blob.arrayBuffer()))
  await writeFile(sourcePath, new Uint8Array(await project.arrayBuffer()))
} else if (operation === "read") {
  const blob = new Blob([await readFile(path)])
  const opened = await readHandoff(blob, withFonts ? await fontAssets() : {})
  assert.equal(opened.kind, profile)
  assert.deepEqual(opened.extras, extras)
  assert.equal(opened.project.projectId, projectId)
  assert.equal(opened.project.pages[0].exchangeId, pageId)
  assert.deepEqual(opened.project.queue, state.queue)
  assert.equal(opened.project.pages[0].name, state.pages[0].name)
  assert.equal(opened.project.pages[0].translationJob, undefined)
  assert.equal(opened.project.pages[0].translationContext, undefined)
  assert.deepEqual(Buffer.from(await opened.project.pages[0].file.arrayBuffer()), png)
  const copy = await readProject(handoffCopy(opened.project))
  assert.notEqual(copy.projectId, projectId)
  assert.equal(copy.pages[0].exchangeId, pageId)
  if (withFonts) await assert.rejects(readHandoff(blob))
} else {
  throw new Error("Unknown interop mode")
}
