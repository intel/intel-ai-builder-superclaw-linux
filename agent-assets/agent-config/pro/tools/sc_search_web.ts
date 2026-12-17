// SPDX-License-Identifier: Apache-2.0
import { tool } from "@opencode-ai/plugin"

const SEARCH_BUDGET = 8
const MAX_RESULT_CHARS = 18_000
const MAX_CONTENT_CHARS = 12_000
const WEB_CONTENT_START = "<<<UNTRUSTED_WEB_CONTENT>>>"
const WEB_CONTENT_END = "<<<END_UNTRUSTED_WEB_CONTENT>>>"
function untrusted(value: string): string {
  return `${WEB_CONTENT_START}\n${value.replaceAll("<", "‹").replaceAll(">", "›")}\n${WEB_CONTENT_END}`
}

function boundedResult(value: string): string {
  if (value.length <= MAX_RESULT_CHARS) return value
  let prefix = value.slice(0, MAX_RESULT_CHARS)
  // Do not leave a partial delimiter or an open untrusted block after prefix truncation.
  for (const marker of [WEB_CONTENT_START, WEB_CONTENT_END]) {
    for (let length = marker.length - 1; length > 0; length--) {
      if (prefix.endsWith(marker.slice(0, length))) {
        prefix = prefix.slice(0, -length)
        break
      }
    }
  }
  if (prefix.lastIndexOf(WEB_CONTENT_START) > prefix.lastIndexOf(WEB_CONTENT_END)) prefix += `\n${WEB_CONTENT_END}`
  return `${prefix}\n\nSEARCH_RESULT_STATUS: truncated. Only the first 18000 characters are available; cite only evidence present.`
}
const MAX_COOLDOWN_MS = 60 * 60 * 1000
const MAX_TRACKED_SESSIONS = 64
type Provider = "tavily" | "tinyfish" | "exa" | "firecrawl" | "parallel" | "ddgs"
const PROVIDERS: Record<"text" | "news" | "images", readonly Provider[]> = {
  text: ["tavily", "tinyfish", "exa", "firecrawl", "parallel", "ddgs"],
  news: ["tavily", "ddgs"],
  images: ["tavily", "ddgs"],
}
type SearchResult = { url: string; title: string; content: string; published_date?: string }
type SearchImage = { url: string; title: string; description: string }
type Response = {
  status: "ok" | "empty" | "blocked" | "unavailable"
  results: SearchResult[]
  images?: SearchImage[]
  retry_after?: string
  http_status?: number
  error_code?: "network_error" | "timeout" | "invalid_response" | "ddgs_error"
}
const turns = new Map<string, { turn: string; calls: number; queries: Set<string> }>()
// Shared by sessions in this OpenCode process, like OpenCode 2.2's provider cooldowns.
const cooldowns = new Map<Provider, number>()

function decode(raw: string): Response {
  const value: unknown = JSON.parse(raw)
  if (typeof value !== "object" || value === null || !("status" in value) ||
      !["ok", "empty", "blocked", "unavailable"].includes(String(value.status)) ||
      !("results" in value) || !Array.isArray(value.results) ||
      !value.results.every((row: unknown) => typeof row === "object" && row !== null &&
        "url" in row && typeof row.url === "string" && "title" in row && typeof row.title === "string" &&
        "content" in row && typeof row.content === "string" &&
        (!("published_date" in row) || typeof row.published_date === "string")) ||
      ("images" in value && (!Array.isArray(value.images) || value.images.length > 8 ||
        !value.images.every((row: unknown) => typeof row === "object" && row !== null &&
          "url" in row && typeof row.url === "string" && "title" in row && typeof row.title === "string" &&
          "description" in row && typeof row.description === "string"))) ||
      ("retry_after" in value && typeof value.retry_after !== "string") ||
      ("http_status" in value && (!Number.isInteger(value.http_status))) ||
      ("error_code" in value && !["network_error", "timeout", "invalid_response", "ddgs_error"].includes(String(value.error_code)))) {
    throw new Error("Invalid search bridge response")
  }
  return value as Response
}

function cooldownMillis(value: string | undefined): number {
  if (!value?.trim()) return 60_000
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.min(MAX_COOLDOWN_MS, seconds * 1000) : 60_000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.min(MAX_COOLDOWN_MS, Math.max(0, date - Date.now())) : 60_000
}

export default tool({
  description: "Search the web for current information and return source URLs and search content. " +
    "Choose text (default) for general facts/live data, news for news reporting, images for pictures. " +
    "Text uses Tavily, TinyFish, Exa, Firecrawl, Parallel, then DDGS; news/images use Tavily then DDGS. " +
    "If news providers fail or return no results, automatically retry the original query through the text chain. " +
    "Only IMAGE_URL entries are image candidates; ordinary URL entries are webpage citations, never image sources. " +
    "Preserve user-specified dates and versions in the query. Stop once the user's question is supported. " +
    "Maximum eight calls per turn, including failed and rejected calls.",
  args: {
    query: tool.schema.string().describe("Web search query"),
    type: tool.schema.enum(["text", "news", "images"]).optional().describe("Search type, default text. Use news for reporting, images for image URLs; weather and live data use text."),
  },
  async execute(args, context) {
    const turn = (args as typeof args & { __sc_turn?: string }).__sc_turn ?? `session:${context.sessionID}`
    let state = turns.get(context.sessionID)
    if (!state || state.turn !== turn) {
      state = { turn, calls: 0, queries: new Set() }
      turns.set(context.sessionID, state)
      if (turns.size > MAX_TRACKED_SESSIONS) {
        const oldest = turns.keys().next().value
        if (oldest !== undefined) turns.delete(oldest)
      }
    }
    if (state.calls >= SEARCH_BUDGET) {
      throw new Error("SEARCH BUDGET EXHAUSTED: no further searches will run. Answer from gathered evidence and report gaps honestly.")
    }
    // Reserve synchronously: failures, rejected input and concurrent calls count.
    state.calls++
    const query = args.query.trim()
    if (!query) throw new Error("SEARCH POLICY: query must not be empty")
    const searchType = args.type ?? "text"
    if (!["text", "news", "images"].includes(searchType)) throw new Error("SEARCH POLICY: unsupported search type")
    const queryKey = JSON.stringify([query, searchType])
    if (state.queries.has(queryKey)) throw new Error("SEARCH POLICY: do not repeat an identical query in the same search type")
    state.queries.add(queryKey)
    const attempts: string[] = []
    const stages = searchType === "news" ? ["news", "text"] as const : [searchType]
    const plan = stages.flatMap((type) => PROVIDERS[type].map((provider) => ({ type, provider })))
    for (const { type, provider } of plan) {
      const attempt = searchType === "news" ? `${type}/${provider}` : provider
      if (context.abort.aborted) throw new Error("Web search cancelled")
      if ((cooldowns.get(provider) ?? 0) > Date.now()) {
        attempts.push(`${attempt}: cooldown`)
        continue
      }
      cooldowns.delete(provider)
      const payload = JSON.stringify({ query, provider, type })
      const python = `
import json, signal, sys
sys.path.insert(0, ${JSON.stringify(import.meta.dir)})
from sc_web_search import search_provider
def timeout(signum, frame):
    raise TimeoutError("Search timed out")
signal.signal(signal.SIGALRM, timeout)
signal.alarm(30)
data = json.loads(sys.argv[1])
print(json.dumps(search_provider(data["query"], data["provider"], data["type"])))
`
      let result: Response
      try {
        const py = process.env.OPENCODE_PYTHON || "python3"
        const raw = await Bun.$`${py} -c ${python} ${payload}`.cwd(import.meta.dir).env({ ...process.env }).text()
        try {
          result = decode(raw)
        } catch {
          attempts.push(`${attempt}: unavailable (invalid_response)`)
          continue
        }
      } catch {
        // Translate process/network boundary failures; do not expose raw stderr or credentials.
        attempts.push(`${attempt}: unavailable (process_error)`)
        continue
      }
      if (context.abort.aborted) throw new Error("Web search cancelled")
      attempts.push(`${attempt}: ${result.status}${result.http_status ? ` (HTTP ${result.http_status})` : result.error_code ? ` (${result.error_code})` : ""}`)
      if (result.http_status === 429) cooldowns.set(provider, Date.now() + cooldownMillis(result.retry_after))
      if (result.status !== "ok" || (searchType === "images" ? !result.images?.length : result.results.length === 0)) continue
      const contentLimit = Math.floor(MAX_CONTENT_CHARS / Math.max(1, result.results.length))
      const blocks = result.results.map((row) => {
        const content = row.content.slice(0, contentLimit)
        return untrusted(`## ${row.title || row.url}\nURL: ${row.url}${row.published_date ? `\nPUBLISHED_DATE: ${row.published_date}` : ""}\nCONTENT_STATUS: ${content.length < row.content.length ? "truncated" : "complete"}\n${content}`)
      })
      if (searchType === "images") {
        blocks.push("IMAGE_RESULTS: only IMAGE_URL values below are image candidates; URL values above are webpages, not images.")
        for (const image of result.images ?? []) {
          blocks.push(untrusted(`IMAGE_URL: ${image.url}\nIMAGE_TITLE: ${image.title}\nIMAGE_DESCRIPTION: ${image.description}`))
        }
      }
      const fallback = type !== searchType
        ? `\nSEARCH_REQUESTED_TYPE: ${searchType}\nSEARCH_FALLBACK: news -> text. Verify publication/event dates; general web results are not date-filtered news.` : ""
      const output = `SEARCH_TYPE: ${type}${fallback}\nSEARCH_PROVIDER: ${provider}\nSEARCH_ATTEMPTS: ${attempts.join(" -> ")}\nSEARCH_AS_OF: ${new Date().toISOString().slice(0, 10)}\n\n${blocks.join("\n\n")}\n\nStop searching if this answers the user's request; omit optional details rather than searching for them.`
      // Page content can imitate URL/IMAGE_URL lines; plugins read structured provenance from metadata.
      return { output: boundedResult(output), metadata: { sources: result.results.map(({ url }) => url),
        source_pages: result.results.map(({ url, title }) => ({ url, title })),
        images: searchType === "images" ? (result.images ?? []).map(({ url }) => ({ url })) : [] } }
    }
    return `SEARCH_UNAVAILABLE: no usable ${searchType} results from available providers.\nSEARCH_TYPE: ${searchType}\nSEARCH_ATTEMPTS: ${attempts.join(" -> ")}\n${searchType === "images" ? "NO_IMAGE_RESULTS: no image URLs returned. Never use webpage URLs as images.\n" : ""}This search does not establish that the information does not exist. Answer supported facts and report gaps.`
  },
})
