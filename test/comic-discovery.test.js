import assert from "node:assert/strict"
import test from "node:test"
import { fetchRawChapter, findComicCandidates, loadComicSource, rankComicCandidates } from "../src/comic-discovery.js"

const sourceUrl = "https://library.example.org/raw/index.json"
const catalog = {
  license: "CC BY 4.0",
  imageOrigins: ["https://media.example.org"],
  series: [
    {
      title: "Rừng xanh", aliases: ["Greenwood"], url: "/comics/greenwood",
      tags: ["phiêu lưu"],
      chapters: [{ title: "Chapter 1", pages: ["p01.png", "https://media.example.org/p02.png"] }],
    },
    {
      title: "Mặt trăng", url: "/comics/moon",
      chapters: [{ title: "Chapter 7", pages: ["moon.png"] }],
    },
  ],
}
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)

test("the consented manifest defines the source, image origins and exact page order", async () => {
  const { series } = await loadComicSource(sourceUrl, { fetchFn: async (url, request) => {
    assert.equal(url, sourceUrl)
    assert.equal(request.credentials, "omit")
    assert.equal(request.redirect, "error")
    return Response.json(catalog)
  } })
  assert.equal(series[0].license, "CC BY 4.0")
  assert.deepEqual(series[0].chapters[0].pages, [
    "https://library.example.org/raw/p01.png", "https://media.example.org/p02.png",
  ])

  const visited = []
  const files = await fetchRawChapter(series[0].chapters[0], { fetchFn: async (url, options) => {
    assert.equal(options.redirect, "error")
    visited.push(url)
    return new Response(png, { headers: { "content-type": "image/png" } })
  } })
  assert.deepEqual(visited, series[0].chapters[0].pages)
  assert.deepEqual(files.map(({ name }) => name), ["trang-01.png", "trang-02.png"])
})

test("remote catalogues reject undeclared image hosts and oversized bodies before making image requests", async () => {
  const invalid = structuredClone(catalog)
  invalid.series[0].chapters[0].pages[0] = "https://other.example.org/page.png"
  await assert.rejects(loadComicSource(sourceUrl, { fetchFn: async () => Response.json(invalid) }), { message: "unapprovedImageOrigin" })
  await assert.rejects(loadComicSource(sourceUrl, { fetchFn: async () => new Response("x".repeat(512 * 1024 + 1)) }), { message: "tooLarge" })
  await assert.rejects(loadComicSource("https://user:pass@library.example.org/raw.json"), { message: "invalidSource" })
})

test("search suggestions stay inside the selected catalogue and require eligible candidate IDs", async () => {
  const { series, source } = await loadComicSource(sourceUrl, { fetchFn: async () => Response.json(catalog) })
  const { candidates, matches } = findComicCandidates(series, "rung xanh", [
    { url: "https://elsewhere.example.org/comics/moon", title: "Mặt trăng" },
  ], source.origin)
  assert.deepEqual(matches.map(({ id }) => id), [1])
  assert.deepEqual(rankComicCandidates("[2, 2, 99, 1]", candidates).map(({ id }) => id), [2, 1])
  assert.equal(rankComicCandidates('["https://elsewhere.example.org/raw"]', candidates), null)
  assert.deepEqual(rankComicCandidates("[]", candidates), [])
})

test("a non-image response aborts the entire remote chapter before any files are handed to the editor", async () => {
  const visited = []
  const chapter = { pages: ["https://library.example.org/1.png", "https://library.example.org/2.png"] }
  await assert.rejects(fetchRawChapter(chapter, {
    fetchFn: async (url) => {
      visited.push(url)
      return new Response("<!doctype html>", { headers: { "content-type": "image/png" } })
    },
  }), { message: "invalidImage" })
  assert.deepEqual(visited, chapter.pages.slice(0, 1))
})
