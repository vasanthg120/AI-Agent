"""Reads a business's website for Business Knowledge.

An administrator pastes a link; this fetches that page and up to MAX_PAGES - 1
pages it links to on the same site (About, Products, FAQ… first), and returns
their readable text. The backend stores the text as a Business Knowledge
document, so it is extracted, indexed and searched exactly like an upload.

The URL comes from a user, so every request is guarded against reaching
anything that isn't the public internet (SSRF):
  - only http/https on the default ports, no credentials in the URL;
  - the host is resolved here and EVERY address it resolves to must be public;
  - the connection goes to the checked address itself (TLS still verifies the
    real host name), so DNS can't change its answer between check and use;
  - redirects are followed by hand, each hop checked the same way;
  - bounded: page size, page count, total text, time.
"""

from __future__ import annotations

import ipaddress
import logging
import re
import socket
from collections import Counter, deque
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit, urlunsplit

import certifi
import urllib3
from bs4 import BeautifulSoup

logger = logging.getLogger(__name__)

MAX_PAGES = 20
MAX_PAGE_BYTES = 2 * 1024 * 1024
MAX_TOTAL_CHARS = 200_000
MAX_REDIRECTS = 3
_TIMEOUT = urllib3.Timeout(connect=5.0, read=10.0)
_USER_AGENT = "HaiveKnowledgeReader/1.0 (business knowledge import)"
_HTML_TYPES = {"text/html", "application/xhtml+xml"}
_TEXT_TYPES = _HTML_TYPES | {"text/plain"}

# Links that are not pages worth reading.
_SKIP_PATH = re.compile(
    r"\.(png|jpe?g|gif|webp|svg|ico|bmp|tiff?|pdf|zip|gz|rar|7z|mp[34]|mov|avi|webm|wav|css|js|json|xml|rss|txt|docx?|xlsx?|pptx?|csv)$",
    re.IGNORECASE,
)
_SKIP_SEGMENTS = re.compile(r"/(wp-admin|wp-login|login|signin|sign-in|logout|cart|checkout|account|my-account|search)(/|$)", re.IGNORECASE)
# Pages that usually say the most about a business are read first.
_PRIORITY_WORDS = (
    "about", "company", "who-we-are", "story", "product", "service", "solution", "shop", "catalog", "pricing", "price",
    "faq", "help", "support", "contact", "location", "team", "shipping", "delivery", "return", "refund", "warranty", "terms", "policy",
)


class CrawlError(Exception):
    """A reason the link can't be read, worded for the person who added it."""


@dataclass(frozen=True)
class Page:
    url: str
    title: str
    text: str


def normalize_url(raw: str) -> str:
    """The URL to fetch, or CrawlError. Adds https:// when no scheme is given; drops the #fragment."""
    value = (raw or "").strip()
    if not value:
        raise CrawlError("Enter a website address.")
    if "://" not in value:
        value = f"https://{value}"
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError:
        raise CrawlError("That doesn't look like a website address.") from None
    if parts.scheme.lower() not in ("http", "https"):
        raise CrawlError("Only http and https links can be read.")
    if parts.username or parts.password:
        raise CrawlError("Links with a user name or password in them can't be read.")
    host = (parts.hostname or "").rstrip(".").lower()
    if not host or "." not in host and not _is_ip(host):
        raise CrawlError("That doesn't look like a website address.")
    if port not in (None, 80, 443):
        raise CrawlError("Only websites on the standard ports can be read.")
    netloc = host if port is None else f"{host}:{port}"
    if ":" in host:  # IPv6 literal
        netloc = f"[{host}]" if port is None else f"[{host}]:{port}"
    return urlunsplit((parts.scheme.lower(), netloc, parts.path or "/", parts.query, ""))


def _is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _public_addresses(host: str, port: int) -> list[str]:
    """Every address the host resolves to; CrawlError unless all of them are public."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise CrawlError(f"The website {host} couldn't be found.") from None
    addresses: list[str] = []
    for info in infos:
        address = info[4][0].split("%", 1)[0]
        ip = ipaddress.ip_address(address)
        mapped = getattr(ip, "ipv4_mapped", None)
        if mapped is not None:
            ip = mapped
        if not ip.is_global or ip.is_multicast:
            raise CrawlError("That address isn't a public website.")
        if str(ip) not in addresses:
            addresses.append(str(ip))
    if not addresses:
        raise CrawlError(f"The website {host} couldn't be found.")
    # IPv4 first: more servers answer on it.
    return sorted(addresses, key=lambda a: ":" in a)


def _open(url: str) -> tuple[str, str, str, bytes]:
    """GET one URL, following up to MAX_REDIRECTS checked redirects: (final url, content type, charset, body)."""
    for _ in range(MAX_REDIRECTS + 1):
        parts = urlsplit(url)
        host = parts.hostname or ""
        https = parts.scheme == "https"
        port = parts.port or (443 if https else 80)
        address = _public_addresses(host, port)[0]
        if https:
            pool: urllib3.HTTPConnectionPool = urllib3.HTTPSConnectionPool(
                address,
                port,
                timeout=_TIMEOUT,
                retries=False,
                cert_reqs="CERT_REQUIRED",
                ca_certs=certifi.where(),
                assert_hostname=host,
                server_hostname=host,
            )
        else:
            pool = urllib3.HTTPConnectionPool(address, port, timeout=_TIMEOUT, retries=False)
        path = urlunsplit(("", "", parts.path or "/", parts.query, ""))
        try:
            response = pool.urlopen(
                "GET",
                path,
                headers={
                    "Host": parts.netloc,
                    "User-Agent": _USER_AGENT,
                    "Accept": "text/html,application/xhtml+xml,text/plain;q=0.8",
                    "Accept-Encoding": "gzip, deflate",
                },
                redirect=False,
                retries=False,
                preload_content=False,
            )
        except urllib3.exceptions.SSLError:
            pool.close()
            raise CrawlError(f"{host} has no valid security certificate, so it wasn't read.") from None
        except urllib3.exceptions.HTTPError as exc:
            pool.close()
            raise CrawlError(f"{host} couldn't be reached ({type(exc).__name__}).") from None
        try:
            if response.status in (301, 302, 303, 307, 308):
                location = response.headers.get("Location")
                if not location:
                    raise CrawlError("The page redirected without saying where to.")
                url = normalize_url(urljoin(url, location))
                continue
            if response.status >= 400:
                raise CrawlError(f"The page answered with an error (HTTP {response.status}).")
            content_type = response.headers.get("Content-Type", "")
            mime = content_type.split(";", 1)[0].strip().lower()
            match = re.search(r"charset=([\w-]+)", content_type, re.IGNORECASE)
            body = response.read(MAX_PAGE_BYTES, decode_content=True) or b""
            return url, mime, (match.group(1) if match else ""), body[:MAX_PAGE_BYTES]
        finally:
            response.release_conn()
            pool.close()
    raise CrawlError("The page redirected too many times.")


def _site_key(host: str) -> str:
    host = host.lower()
    return host[4:] if host.startswith("www.") else host


def _decode(body: bytes, charset: str) -> str:
    for encoding in (charset, "utf-8"):
        if not encoding:
            continue
        try:
            return body.decode(encoding)
        except (LookupError, UnicodeDecodeError):
            continue
    return body.decode("utf-8", errors="ignore")


def _parse(mime: str, body: bytes, charset: str) -> tuple[str, str, list[str]]:
    """(title, readable text, hrefs) of one page."""
    if mime not in _HTML_TYPES:
        return "", _decode(body, charset), []
    soup = BeautifulSoup(body, "html.parser")
    title = soup.title.get_text(" ", strip=True) if soup.title else ""
    hrefs = [a["href"] for a in soup.find_all("a", href=True)]
    for tag in soup(["script", "style", "noscript", "svg", "iframe", "template", "form", "button"]):
        tag.decompose()
    root = soup.body or soup
    lines = [re.sub(r"\s+", " ", line).strip() for line in root.get_text("\n").splitlines()]
    return title, "\n".join(line for line in lines if line), hrefs


def _same_site_links(base: str, hrefs: list[str], site: str) -> list[str]:
    links: list[str] = []
    for href in hrefs:
        href = href.strip()
        if not href or href.startswith(("#", "mailto:", "tel:", "javascript:", "data:")):
            continue
        try:
            url = normalize_url(urljoin(base, href))
        except CrawlError:
            continue
        parts = urlsplit(url)
        if _site_key(parts.hostname or "") != site or _SKIP_PATH.search(parts.path) or _SKIP_SEGMENTS.search(parts.path):
            continue
        links.append(url)
    return links


def _priority(url: str) -> int:
    path = urlsplit(url).path.lower()
    return 0 if any(word in path for word in _PRIORITY_WORDS) else 1


def _canonical(url: str) -> str:
    """For de-duplication: no trailing slash, no query-string order differences."""
    parts = urlsplit(url)
    path = parts.path.rstrip("/") or "/"
    return urlunsplit((parts.scheme, _site_key(parts.netloc), path, parts.query, ""))


def strip_boilerplate(pages: list[Page]) -> list[Page]:
    """Drops short lines (menus, footers) repeated on most pages, keeping them on the first page only."""
    if len(pages) < 3:
        return pages
    counts = Counter(line for page in pages for line in set(page.text.splitlines()) if len(line) < 80)
    repeated = {line for line, n in counts.items() if n >= max(3, int(len(pages) * 0.6))}
    if not repeated:
        return pages
    cleaned = [pages[0]]
    for page in pages[1:]:
        text = "\n".join(line for line in page.text.splitlines() if line not in repeated)
        cleaned.append(Page(page.url, page.title, text))
    return cleaned


def crawl(start_url: str, max_pages: int = MAX_PAGES) -> list[Page]:
    """The start page and up to max_pages - 1 same-site pages, in reading order. CrawlError if the start page can't be read."""
    max_pages = max(1, min(max_pages, MAX_PAGES))
    first_url, mime, charset, body = _open(normalize_url(start_url))
    if mime and mime not in _TEXT_TYPES:
        raise CrawlError("That link isn't a web page. Upload the file itself instead.")
    site = _site_key(urlsplit(first_url).hostname or "")
    title, text, hrefs = _parse(mime or "text/html", body, charset)
    pages = [Page(first_url, title, text)]
    total = len(text)
    seen = {_canonical(first_url)}
    queue: deque[str] = deque()

    def enqueue(links: list[str]) -> None:
        fresh = []
        for link in links:
            key = _canonical(link)
            if key not in seen:
                seen.add(key)
                fresh.append(link)
        for link in sorted(fresh, key=_priority):
            queue.append(link)

    enqueue(_same_site_links(first_url, hrefs, site))
    while queue and len(pages) < max_pages and total < MAX_TOTAL_CHARS:
        url = queue.popleft()
        try:
            final_url, mime, charset, body = _open(url)
        except CrawlError as exc:
            logger.info("Skipped %s: %s", url, exc)
            continue
        if mime and mime not in _HTML_TYPES:
            continue
        if _site_key(urlsplit(final_url).hostname or "") != site:
            continue
        seen.add(_canonical(final_url))
        title, text, hrefs = _parse(mime or "text/html", body, charset)
        if text.strip():
            pages.append(Page(final_url, title, text[: MAX_TOTAL_CHARS - total]))
            total += len(text)
        enqueue(_same_site_links(final_url, hrefs, site))

    if not any(page.text.strip() for page in pages):
        raise CrawlError("No readable text was found on that page. If the site needs JavaScript to show its content, upload a document instead.")
    return strip_boilerplate(pages)
