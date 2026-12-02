import io
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server  # noqa: E402


class BoundedLRUCacheTests(unittest.TestCase):
    def test_lru_eviction_and_ttl(self):
        cache = server.BoundedLRUCache(maxsize=2, ttl=0.05)
        cache.set("a", 1)
        cache.set("b", 2)
        self.assertEqual(cache.get("a"), 1)  # освіжає "a"
        cache.set("c", 3)  # витісняє "b"
        self.assertIsNone(cache.get("b"))
        self.assertEqual(cache.get("c"), 3)
        time.sleep(0.06)
        self.assertIsNone(cache.get("a"))


class ConfigAndSecurityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_config_path = server.CONFIG_PATH
        server.CONFIG_PATH = Path(self.tmp.name) / "config.json"

    def tearDown(self):
        server.CONFIG_PATH = self.orig_config_path
        self.tmp.cleanup()

    def test_public_config_hides_secrets(self):
        out = server.save_settings({
            "user": "bryan",
            "lfmKey": "pub_key_1",
            "lfmSecret": "super_secret",
            "sk": "session_secret_key",
        })
        self.assertEqual(out["user"], "bryan")
        self.assertEqual(out["lfmKey"], "pub_key_1")
        self.assertTrue(out["hasSecret"])
        self.assertTrue(out["authorized"])
        self.assertNotIn("lfmSecret", out)
        self.assertNotIn("sk", out)

        saved = json.loads(server.CONFIG_PATH.read_text("utf-8"))
        self.assertEqual(saved["lfmSecret"], "super_secret")
        self.assertEqual(saved["sk"], "session_secret_key")


class RouteHandlersTests(unittest.TestCase):
    def test_station_validation_and_parsing(self):
        err, code = server.handle_lfm_station({"station": ["invalid"], "user": ["u"]})
        self.assertEqual(code, 400)
        self.assertIn("error", err)

        payload = json.dumps({
            "playlist": [
                {"name": "Song One", "duration": 212.4, "artists": [{"name": "Artist One"}]},
                {"name": "Missing Artist", "artists": []},
            ]
        }).encode("utf-8")

        fake_res = io.BytesIO(payload)
        fake_res.__enter__ = lambda s: s
        fake_res.__exit__ = lambda s, *a: None

        with mock.patch("urllib.request.urlopen", return_value=fake_res):
            data, status = server.handle_lfm_station({"station": ["mix"], "user": ["bryan"]})

        self.assertEqual(status, 200)
        self.assertEqual(data["tracks"], [{"artist": "Artist One", "title": "Song One", "duration": 212}])

    def test_ytm_search_and_resolve_with_direct_id(self):
        self.assertEqual(server.handle_ytm_search({"q": [""]}), {"items": []})

        with mock.patch("server.search_ytm_items", return_value=[{"id": "vid123", "title": "Track", "artist": "Art"}]):
            res = server.handle_ytm_search({"q": ["Art Track"], "filter": ["songs"], "limit": ["5"]})
            self.assertEqual(len(res["items"]), 1)
            self.assertEqual(res["items"][0]["id"], "vid123")

        with mock.patch("server.extract_stream_info", return_value={"duration": 185, "url": "https://cdn.example/s"}):
            resolved = server.handle_ytm_resolve({"id": ["vid123"], "mode": ["song"]})
            self.assertEqual(resolved["id"], "vid123")
            self.assertEqual(resolved["duration"], 185)
            self.assertEqual(resolved["streamUrl"], "/api/ytm/stream?id=vid123&mode=song")


class HttpServerSmokeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_config_path = server.CONFIG_PATH
        server.CONFIG_PATH = Path(self.tmp.name) / "config.json"
        self.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        server.CONFIG_PATH = self.orig_config_path
        self.tmp.cleanup()

    def test_health_config_and_static_manifest(self):
        base = f"http://127.0.0.1:{self.port}"
        with urllib.request.urlopen(f"{base}/api/health", timeout=5) as r:
            self.assertEqual(r.status, 200)
            health = json.load(r)
            self.assertTrue(health["ok"])
            self.assertTrue(health["ytm"])

        with urllib.request.urlopen(f"{base}/", timeout=5) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("text/html", r.headers.get("Content-Type", ""))

        with urllib.request.urlopen(f"{base}/api/config", timeout=5) as r:
            self.assertEqual(r.status, 200)
            cfg = json.load(r)
            self.assertNotIn("lfmSecret", cfg)
            self.assertNotIn("sk", cfg)

        with urllib.request.urlopen(f"{base}/manifest.webmanifest", timeout=5) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("application/manifest+json", r.headers.get("Content-Type", ""))
            manifest = json.load(r)
            self.assertEqual(manifest["name"], "LastMusic")


if __name__ == "__main__":
    unittest.main()
