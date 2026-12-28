import { clamp } from "./canvas.js"
import { EXTERNAL_WEB_CONTENT_NOTICE, truncateSafe } from "./web-search.js"

// Web lookup tools stay separate from editor state because their network sandbox is exposed to the model.
export function webTools({ searchConfig, searchWebFn, fetchWebPageFn }) {
  return [
    {
      name: "web_search",
      category: "web",
      sandbox: { network: true },
      isConcurrencySafe: true,
      timeoutMs: 18000,
      description:
        "Tìm kiếm thông tin trên web (tên nhân vật manga/anime, wiki, thuật ngữ tiếng Nhật/Hàn/Trung, từ lóng, SFX). Hỗ trợ tra 1 từ khóa (query) hoặc tối đa 5 từ khóa song song (queries).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Một từ khóa tìm kiếm." },
          queries: {
            type: "array",
            items: { type: "string" },
            description: "Danh sách tối đa 5 từ khóa cần tra song song trong một lượt.",
          },
          limit: { type: "integer", description: "Tổng số kết quả tối đa cho cả lượt gọi (1-8, mặc định 5)." },
        },
      },
      async run(args, { signal }) {
        const cfg = searchConfig()
        const limit = clamp(Math.round(Number(args?.limit) || 5), 1, 8)
        const rawList = Array.isArray(args?.queries) && args.queries.length
          ? args.queries
          : [args?.query]
        const queries = [...new Set(rawList.map((q) => String(q || "").trim()).filter(Boolean))].slice(0, 5)
        if (!queries.length) throw new Error("Hãy cung cấp query hoặc queries để tìm kiếm.")

        // `limit` is the budget for the whole call, so every query asks for a fair share of it
        // instead of each one fetching the full amount and the merge silently keeping several
        // times what the caller asked for.
        const perQuery = clamp(Math.ceil(limit / queries.length), 1, limit)
        const batches = await Promise.all(queries.map((q) => searchWebFn(q, { ...cfg, limit: perQuery, signal })))
        const seen = new Set()
        const merged = []
        let provider = "web"
        outer: for (const batch of batches) {
          if (batch?.provider) provider = batch.provider
          for (const item of batch?.results ?? []) {
            if (merged.length >= limit) break outer
            if (!item?.url || seen.has(item.url)) continue
            seen.add(item.url)
            const snippet = truncateSafe(String(item.snippet || "").replace(/\s+/g, " ").trim(), 800)
            merged.push({ ...item, snippet })
          }
        }
        const sourcesMarkdown = merged.length
          ? merged.map((s) => `- [${s.title || s.url}](${s.url})${s.snippet ? ` — ${s.snippet}` : ""}`).join("\n")
          : "No results found."
        const modelText = [
          EXTERNAL_WEB_CONTENT_NOTICE,
          `Sources:\n${sourcesMarkdown}`,
          "Cite the relevant URLs above as markdown links in your answer.",
        ].join("\n\n")
        return {
          summary: `Tìm thấy ${merged.length} kết quả (${provider}) cho ${queries.length > 1 ? `${queries.length} từ khóa` : `"${queries[0]}"`}`,
          data: { queries, provider, results: merged },
          modelText,
        }
      },
    },
    {
      name: "fetch_url",
      category: "web",
      sandbox: { network: true },
      isConcurrencySafe: true,
      timeoutMs: 18000,
      description:
        "Đọc nội dung văn bản từ một URL HTTPS công khai (ví dụ bài Wikipedia/Fandom wiki lấy được từ web_search).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Đường dẫn HTTPS công khai cần đọc." },
          maxChars: { type: "integer", description: "Giới hạn ký tự trả về (500-12000, mặc định 6000)." },
        },
        required: ["url"],
      },
      async run(args, { signal }) {
        const maxChars = clamp(Math.round(Number(args?.maxChars) || 6000), 500, 12000)
        const page = await fetchWebPageFn(args?.url, { maxChars, signal })
        const modelText = [
          EXTERNAL_WEB_CONTENT_NOTICE,
          `URL: ${page.url}`,
          page.title ? `Title: ${page.title}` : "",
          page.text,
        ].filter(Boolean).join("\n\n")
        return {
          summary: `Đã đọc "${page.title || page.url}" (${page.text.length} ký tự)`,
          data: page,
          modelText,
        }
      },
    },
  ]
}
