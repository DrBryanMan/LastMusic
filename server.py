#!/usr/bin/env python3
"""Локальний сервер LastMusic: роздає статику, підписує запити до Last.fm
та забезпечує пошук і стрімінг аудіо/відео з YouTube Music через ytmusicapi + yt-dlp.

Запуск: python server.py  (порт змінюється через PORT=9000)
"""
import hashlib
import json
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import yt_dlp
from ytmusicapi import YTMusic

ROOT = Path(__file__).parent
STATIC = ROOT
CONFIG_PATH = ROOT / "config.json"
LFM_URL = "https://ws.audioscrobbler.com/2.0/"
PUBLIC_FIELDS = ("user", "lfmKey")

STREAM_TTL_SEC = 3.5 * 3600  # URL потоку googlevideo живе ~6 годин; оновлюємо кожні 3.5 год
ID_CACHE_MAX = 1000
STREAM_CACHE_MAX = 300
INFLIGHT_LOCKS_MAX = 512
CHUNK_SIZE = 64 * 1024


class BoundedLRUCache:
    """Потокобезпечний LRU-кеш із обмеженням кількості записів та опційним TTL."""

    def __init__(self, maxsize: int = 500, ttl: float | None = None):
        self.maxsize = max(1, maxsize)
        self.ttl = ttl
        self._data: OrderedDict = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key, default=None):
        with self._lock:
            item = self._data.get(key)
            if item is None:
                return default
            value, ts = item
            if self.ttl is not None and (time.time() - ts) >= self.ttl:
                self._data.pop(key, None)
                return default
            self._data.move_to_end(key)
            return value

    def set(self, key, value) -> None:
        with self._lock:
            now = time.time()
            if key in self._data:
                self._data.move_to_end(key)
            self._data[key] = (value, now)
            while len(self._data) > self.maxsize:
                self._data.popitem(last=False)

    def delete(self, key) -> None:
        with self._lock:
            self._data.pop(key, None)

    def __len__(self) -> int:
        with self._lock:
            return len(self._data)


lock = threading.Lock()
cache_lock = threading.Lock()
ytm_client: YTMusic | None = None
ytm_init_lock = threading.Lock()

# Кеш ID треків: key(artist, track) -> {"songId": str|None, "videoId": str|None, "duration": int|None, "thumbnail": str|None}
YTM_ID_CACHE = BoundedLRUCache(maxsize=ID_CACHE_MAX)
# Кеш розшифрованих потоків: (yt_id, mode) -> {"url": str, "headers": dict, "content_type": str, "duration": int, "ts": float}
STREAM_CACHE = BoundedLRUCache(maxsize=STREAM_CACHE_MAX, ttl=STREAM_TTL_SEC)
# Блокування на рівні окремого ключа, щоб не дублювати паралельні запити yt-dlp для одного треку
INFLIGHT_LOCKS: OrderedDict[str, threading.Lock] = OrderedDict()


def get_key_lock(key_name: str) -> threading.Lock:
    with cache_lock:
        if key_name in INFLIGHT_LOCKS:
            INFLIGHT_LOCKS.move_to_end(key_name)
            return INFLIGHT_LOCKS[key_name]
        key_lock = threading.Lock()
        INFLIGHT_LOCKS[key_name] = key_lock
        if len(INFLIGHT_LOCKS) > INFLIGHT_LOCKS_MAX:
            for k in list(INFLIGHT_LOCKS.keys()):
                if len(INFLIGHT_LOCKS) <= INFLIGHT_LOCKS_MAX:
                    break
                if k != key_name and not INFLIGHT_LOCKS[k].locked():
                    INFLIGHT_LOCKS.pop(k, None)
        return key_lock


def get_ytm() -> YTMusic:
    global ytm_client
    if ytm_client is None:
        with ytm_init_lock:
            if ytm_client is None:
                ytm_client = YTMusic()
    return ytm_client


# ── Конфіг ──────────────────────────────────────────────────────────
def load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text("utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_config(cfg: dict) -> None:
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), "utf-8")
    try:
        CONFIG_PATH.chmod(0o600)
    except OSError:
        pass


def public_config() -> dict:
    cfg = load_config()
    return {
        **{name: cfg.get(name, "") for name in PUBLIC_FIELDS},
        "hasSecret": bool(cfg.get("lfmSecret")),
        "authorized": bool(cfg.get("sk")),
    }


# ── Last.fm ─────────────────────────────────────────────────────────
def lfm_call(cfg: dict, method: str, params: dict | None = None, *, post: bool = False) -> dict:
    data = {"method": method, "api_key": cfg["lfmKey"], **(params or {})}
    raw = "".join(f"{k}{v}" for k, v in sorted(data.items())) + cfg["lfmSecret"]
    data["api_sig"] = hashlib.md5(raw.encode("utf-8")).hexdigest()
    data["format"] = "json"  # не входить у підпис

    query = urllib.parse.urlencode(data)
    req = urllib.request.Request(LFM_URL, query.encode()) if post \
        else urllib.request.Request(f"{LFM_URL}?{query}")
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return json.load(res)
    except urllib.error.HTTPError as err:
        try:
            return json.load(err)
        except json.JSONDecodeError:
            return {"error": err.code, "message": str(err.reason)}
    except OSError as err:
        return {"error": 0, "message": str(err)}


def has_credentials(cfg: dict) -> bool:
    return bool(cfg.get("lfmKey") and cfg.get("lfmSecret"))


# ── YouTube Music + yt-dlp ──────────────────────────────────────────
def upgrade_thumb(thumbnails: list | None) -> str | None:
    if not thumbnails:
        return None
    url = thumbnails[-1].get("url")
    if not url:
        return None
    return re.sub(r"=w\d+-h\d+", "=w544-h544", url)


def search_ytm_items(query_str: str, search_filter: str = "songs", limit: int = 8) -> list[dict]:
    if not query_str.strip():
        return []
    safe_filter = search_filter if search_filter in ("songs", "videos", "albums", "artists") else "songs"
    safe_limit = max(1, min(int(limit or 8), 25))
    items_out: list[dict] = []
    try:
        results = get_ytm().search(query_str, filter=safe_filter, limit=safe_limit)
        for item in results or []:
            vid = item.get("videoId")
            browse_id = item.get("browseId")
            artists_list = [a.get("name") for a in (item.get("artists") or []) if isinstance(a, dict) and a.get("name")]
            artist_name = ", ".join(artists_list)
            title = item.get("title") or item.get("artist") or ""
            if safe_filter in ("songs", "videos"):
                if not vid:
                    continue
                items_out.append({
                    "id": vid,
                    "title": title,
                    "artist": artist_name,
                    "duration": item.get("duration_seconds") or 0,
                    "thumbnail": upgrade_thumb(item.get("thumbnails")),
                    "type": "video" if safe_filter == "videos" else "song",
                })
            elif safe_filter == "albums":
                items_out.append({
                    "id": browse_id or "",
                    "title": title,
                    "artist": artist_name,
                    "year": item.get("year") or "",
                    "thumbnail": upgrade_thumb(item.get("thumbnails")),
                    "type": "album",
                })
            elif safe_filter == "artists":
                items_out.append({
                    "id": browse_id or "",
                    "artist": item.get("artist") or title,
                    "title": "",
                    "thumbnail": upgrade_thumb(item.get("thumbnails")),
                    "type": "artist",
                })
    except Exception:
        pass
    return items_out


def search_ytm_item(query_str: str, search_filter: str) -> dict | None:
    items = search_ytm_items(query_str, search_filter, limit=3)
    if items:
        return items[0]
    return None


def resolve_ytm_ids(artist: str, track: str, mode: str) -> dict:
    norm_key = f"{artist.strip()}\0{track.strip()}".lower()
    query_str = f"{artist} {track}".strip()

    with get_key_lock(f"id:{norm_key}"):
        entry = dict(YTM_ID_CACHE.get(norm_key) or {})

        if mode == "song" and not entry.get("songId"):
            found = search_ytm_item(query_str, "songs") or search_ytm_item(query_str, "videos")
            if found:
                entry["songId"] = found["id"]
                entry.setdefault("duration", found["duration"])
                if found["thumbnail"]:
                    entry["thumbnail"] = found["thumbnail"]

        elif mode == "video" and not entry.get("videoId"):
            found = search_ytm_item(query_str, "videos") or search_ytm_item(query_str, "songs")
            if found:
                entry["videoId"] = found["id"]
                if not entry.get("duration") and found["duration"]:
                    entry["duration"] = found["duration"]
                if not entry.get("thumbnail") and found["thumbnail"]:
                    entry["thumbnail"] = found["thumbnail"]

        # Фолбек через ytsearch1 у yt-dlp, якщо ytmusicapi нічого не повернув
        target_field = "songId" if mode == "song" else "videoId"
        if not entry.get(target_field):
            try:
                opts = {"quiet": True, "no_warnings": True, "extract_flat": True, "noplaylist": True}
                with yt_dlp.YoutubeDL(opts) as ydl:
                    info = ydl.extract_info(f"ytsearch1:{query_str}", download=False)
                    first = (info.get("entries") or [None])[0]
                    if first and first.get("id"):
                        entry[target_field] = first["id"]
                        entry.setdefault("duration", int(first.get("duration") or 0))
            except Exception:
                pass

        if entry:
            YTM_ID_CACHE.set(norm_key, entry)
        return entry


def extract_stream_info(yt_id: str, mode: str = "song", *, force: bool = False) -> dict | None:
    with get_key_lock(f"stream:{yt_id}"):
        cached = None if force else STREAM_CACHE.get((yt_id, mode))
        if cached and (time.time() - cached["ts"] < STREAM_TTL_SEC):
            return cached

        url = f"https://www.youtube.com/watch?v={yt_id}"
        ydl_opts = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
        }

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=False)
        except Exception:
            return None

        fmts = [f for f in (info.get("formats") or []) if f.get("protocol") == "https" and f.get("url")]
        if not fmts:
            fmts = [f for f in (info.get("formats") or []) if f.get("url")]

        # Найкращий аудіопотік (перевага m4a для миттєвої перемотки в усіх браузерах)
        aud_fmts = [f for f in fmts if f.get("acodec") != "none" and f.get("vcodec") == "none"]
        if not aud_fmts:
            aud_fmts = [f for f in fmts if f.get("acodec") != "none"]
        aud_fmts.sort(key=lambda f: (f.get("ext") == "m4a", f.get("abr") or 0, f.get("tbr") or 0))

        # Найкращий відеопотік до 720p MP4
        vid_fmts = [
            f for f in fmts
            if f.get("vcodec") != "none" and f.get("ext") == "mp4" and (f.get("height") or 0) <= 720
        ]
        if not vid_fmts:
            vid_fmts = [f for f in fmts if f.get("vcodec") != "none"]
        vid_fmts.sort(key=lambda f: (f.get("height") or 0, f.get("tbr") or 0))

        now = time.time()
        duration = int(info.get("duration") or 0)
        base_headers = dict(info.get("http_headers") or {})

        if aud_fmts:
            best_a = aud_fmts[-1]
            a_ext = best_a.get("ext") or "m4a"
            STREAM_CACHE.set((yt_id, "song"), {
                "url": best_a["url"],
                "headers": dict(best_a.get("http_headers") or base_headers),
                "content_type": "audio/mp4" if a_ext in ("m4a", "mp4") else f"audio/{a_ext}",
                "duration": duration,
                "ts": now,
            })

        if vid_fmts:
            best_v = vid_fmts[-1]
            v_ext = best_v.get("ext") or "mp4"
            STREAM_CACHE.set((yt_id, "video"), {
                "url": best_v["url"],
                "headers": dict(best_v.get("http_headers") or base_headers),
                "content_type": "video/mp4" if v_ext == "mp4" else f"video/{v_ext}",
                "duration": duration,
                "ts": now,
            })

        return STREAM_CACHE.get((yt_id, mode)) or STREAM_CACHE.get((yt_id, "song"))


def handle_ytm_resolve(query_params: dict) -> dict:
    direct_id = (query_params.get("id") or [""])[0].strip()
    artist = (query_params.get("artist") or [""])[0].strip()
    track = (query_params.get("track") or [""])[0].strip()
    mode = (query_params.get("mode") or ["song"])[0].strip()
    if mode not in ("song", "video"):
        mode = "song"

    entry = {}
    if direct_id:
        yt_id = direct_id
        entry["songId"] = direct_id if mode == "song" else None
        entry["videoId"] = direct_id if mode == "video" else None
    else:
        if not artist and not track:
            return {"error": "Не вказано artist або track"}
        entry = resolve_ytm_ids(artist, track, mode)
        yt_id = entry.get("songId" if mode == "song" else "videoId") or entry.get("songId") or entry.get("videoId")

    if not yt_id:
        return {"error": "Трек не знайдено в YouTube Music"}

    stream_info = extract_stream_info(yt_id, mode)
    if not stream_info:
        return {"error": "Не вдалося отримати потік через yt-dlp"}

    duration = stream_info.get("duration") or entry.get("duration") or 0
    q_id = urllib.parse.quote(yt_id)
    return {
        "id": yt_id,
        "songId": entry.get("songId"),
        "videoId": entry.get("videoId"),
        "mode": mode,
        "duration": duration,
        "thumbnail": entry.get("thumbnail"),
        "streamUrl": f"/api/ytm/stream?id={q_id}&mode=song",
        "videoStreamUrl": f"/api/ytm/stream?id={q_id}&mode=video",
    }


def handle_ytm_search(query_params: dict) -> dict:
    q = (query_params.get("q") or [""])[0].strip()
    search_filter = (query_params.get("filter") or ["songs"])[0].strip()
    try:
        limit = int((query_params.get("limit") or ["10"])[0])
    except ValueError:
        limit = 10
    if not q:
        return {"items": []}
    return {"items": search_ytm_items(q, search_filter, limit)}


def prefetch_track(body: dict) -> dict:
    artist = str(body.get("artist") or "").strip()
    track = str(body.get("track") or "").strip()
    mode = str(body.get("mode") or "song").strip()
    if mode not in ("song", "video"):
        mode = "song"
    if not (artist or track):
        return {"error": "Потрібні artist або track"}

    def _bg():
        try:
            entry = resolve_ytm_ids(artist, track, mode)
            yt_id = entry.get("songId" if mode == "song" else "videoId")
            if yt_id:
                extract_stream_info(yt_id, mode)
        except Exception:
            pass

    threading.Thread(target=_bg, daemon=True).start()
    return {"ok": True}


def handle_lfm_station(query_params: dict) -> tuple[dict, int]:
    """Проксі для станцій Last.fm (recommended / mix / library), які не мають CORS-заголовків."""
    cfg = load_config()
    user = (query_params.get("user") or [cfg.get("user") or ""])[0].strip()
    station = (query_params.get("station") or ["recommended"])[0].strip().lower()
    if station not in ("recommended", "mix", "library"):
        return {"error": "Непідтримуваний тип станції"}, 400
    if not user:
        return {"error": "Не вказано користувача Last.fm"}, 400

    encoded_user = urllib.parse.quote(user, safe="")
    url = f"https://www.last.fm/player/station/user/{encoded_user}/{station}"
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LastMusic/1.0",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as res:
            data = json.load(res)
    except urllib.error.HTTPError as err:
        return {"error": f"Last.fm station HTTP {err.code}"}, 502
    except (OSError, ValueError, json.JSONDecodeError) as err:
        return {"error": str(err)}, 502

    tracks = []
    for item in data.get("playlist") or []:
        if not isinstance(item, dict):
            continue
        title = str(item.get("name") or item.get("_name") or "").strip()
        artists = item.get("artists") or []
        artist = ""
        if isinstance(artists, list) and artists and isinstance(artists[0], dict):
            artist = str(artists[0].get("name") or artists[0].get("_name") or "").strip()
        if not (artist and title):
            continue
        try:
            duration = int(float(item.get("duration") or 0))
        except (TypeError, ValueError):
            duration = 0
        tracks.append({"artist": artist, "title": title, "duration": duration})

    return {"tracks": tracks}, 200


# ── Маршрути (кожен повертає dict; поле "error" = помилка) ──────────
def save_settings(body: dict) -> dict:
    cfg = load_config()
    old_user = cfg.get("user")
    for name in PUBLIC_FIELDS:
        cfg[name] = str(body.get(name, "")).strip()
    cfg.pop("ytKey", None)
    if secret := str(body.get("lfmSecret", "")).strip():
        cfg["lfmSecret"] = secret
    if body.get("sk") is not None:
        sk_val = str(body.get("sk") or "").strip()
        if sk_val:
            cfg["sk"] = sk_val
        elif cfg["user"] != old_user:
            cfg.pop("sk", None)
    elif cfg["user"] != old_user:
        cfg.pop("sk", None)  # інший акаунт — потрібна нова авторизація
    save_config(cfg)
    return public_config()


def auth_start(_: dict) -> dict:
    cfg = load_config()
    if not has_credentials(cfg):
        return {"error": "Вкажи API key і Shared secret"}
    res = lfm_call(cfg, "auth.getToken")
    if "token" not in res:
        return {"error": res.get("message", "Last.fm не видав токен")}
    # Зберігаємо токен у config.json — виживає перезапуск сервера
    cfg["pendingToken"] = res["token"]
    save_config(cfg)
    return {"url": f"https://www.last.fm/api/auth/?api_key={cfg['lfmKey']}&token={cfg['pendingToken']}"}


def auth_finish(_: dict) -> dict:
    cfg = load_config()
    token = cfg.get("pendingToken")
    if not token:
        return {"error": "Спершу натисни «Авторизувати»"}
    res = lfm_call(cfg, "auth.getSession", {"token": token})
    if "session" not in res:
        return {"error": res.get("message", "Не вдалося отримати сесію")}
    cfg.pop("pendingToken", None)
    cfg["sk"] = res["session"]["key"]
    cfg["user"] = res["session"]["name"]
    save_config(cfg)
    return public_config()


def signed_write(method: str, fields: tuple[str, ...]):
    def route(body: dict) -> dict:
        cfg = load_config()
        if not (has_credentials(cfg) and cfg.get("sk")):
            return {"error": "Last.fm не авторизовано"}
        params = {name: body[name] for name in fields if body.get(name) not in (None, "")}
        if not {"artist", "track"} <= params.keys():
            return {"error": "Потрібні artist і track"}
        res = lfm_call(cfg, method, {**params, "sk": cfg["sk"]}, post=True)
        return {"error": res.get("message", "Помилка Last.fm")} if "error" in res else {"ok": True}
    return route


ROUTES = {
    "/api/config": save_settings,
    "/api/auth/start": auth_start,
    "/api/auth/finish": auth_finish,
    "/api/nowplaying": signed_write("track.updateNowPlaying", ("artist", "track", "duration")),
    "/api/scrobble": signed_write("track.scrobble", ("artist", "track", "timestamp", "duration")),
    "/api/love": signed_write("track.love", ("artist", "track")),
    "/api/unlove": signed_write("track.unlove", ("artist", "track")),
    "/api/ytm/prefetch": prefetch_track,
}


# ── HTTP ────────────────────────────────────────────────────────────
class Handler(SimpleHTTPRequestHandler):
    # На Windows реєстр інколи віддає .js як text/plain — ES-модулі тоді не вантажаться
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                      ".js": "text/javascript", ".css": "text/css", ".html": "text/html",
                      ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json"}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def end_headers(self):
        if not self.path.startswith("/api/ytm/stream"):
            self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        super().end_headers()

    def send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def serve_ytm_stream(self, query_params: dict) -> None:
        yt_id = (query_params.get("id") or [""])[0].strip()
        mode = (query_params.get("mode") or ["song"])[0].strip()
        if mode not in ("song", "video"):
            mode = "song"
        if not yt_id:
            return self.send_json({"error": "Відсутній id"}, 400)

        stream_info = extract_stream_info(yt_id, mode)
        if not stream_info:
            return self.send_json({"error": "Не вдалося отримати потік"}, 502)

        range_header = self.headers.get("Range")

        for attempt in range(2):
            req_headers = dict(stream_info.get("headers") or {})
            if range_header:
                req_headers["Range"] = range_header

            req = urllib.request.Request(stream_info["url"], headers=req_headers)
            try:
                with urllib.request.urlopen(req, timeout=15) as upstream:
                    status = upstream.status
                    self.send_response(status)
                    ct = upstream.headers.get("Content-Type") or stream_info["content_type"]
                    self.send_header("Content-Type", ct)
                    self.send_header("Accept-Ranges", "bytes")
                    if cl := upstream.headers.get("Content-Length"):
                        self.send_header("Content-Length", cl)
                    if cr := upstream.headers.get("Content-Range"):
                        self.send_header("Content-Range", cr)
                    self.end_headers()
                    shutil.copyfileobj(upstream, self.wfile, length=CHUNK_SIZE)
                    return
            except urllib.error.HTTPError as err:
                if err.code in (401, 403) and attempt == 0:
                    stream_info = extract_stream_info(yt_id, mode, force=True)
                    if stream_info:
                        continue
                return self.send_json({"error": f"Помилка потоку ({err.code})"}, err.code)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return
            except OSError as err:
                return self.send_json({"error": str(err)}, 502)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        clean = parsed.path
        if clean == "/api/health":
            return self.send_json({"ok": True, "ytm": True})
        if clean == "/api/config":
            return self.send_json(public_config())
        if clean == "/api/lfm/station":
            q = urllib.parse.parse_qs(parsed.query)
            res, status = handle_lfm_station(q)
            return self.send_json(res, status)
        if clean == "/api/ytm/search":
            q = urllib.parse.parse_qs(parsed.query)
            return self.send_json(handle_ytm_search(q))
        if clean == "/api/ytm/resolve":
            q = urllib.parse.parse_qs(parsed.query)
            res = handle_ytm_resolve(q)
            return self.send_json(res, 400 if "error" in res else 200)
        if clean == "/api/ytm/stream":
            q = urllib.parse.parse_qs(parsed.query)
            return self.serve_ytm_stream(q)

        # SPA fallback: якщо це не файл і не API, віддаємо index.html
        rel_path = clean.lstrip("/")
        if rel_path and not (STATIC / rel_path).exists() and not clean.startswith("/api/"):
            self.path = "/index.html"
        try:
            super().do_GET()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_POST(self):
        clean = self.path.split("?")[0]
        route = ROUTES.get(clean)
        if route is None:
            return self.send_json({"error": "Не знайдено"}, 404)
        # Захист від запитів з чужих сайтів до localhost
        origin = self.headers.get("Origin")
        if origin and urllib.parse.urlparse(origin).netloc != self.headers.get("Host"):
            return self.send_json({"error": "Заборонений origin"}, 403)
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return self.send_json({"error": "Некоректний JSON"}, 400)

        if clean == "/api/ytm/prefetch":
            return self.send_json(route(body))

        with lock:
            self.send_json(route(body))


def main() -> None:
    port = int(os.environ.get("PORT", 9000))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"LastMusic: http://127.0.0.1:{port}  (Ctrl+C — зупинити)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nЗупинено")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
