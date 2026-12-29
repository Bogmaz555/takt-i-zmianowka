#!/usr/bin/env python3
"""Lokalny serwer plików statycznych dla kalkulatora taktu (tylko biblioteka standardowa).

Zasady bezpieczeństwa:
- tylko odczyt (GET/HEAD) plików z jawnej białej listy,
- brak listowania katalogów,
- ochrona przed wyjściem poza katalog projektu, dowiązaniami symbolicznymi i plikami ukrytymi,
- nasłuch wyłącznie na interfejsie pętli zwrotnej (nazwa „localhost” jest rozwiązywana w kodzie).
"""
from __future__ import annotations

import argparse
import ipaddress
import mimetypes
import os
import posixpath
import socket
import stat
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from urllib.parse import unquote

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_HOST = "localhost"
DEFAULT_PORT = 8793

# Jawna biała lista ścieżek względnych (bez prefiksów, żeby nic nie "wyciekło" przypadkiem).
ALLOWED_FILES = frozenset(
    {
        "web/index.html",
        "web/styles.css",
        "web/app.js",
        "engine/calculator.js",
        "config.json",
        "README.md",
        "LICENSE",
        "docs/screenshot-demo.png",
    }
)

MIME_OVERRIDES = {
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".png": "image/png",
}

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-cache",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": (
        "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
        "base-uri 'none'; object-src 'none'; frame-ancestors 'none'"
    ),
}


def safe_resolve(url_path: str, root: str = ROOT) -> str | None:
    """Mapuje ścieżkę z URL na bezwzględną ścieżkę pliku z białej listy albo zwraca None."""
    path = url_path.split("?", 1)[0].split("#", 1)[0]
    path = unquote(path)
    if "\x00" in path or "\\" in path:
        return None
    if not path.startswith("/"):
        return None
    if path == "/":
        path = "/web/index.html"
    rel = path[1:]
    # Dozwolona jest wyłącznie ścieżka już w postaci kanonicznej (bez ., .. i podwójnych ukośników).
    if posixpath.normpath(rel) != rel:
        return None
    if any(part.startswith(".") for part in rel.split("/")):
        return None
    if rel not in ALLOWED_FILES:
        return None

    root_abs = os.path.abspath(root)
    current = root_abs
    for part in rel.split("/"):
        current = os.path.join(current, part)
        if os.path.islink(current):
            return None
    if not os.path.isfile(current):
        return None
    if os.path.realpath(current) != os.path.join(os.path.realpath(root_abs), *rel.split("/")):
        return None
    return current


def read_file_nofollow(path: str) -> bytes:
    """Odczyt zwykłego pliku bez podążania za dowiązaniem w ostatnim elemencie ścieżki.

    Ogranicza wyścig między sprawdzeniem ścieżki a odczytem (podmiana pliku na dowiązanie).
    Model zaufania: katalog projektu nie jest równolegle modyfikowany przez niezaufane procesy.
    """
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags)
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise OSError("to nie jest zwykły plik")
        return handle.read()


def resolve_loopback(host: str, port: int) -> str:
    """Zwraca adres pętli zwrotnej dla nazwy hosta; odrzuca adresy inne niż loopback."""
    infos = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)
    for info in infos:
        address = info[4][0]
        ip = ipaddress.ip_address(address)
        if ip.is_loopback and not ip.is_unspecified:
            return address
    raise ValueError(f"Host „{host}” nie wskazuje na interfejs pętli zwrotnej — serwer działa wyłącznie lokalnie.")


class AppHandler(BaseHTTPRequestHandler):
    server_version = "TaktHttpServer/1.0"
    protocol_version = "HTTP/1.0"
    timeout = 10  # sekundy: niedokończone połączenie nie blokuje serwera w nieskończoność

    def _send_headers(self, status: int, ctype: str, length: int) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        for key, value in SECURITY_HEADERS.items():
            self.send_header(key, value)
        self.end_headers()

    def _serve(self, head_only: bool) -> None:
        full = safe_resolve(self.path, ROOT)
        if full is None:
            self.send_error(404, "Nie znaleziono")
            return
        ext = os.path.splitext(full)[1].lower()
        ctype = MIME_OVERRIDES.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        try:
            data = read_file_nofollow(full)
        except OSError:
            self.send_error(404, "Nie znaleziono")
            return
        self._send_headers(200, ctype, len(data))
        if not head_only:
            self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802 (nazwa wymagana przez http.server)
        self._serve(head_only=False)

    def do_HEAD(self) -> None:  # noqa: N802
        self._serve(head_only=True)

    def _method_not_allowed(self) -> None:
        self.send_response(405, "Metoda niedozwolona")
        self.send_header("Allow", "GET, HEAD")
        self.send_header("Content-Length", "0")
        self.end_headers()

    do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _method_not_allowed  # noqa: N815

    def log_message(self, fmt: str, *args) -> None:
        super().log_message(fmt, *args)


def create_server(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> ThreadingHTTPServer:
    """Tworzy serwer związany z adresem pętli zwrotnej; port 0 oznacza port dynamiczny."""
    address = resolve_loopback(host, port)
    httpd = ThreadingHTTPServer((address, port), AppHandler)
    httpd.daemon_threads = True
    return httpd


def main() -> int:
    parser = argparse.ArgumentParser(description="Lokalny serwer kalkulatora taktu i obłożenia zmianowego")
    parser.add_argument("--host", default=DEFAULT_HOST, help="nazwa hosta pętli zwrotnej (domyślnie localhost)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="port (domyślnie 8793)")
    args = parser.parse_args()
    try:
        httpd = create_server(args.host, args.port)
    except (ValueError, OSError) as exc:
        print(f"Nie można uruchomić serwera: {exc}", flush=True)
        return 2
    print(f"Serwer: http://{args.host}:{httpd.server_address[1]}/ (Ctrl+C kończy pracę)", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nZatrzymano.", flush=True)
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
