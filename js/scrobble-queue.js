import { readJSON, writeJSON } from "./utils.js";
import { scrobble } from "./lastfm.js";

export const LS_PENDING_SCROBBLES = "scrobble-deck:pending-scrobbles";
export const LS_PLAYER_SETTINGS = "scrobble-deck:player-settings";
export const LS_PLAY_HISTORY = "scrobble-deck:play-history";

const MAX_PENDING = 200;
const MAX_HISTORY = 500;
export const SCROBBLE_MIN_DURATION = 30;
export const SCROBBLE_MAX_THRESHOLD = 240;

export const getPlayerSettings = () => {
  const saved = readJSON(LS_PLAYER_SETTINGS, {});
  const pct = Number(saved.scrobblePercent);
  return {
    scrobblePercent: Number.isFinite(pct) ? Math.min(90, Math.max(25, pct)) : 50,
    customPipedUrl: typeof saved.customPipedUrl === "string" ? saved.customPipedUrl.trim().replace(/\/+$/, "") : "",
    theme: ["system", "light", "dark"].includes(saved.theme) ? saved.theme : "system",
  };
};

export const savePlayerSettings = (updates = {}) => {
  const next = { ...getPlayerSettings(), ...updates };
  if (typeof next.customPipedUrl === "string") {
    next.customPipedUrl = next.customPipedUrl.trim().replace(/\/+$/, "");
  }
  writeJSON(LS_PLAYER_SETTINGS, next);
  return next;
};

export const computeScrobbleThreshold = (durationSec, percent = getPlayerSettings().scrobblePercent) => {
  const dur = Number(durationSec) || 0;
  if (dur < SCROBBLE_MIN_DURATION) return Infinity;
  const clampedPct = Math.min(90, Math.max(25, Number(percent) || 50)) / 100;
  return Math.min(dur * clampedPct, SCROBBLE_MAX_THRESHOLD);
};

// ── Offline Scrobble Queue ──────────────────────────────────────────
export const getPendingScrobbles = () => readJSON(LS_PENDING_SCROBBLES, []);

export const enqueuePendingScrobble = (entry) => {
  if (!entry?.artist || !entry?.track) return getPendingScrobbles();
  const list = getPendingScrobbles();
  const duplicate = list.some(
    (x) => x.artist === entry.artist && x.track === entry.track && Math.abs((x.timestamp || 0) - (entry.timestamp || 0)) < 5
  );
  if (!duplicate) {
    list.push({
      artist: entry.artist,
      track: entry.track,
      timestamp: entry.timestamp || Math.floor(Date.now() / 1000),
      ...(entry.duration ? { duration: entry.duration } : {}),
    });
    if (list.length > MAX_PENDING) list.splice(0, list.length - MAX_PENDING);
    writeJSON(LS_PENDING_SCROBBLES, list);
  }
  return list;
};

let flushing = false;
export const flushPendingScrobbles = async (sendFn = scrobble) => {
  if (flushing || (typeof navigator !== "undefined" && navigator.onLine === false)) return 0;
  const list = getPendingScrobbles();
  if (!list.length) return 0;
  flushing = true;
  let sent = 0;
  const remaining = [];
  try {
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      try {
        await sendFn(item);
        sent++;
      } catch {
        remaining.push(...list.slice(i));
        break;
      }
    }
    writeJSON(LS_PENDING_SCROBBLES, remaining);
  } finally {
    flushing = false;
  }
  return sent;
};

// ── Локальний журнал прослуховувань (для офлайн-статистики) ─────────
export const recordLocalPlay = (track) => {
  if (!track?.artist || !track?.title) return;
  const list = readJSON(LS_PLAY_HISTORY, []);
  const now = Math.floor(Date.now() / 1000);
  const last = list[0];
  if (last && last.artist === track.artist && last.title === track.title && now - last.ts < 30) {
    return;
  }
  list.unshift({
    artist: track.artist,
    title: track.title,
    img: track.img || null,
    duration: Number(track.duration) || 0,
    ts: now,
  });
  if (list.length > MAX_HISTORY) list.length = MAX_HISTORY;
  writeJSON(LS_PLAY_HISTORY, list);
};

export const getLocalPlayHistory = () => readJSON(LS_PLAY_HISTORY, []);
