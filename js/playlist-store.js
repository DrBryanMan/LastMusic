import { key, readJSON, writeJSON, toast, isTrackLoved } from "./utils.js";
import {
  getSpotifyConfig,
  getSpotifyPlaylistTracks,
  createSpotifyPlaylist,
  updateSpotifyPlaylistDetails,
  addTracksToSpotifyPlaylist,
  removeTracksFromSpotifyPlaylist,
  removeTrackAtPositionFromSpotifyPlaylist,
  replaceSpotifyPlaylistTracks,
  searchSpotifyTrack,
} from "./spotify.js";
import { getLocalPlayHistory } from "./scrobble-queue.js";

export const LS_PLAYLISTS = "scrobble-deck:playlists";

// ── Ukrainian Declensions ────────────────────────────────────────────
export const formatTrackCount = (count) => {
  const n = Math.abs(count) % 100;
  const n1 = n % 10;
  if (n > 10 && n < 20) return "треків";
  if (n1 > 1 && n1 < 5) return "треки";
  if (n1 === 1) return "трек";
  return "треків";
};

export const formatPlaylistCount = (count) => {
  const n = Math.abs(count) % 100;
  const n1 = n % 10;
  if (n > 10 && n < 20) return "плейлистів";
  if (n1 > 1 && n1 < 5) return "плейлисти";
  if (n1 === 1) return "плейлист";
  return "плейлистів";
};

// ── Fast In-Memory Track Index ───────────────────────────────────────
const trackPlaylistIndex = new Map();
let indexInitialized = false;

export const getPlaylists = () => readJSON(LS_PLAYLISTS, []);

export const refreshTrackPlaylistIndex = () => {
  trackPlaylistIndex.clear();
  indexInitialized = true;
  for (const pl of getPlaylists()) {
    if (pl.origin === "smart") continue;
    for (const t of pl.tracks || []) {
      if (!t.artist || !t.title) continue;
      const k = key(t.artist, t.title);
      if (!trackPlaylistIndex.has(k)) trackPlaylistIndex.set(k, new Set());
      trackPlaylistIndex.get(k).add(pl.title);
    }
  }
};

const ensureTrackPlaylistIndex = () => {
  if (!indexInitialized) refreshTrackPlaylistIndex();
};

export const formatPlBtnTitle = (names) => (
  names.length > 0
    ? `Вже у плейлистах: ${names.join(", ")} (натисни для керування)`
    : "Додати в плейлист"
);

export const isTrackInAnyPlaylist = (artist, title) => {
  if (!artist || !title) return false;
  ensureTrackPlaylistIndex();
  const k = key(artist, title);
  return trackPlaylistIndex.has(k) && trackPlaylistIndex.get(k).size > 0;
};

export const getTrackPlaylistNames = (artist, title) => {
  if (!artist || !title) return [];
  ensureTrackPlaylistIndex();
  const k = key(artist, title);
  return Array.from(trackPlaylistIndex.get(k) || []);
};

export const updateTrackPlaylistButtons = () => {
  refreshTrackPlaylistIndex();
  if (typeof document === "undefined") return;
  document.querySelectorAll(".btn-add-pl, .now-playlist-btn").forEach((btn) => {
    const k = btn.dataset?.key || btn.closest("[data-key]")?.dataset?.key;
    if (!k) return;
    const names = Array.from(trackPlaylistIndex.get(k) || []);
    btn.classList.toggle("in-playlist", names.length > 0);
    btn.title = formatPlBtnTitle(names);
  });
};

// ── Smart Playlists Resolution ───────────────────────────────────────
export const SMART_RULES = {
  loved_recent: "Улюблені треки (з бібліотеки та історії)",
  top_local: "Топ за прослуховуваннями (локальна історія)",
  recent_added: "Щойно додані до плейлистів",
};

export const resolveSmartPlaylistTracks = (rule) => {
  const playlists = getPlaylists();
  const history = getLocalPlayHistory();

  if (rule === "top_local") {
    const counts = new Map();
    for (const hItem of history) {
      if (!hItem.artist || !hItem.title) continue;
      const k = key(hItem.artist, hItem.title);
      const prev = counts.get(k) || { ...hItem, plays: 0 };
      prev.plays++;
      if (!prev.img && hItem.img) prev.img = hItem.img;
      counts.set(k, prev);
    }
    return [...counts.values()].sort((a, b) => b.plays - a.plays).slice(0, 50);
  }

  if (rule === "loved_recent") {
    const seen = new Set();
    const result = [];
    const consider = (t) => {
      if (!t?.artist || !t?.title) return;
      if (!isTrackLoved(t.artist, t.title)) return;
      const k = key(t.artist, t.title);
      if (seen.has(k)) return;
      seen.add(k);
      result.push({ artist: t.artist, title: t.title, img: t.img || null, duration: t.duration || 0 });
    };
    for (const pl of playlists) {
      if (pl.origin === "smart") continue;
      for (const t of pl.tracks || []) consider(t);
    }
    for (const hItem of history) consider(hItem);
    return result;
  }

  if (rule === "recent_added") {
    const collected = [];
    const seen = new Set();
    for (const pl of playlists) {
      if (pl.origin === "smart") continue;
      for (const t of pl.tracks || []) {
        if (!t.artist || !t.title) continue;
        const k = key(t.artist, t.title);
        if (seen.has(k)) continue;
        seen.add(k);
        collected.push({ ...t });
      }
    }
    return collected
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
      .slice(0, 50);
  }

  return [];
};

// ── Playlists Storage & CRUD ─────────────────────────────────────────
export const savePlaylists = (playlists) => {
  writeJSON(LS_PLAYLISTS, playlists);
  updateTrackPlaylistButtons();
};

export const getPlaylist = (id) => {
  const pl = getPlaylists().find((p) => p.id === id) || null;
  if (pl && pl.origin === "smart" && pl.smartRule) {
    return { ...pl, tracks: resolveSmartPlaylistTracks(pl.smartRule) };
  }
  return pl;
};

export const createPlaylist = (title, description = "", origin = "local", extraData = {}) => {
  const playlists = getPlaylists();
  const newPl = {
    id: "pl_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
    title: (title || "").trim() || "Мій плейлист",
    description: (description || "").trim(),
    origin, // "local" | "spotify" | "smart"
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...extraData,
    tracks: extraData.tracks ? [...extraData.tracks] : [],
  };
  playlists.unshift(newPl);
  savePlaylists(playlists);
  return newPl;
};

export const updatePlaylist = (id, updates = {}) => {
  const playlists = getPlaylists();
  const idx = playlists.findIndex((p) => p.id === id);
  if (idx === -1) return null;
  playlists[idx] = {
    ...playlists[idx],
    ...updates,
    updatedAt: Date.now(),
  };
  savePlaylists(playlists);

  if (playlists[idx].origin === "spotify" && playlists[idx].spotifyId) {
    if (updates.title !== undefined || updates.description !== undefined) {
      updateSpotifyPlaylistDetails(playlists[idx].spotifyId, {
        name: playlists[idx].title,
        description: playlists[idx].description,
      }).catch((err) => console.warn("Spotify update details error:", err));
    }
  }

  return playlists[idx];
};

export const deletePlaylist = (id) => {
  const playlists = getPlaylists();
  const filtered = playlists.filter((p) => p.id !== id);
  if (filtered.length === playlists.length) return false;
  savePlaylists(filtered);
  return true;
};

// ── Spotify Background Sync Helpers (Persisted properly!) ────────────
const persistPlaylistMutation = (playlistId, mutator) => {
  const playlists = getPlaylists();
  const idx = playlists.findIndex((p) => p.id === playlistId);
  if (idx === -1) return null;
  mutator(playlists[idx]);
  savePlaylists(playlists);
  return playlists[idx];
};

const syncAddTrackToSpotify = async (playlistId, track) => {
  const pl = getPlaylist(playlistId);
  const spCfg = getSpotifyConfig();
  if (!spCfg.connected || !pl?.spotifyId) return;

  try {
    let uri = track.spotifyUri;
    let foundImg = null;
    if (!uri) {
      const match = await searchSpotifyTrack(track.artist, track.title);
      if (match?.spotifyUri) {
        uri = match.spotifyUri;
        foundImg = match.img || null;
        persistPlaylistMutation(playlistId, (stored) => {
          const target = stored.tracks.find((t) => key(t.artist, t.title) === key(track.artist, track.title));
          if (target) {
            target.spotifyUri = uri;
            if (!target.img && foundImg) target.img = foundImg;
          }
        });
      }
    }
    if (uri) {
      const res = await addTracksToSpotifyPlaylist(pl.spotifyId, [uri]);
      if (res?.snapshot_id) {
        persistPlaylistMutation(playlistId, (stored) => {
          stored.spotifySnapshotId = res.snapshot_id;
          stored.spotifySyncedAt = Date.now();
        });
      }
    }
  } catch (err) {
    console.warn("Spotify sync add error:", err);
  }
};

export const syncPlaylistFromSpotify = async (playlist) => {
  if (!playlist?.spotifyId) return null;
  toast(`Синхронізація «${playlist.title}» зі Spotify… ⏳`);
  try {
    const tracks = await getSpotifyPlaylistTracks(playlist.spotifyId);
    const updated = persistPlaylistMutation(playlist.id, (stored) => {
      stored.tracks = tracks;
      stored.spotifySyncedAt = Date.now();
      stored.updatedAt = Date.now();
    }) || { ...playlist, tracks, spotifySyncedAt: Date.now(), updatedAt: Date.now() };
    toast(`«${playlist.title}» синхронізовано! (${tracks.length} треків) 🟢`);
    return updated;
  } catch (err) {
    toast(`Помилка синхронізації: ${err.message}`);
    throw err;
  }
};

export const exportPlaylistToSpotify = async (playlist) => {
  const spCfg = getSpotifyConfig();
  if (!spCfg.connected) {
    toast("Спочатку підключіть Spotify у налаштуваннях");
    return null;
  }

  toast(`Створення плейлиста «${playlist.title}» у Spotify… ⏳`);
  try {
    const created = await createSpotifyPlaylist(
      playlist.title,
      playlist.description || "Створено у LastMusic",
      false,
    );

    toast("Пошук та зіставлення треків у Spotify… ⏳");
    const matched = [];
    const uris = [];
    for (const t of playlist.tracks || []) {
      let u = t.spotifyUri;
      let img = t.img;
      if (!u) {
        const match = await searchSpotifyTrack(t.artist, t.title);
        if (match?.spotifyUri) {
          u = match.spotifyUri;
          if (!img && match.img) img = match.img;
        }
      }
      matched.push({ uri: u || null, img: img || null });
      if (u) uris.push(u);
    }

    if (uris.length > 0) {
      await addTracksToSpotifyPlaylist(created.id, uris);
    }

    const saved = persistPlaylistMutation(playlist.id, (stored) => {
      stored.origin = "spotify";
      stored.spotifyId = created.id;
      stored.spotifyUri = created.uri;
      stored.spotifySnapshotId = created.snapshot_id;
      stored.spotifySyncedAt = Date.now();
      stored.updatedAt = Date.now();
      stored.tracks.forEach((t, i) => {
        if (matched[i]?.uri) t.spotifyUri = matched[i].uri;
        if (!t.img && matched[i]?.img) t.img = matched[i].img;
      });
    });

    toast(`«${playlist.title}» експортовано у Spotify! 🟢 (${uris.length}/${playlist.tracks.length} треків додано)`);
    return saved || playlist;
  } catch (err) {
    toast(`Помилка експорту у Spotify: ${err.message}`);
    throw err;
  }
};

export const addTrackToPlaylist = (playlistId, track, { allowDuplicate = false } = {}) => {
  const playlists = getPlaylists();
  const pl = playlists.find((p) => p.id === playlistId);
  if (!pl) return { success: false, error: "Плейлист не знайдено" };
  if (pl.origin === "smart") return { success: false, error: "У смарт-плейлист треки додаються автоматично" };

  const trackKey = key(track.artist, track.title);
  const alreadyExists = (pl.tracks || []).some((t) => key(t.artist, t.title) === trackKey);
  if (alreadyExists && !allowDuplicate) {
    return { success: false, duplicate: true, playlist: pl };
  }

  const newTrack = {
    artist: track.artist,
    title: track.title,
    img: track.img || null,
    duration: track.duration || null,
    spotifyUri: track.spotifyUri || null,
    addedAt: Date.now(),
  };

  pl.tracks.push(newTrack);
  pl.updatedAt = Date.now();
  savePlaylists(playlists);

  if (pl.origin === "spotify" && pl.spotifyId) {
    syncAddTrackToSpotify(pl.id, newTrack);
  }

  return { success: true, alreadyExists, playlist: pl };
};

export const removeTrackFromPlaylist = (playlistId, trackIndex) => {
  const playlists = getPlaylists();
  const pl = playlists.find((p) => p.id === playlistId);
  if (!pl || !pl.tracks[trackIndex]) return false;
  const hasDuplicates = pl.tracks.filter((t) => t.spotifyUri && t.spotifyUri === pl.tracks[trackIndex]?.spotifyUri).length > 1;
  const [removedTrack] = pl.tracks.splice(trackIndex, 1);
  pl.updatedAt = Date.now();
  savePlaylists(playlists);

  if (pl.origin === "spotify" && pl.spotifyId && removedTrack?.spotifyUri) {
    const syncPromise = hasDuplicates
      ? removeTrackAtPositionFromSpotifyPlaylist(pl.spotifyId, removedTrack.spotifyUri, trackIndex, pl.spotifySnapshotId)
      : removeTracksFromSpotifyPlaylist(pl.spotifyId, [removedTrack.spotifyUri]);
    syncPromise
      .then((res) => {
        if (res?.snapshot_id) {
          persistPlaylistMutation(pl.id, (stored) => { stored.spotifySnapshotId = res.snapshot_id; });
        }
      })
      .catch((err) => console.warn("Spotify sync remove error:", err));
  }

  return true;
};

export const moveTrackInPlaylist = (playlistId, fromIndex, toIndex) => {
  const playlists = getPlaylists();
  const pl = playlists.find((p) => p.id === playlistId);
  if (!pl || fromIndex < 0 || fromIndex >= pl.tracks.length || toIndex < 0 || toIndex >= pl.tracks.length) {
    return false;
  }
  const [item] = pl.tracks.splice(fromIndex, 1);
  pl.tracks.splice(toIndex, 0, item);
  pl.updatedAt = Date.now();
  savePlaylists(playlists);

  if (pl.origin === "spotify" && pl.spotifyId) {
    const uris = pl.tracks.map((t) => t.spotifyUri).filter(Boolean);
    if (uris.length > 0) {
      replaceSpotifyPlaylistTracks(pl.spotifyId, uris)
        .catch((err) => console.warn("Spotify sync reorder error:", err));
    }
  }

  return true;
};

// ── M3U8 & CSV Serialization / Parsing ───────────────────────────────
export const playlistToM3U = (playlist) => {
  const lines = ["#EXTM3U", `#PLAYLIST:${playlist.title || "LastMusic"}`];
  for (const t of playlist.tracks || []) {
    const dur = Number(t.duration) > 0 ? Math.round(t.duration) : -1;
    lines.push(`#EXTINF:${dur},${t.artist} - ${t.title}`);
    lines.push(t.spotifyUri || `https://music.youtube.com/search?q=${encodeURIComponent(`${t.artist} ${t.title}`)}`);
  }
  return lines.join("\n") + "\n";
};

export const parseM3U = (text, fallbackTitle = "Імпортований M3U") => {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let title = fallbackTitle;
  const tracks = [];
  let pendingInfo = null;

  for (const line of lines) {
    if (line.startsWith("#PLAYLIST:")) {
      const name = line.slice("#PLAYLIST:".length).trim();
      if (name) title = name;
    } else if (line.startsWith("#EXTINF:")) {
      const rest = line.slice("#EXTINF:".length);
      const commaIdx = rest.indexOf(",");
      const durNum = Number(commaIdx >= 0 ? rest.slice(0, commaIdx) : rest);
      const label = (commaIdx >= 0 ? rest.slice(commaIdx + 1) : "").trim();
      const dashParts = label.split(/\s+[-–—]\s+/);
      if (dashParts.length >= 2) {
        pendingInfo = {
          artist: dashParts[0].trim(),
          title: dashParts.slice(1).join(" - ").trim(),
          duration: Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : null,
        };
      } else if (label) {
        pendingInfo = {
          artist: "Невідомий",
          title: label,
          duration: Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : null,
        };
      }
    } else if (!line.startsWith("#")) {
      if (pendingInfo) {
        if (line.startsWith("spotify:track:")) pendingInfo.spotifyUri = line;
        tracks.push(pendingInfo);
        pendingInfo = null;
      }
    }
  }
  if (pendingInfo) tracks.push(pendingInfo);
  return { title, tracks };
};

const csvEscape = (val) => {
  const s = String(val ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const playlistToCSV = (playlist) => {
  const header = "Artist,Title,DurationSeconds,SpotifyURI";
  const rows = (playlist.tracks || []).map((t) =>
    [csvEscape(t.artist), csvEscape(t.title), csvEscape(t.duration || ""), csvEscape(t.spotifyUri || "")].join(",")
  );
  return [header, ...rows].join("\n") + "\n";
};

const parseCSVLine = (line) => {
  const cells = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
};

export const parseCSV = (text, fallbackTitle = "Імпортований CSV") => {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { title: fallbackTitle, tracks: [] };
  const firstCells = parseCSVLine(lines[0]).map((c) => c.trim().toLowerCase());
  const hasHeader = firstCells.includes("artist") || firstCells.includes("title") || firstCells.includes("track");
  const startIdx = hasHeader ? 1 : 0;
  const artistCol = hasHeader ? Math.max(0, firstCells.findIndex((c) => c === "artist")) : 0;
  const titleCol = hasHeader ? Math.max(1, firstCells.findIndex((c) => c === "title" || c === "track")) : 1;
  const durCol = hasHeader ? firstCells.findIndex((c) => c.includes("duration")) : 2;
  const uriCol = hasHeader ? firstCells.findIndex((c) => c.includes("spotify")) : 3;

  const tracks = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i]);
    const artist = (cols[artistCol] || "").trim();
    const title = (cols[titleCol] || "").trim();
    if (!artist && !title) continue;
    tracks.push({
      artist: artist || "Невідомий",
      title: title || artist,
      duration: durCol >= 0 && Number(cols[durCol]) > 0 ? Math.round(Number(cols[durCol])) : null,
      spotifyUri: uriCol >= 0 && cols[uriCol]?.trim() ? cols[uriCol].trim() : null,
    });
  }
  return { title: fallbackTitle, tracks };
};
