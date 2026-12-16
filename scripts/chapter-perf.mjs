import { chromium } from "playwright"
import { createServer } from "vite"

const server = await createServer({ server: { host: "127.0.0.1", port: 0 } })
await server.listen()
try {
  const browser = await chromium.launch({ args: ["--enable-precise-memory-info"] })
  try {
    const page = await browser.newPage()
    await page.goto(server.resolvedUrls.local[0])
    await page.waitForSelector("#empty-start-learning")
    const result = await page.evaluate(async () => {
      const { makeBox, drawPage, textOverflows, exportPage } = await import("/src/canvas.js")
      const { lintChapter } = await import("/src/linter.js")
      const { writeProject, readProject, projectSettingIds } = await import("/src/project.js")
      const canvas = document.createElement("canvas")
      canvas.width = 640
      canvas.height = 900
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "#fff"
      ctx.fillRect(0, 0, 640, 900)
      ctx.strokeRect(50, 30, 510, 820)
      const file = new File([await new Promise(f => canvas.toBlob(f))], "p.png", { type: "image/png" })
      const image = new Image()
      image.src = URL.createObjectURL(file)
      await image.decode()
      URL.revokeObjectURL(image.src)
      const pages = Array.from({ length: 50 }, (_, i) => ({
        name: i + ".png", image, file, unplaced: [], retouchStrokes: [],
        boxes: Array.from({ length: 12 }, (_, j) => makeBox({ image }, {
          x: .1 + j % 2 * .45, y: .05 + Math.floor(j / 2) * .15, w: .32, h: .12,
        }, "Xin chào Việt Nam " + j)),
      }))
      const result = { navigation: performance.getEntriesByType("navigation")[0].loadEventEnd }
      const clock = async (key, run) => {
        const times = []
        for (let n = 0; n < 5; n++) {
          const start = performance.now()
          await run()
          times.push(+(performance.now() - start).toFixed(2))
        }
        result[key] = times.sort((a,b) => a-b)[2]
      }
      const heap = () => performance.memory.usedJSHeapSize
      result.initialHeap = heap()
      for (const count of [3, 50]) {
        const blob = writeProject({ pages: pages.slice(0, count), settings: Object.fromEntries(projectSettingIds.map(id => [id, ""])), queue: [], currentPage: 0, fit: true })
        await clock("read" + count, () => readProject(blob))
      }
      await clock("lint", () => lintChapter(pages))
      await clock("overflow", () => pages.forEach(p => p.boxes.forEach(b => textOverflows(p,b))))
      await clock("navigation10", async () => {
        for (const p of pages.slice(0,10)) await drawPage(canvas,p)
      })
      await clock("editing", () => {
        const box = pages[0].boxes[0]
        for (let i = 0; i < 100; i++) {
          box.text = "Đổi lời " + i
          textOverflows(pages[0], box)
        }
      })
      await clock("thumbnails", () => {
        const thumb = document.createElement("canvas")
        thumb.width = 64
        thumb.height = 90
        for (const p of pages) {
          thumb.getContext("2d").drawImage(p.image,0,0,64,90)
          thumb.toDataURL()
        }
      })
      await clock("exportPNG", () => exportPage(pages[0],"png"))
      result.finalHeap = heap()
      return result
    })
    console.log(JSON.stringify(result))
  } finally { await browser.close() }
} finally { await server.close() }
