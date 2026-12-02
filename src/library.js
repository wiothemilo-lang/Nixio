import { fetchRawChapter, findComicCandidates, loadComicSource, rankComicCandidates } from "./comic-discovery.js"
import { searchWeb } from "./web-search.js"
import { writeArchiveEntry } from "./export-presets.js"
import { filenameStem, imageMimeType, normalizedSearch, saveFile } from "./io.js"

function catalogUrl(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("URL ảnh không hợp lệ.")
  const url = new URL(value, location.href)
  if ((url.protocol !== "https:" && url.origin !== location.origin) || url.username || url.password) {
    throw new Error("Mỗi ảnh cần dùng URL HTTPS hoặc cùng nguồn với ứng dụng.")
  }
  return url.href
}

function catalogData(input) {
  if (!Array.isArray(input?.series)) throw new Error("Danh mục JSON cần thuộc tính series.")
  return input.series.map((series) => {
    if (typeof series?.title !== "string" || !series.title.trim() || !Array.isArray(series.chapters)) {
      throw new Error("Mỗi truyện cần title và danh sách chapters.")
    }
    return {
      title: series.title.trim(),
      aliases: Array.isArray(series.aliases) ? series.aliases.filter((value) => typeof value === "string") : [],
      chapters: series.chapters.map((chapter) => {
        if (typeof chapter?.title !== "string" || !chapter.title.trim() || !Array.isArray(chapter.pages) || !chapter.pages.length || chapter.pages.length > 50) {
          throw new Error("Mỗi chương cần title và từ 1 đến 50 URL ảnh.")
        }
        return { title: chapter.title.trim(), pages: chapter.pages.map(catalogUrl) }
      }),
    }
  })
}

async function chapterFiles(chapter) {
  if (chapter.source) return fetchRawChapter(chapter)
  const files = []
  for (const [index, url] of chapter.pages.entries()) {
    const result = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(25000) })
    if (!result.ok) throw new Error(`Không tải được ảnh trang ${index + 1}.`)
    const bytes = await result.blob()
    const contentType = imageMimeType(new URL(url).pathname, bytes.type)
    if (!contentType) throw new Error(`Định dạng ảnh ở trang ${index + 1} chưa được hỗ trợ.`)
    const extension = contentType === "image/jpeg" ? "jpg" : contentType.split("/")[1]
    files.push(new File([bytes], `trang-${String(index + 1).padStart(2, "0")}.${extension}`, { type: contentType }))
  }
  return files
}

export function setupLibrary(importPages, {
  t = (key) => key,
  searchConfig = () => ({}),
  rankComics,
  getImportTarget = () => null,
} = {}) {
  const get = (id) => document.getElementById(id)
  const resultList = get("catalog-results")
  const chapterSelect = get("chapter-select")
  const actionButtons = ["read-chapter", "import-chapter", "download-chapter"].map(get)
  const status = get("library-status")
  let seriesList = []
  let selection
  let busy = false
  let readingCatalog = false
  let catalogRequest = 0
  let discovery
  let readerUrls = []
  const discoveryDialog = get("comic-discovery-dialog")
  const discoveryStatus = get("comic-discovery-status")
  const discoveryButton = get("comic-discovery-submit")
  const currentChapter = () => selection?.chapters[Number(chapterSelect.value)]

  function syncAbilities() {
    const unavailable = busy || readingCatalog
    chapterSelect.disabled = unavailable || !selection?.chapters.length
    actionButtons.forEach((button) => { button.disabled = unavailable || !currentChapter() })
    get("open-comic-discovery").disabled = unavailable
    get("catalog-file").disabled = busy
    get("catalog-search").disabled = unavailable
    const chapter = currentChapter()
    get("library-chapter-source").hidden = !chapter?.source
    if (chapter?.source) {
      get("library-source-link").href = selection.url ?? chapter.source
      const hosts = [...new Set(chapter.pages.map((url) => new URL(url).host))].join(", ")
      get("library-source-details").textContent = t("library.discovery.details", {
        hosts, pages: chapter.pages.length, license: selection.license || t("library.discovery.unknownLicense"),
      })
    }
  }

  function selectSeries(series) {
    selection = series
    chapterSelect.replaceChildren(...series.chapters.map((chapter, index) => new Option(chapter.title, index)))
    syncAbilities()
    renderResults()
  }

  function renderResults() {
    const query = normalizedSearch(get("catalog-search").value)
    const match = seriesList.filter((series) =>
      [series.title, ...series.aliases].some((title) => normalizedSearch(title).includes(query)))
    resultList.replaceChildren(...match.map((series) => {
      const button = document.createElement("button")
      button.type = "button"
      button.className = "button"
      button.textContent = series.title
      button.setAttribute("aria-pressed", String(selection === series))
      button.disabled = busy || readingCatalog
      button.onclick = () => { if (!busy && !readingCatalog) selectSeries(series) }
      return button
    }))
    if (seriesList.length && !match.length) {
      const message = document.createElement("p")
      message.className = "muted"
      message.textContent = "Không tìm thấy truyện."
      resultList.append(message)
    }
  }

  function closeReader() {
    get("reader").hidden = true
    get("reader-images").replaceChildren()
    for (const url of readerUrls) URL.revokeObjectURL(url)
    readerUrls = []
  }

  function replaceCatalog(series) {
    seriesList = series
    selection = undefined
    chapterSelect.replaceChildren()
    closeReader()
    get("catalog-search").value = ""
    renderResults()
    syncAbilities()
    if (seriesList.length === 1) selectSeries(seriesList[0])
  }

  const errorKeys = new Set(["invalidSource", "sourceUnavailable", "tooLarge", "invalidCatalog", "unapprovedImageOrigin", "invalidImage", "importFailed"])
  function explainError(error) {
    return t("library.discovery." + (errorKeys.has(error?.message) ? error.message : "sourceUnavailable"))
  }

  get("open-comic-discovery").onclick = () => {
    if (busy || readingCatalog || discoveryDialog.open) return
    discoveryStatus.textContent = ""
    discoveryDialog.showModal()
  }
  function cancelDiscovery() {
    discovery?.abort()
    discovery = null
    discoveryButton.disabled = false
  }
  get("close-comic-discovery").onclick = () => {
    cancelDiscovery()
    discoveryDialog.close()
  }
  discoveryDialog.addEventListener("cancel", cancelDiscovery)
  get("comic-discovery-source").addEventListener("input", () => { get("comic-discovery-permission").checked = false })
  get("comic-discovery-form").onsubmit = async (event) => {
    event.preventDefault()
    const query = get("comic-discovery-query").value.trim().slice(0, 160)
    if (busy || readingCatalog || discovery || !query || !get("comic-discovery-permission").checked) return
    const controller = new AbortController()
    const { signal } = controller
    discovery = controller
    discoveryButton.disabled = true
    discoveryStatus.textContent = t("library.discovery.searching")
    try {
      const { source, series } = await loadComicSource(get("comic-discovery-source").value.trim(), { signal })
      let webResults = []
      try {
        const result = await searchWeb(`site:${source.hostname} ${query}`, {
          ...searchConfig(), limit: 8, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        })
        webResults = result.results
      } catch {
        signal.throwIfAborted()
      }
      const { candidates, matches } = findComicCandidates(series, query, webResults, source.origin)
      let recommendations = null
      if (candidates.length && rankComics) {
        try {
          const metadata = candidates.map(({ id, title, aliases, tags, description, language, license }) => ({
            id, title, aliases, tags, description, language, license,
          }))
          const answer = await rankComics(query, metadata, AbortSignal.any([signal, AbortSignal.timeout(45000)]))
          recommendations = rankComicCandidates(answer, candidates)
        } catch {
          signal.throwIfAborted()
        }
      }
      signal.throwIfAborted()
      const suggested = recommendations ?? matches.slice(0, 5)
      if (!suggested.length) {
        discoveryStatus.textContent = t("library.discovery.noResults")
        return
      }
      replaceCatalog(suggested)
      status.textContent = t(recommendations ? "library.discovery.found" : "library.discovery.foundFallback", { count: suggested.length })
      discoveryDialog.close()
    } catch (error) {
      if (!signal.aborted) discoveryStatus.textContent = explainError(error)
    } finally {
      if (discovery === controller) cancelDiscovery()
    }
  }

  get("catalog-file").addEventListener("change", async (event) => {
    const file = event.target.files[0]
    if (!file || busy) return
    const request = ++catalogRequest
    readingCatalog = true
    syncAbilities()
    try {
      const contents = await file.text()
      if (request !== catalogRequest) return
      replaceCatalog(catalogData(JSON.parse(contents)))
      status.textContent = `Đã nhập ${seriesList.length} truyện.`
    } catch (error) {
      if (request === catalogRequest) status.textContent = error.message
    } finally {
      if (request === catalogRequest) {
        readingCatalog = false
        event.target.value = ""
        syncAbilities()
        renderResults()
      }
    }
  })

  get("catalog-search").addEventListener("input", renderResults)
  chapterSelect.addEventListener("change", syncAbilities)

  function showReader(chapter, urls, title) {
    const destination = get("reader-images")
    get("reader-title").textContent = title + " · " + chapter.title
    destination.replaceChildren(...urls.map((url, index) => {
      const figure = document.createElement("figure")
      const caption = document.createElement("figcaption")
      caption.textContent = "Trang " + (index + 1)
      const image = document.createElement("img")
      image.alt = caption.textContent
      image.loading = index === 0 ? "eager" : "lazy"
      image.referrerPolicy = "no-referrer"
      image.src = url
      image.onerror = () => { caption.textContent += " · Không tải được ảnh" }
      figure.append(image, caption)
      return figure
    }))
    get("reader-page").replaceChildren(...chapter.pages.map((_, index) => new Option(index + 1, index)))
    get("reader").hidden = false
    get("reader").scrollIntoView()
  }
  get("read-chapter").onclick = async () => {
    const chapter = currentChapter()
    if (!chapter || busy || readingCatalog) return
    const title = selection.title
    closeReader()
    if (!chapter.source) {
      showReader(chapter, chapter.pages, title)
      return
    }
    busy = true
    syncAbilities()
    status.textContent = t("library.discovery.loadingPages")
    try {
      const files = await chapterFiles(chapter)
      readerUrls = files.map((file) => URL.createObjectURL(file))
      showReader(chapter, readerUrls, title)
      status.textContent = t("library.discovery.pagesLoaded", { count: files.length })
    } catch (error) {
      closeReader()
      status.textContent = explainError(error)
    } finally {
      busy = false
      syncAbilities()
    }
  }
  get("close-reader").onclick = () => {
    closeReader()
    get("read-chapter").focus()
  }
  get("reader-page").onchange = (event) => get("reader-images").children[Number(event.target.value)]?.scrollIntoView()
  for (const [id, run] of [
    ["import-chapter", async (files, _name, chapter, target) => {
      if (getImportTarget() !== target) throw new Error("importFailed")
      return importPages(files, { remote: Boolean(chapter.source), target })
    }],
    ["download-chapter", async (files, name) => {
      const { default: JSZip } = await import("jszip")
      const zip = new JSZip()
      files.forEach((file) => writeArchiveEntry(zip, file.name, file))
      saveFile(await zip.generateAsync({ type: "blob" }), name + ".zip")
    }],
  ]) {
    get(id).onclick = async () => {
      const chapter = currentChapter()
      if (!chapter || busy || readingCatalog) return
      const name = filenameStem(selection.title + " - " + chapter.title)
      const target = getImportTarget()
      busy = true
      syncAbilities()
      status.textContent = chapter.source ? t("library.discovery.loadingPages") : "Đang tải ảnh chương…"
      try {
        await run(await chapterFiles(chapter), name, chapter, target)
        status.textContent = chapter.source
          ? t("library.discovery.pagesLoaded", { count: chapter.pages.length })
          : `Đã tải ${chapter.pages.length} ảnh.`
      } catch (error) {
        status.textContent = chapter.source || errorKeys.has(error?.message) ? explainError(error) : error instanceof TypeError ? "Không tải được ảnh. Kiểm tra mạng và quyền CORS của máy chủ ảnh." : error.message
      } finally {
        busy = false
        syncAbilities()
      }
    }
  }
}
