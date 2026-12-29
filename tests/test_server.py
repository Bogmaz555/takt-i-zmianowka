"""Testy serwera HTTP: biała lista plików, ochrona ścieżek i rzeczywiste żądania na porcie dynamicznym."""
from __future__ import annotations

import http.client
import ipaddress
import os
import socket
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402


def ip(*octets: int) -> str:
    """Składa adres z oktetów, aby nie zapisywać literalnych adresów w repozytorium."""
    return ".".join(str(o) for o in octets)


def fake_info(address: str):
    return (socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 0))


class SafeResolveTests(unittest.TestCase):
    def test_index_under_root(self):
        path = server.safe_resolve("/")
        self.assertIsNotNone(path)
        self.assertTrue(path.endswith(os.path.join("web", "index.html")))

    def test_whitelisted_files(self):
        for url in ("/web/app.js", "/web/styles.css", "/engine/calculator.js", "/config.json", "/LICENSE", "/README.md"):
            self.assertIsNotNone(server.safe_resolve(url), url)

    def test_query_and_fragment_ignored(self):
        self.assertIsNotNone(server.safe_resolve("/config.json?x=1#a"))

    def test_not_whitelisted_files_rejected(self):
        for url in ("/server.py", "/tests/test_server.py", "/tests/calculator.test.js", "/.gitignore", "/web/", "/web", "/engine/", "/docs/"):
            self.assertIsNone(server.safe_resolve(url), url)

    def test_traversal_rejected(self):
        for url in (
            "/../etc/passwd",
            "/web/../server.py",
            "/web/../../etc/passwd",
            "/%2e%2e/etc/passwd",
            "/web/%2e%2e/server.py",
            "/web/..%2fserver.py",
            "//etc/passwd",
            "/web//app.js",
            "/./web/app.js",
            "/web/./app.js",
            "/web\\app.js",
            "/web/app.js%00.png",
            "web/app.js",
            "",
        ):
            self.assertIsNone(server.safe_resolve(url), url)

    def test_hidden_files_rejected(self):
        for url in ("/.git/HEAD", "/.git/config", "/.env", "/web/.hidden", "/.gitignore"):
            self.assertIsNone(server.safe_resolve(url), url)

    def test_symlink_files_rejected(self):
        with tempfile.TemporaryDirectory() as outside, tempfile.TemporaryDirectory() as root:
            secret = os.path.join(outside, "secret.txt")
            with open(secret, "w", encoding="utf-8") as handle:
                handle.write("tajne")
            os.makedirs(os.path.join(root, "web"))
            link = os.path.join(root, "web", "app.js")
            try:
                os.symlink(secret, link)
            except (OSError, NotImplementedError):
                self.skipTest("system plików nie obsługuje dowiązań symbolicznych")
            self.assertIsNone(server.safe_resolve("/web/app.js", root))

    def test_symlinked_directory_rejected(self):
        with tempfile.TemporaryDirectory() as outside, tempfile.TemporaryDirectory() as root:
            with open(os.path.join(outside, "app.js"), "w", encoding="utf-8") as handle:
                handle.write("//")
            try:
                os.symlink(outside, os.path.join(root, "web"))
            except (OSError, NotImplementedError):
                self.skipTest("system plików nie obsługuje dowiązań symbolicznych")
            self.assertIsNone(server.safe_resolve("/web/app.js", root))

    def test_regular_file_in_custom_root_served(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "web"))
            target = os.path.join(root, "web", "app.js")
            with open(target, "w", encoding="utf-8") as handle:
                handle.write("//")
            self.assertEqual(server.safe_resolve("/web/app.js", root), target)

    def test_missing_whitelisted_file_is_none(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(server.safe_resolve("/config.json", root))


class LoopbackTests(unittest.TestCase):
    def test_default_port_and_host(self):
        self.assertEqual(server.DEFAULT_PORT, 8793)
        self.assertEqual(server.DEFAULT_HOST, "localhost")

    def test_localhost_resolves_to_loopback(self):
        address = server.resolve_loopback("localhost", 0)
        ip = ipaddress.ip_address(address)
        self.assertTrue(ip.is_loopback)
        self.assertFalse(ip.is_unspecified)

    def test_non_loopback_host_refused(self):
        # Kontrolowany wynik rozwiązywania nazwy: adres spoza pętli zwrotnej musi zostać odrzucony przez samą funkcję.
        fake = [fake_info(ip(192, 0, 2, 1))]
        with mock.patch.object(server.socket, "getaddrinfo", return_value=fake):
            with self.assertRaises(ValueError) as ctx:
                server.resolve_loopback("przyklad.test", 0)
        self.assertIn("pętli zwrotnej", str(ctx.exception))

    def test_unspecified_address_refused(self):
        fake = [fake_info(ip(0, 0, 0, 0))]
        with mock.patch.object(server.socket, "getaddrinfo", return_value=fake):
            with self.assertRaises(ValueError):
                server.resolve_loopback("przyklad.test", 0)

    def test_loopback_preferred_when_mixed_results(self):
        loop = ip(127, 0, 0, 1)
        fake = [fake_info(ip(192, 0, 2, 1)), fake_info(loop)]
        with mock.patch.object(server.socket, "getaddrinfo", return_value=fake):
            self.assertEqual(server.resolve_loopback("przyklad.test", 0), loop)

    def test_bound_address_is_loopback_only(self):
        httpd = server.create_server("localhost", 0)
        try:
            ip = ipaddress.ip_address(httpd.server_address[0])
            self.assertTrue(ip.is_loopback)
            self.assertFalse(ip.is_unspecified)
        finally:
            httpd.server_close()


class HttpServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.create_server("localhost", 0)
        cls.host, cls.port = cls.httpd.server_address[0], cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.thread.join(timeout=5)
        cls.httpd.server_close()

    def request(self, method: str, path: str):
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        try:
            conn.request(method, path)
            resp = conn.getresponse()
            body = resp.read()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, body
        finally:
            conn.close()

    def test_port_is_dynamic(self):
        self.assertNotEqual(self.port, 0)
        self.assertNotEqual(self.port, server.DEFAULT_PORT)

    def test_index_served(self):
        status, headers, body = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["content-type"])
        self.assertIn("charset=utf-8", headers["content-type"])
        self.assertIn("Kalkulator taktu", body.decode("utf-8"))
        self.assertEqual(int(headers["content-length"]), len(body))

    def test_assets_and_mime_types(self):
        expected = {
            "/web/styles.css": "text/css",
            "/web/app.js": "application/javascript",
            "/engine/calculator.js": "application/javascript",
            "/config.json": "application/json",
        }
        for path, mime in expected.items():
            status, headers, body = self.request("GET", path)
            self.assertEqual(status, 200, path)
            self.assertIn(mime, headers["content-type"], path)
            self.assertGreater(len(body), 10, path)

    def test_security_headers(self):
        _, headers, _ = self.request("GET", "/web/app.js")
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertIn("default-src 'self'", headers["content-security-policy"])
        self.assertEqual(headers["cache-control"], "no-cache")

    def test_head_has_no_body(self):
        status, headers, body = self.request("HEAD", "/config.json")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertGreater(int(headers["content-length"]), 0)

    def test_served_content_matches_file(self):
        _, _, body = self.request("GET", "/engine/calculator.js")
        with open(os.path.join(server.ROOT, "engine", "calculator.js"), "rb") as handle:
            self.assertEqual(body, handle.read())

    def test_forbidden_paths_return_404(self):
        for path in (
            "/.git/HEAD",
            "/server.py",
            "/tests/test_server.py",
            "/web/",
            "/engine/",
            "/docs/",
        ):
            status, _, body = self.request("GET", path)
            self.assertEqual(status, 404, path)
            self.assertNotIn(b"<html><head><title>Index of", body)

    def test_raw_traversal_requests_return_404(self):
        for path in (
            "/../server.py",
            "/web/../server.py",
            "/%2e%2e/%2e%2e/etc/passwd",
            "/web/..%2f..%2fserver.py",
            "/web/%2e%2e/%2e%2e/etc/passwd",
            "//etc/passwd",
            "/..%5cserver.py",
        ):
            status, _, body = self.request("GET", path)
            self.assertEqual(status, 404, path)
            self.assertNotIn(b"root:", body)

    def test_no_directory_listing(self):
        status, _, body = self.request("GET", "/web")
        self.assertEqual(status, 404)
        self.assertNotIn(b"app.js", body)

    def test_write_methods_not_allowed(self):
        for method in ("POST", "PUT", "DELETE", "PATCH"):
            status, headers, _ = self.request(method, "/config.json")
            self.assertEqual(status, 405, method)
            self.assertEqual(headers.get("allow"), "GET, HEAD")

    def test_missing_screenshot_is_404_not_error(self):
        status, _, _ = self.request("GET", "/docs/screenshot-demo.png")
        self.assertIn(status, (200, 404))

    def test_config_is_valid_json_with_defaults(self):
        import json

        _, _, body = self.request("GET", "/config.json")
        data = json.loads(body.decode("utf-8"))
        self.assertIn("defaults", data)
        self.assertEqual(data["defaults"]["shifts"], 1)


if __name__ == "__main__":
    unittest.main()
