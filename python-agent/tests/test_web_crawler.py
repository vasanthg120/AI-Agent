"""Business Knowledge website reader: URL rules, the public-address guard, same-site link following."""

import socket

import pytest

from app.rag import web_crawler
from app.rag.web_crawler import CrawlError, Page, crawl, normalize_url, strip_boilerplate


def test_normalize_adds_https_and_drops_fragment():
    assert normalize_url("voltech.com.au/about#team") == "https://voltech.com.au/about"
    assert normalize_url("HTTP://Example.COM") == "http://example.com/"


@pytest.mark.parametrize(
    "raw",
    ["", "ftp://example.com", "file:///etc/passwd", "https://user:pw@example.com", "https://example.com:8080/", "localhost", "javascript:alert(1)"],
)
def test_normalize_rejects(raw):
    with pytest.raises(CrawlError):
        normalize_url(raw)


def _resolves_to(monkeypatch, *addresses):
    def fake(host, port, type=0):  # noqa: A002 - mirrors socket.getaddrinfo
        return [(socket.AF_INET6 if ":" in a else socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, port)) for a in addresses]

    monkeypatch.setattr(web_crawler.socket, "getaddrinfo", fake)


@pytest.mark.parametrize("address", ["127.0.0.1", "10.0.0.5", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1", "0.0.0.0"])
def test_private_addresses_are_refused(monkeypatch, address):
    _resolves_to(monkeypatch, address)
    with pytest.raises(CrawlError):
        web_crawler._public_addresses("example.com", 443)


def test_one_private_address_among_public_ones_is_refused(monkeypatch):
    _resolves_to(monkeypatch, "93.184.216.34", "10.0.0.1")
    with pytest.raises(CrawlError):
        web_crawler._public_addresses("example.com", 443)


def test_public_addresses_ipv4_first(monkeypatch):
    _resolves_to(monkeypatch, "2606:2800:220:1:248:1893:25c8:1946", "93.184.216.34")
    assert web_crawler._public_addresses("example.com", 443) == ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]


def test_same_site_links_only_pages_on_this_site():
    hrefs = ["/about", "products/caps", "https://www.voltech.com/contact", "https://other.com/x", "mailto:a@b.c", "#top", "/brochure.pdf", "/cart", "tel:123"]
    links = web_crawler._same_site_links("https://voltech.com/", hrefs, "voltech.com")
    assert links == ["https://voltech.com/about", "https://voltech.com/products/caps", "https://www.voltech.com/contact"]


def test_strip_boilerplate_keeps_repeated_menu_on_first_page_only():
    menu = "Home\nAbout\nContact"
    pages = [Page(f"https://x.com/{i}", "", f"{menu}\nUnique text {i}") for i in range(4)]
    cleaned = strip_boilerplate(pages)
    assert cleaned[0].text == pages[0].text
    assert all(p.text == f"Unique text {i}" for i, p in enumerate(cleaned) if i)


def test_crawl_follows_same_site_links_about_pages_first(monkeypatch):
    site = {
        "https://voltech.com/": '<html><title>Voltech</title><body>We make cables.<a href="/blog/1">Blog</a><a href="/about">About</a><a href="https://evil.com/">x</a><script>var a=1</script></body></html>',
        "https://voltech.com/about": "<html><title>About</title><body>Founded 1999 in Perth.</body></html>",
        "https://voltech.com/blog/1": "<html><title>Blog</title><body>News.</body></html>",
    }
    calls = []

    def fake_open(url):
        calls.append(url)
        if url not in site:
            raise CrawlError("missing")
        return url, "text/html", "utf-8", site[url].encode()

    monkeypatch.setattr(web_crawler, "_open", fake_open)
    pages = crawl("voltech.com")
    assert [p.url for p in pages] == ["https://voltech.com/", "https://voltech.com/about", "https://voltech.com/blog/1"]
    assert "var a" not in pages[0].text and "We make cables." in pages[0].text
    assert all("evil.com" not in c for c in calls)


def test_crawl_stops_at_max_pages(monkeypatch):
    def fake_open(url):
        links = "".join(f'<a href="/p{i}">p</a>' for i in range(50))
        return url, "text/html", "", f"<body>Page {url}{links}</body>".encode()

    monkeypatch.setattr(web_crawler, "_open", fake_open)
    assert len(crawl("https://shop.com/", max_pages=5)) == 5


def test_crawl_rejects_a_non_page(monkeypatch):
    monkeypatch.setattr(web_crawler, "_open", lambda url: (url, "application/pdf", "", b"%PDF"))
    with pytest.raises(CrawlError):
        crawl("https://shop.com/brochure")
