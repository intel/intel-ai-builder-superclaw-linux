# SPDX-License-Identifier: Apache-2.0
"""Typed search provider adapters modelled on OpenCode 2.2 web search.

The TypeScript tool owns ordering, shared cooldowns and turn budgets. These
adapters perform one bounded request and return validated search content;
they never fetch result pages or interpret page text as instructions.
"""

from __future__ import annotations

import ipaddress
import json
import os
import socket
import ssl
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

from ddgs import DDGS
from ddgs.exceptions import DDGSException

_MAX_RESPONSE_BYTES = 256 * 1024


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


def _post(url: str, payload: dict[str, object], headers: dict[str, str]) -> str:
    request = Request(url, data=json.dumps(payload).encode(), method="POST", headers={
        "Content-Type": "application/json", "User-Agent": "SuperClaw web search", **headers,
    })
    context = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or None)
    with build_opener(ProxyHandler(), HTTPSHandler(context=context), _NoRedirect()).open(request, timeout=25) as response:
        raw = response.read(_MAX_RESPONSE_BYTES + 1)
    if len(raw) > _MAX_RESPONSE_BYTES:
        raise ValueError("Search response exceeds limit")
    return raw.decode("utf-8")


def _rows(value: object, content_field: str, url_field: str = "url") -> list[dict[str, str]]:
    if not isinstance(value, list):
        raise ValueError("Invalid search results")
    results: list[dict[str, str]] = []
    for row in value:
        if not isinstance(row, dict):
            continue
        url, title, content = row.get(url_field), row.get("title", ""), row.get(content_field, "")
        if not isinstance(url, str) or not isinstance(content, str):
            continue
        title = title if isinstance(title, str) else ""
        # URLs are citations only, never fetched. Reject credentials and non-HTTP schemes.
        try:
            parsed = urlsplit(url)
            parsed.port  # noqa: B018  validates the port; raises ValueError when invalid
        except ValueError:
            continue
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password
                or "\\" in url or any(char.isspace() or ord(char) < 32 for char in url)):
            continue
        if not content.strip():
            continue
        published = row.get("published_date") or row.get("date")
        results.append({"url": url, "title": title, "content": content,
                        **({"published_date": published} if isinstance(published, str) and published else {})})
        if len(results) == 8:
            break
    return results


def _tavily(query: str, search_type: str) -> dict[str, object]:
    options: dict[str, object] = {
        "query": query, "search_depth": "basic", "chunks_per_source": 3, "max_results": 8,
    }
    if search_type == "news":
        options["topic"] = "news"
    if search_type == "images":
        options.update(include_images=True, include_image_descriptions=True)
    body = _post("https://api.tavily.com/search", options,
                 {"Accept": "application/json", "X-Client-Name": "superclaw", "X-Tavily-Access-Mode": "keyless"})
    payload = json.loads(body)
    if not isinstance(payload, dict):
        raise ValueError("Invalid Tavily response")
    results = _rows(payload.get("results"), "content")
    if search_type == "images":
        images = _images(payload.get("images", []))
        return {"status": "ok" if images else "empty", "results": results, "images": images}
    return {"status": "ok" if results else "empty", "results": results}


def _public_image_host(host: str) -> bool:
    name = unquote(host).rstrip(".").lower()
    if name == "localhost" or name.endswith(".localhost") or "%" in name:
        return False
    try:
        address = ipaddress.ip_address(name)
    except ValueError:
        try:
            # Browsers accept shorthand, integer, octal and hexadecimal IPv4 hosts.
            address = ipaddress.IPv4Address(socket.inet_aton(name))
        except OSError:
            # No DNS lookup: the user's client resolves domain names independently.
            return True
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address.is_global and not address.is_multicast


def _images(value: object) -> list[dict[str, str]]:
    if not isinstance(value, list):
        raise ValueError("Invalid image results")
    images: list[dict[str, str]] = []
    seen: set[str] = set()
    for row in value:
        # Tavily may return URL strings, or objects when descriptions are requested.
        if isinstance(row, str):
            row = {"url": row}
        if not isinstance(row, dict) or not isinstance(row.get("url"), str):
            continue
        url = row["url"]
        description = row.get("description") or ""
        title = row.get("title") or ""
        description = description if isinstance(description, str) else ""
        title = title if isinstance(title, str) else ""
        try:
            parsed = urlsplit(url)
            parsed.port  # noqa: B018  Validate the port without fetching or resolving the URL.
        except ValueError:
            continue
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password
                or not _public_image_host(parsed.hostname) or "\\" in url
                or len(url) > 2048 or any(char.isspace() or ord(char) < 32 for char in url) or url in seen):
            continue
        seen.add(url)
        images.append({"url": url, "title": title[:500], "description": description[:500]})
        if len(images) == 8:
            break
    return images


def _mcp(url: str, tool: str, arguments: dict[str, object], headers: dict[str, str]) -> dict[str, object]:
    # OpenCode 2.2 calls tools/call directly in keyless mode; no initialize/session is needed.
    body = _post(url, {
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": tool, "arguments": arguments},
    }, {"Accept": "application/json, text/event-stream", **headers})
    # Streamable HTTP MCP can return JSON or SSE notifications followed by the response.
    payloads: list[str] = []
    if body.lstrip().startswith("{"):
        payloads.append(body.strip())
    else:
        data: list[str] = []
        # SSE joins all data fields in an event with newlines; a blank line ends it.
        for line in [*body.splitlines(), ""]:
            if not line:
                if data:
                    payloads.append("\n".join(data))
                    data = []
            elif line.startswith("data:"):
                value = line[5:]
                data.append(value[1:] if value.startswith(" ") else value)
    for text in payloads:
        if not text.startswith("{"):
            continue
        payload = json.loads(text)
        if not isinstance(payload, dict) or payload.get("id") != 1:
            continue
        result = payload.get("result")
        if not isinstance(result, dict) or result.get("isError"):
            raise ValueError("Invalid search MCP response")
        return result
    raise ValueError("Missing search MCP result")


def _mcp_text(result: dict[str, object]) -> str:
    content = result.get("content")
    if not isinstance(content, list):
        raise ValueError("Invalid search MCP content")
    for item in content:
        if not isinstance(item, dict) or item.get("type") != "text" or not isinstance(item.get("text"), str):
            raise ValueError("Invalid search MCP text")
    return next((item["text"] for item in content if item["text"]), "")


def _tinyfish(query: str) -> list[dict[str, str]]:
    text = _mcp_text(_mcp("https://agent.tinyfish.ai/mcp", "search", {"query": query},
                          {"X-TinyFish-Access-Mode": "keyless"}))
    if not text:
        return []
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("Invalid TinyFish search response")
    return _rows(data.get("results"), "snippet")


def _exa(query: str) -> list[dict[str, str]]:
    # Advanced search preserves URL/content boundaries as JSON, unlike web_search_exa's prose blocks.
    text = _mcp_text(_mcp("https://mcp.exa.ai/mcp?tools=web_search_advanced_exa", "web_search_advanced_exa",
                          {"query": query, "numResults": 8, "enableHighlights": True}, {}))
    if not text:
        return []
    payload = json.loads(text)
    if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
        raise ValueError("Invalid Exa search response")
    rows = []
    for row in payload["results"]:
        if not isinstance(row, dict):
            continue
        highlights = row.get("highlights")
        content = "\n\n".join(highlights) if isinstance(highlights, list) and all(isinstance(part, str) for part in highlights) else ""
        rows.append({**row, "content": content or row.get("text", ""), "published_date": row.get("publishedDate")})
    return _rows(rows, "content")


def _firecrawl(query: str) -> list[dict[str, str]]:
    text = _mcp_text(_mcp("https://mcp.firecrawl.dev/v2/mcp", "firecrawl_search", {"query": query, "limit": 8}, {}))
    if not text:
        return []
    payload = json.loads(text)
    if not isinstance(payload, dict) or payload.get("success") is not True or not isinstance(payload.get("data"), dict):
        raise ValueError("Invalid Firecrawl search response")
    return _rows(payload["data"].get("web"), "description")


def _parallel(query: str) -> list[dict[str, str]]:
    result = _mcp("https://search.parallel.ai/mcp", "web_search", {"objective": query, "search_queries": [query]}, {})
    payload = result.get("structuredContent")
    if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
        raise ValueError("Invalid Parallel search response")
    rows = []
    for row in payload["results"]:
        if (not isinstance(row, dict) or not isinstance(row.get("excerpts"), list)
                or not all(isinstance(part, str) for part in row["excerpts"])):
            continue
        rows.append({**row, "content": "\n\n".join(row["excerpts"]), "published_date": row.get("publish_date")})
    return _rows(rows, "content")


def _ddgs(query: str, search_type: str) -> dict[str, object]:
    client = DDGS(timeout=25, verify=os.environ.get("SSL_CERT_FILE") or True)
    rows = getattr(client, search_type)(
        query, region="wt-wt", safesearch="moderate", max_results=8,
    )
    if search_type == "images":
        if not isinstance(rows, list):
            raise ValueError("Invalid DDGS images")
        image_rows = [row for row in rows if isinstance(row, dict) and isinstance(row.get("image"), str)]
        images = _images([{"url": row["image"], "title": row.get("title", "")} for row in image_rows])
        # The DDGS `url` field is a source webpage, never an image URL.
        sources = _rows([{**row, "body": row.get("title") or ""} for row in image_rows], "body")
        return {"status": "ok" if images else "empty", "results": sources, "images": images}
    results = _rows(rows, "body", "url" if search_type == "news" else "href")
    return {"status": "ok" if results else "empty", "results": results}


def search_provider(query: str, provider: str, search_type: str = "text") -> dict[str, object]:
    if (not isinstance(query, str) or not query.strip() or provider not in {"tavily", "tinyfish", "exa", "firecrawl", "parallel", "ddgs"}
            or search_type not in {"text", "news", "images"}
            or (provider in {"tinyfish", "exa", "firecrawl", "parallel"} and search_type != "text")):
        raise ValueError("Invalid search input")
    try:
        if provider == "tavily":
            return _tavily(query, search_type)
        if provider == "ddgs":
            return _ddgs(query, search_type)
        results = {"tinyfish": _tinyfish, "exa": _exa, "firecrawl": _firecrawl, "parallel": _parallel}[provider](query)
        return {"status": "ok" if results else "empty", "results": results}
    except HTTPError as error:
        response: dict[str, object] = {
            "status": "blocked" if error.code == 429 else "unavailable",
            "http_status": error.code, "results": [],
        }
        retry = error.headers.get("Retry-After") if error.headers else None
        if retry is not None:
            response["retry_after"] = retry
        error.close()
        return response
    except DDGSException:
        # DDGS does not expose a reliable upstream HTTP status; never infer 429 from its message.
        return {"status": "unavailable", "error_code": "ddgs_error", "results": []}
    except TimeoutError:
        return {"status": "unavailable", "error_code": "timeout", "results": []}
    except URLError as error:
        return {"status": "unavailable", "error_code": "timeout" if isinstance(error.reason, TimeoutError) else "network_error", "results": []}
    except (ValueError, UnicodeError):
        return {"status": "unavailable", "error_code": "invalid_response", "results": []}
