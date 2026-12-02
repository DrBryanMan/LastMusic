import test from "node:test";
import assert from "node:assert/strict";

// Мінімальні браузерні заглушки для завантаження ES-модулів без DOM
const makeStorage = () => {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
};

globalThis.localStorage = makeStorage();
globalThis.sessionStorage = makeStorage();
globalThis.location = {
  hostname: "127.0.0.1",
  protocol: "http:",
  origin: "http://127.0.0.1:9000",
  pathname: "/",
  search: "",
  hash: "",
};
globalThis.Audio = class AudioStub {
  addEventListener() {}
  removeAttribute() {}
  pause() {}
  load() {}
};

const utils = await import("../js/utils.js");
const lastfm = await import("../js/lastfm.js");
const spotify = await import("../js/spotify.js");
const scrobbleQ = await import("../js/scrobble-queue.js");
const plStore = await import("../js/playlist-store.js");
const lyrics = await import("../js/lyrics.js");

test("utils: key, cover, ago та pruneTimedStore працюють коректно", () => {
  assert.equal(utils.key("Океан Ельзи", "Обійми"), "океан ельзи\u0000обійми");
  assert.equal(utils.ago(0), "");
  assert.equal(utils.ago(null), "");
  assert.notEqual(utils.ago(Math.floor(Date.now() / 1000) - 120), "");

  const phCover = utils.cover([
    { size: "extralarge", "#text": "https://lastfm.freetls.fastly.net/i/u/300x300/2a96cbd8b46e442fc41c2b86b821562f.png" },
  ]);
  assert.equal(phCover, null);
  const okCover = utils.cover([{ size: "large", "#text": "https://img.example/a.jpg" }]);
  assert.equal(okCover, "https://img.example/a.jpg");

  const now = 1_000_000;
  const pruned = utils.pruneTimedStore(
    {
      expired: { url: "x", ts: now - 100 },
      older: { url: "y", ts: now - 20 },
      newer: { url: "z", ts: now - 5 },
    },
    50,
    1,
    now,
  );
  assert.deepEqual(Object.keys(pruned), ["newer"]);
});

test("utils: fetchJSON кидає помилку при !res.ok", async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    statusText: "Service Unavailable",
    json: async () => ({}),
  });
  try {
    await assert.rejects(() => utils.fetchJSON("https://example.test/api"), /HTTP 503/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("lastfm: startAuth формує HTTPS URL авторизації", async () => {
  const prevFetch = globalThis.fetch;
  lastfm.config.lfmKey = "test_api_key";
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ token: "tok123" }),
  });
  try {
    const res = await lastfm.startAuth();
    assert.equal(
      res.url,
      "https://www.last.fm/api/auth/?api_key=test_api_key&token=tok123",
    );
  } finally {
    globalThis.fetch = prevFetch;
    lastfm.config.lfmKey = "";
  }
});

test("spotify: extractSpotifyPlaylistId та перевірка PKCE state", async () => {
  assert.equal(
    spotify.extractSpotifyPlaylistId("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc"),
    "37i9dQZF1DXcBWIGoYBM5M",
  );
  assert.equal(
    spotify.extractSpotifyPlaylistId("spotify:playlist:1234567890123456789012"),
    "1234567890123456789012",
  );
  assert.equal(spotify.extractSpotifyPlaylistId("not-a-playlist"), null);

  sessionStorage.setItem("spotify:state", "expected_state");
  sessionStorage.setItem("spotify:verifier", "verif");
  await assert.rejects(
    () => spotify.handleSpotifyCallback("auth_code", "wrong_state"),
    /state не співпадає/,
  );
});

test("scrobble-queue: пороги, черга офлайн-скроблів і повторна відправка", async () => {
  localStorage.clear();
  assert.equal(scrobbleQ.computeScrobbleThreshold(20, 50), Infinity);
  assert.equal(scrobbleQ.computeScrobbleThreshold(200, 50), 100);
  assert.equal(scrobbleQ.computeScrobbleThreshold(600, 80), 240);

  scrobbleQ.enqueuePendingScrobble({ artist: "A", track: "T1", timestamp: 1000 });
  scrobbleQ.enqueuePendingScrobble({ artist: "A", track: "T1", timestamp: 1002 }); // дубль
  scrobbleQ.enqueuePendingScrobble({ artist: "B", track: "T2", timestamp: 2000 });
  assert.equal(scrobbleQ.getPendingScrobbles().length, 2);

  let calls = 0;
  const sent = await scrobbleQ.flushPendingScrobbles(async () => {
    calls++;
    if (calls === 2) throw new Error("network down");
  });
  assert.equal(sent, 1);
  assert.equal(scrobbleQ.getPendingScrobbles().length, 1);
  assert.equal(scrobbleQ.getPendingScrobbles()[0].track, "T2");
});

test("playlist-store: CRUD, захист від дублів, M3U8, CSV та smart-плейлист", () => {
  localStorage.clear();
  const pl = plStore.createPlaylist("Рок мікс", "Тест");
  const r1 = plStore.addTrackToPlaylist(pl.id, { artist: "ТНМК", title: "Гранули", duration: 215 });
  assert.equal(r1.success, true);

  const dup = plStore.addTrackToPlaylist(pl.id, { artist: "ТНМК", title: "Гранули", duration: 215 });
  assert.equal(dup.success, false);
  assert.equal(dup.duplicate, true);

  plStore.addTrackToPlaylist(pl.id, { artist: "Boombox", title: "Вахтерам", duration: 240 });
  assert.equal(plStore.moveTrackInPlaylist(pl.id, 1, 0), true);
  assert.equal(plStore.getPlaylist(pl.id).tracks[0].artist, "Boombox");

  const updatedPl = plStore.getPlaylist(pl.id);
  const m3u = plStore.playlistToM3U(updatedPl);
  const parsedM3U = plStore.parseM3U(m3u);
  assert.equal(parsedM3U.title, "Рок мікс");
  assert.equal(parsedM3U.tracks.length, 2);
  assert.equal(parsedM3U.tracks[0].artist, "Boombox");

  const csv = plStore.playlistToCSV(updatedPl);
  const parsedCSV = plStore.parseCSV(csv, "CSV Test");
  assert.equal(parsedCSV.tracks.length, 2);
  assert.equal(parsedCSV.tracks[1].title, "Гранули");

  scrobbleQ.recordLocalPlay({ artist: "ДахаБраха", title: "Шо з-під дуба", duration: 300 });
  const smart = plStore.createPlaylist("Топ", "", "smart", { smartRule: "top_local" });
  const resolved = plStore.getPlaylist(smart.id);
  assert.equal(resolved.tracks.length, 1);
  assert.equal(resolved.tracks[0].artist, "ДахаБраха");
});

test("lyrics: parseLrc розбирає мульти-мітки і сортує за часом", () => {
  const lines = lyrics.parseLrc("[01:02.50]Другий\n[00:10.00][01:30.25]Приспів\n[ar:Artist]\n");
  assert.equal(lines.length, 3);
  assert.deepEqual(
    lines.map((l) => [Math.round(l.time * 100), l.text]),
    [
      [1000, "Приспів"],
      [6250, "Другий"],
      [9025, "Приспів"],
    ],
  );
});
