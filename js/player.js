import { $, h, key, query, readJSON, writeJSON, shuffle, toast, getTrackImage, pruneTimedStore } from "./utils.js";
import { config, lfm, scrobble, updateNowPlaying } from "./lastfm.js";
import {
  getPlayerSettings,
  computeScrobbleThreshold,
  enqueuePendingScrobble,
  flushPendingScrobbles,
  getPendingScrobbles,
  recordLocalPlay,
} from "./scrobble-queue.js";

const LS_MODE = "scrobble-deck:player-mode";
const LS_VOL = "scrobble-deck:volume";
const LS_REPEAT = "scrobble-deck:repeat";
const LS_SHUFFLE = "scrobble-deck:shuffle";
const LS_YTM_CACHE = "scrobble-deck:ytm-cache-v2";
const YTM_CACHE_TTL = 30 * 24 * 3600 * 1000;
const YTM_CACHE_MAX = 400;
const SKIP_DELAY_MS = 900;
const QUEUE_LOW_THRESHOLD = 5;
const YT_API_TIMEOUT_MS = 12000;
const SKIPPABLE_YT_ERRORS = new Set([100, 101, 150]);

// Публічні інстанси Piped API з підтримкою CORS для безключового пошуку YTM на GitHub Pages
const PIPED_DEFAULTS = [
  "https://pipedapi.ducks.party",
  "https://api.piped.private.coffee",
  "https://pipedapi.kavin.rocks",
];

const getPipedHosts = () => {
  const { customPipedUrl } = getPlayerSettings();
  const hosts = customPipedUrl ? [customPipedUrl, ...PIPED_DEFAULTS] : PIPED_DEFAULTS;
  return [...new Set(hosts)];
};

const hooks = {
  onChange() {},
  onQueueChange() {},
  onScrobbled() {},
  onQueueLow() {},
  onQueueEnd() {},
};

let queue = [];
let unshuffledQueue = null;
let idx = -1;
let queueMeta = null;
let queueGen = 0;
let queueHadSuccess = false;
let queueRefreshPending = false;
let mode = localStorage.getItem(LS_MODE) === "video" ? "video" : "song";
let repeatMode = ["off", "all", "one"].includes(localStorage.getItem(LS_REPEAT))
  ? localStorage.getItem(LS_REPEAT)
  : "off";
let shuffleEnabled = localStorage.getItem(LS_SHUFFLE) === "1";

// session = { track, startedAt, accumulatedMs, lastResumedAt, announced, done, fallbackDuration, currentId, altIds }
let session = null;
let request = 0; // номер останнього запиту: відсікає застарілі відповіді й таймери
let queueLowFired = false;
let isSeeking = false;
let sleepEndsAt = 0;
let sleepTimerId = null;

// Автоматичне визначення середовища: локальний server.py чи онлайн GitHub Pages
let useCloudFallback = /\.github\.io$/i.test(location.hostname) || location.protocol === "file:";

// Подвійний аудіо-буфер для чистого Gapless-переходу між треками (локальний режим)
let activeAudio = new Audio();
let nextAudio = new Audio();
activeAudio.preload = "auto";
nextAudio.preload = "auto";

// YouTube IFrame Player для онлайн-режиму (GitHub Pages без server.py)
let ytPlayer = null;
let ytPlayerPromise = null;
let ytApiPromise = null;

// Кеш метаданих: у сесії та в localStorage для онлайн-режиму (з TTL та LRU)
const mediaCache = new Map();
let persistentIdCache = pruneTimedStore(readJSON(LS_YTM_CACHE, {}), YTM_CACHE_TTL, YTM_CACHE_MAX);
let prefetched = null; // { index, trackKey, mode, data }

const savePersistentIdCache = () => {
  persistentIdCache = pruneTimedStore(persistentIdCache, YTM_CACHE_TTL, YTM_CACHE_MAX);
  writeJSON(LS_YTM_CACHE, persistentIdCache);
};

const savedVol = readJSON(LS_VOL, { volume: 0.85, muted: false });
let volume = typeof savedVol.volume === "number" ? Math.min(1, Math.max(0, savedVol.volume)) : 0.85;
let muted = Boolean(savedVol.muted);

const getVideoEl = () => $("#video-el");
const getYtWrap = () => $("#yt-iframe-wrap");

const fmtTime = (sec) => {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};

// ── Публічні гетери черги та стану ──────────────────────────────────
export const activeKey = () => {
  const track = queue[idx];
  return track && key(track.artist, track.title);
};

export const currentTrack = () => queue[idx] || null;
export const getQueue = () => [...queue];
export const getQueueIndex = () => idx;
export const getQueueMeta = () => queueMeta;
export const getQueueGen = () => queueGen;
export const getCurrentMediaId = () => session?.currentId || "";
export const getPlayerMode = () => mode;
export const getUseCloudFallback = () => useCloudFallback;
export const getRepeat = () => repeatMode;
export const isShuffle = () => shuffleEnabled;
export const getPlaybackState = () => ({ ...getPlaybackMetrics(), playing: isPlaying() });

// ── Управління чергою, Shuffle і Repeat ─────────────────────────────
const syncQueueControlsUI = () => {
  const repBtn = $("#repeat-btn");
  if (repBtn) {
    repBtn.dataset.repeat = repeatMode;
    repBtn.classList.toggle("active", repeatMode !== "off");
    const labels = { off: "Повтор вимкнено", all: "Повторювати всю чергу", one: "Повторювати поточний трек" };
    repBtn.title = labels[repeatMode];
    repBtn.setAttribute("aria-label", labels[repeatMode]);
    repBtn.setAttribute("aria-pressed", repeatMode !== "off" ? "true" : "false");
  }
  const shufBtn = $("#shuffle-btn");
  if (shufBtn) {
    shufBtn.classList.toggle("active", shuffleEnabled);
    shufBtn.setAttribute("aria-pressed", shuffleEnabled ? "true" : "false");
  }
  const qBadge = $("#queue-count-badge");
  if (qBadge) {
    qBadge.textContent = queue.length > 0 ? String(queue.length) : "";
    qBadge.hidden = queue.length === 0;
  }
};

export const setRepeat = (val) => {
  if (!["off", "all", "one"].includes(val)) return;
  repeatMode = val;
  localStorage.setItem(LS_REPEAT, val);
  syncQueueControlsUI();
  hooks.onQueueChange();
};

export const cycleRepeat = () => {
  const order = ["off", "all", "one"];
  const next = order[(order.indexOf(repeatMode) + 1) % order.length];
  setRepeat(next);
  const names = { off: "Повтор вимкнено", all: "Повтор черги", one: "Повтор одного треку" };
  toast(names[next]);
  return next;
};

export const toggleShuffle = () => {
  shuffleEnabled = !shuffleEnabled;
  localStorage.setItem(LS_SHUFFLE, shuffleEnabled ? "1" : "0");

  if (queue.length > 1) {
    const cur = queue[idx];
    if (shuffleEnabled) {
      unshuffledQueue = [...queue];
      const before = idx >= 0 ? [cur] : [];
      const others = queue.filter((_, i) => i !== idx);
      queue = [...before, ...shuffle(others)];
      idx = idx >= 0 ? 0 : -1;
    } else if (unshuffledQueue?.length) {
      queue = [...unshuffledQueue];
      unshuffledQueue = null;
      if (cur) {
        const curK = key(cur.artist, cur.title);
        const found = queue.findIndex((t) => key(t.artist, t.title) === curK);
        if (found >= 0) idx = found;
      }
    }
    prefetched = null;
    if (idx >= 0) prepareNextTrack(idx + 1);
  }

  syncQueueControlsUI();
  hooks.onQueueChange();
  toast(shuffleEnabled ? "Перемішування увімкнено" : "Звичайний порядок черги");
  return shuffleEnabled;
};

export const appendToQueue = (tracks) => {
  if (!tracks?.length) return;
  const toAdd = shuffleEnabled ? shuffle(tracks) : tracks;
  if (unshuffledQueue) unshuffledQueue.push(...tracks);
  if (!queue.length) {
    playList(tracks, 0);
    return;
  }
  queue.push(...toAdd);
  queueLowFired = false;
  if (idx >= 0 && (!prefetched || prefetched.index !== idx + 1)) {
    prepareNextTrack(idx + 1);
  }
  syncQueueControlsUI();
  hooks.onQueueChange();
};

export const addNextInQueue = (track) => {
  if (!track) return;
  if (!queue.length || idx < 0) {
    playList([track], 0);
    return;
  }
  const insertAt = idx + 1;
  queue.splice(insertAt, 0, track);
  if (unshuffledQueue) unshuffledQueue.push(track);
  prefetched = null;
  prepareNextTrack(insertAt);
  syncQueueControlsUI();
  hooks.onQueueChange();
  toast(`Далі у черзі: ${track.title}`);
};

export const removeFromQueue = (targetIdx) => {
  if (targetIdx < 0 || targetIdx >= queue.length) return;
  const [removed] = queue.splice(targetIdx, 1);
  if (unshuffledQueue && removed) {
    const rk = key(removed.artist, removed.title);
    const ui = unshuffledQueue.findIndex((t) => key(t.artist, t.title) === rk);
    if (ui >= 0) unshuffledQueue.splice(ui, 1);
  }
  prefetched = null;
  if (targetIdx < idx) {
    idx--;
  } else if (targetIdx === idx) {
    if (!queue.length) {
      idx = -1;
      handleQueueEnded("ended");
    } else {
      playIndex(Math.min(idx, queue.length - 1), "manual");
    }
  } else if (targetIdx === idx + 1) {
    prepareNextTrack(idx + 1);
  }
  syncQueueControlsUI();
  hooks.onQueueChange();
};

export const moveInQueue = (fromIdx, toIdx) => {
  if (
    fromIdx === toIdx ||
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= queue.length ||
    toIdx >= queue.length
  ) {
    return;
  }
  const cur = queue[idx];
  const [item] = queue.splice(fromIdx, 1);
  queue.splice(toIdx, 0, item);
  if (cur) idx = queue.indexOf(cur);
  prefetched = null;
  if (idx >= 0) prepareNextTrack(idx + 1);
  syncQueueControlsUI();
  hooks.onQueueChange();
};

export const clearQueue = (keepCurrent = true) => {
  if (!queue.length) return;
  if (keepCurrent && idx >= 0 && queue[idx]) {
    queue = [queue[idx]];
    unshuffledQueue = unshuffledQueue ? [queue[idx]] : null;
    idx = 0;
  } else {
    queue = [];
    unshuffledQueue = null;
    idx = -1;
    activeAudio.pause();
    getVideoEl()?.pause();
    if (ytPlayer?.pauseVideo) {
      try { ytPlayer.pauseVideo(); } catch {}
    }
    updateStageMeta(null);
    updatePlayIcons(false);
    setStatus("Чергу очищено");
  }
  prefetched = null;
  nextAudio.removeAttribute("src");
  syncQueueControlsUI();
  hooks.onChange();
  hooks.onQueueChange();
};

// ── Sleep Timer ─────────────────────────────────────────────────────
export const getSleepTimerRemaining = () => {
  if (!sleepEndsAt) return 0;
  return Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 1000));
};

export const setSleepTimer = (minutes) => {
  if (sleepTimerId) {
    clearTimeout(sleepTimerId);
    sleepTimerId = null;
  }
  const mins = Number(minutes) || 0;
  if (mins <= 0) {
    sleepEndsAt = 0;
    hooks.onQueueChange();
    return 0;
  }
  sleepEndsAt = Date.now() + mins * 60 * 1000;
  sleepTimerId = setTimeout(() => {
    sleepEndsAt = 0;
    sleepTimerId = null;
    if (isPlaying()) togglePlay();
    toast("Таймер сну: відтворення зупинено 🌙");
    hooks.onQueueChange();
  }, mins * 60 * 1000);
  toast(`Таймер сну: ${mins} хв 🌙`);
  hooks.onQueueChange();
  return getSleepTimerRemaining();
};

// ── Відтворення, пауза, перемотування ───────────────────────────────
export const isPlaying = () => {
  if (useCloudFallback) {
    return Boolean(ytPlayer && globalThis.YT?.PlayerState && ytPlayer.getPlayerState?.() === YT.PlayerState.PLAYING);
  }
  return Boolean(activeAudio && !activeAudio.paused && !activeAudio.ended && activeAudio.readyState > 0);
};

export const togglePlay = () => {
  if (useCloudFallback) {
    if (!ytPlayer || !ytPlayer.getPlayerState) return;
    ytPlayer.getPlayerState() === YT.PlayerState.PLAYING ? ytPlayer.pauseVideo() : ytPlayer.playVideo();
    return;
  }
  if (!activeAudio || !activeAudio.getAttribute("src")) return;
  if (activeAudio.paused) {
    activeAudio.play().catch((err) => toast(`Відтворення: ${err.message}`));
    if (mode === "video") getVideoEl()?.play().catch(() => {});
  } else {
    activeAudio.pause();
    getVideoEl()?.pause();
  }
};

export const playPrev = () => {
  const { cur } = getPlaybackMetrics();
  if (cur > 4 && currentTrack()) {
    seekToSec(0);
    return;
  }
  if (idx > 0) {
    playIndex(idx - 1, "manual");
  } else if (repeatMode === "all" && queue.length > 0) {
    playIndex(queue.length - 1, "manual");
  } else {
    playIndex(0, "manual");
  }
};

export const playNext = () => {
  if (!queue.length) return;
  if (idx + 1 < queue.length) {
    playIndex(idx + 1, "manual");
  } else if (repeatMode === "all") {
    playIndex(0, "manual");
  } else {
    playIndex(idx + 1, "manual");
  }
};

export const seekToSec = (targetSec) => {
  const { dur } = getPlaybackMetrics();
  const clamped = dur > 0 ? Math.min(dur, Math.max(0, targetSec)) : Math.max(0, targetSec);
  if (useCloudFallback && ytPlayer?.seekTo) {
    try { ytPlayer.seekTo(clamped, true); } catch {}
  } else if (activeAudio && activeAudio.getAttribute("src")) {
    try {
      activeAudio.currentTime = clamped;
      syncVideoToAudio(true);
    } catch {}
  }
  updateProgressUI();
  updateMediaPositionState();
};

export const seekBy = (deltaSec) => {
  const { cur } = getPlaybackMetrics();
  seekToSec(cur + deltaSec);
};

export const setVolume = (v) => {
  volume = Math.min(1, Math.max(0, Number(v)));
  if (volume > 0 && muted) muted = false;
  writeJSON(LS_VOL, { volume, muted });
  applyVolume();
};

// ── Статус, іконки та візуал сцени ──────────────────────────────────
const setStatus = (text) => {
  const s = $("#status");
  if (s) s.textContent = text;
};

const setLoading = (loading) => {
  $(".player-card")?.classList.toggle("is-loading", Boolean(loading));
};

const setLink = (href) => {
  const link = $("#ytm-link");
  if (link) { link.hidden = !href; if (href) link.href = href; }
  const mLink = $("#mini-ytm-link");
  if (mLink) { mLink.hidden = !href; if (href) mLink.href = href; }
};

const pauseSessionClock = () => {
  if (session?.lastResumedAt) {
    session.accumulatedMs += Math.max(0, Date.now() - session.lastResumedAt);
    session.lastResumedAt = null;
  }
};

const resumeSessionClock = () => {
  if (session && !session.lastResumedAt) {
    session.lastResumedAt = Date.now();
  }
};

const getSessionPlayedSeconds = () => {
  if (!session) return 0;
  const activeMs = session.lastResumedAt ? Math.max(0, Date.now() - session.lastResumedAt) : 0;
  return (session.accumulatedMs + activeMs) / 1000;
};

const updateMediaPlaybackState = (playing) => {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.playbackState = playing ? "playing" : (currentTrack() ? "paused" : "none");
  } catch {}
};

const updateMediaPositionState = () => {
  if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
  const { cur, dur } = getPlaybackMetrics();
  if (dur > 0 && Number.isFinite(dur) && Number.isFinite(cur) && cur <= dur) {
    try {
      navigator.mediaSession.setPositionState({ duration: dur, playbackRate: 1, position: Math.max(0, cur) });
    } catch {}
  }
};

export const syncMediaSession = (track) => {
  if (!("mediaSession" in navigator) || !track || typeof MediaMetadata === "undefined") return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || track.artist || "LastMusic",
      artist: track.artist || "LastMusic",
      album: track.album || "",
      artwork: track.img ? [
        { src: track.img, sizes: "300x300", type: "image/jpeg" },
        { src: track.img, sizes: "512x512", type: "image/jpeg" },
      ] : [],
    });
  } catch {}
};

const bindMediaSessionHandlers = () => {
  if (!("mediaSession" in navigator)) return;
  const handlers = {
    play: () => { if (!isPlaying()) togglePlay(); },
    pause: () => { if (isPlaying()) togglePlay(); },
    previoustrack: playPrev,
    nexttrack: playNext,
    seekto: (details) => { if (typeof details?.seekTime === "number") seekToSec(details.seekTime); },
    seekbackward: (details) => seekBy(-(details?.seekOffset || 10)),
    seekforward: (details) => seekBy(details?.seekOffset || 10),
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch {}
  }
};

const updatePlayIcons = (playing) => {
  const icon = playing ? "#i-pause" : "#i-play";
  $("#toggle-icon")?.setAttribute("href", icon);
  $("#mini-toggle-icon")?.setAttribute("href", icon);
  $("#now-cover-play-icon")?.setAttribute("href", icon);
  $(".player-card")?.classList.toggle("is-playing", Boolean(playing));
  if (playing) resumeSessionClock();
  else pauseSessionClock();
  updateMediaPlaybackState(playing);
};

const applyVolume = () => {
  for (const el of [activeAudio, nextAudio]) {
    if (!el) continue;
    el.volume = volume;
    el.muted = muted;
  }
  const v = getVideoEl();
  if (v) v.muted = true;

  if (ytPlayer && ytPlayer.setVolume) {
    try {
      ytPlayer.setVolume(Math.round(volume * 100));
      if (muted || volume === 0) ytPlayer.mute();
      else ytPlayer.unMute();
    } catch {}
  }

  const volBar = $("#vol-bar");
  if (volBar) volBar.value = String(muted ? 0 : volume);
  const volIcon = $("#vol-icon");
  if (volIcon) {
    volIcon.setAttribute("href", muted || volume === 0 ? "#i-mute" : "#i-volume");
  }
};

const updateStageCover = (url) => {
  const coverImg = $("#player-cover");
  const coverPh = $("#player-cover-ph");
  const bg = $("#player-bg");

  if (url) {
    if (coverImg) {
      coverImg.src = url;
      coverImg.hidden = false;
    }
    if (coverPh) coverPh.hidden = true;
    if (bg) bg.style.backgroundImage = `url("${url}")`;
  } else {
    if (coverImg) {
      coverImg.removeAttribute("src");
      coverImg.hidden = true;
    }
    if (coverPh) coverPh.hidden = false;
    if (bg) bg.style.backgroundImage = "none";
  }
};

const updateStageMeta = (track, mediaData = null) => {
  const titleEl = $("#player-title");
  const artistEl = $("#player-artist");
  if (!track) {
    if (titleEl) titleEl.textContent = "Обери трек зі списку";
    if (artistEl) artistEl.textContent = "YouTube Music · Без лімітів";
    updateStageCover(null);
    return;
  }
  if (titleEl) titleEl.textContent = track.title || track.artist || "Без назви";
  if (artistEl) artistEl.textContent = track.artist || "";

  const immediateCover = track.img || mediaData?.thumbnail || null;
  updateStageCover(immediateCover);

  if (!track.img && mediaData?.thumbnail) {
    track.img = mediaData.thumbnail;
    hooks.onChange();
  }
  syncMediaSession(track);

  if (!immediateCover && track.artist && track.title) {
    const k = key(track.artist, track.title);
    getTrackImage(track.artist, track.title, lfm).then((url) => {
      if (!url) return;
      track.img = url;
      if (activeKey() === k) {
        updateStageCover(url);
        syncMediaSession(track);
        hooks.onChange();
      }
    }).catch(() => {});
  }
};

const syncVideoToAudio = (force = false) => {
  if (useCloudFallback || mode !== "video") return;
  const v = getVideoEl();
  if (!v || !v.getAttribute("src") || v.readyState < 1) return;
  const diff = Math.abs((v.currentTime || 0) - (activeAudio.currentTime || 0));
  if (force || diff > 0.35) {
    try { v.currentTime = activeAudio.currentTime || 0; } catch {}
  }
  if (!activeAudio.paused && v.paused) {
    v.play().catch(() => {});
  } else if (activeAudio.paused && !v.paused) {
    v.pause();
  }
};

const getPlaybackMetrics = () => {
  if (useCloudFallback && ytPlayer && ytPlayer.getCurrentTime) {
    const cur = Number(ytPlayer.getCurrentTime()) || 0;
    const rawDur = Number(ytPlayer.getDuration()) || 0;
    const dur = rawDur > 0 ? rawDur : (session?.fallbackDuration || 0);
    return { cur, dur };
  }
  const cur = activeAudio?.currentTime || 0;
  const rawDur = activeAudio?.duration;
  const dur = Number.isFinite(rawDur) && rawDur > 0
    ? rawDur
    : (session?.fallbackDuration || 0);
  return { cur, dur };
};

const updateProgressUI = () => {
  const { cur, dur } = getPlaybackMetrics();
  const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;

  if (!isSeeking) {
    const seekBar = $("#seek-bar");
    if (seekBar) seekBar.value = String(pct);
    const curEl = $("#time-cur");
    if (curEl) curEl.textContent = fmtTime(cur);
  }
  const durEl = $("#time-dur");
  if (durEl) durEl.textContent = fmtTime(dur);

  const miniFill = $("#mini-progress-fill");
  if (miniFill) miniFill.style.width = `${pct.toFixed(1)}%`;
  const miniTime = $("#mini-time");
  if (miniTime) miniTime.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
};

const ytmSearchUrl = (t) => `https://music.youtube.com/search?q=${encodeURIComponent(query(t))}`;
const ytmWatchUrl = (id) => `https://music.youtube.com/watch?v=${id}`;

const skipAfter = (index, ms = SKIP_DELAY_MS) => {
  const id = request;
  setTimeout(() => id === request && playIndex(index + 1, "error"), ms);
};

// ── Онлайн-пошук через Piped API та YT.Player (для GitHub Pages) ─────
const extractVideoIdFromUrl = (urlStr = "") => {
  const m = String(urlStr).match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
};

const searchPiped = async (qStr, filter) => {
  for (const host of getPipedHosts()) {
    try {
      const res = await fetch(`${host}/search?q=${encodeURIComponent(qStr)}&filter=${filter}`);
      if (!res.ok) continue;
      const data = await res.json();
      const items = (data?.items || [])
        .map((item) => ({
          id: extractVideoIdFromUrl(item.url),
          title: item.title || "",
          artist: item.uploaderName || "",
          duration: Number(item.duration) || 0,
          thumbnail: item.thumbnail ? item.thumbnail.replace("=w120-h120", "=w544-h544") : null,
          type: filter === "music_videos" ? "video" : "song",
        }))
        .filter((x) => x.id);
      if (items.length) return items;
    } catch {
      // Наступний інстанс
    }
  }
  return [];
};

const resolveCloudMedia = async (track, targetMode = mode, forcedId = "") => {
  const trkK = key(track.artist, track.title);
  if (forcedId) {
    const field = targetMode === "video" ? "videoItems" : "songItems";
    const prev = persistentIdCache[trkK] || {};
    const existing = prev[field] || [];
    const chosen = existing.find((x) => x.id === forcedId) || { id: forcedId, duration: track.duration || 0, thumbnail: track.img || null };
    prev[field] = [chosen, ...existing.filter((x) => x.id !== forcedId)].slice(0, 5);
    prev.ts = Date.now();
    persistentIdCache[trkK] = prev;
    savePersistentIdCache();
    const res = {
      id: chosen.id,
      altIds: prev[field].slice(1).map((x) => x.id),
      mode: targetMode,
      duration: chosen.duration || 0,
      thumbnail: chosen.thumbnail || null,
      isCloud: true,
    };
    mediaCache.set(`${trkK}|${targetMode}|cloud`, res);
    return res;
  }

  const cacheK = `${trkK}|${targetMode}|cloud`;
  if (mediaCache.has(cacheK)) return mediaCache.get(cacheK);

  const cachedEntry = persistentIdCache[trkK] || {};
  const field = targetMode === "video" ? "videoItems" : "songItems";

  if (!cachedEntry[field]?.length) {
    const qStr = query(track);
    const primaryFilter = targetMode === "video" ? "music_videos" : "music_songs";
    const fallbackFilter = targetMode === "video" ? "music_songs" : "music_videos";

    let items = await searchPiped(qStr, primaryFilter);
    if (!items.length) items = await searchPiped(qStr, fallbackFilter);
    if (!items.length) throw new Error("Не знайдено трек у YouTube Music");

    cachedEntry[field] = items.slice(0, 5);
    cachedEntry.ts = Date.now();
    persistentIdCache[trkK] = cachedEntry;
    savePersistentIdCache();
  }

  const list = cachedEntry[field];
  const first = list[0];
  const result = {
    id: first.id,
    altIds: list.slice(1).map((x) => x.id),
    mode: targetMode,
    duration: first.duration || 0,
    thumbnail: first.thumbnail || null,
    isCloud: true,
  };
  mediaCache.set(cacheK, result);
  return result;
};

const loadYtApi = () => {
  if (globalThis.YT?.Player) return Promise.resolve();
  if (!ytApiPromise) {
    ytApiPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ytApiPromise = null;
        reject(new Error("Таймаут завантаження YouTube Player API"));
      }, YT_API_TIMEOUT_MS);

      globalThis.onYouTubeIframeAPIReady = () => {
        clearTimeout(timer);
        resolve();
      };

      const script = h("script", {
        src: "https://www.youtube.com/iframe_api",
        onerror: () => {
          clearTimeout(timer);
          ytApiPromise = null;
          reject(new Error("Не вдалося завантажити YouTube Player API"));
        },
      });
      document.head.append(script);
    });
  }
  return ytApiPromise;
};

const ensureYtPlayer = async () => {
  if (ytPlayer) return ytPlayer;
  if (!ytPlayerPromise) {
    ytPlayerPromise = (async () => {
      try {
        await loadYtApi();
        return await new Promise((resolve) => {
          const instance = new YT.Player("yt", {
            width: "100%",
            height: "100%",
            playerVars: {
              playsinline: 1,
              autoplay: 1,
              rel: 0,
              ...(location.protocol.startsWith("http") && { origin: location.origin }),
            },
            events: {
              onReady: () => {
                ytPlayer = instance;
                applyVolume();
                resolve(instance);
              },
              onStateChange: ({ data }) => {
                if (!useCloudFallback) return;
                const { PLAYING, ENDED } = YT.PlayerState;
                if (data === PLAYING) queueHadSuccess = true;
                updatePlayIcons(data === PLAYING);
                updateProgressUI();
                updateMediaPositionState();
                hooks.onChange();
                if (data === ENDED) handleTrackEnded();
              },
              onError: ({ data }) => {
                if (!useCloudFallback) return;
                if (SKIPPABLE_YT_ERRORS.has(data) && session?.altIds?.length) {
                  const nextAltId = session.altIds.shift();
                  session.currentId = nextAltId;
                  setLink(ytmWatchUrl(nextAltId));
                  ytPlayer?.loadVideoById(nextAltId);
                  return;
                }
                setStatus("Відео недоступне — перехід до наступного…");
                skipAfter(idx);
              },
            },
          });
        });
      } catch (err) {
        ytPlayerPromise = null;
        throw err;
      }
    })();
  }
  return ytPlayerPromise;
};

// ── Запити до локального YTM + yt-dlp сервера (з фолбеком на Cloud) ──
const resolveMedia = async (track, targetMode = mode, forcedId = "") => {
  if (useCloudFallback) {
    return resolveCloudMedia(track, targetMode, forcedId);
  }

  const cacheK = `${key(track.artist, track.title)}|${targetMode}`;
  if (!forcedId && mediaCache.has(cacheK)) return mediaCache.get(cacheK);

  const url = new URL("/api/ytm/resolve", location.origin);
  url.search = new URLSearchParams({
    ...(forcedId ? { id: forcedId } : {}),
    artist: track.artist || "",
    track: track.title || "",
    mode: targetMode,
  });

  try {
    const res = await fetch(url);
    const contentType = res.headers.get("content-type") || "";
    if (res.status === 404 || !contentType.includes("application/json")) {
      useCloudFallback = true;
      syncModeUI();
      return resolveCloudMedia(track, targetMode, forcedId);
    }
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    mediaCache.set(cacheK, data);
    return data;
  } catch (err) {
    if (useCloudFallback) throw err;
    try {
      const cloudData = await resolveCloudMedia(track, targetMode, forcedId);
      useCloudFallback = true;
      syncModeUI();
      return cloudData;
    } catch {
      throw err;
    }
  }
};

// ── Пошук альтернативних версій треку ("Інша версія") ────────────────
export const searchTrackVersions = async (track, targetMode = mode) => {
  const qStr = query(track);
  if (!qStr) return [];
  if (!useCloudFallback) {
    try {
      const filter = targetMode === "video" ? "videos" : "songs";
      const res = await fetch(`/api/ytm/search?q=${encodeURIComponent(qStr)}&filter=${filter}&limit=10`);
      if (res.ok) {
        const data = await res.json();
        if (data?.items?.length) return data.items;
      }
    } catch {}
  }
  return searchPiped(qStr, targetMode === "video" ? "music_videos" : "music_songs");
};

export const switchTrackVersion = async (ytId) => {
  const track = currentTrack();
  if (!track || !ytId) return;
  const current = ++request;
  const { cur: savedTime } = getPlaybackMetrics();
  const wasPlaying = isPlaying();
  setLoading(true);
  setStatus("Завантаження обраної версії…");

  try {
    const mediaData = await resolveMedia(track, mode, ytId);
    if (current !== request) return;
    if (useCloudFallback) {
      const p = await ensureYtPlayer();
      if (current !== request) return;
      p.loadVideoById({ videoId: mediaData.id, startSeconds: Math.floor(savedTime) });
      if (!wasPlaying) p.pauseVideo();
    } else {
      activeAudio.pause();
      activeAudio.src = mediaData.streamUrl;
      activeAudio.load();
      if (mode === "video") {
        const v = getVideoEl();
        if (v) {
          v.muted = true;
          v.src = mediaData.videoStreamUrl;
          v.load();
          v.play().catch(() => {});
        }
      }
      if (wasPlaying) await activeAudio.play().catch(() => {});
    }
    if (session) {
      session.currentId = mediaData.id;
      if (mediaData.duration) session.fallbackDuration = mediaData.duration;
    }
    updateStageMeta(track, mediaData);
    setStatus(`${track.artist} — ${track.title || "…"}`);
    setLink(ytmWatchUrl(mediaData.id));
    setLoading(false);
    hooks.onChange();
    toast("Версію треку змінено");
  } catch (err) {
    if (current !== request) return;
    setLoading(false);
    toast(err.message);
  }
};

// Фонове передзавантаження наступного треку з черги
const prepareNextTrack = async (nextIndex) => {
  const nextTrack = queue[nextIndex];
  if (!nextTrack) {
    prefetched = null;
    nextAudio.removeAttribute("src");
    return;
  }

  const nextK = key(nextTrack.artist, nextTrack.title);
  if (prefetched && prefetched.index === nextIndex && prefetched.trackKey === nextK && prefetched.mode === mode) {
    return;
  }

  try {
    const data = await resolveMedia(nextTrack, mode);
    if (idx + 1 !== nextIndex) return;
    if (!useCloudFallback && data.streamUrl) {
      nextAudio.src = data.streamUrl;
      nextAudio.load();
    }
    prefetched = { index: nextIndex, trackKey: nextK, mode, data };
  } catch {
    // Ігноруємо помилки фонового префетчу
  }
};

// ── Події аудіо-елементів (локальний режим) ─────────────────────────
const bindAudioEvents = (audioEl) => {
  audioEl.addEventListener("play", () => {
    if (useCloudFallback || audioEl !== activeAudio) return;
    queueHadSuccess = true;
    updatePlayIcons(true);
    if (mode === "video") getVideoEl()?.play().catch(() => {});
    hooks.onChange();
  });

  audioEl.addEventListener("pause", () => {
    if (useCloudFallback || audioEl !== activeAudio) return;
    updatePlayIcons(false);
    if (mode === "video") getVideoEl()?.pause();
    hooks.onChange();
  });

  audioEl.addEventListener("timeupdate", () => {
    if (useCloudFallback || audioEl !== activeAudio) return;
    updateProgressUI();
    syncVideoToAudio(false);
  });

  audioEl.addEventListener("loadedmetadata", () => {
    if (useCloudFallback || audioEl !== activeAudio) return;
    updateProgressUI();
    updateMediaPositionState();
  });

  audioEl.addEventListener("ended", () => {
    if (useCloudFallback || audioEl !== activeAudio) return;
    handleTrackEnded();
  });

  audioEl.addEventListener("error", () => {
    if (useCloudFallback || audioEl !== activeAudio || !audioEl.getAttribute("src")) return;
    setStatus("Помилка потоку — перехід до наступного…");
    skipAfter(idx);
  });
};

bindAudioEvents(activeAudio);
bindAudioEvents(nextAudio);

const maybeTriggerQueueLow = (currentIndex) => {
  const remaining = queue.length - currentIndex;
  if (remaining <= QUEUE_LOW_THRESHOLD && !queueLowFired && queueMeta) {
    queueLowFired = true;
    const gen = queueGen;
    hooks.onQueueLow(queueMeta, { isCurrent: () => gen === queueGen });
  }
};

const handleQueueEnded = (reason) => {
  if (queueRefreshPending) return;
  request++;
  updatePlayIcons(false);
  getVideoEl()?.pause();
  activeAudio.pause();
  if (ytPlayer?.pauseVideo) {
    try { ytPlayer.pauseVideo(); } catch {}
  }

  const meta = queueMeta;
  const hadPlayback = queueHadSuccess;
  const gen = ++queueGen;
  const isCurrent = () => gen === queueGen;

  if (queue.length > 0 && meta && hooks.onQueueEnd && !(reason === "error" && !hadPlayback)) {
    const handled = hooks.onQueueEnd(meta, { reason, hadPlayback, isCurrent });
    if (handled) {
      if (typeof handled?.then === "function") {
        queueRefreshPending = true;
        setStatus("Оновлення списку…");
        setLoading(true);
        handled.then((started) => {
          if (!isCurrent()) return;
          queueRefreshPending = false;
          setLoading(false);
          if (!started) setStatus("Черга закінчилась");
        }).catch(() => {
          if (!isCurrent()) return;
          queueRefreshPending = false;
          setLoading(false);
          setStatus("Черга закінчилась");
        });
      }
      hooks.onChange();
      return;
    }
  }

  setStatus("Черга закінчилась");
  hooks.onChange();
};

const handleTrackEnded = () => {
  if (repeatMode === "one" && queue[idx]) {
    playIndex(idx, "repeat");
    return;
  }

  let nextIdx = idx + 1;
  if (!queue[nextIdx]) {
    if (repeatMode === "all" && queue.length > 0) {
      nextIdx = 0;
    } else {
      handleQueueEnded("ended");
      return;
    }
  }
  const nextTrack = queue[nextIdx];

  // Gapless (локальний режим): якщо наступний потік вже збуферизований у nextAudio — стартуємо миттєво!
  if (
    !useCloudFallback &&
    prefetched &&
    prefetched.index === nextIdx &&
    prefetched.trackKey === key(nextTrack.artist, nextTrack.title) &&
    prefetched.mode === mode &&
    prefetched.data?.streamUrl &&
    nextAudio.getAttribute("src")
  ) {
    request++;
    idx = nextIdx;
    maybeTriggerQueueLow(idx);

    const oldAudio = activeAudio;
    activeAudio = nextAudio;
    nextAudio = oldAudio;
    oldAudio.pause();
    oldAudio.removeAttribute("src");

    const mediaData = prefetched.data;
    prefetched = null;

    applyVolume();
    beginSession(nextTrack, mediaData.duration, mediaData.id);
    updateStageMeta(nextTrack, mediaData);
    setStatus(`${nextTrack.artist} — ${nextTrack.title || "…"}`);
    setLink(ytmWatchUrl(mediaData.id));
    hooks.onChange();
    hooks.onQueueChange();

    if (mode === "video") {
      const v = getVideoEl();
      if (v) {
        v.muted = true;
        v.src = mediaData.videoStreamUrl;
        const onVidLoaded = () => {
          v.removeEventListener("loadedmetadata", onVidLoaded);
          try { v.currentTime = activeAudio.currentTime || 0; } catch {}
          v.play().catch(() => {});
        };
        v.addEventListener("loadedmetadata", onVidLoaded);
        v.load();
      }
    }

    activeAudio.play().catch(() => {});
    updateProgressUI();
    updateMediaPositionState();
    prepareNextTrack(idx + 1);
    return;
  }

  playIndex(nextIdx, "ended");
};

// ── Скроблінг Last.fm (wall-clock таймінг + офлайн черга) ───────────
const beginSession = (track, fallbackDuration = 0, currentId = "", altIds = []) => {
  session = {
    track,
    startedAt: Math.floor(Date.now() / 1000),
    accumulatedMs: 0,
    lastResumedAt: isPlaying() ? Date.now() : null,
    announced: false,
    done: false,
    recordedLocal: false,
    fallbackDuration: Number(fallbackDuration) || 0,
    currentId,
    altIds: [...(altIds || [])],
  };
};

export const flushOfflineScrobbles = async () => {
  if (!config.authorized) return 0;
  const sent = await flushPendingScrobbles(scrobble);
  if (sent > 0) {
    toast(`Відправлено ${sent} скроблів з офлайн-черги`);
    setTimeout(hooks.onScrobbled, 1000);
  }
  return sent;
};

const tick = async () => {
  if (useCloudFallback && isPlaying()) {
    updateProgressUI();
    updateMediaPositionState();
  }
  if (!session || session.done || !isPlaying()) return;
  if (!session.lastResumedAt) resumeSessionClock();

  const { track, startedAt } = session;
  const playedSec = getSessionPlayedSeconds();
  const { dur } = getPlaybackMetrics();
  const duration = Math.round(dur);

  // Локальний журнал прослуховування після 15 сек (працює навіть без Last.fm)
  if (!session.recordedLocal && playedSec >= 15) {
    session.recordedLocal = true;
    recordLocalPlay({ ...track, duration });
  }

  if (!config.authorized || !track.title) return;

  const payload = { artist: track.artist, track: track.title, ...(duration > 0 && { duration }) };

  if (!session.announced) {
    session.announced = true;
    updateNowPlaying(payload).catch(() => {});
  }

  const threshold = computeScrobbleThreshold(duration);
  if (playedSec >= threshold) {
    session.done = true;
    try {
      await scrobble({ ...payload, timestamp: startedAt });
      setTimeout(hooks.onScrobbled, 2000);
    } catch {
      enqueuePendingScrobble({ ...payload, timestamp: startedAt });
      const n = getPendingScrobbles().length;
      toast(`Немає зв'язку — додано в чергу скроблінгу (${n})`);
    }
  }
};

// ── Перемикання режиму «Пісня | Відео» зі збереженням секунди ───────
const syncModeUI = () => {
  $("#mode-song")?.classList.toggle("active", mode === "song");
  $("#mode-video")?.classList.toggle("active", mode === "video");

  const audioStage = $("#audio-stage");
  const videoEl = getVideoEl();
  const ytWrap = getYtWrap();

  if (audioStage) audioStage.hidden = mode === "video";

  if (useCloudFallback) {
    if (videoEl) videoEl.hidden = true;
    if (ytWrap) {
      ytWrap.hidden = false;
      ytWrap.classList.toggle("audio-only-bg", mode === "song");
    }
  } else {
    if (ytWrap) ytWrap.hidden = true;
    if (videoEl) videoEl.hidden = mode !== "video";
  }
};

export const setMode = async (newMode) => {
  if (newMode !== "song" && newMode !== "video") return;
  if (newMode === mode) return;

  const { cur: savedTime } = getPlaybackMetrics();
  const wasPlaying = isPlaying();
  const prevId = session?.currentId || "";

  mode = newMode;
  localStorage.setItem(LS_MODE, mode);
  syncModeUI();

  const videoEl = getVideoEl();
  if (mode === "song" && videoEl) {
    videoEl.pause();
    videoEl.removeAttribute("src");
  }

  const track = currentTrack();
  if (!track) return;

  const current = ++request;
  setLoading(true);
  setStatus(`Перемикання на ${mode === "video" ? "відео" : "пісню"}…`);

  try {
    const mediaData = await resolveMedia(track, mode);
    if (current !== request) return;

    const sameMediaId = prevId && prevId === mediaData.id;

    if (useCloudFallback) {
      const playerInstance = await ensureYtPlayer();
      if (current !== request) return;
      if (!sameMediaId) {
        playerInstance.loadVideoById({ videoId: mediaData.id, startSeconds: Math.floor(savedTime) });
        if (!wasPlaying) playerInstance.pauseVideo();
      }
    } else {
      if (!sameMediaId) {
        activeAudio.pause();
        applyVolume();
        activeAudio.src = mediaData.streamUrl;

        const restorePos = () => {
          activeAudio.removeEventListener("loadedmetadata", restorePos);
          if (savedTime > 0 && (!activeAudio.duration || savedTime < activeAudio.duration - 1)) {
            try { activeAudio.currentTime = savedTime; } catch {}
          }
          updateProgressUI();
        };
        activeAudio.addEventListener("loadedmetadata", restorePos);
        activeAudio.load();
      }

      if (mode === "video" && videoEl) {
        videoEl.muted = true;
        videoEl.src = mediaData.videoStreamUrl;
        const onVidLoaded = () => {
          videoEl.removeEventListener("loadedmetadata", onVidLoaded);
          try { videoEl.currentTime = activeAudio.currentTime || savedTime; } catch {}
          if (wasPlaying || isPlaying()) videoEl.play().catch(() => {});
        };
        videoEl.addEventListener("loadedmetadata", onVidLoaded);
        videoEl.load();
      }

      if (!sameMediaId && wasPlaying) {
        await activeAudio.play().catch(() => {});
      }
    }

    if (session) {
      session.currentId = mediaData.id;
      session.altIds = [...(mediaData.altIds || [])];
      if (mediaData.duration && !session.fallbackDuration) {
        session.fallbackDuration = mediaData.duration;
      }
    }

    updateStageMeta(track, mediaData);
    setStatus(`${track.artist} — ${track.title || "…"}`);
    setLink(ytmWatchUrl(mediaData.id));
    setLoading(false);
    prepareNextTrack(idx + 1);
  } catch (err) {
    if (current !== request) return;
    setLoading(false);
    setStatus(err.message);
    toast(err.message);
  }
};

// ── Відтворення треку за індексом у черзі ───────────────────────────
export const playIndex = async (index, reason = "manual") => {
  const track = queue[index];
  if (!track) {
    handleQueueEnded(reason);
    return;
  }

  maybeTriggerQueueLow(index);

  const current = ++request;
  idx = index;

  activeAudio.pause();
  const videoEl = getVideoEl();
  if (videoEl) {
    videoEl.pause();
    videoEl.removeAttribute("src");
  }
  if (ytPlayer?.pauseVideo) {
    try { ytPlayer.pauseVideo(); } catch {}
  }

  updateStageMeta(track);
  hooks.onChange();
  hooks.onQueueChange();
  setLoading(true);
  setStatus(`Пошук у YTM: ${query(track)}…`);
  setLink(ytmSearchUrl(track));

  try {
    const mediaData = await resolveMedia(track, mode);
    if (current !== request) return;

    syncModeUI();
    applyVolume();
    beginSession(track, mediaData.duration, mediaData.id, mediaData.altIds);
    updateStageMeta(track, mediaData);

    setStatus(`${track.artist} — ${track.title || "…"}`);
    setLink(ytmWatchUrl(mediaData.id));

    if (useCloudFallback) {
      const playerInstance = await ensureYtPlayer();
      if (current !== request) return;
      setLoading(false);
      playerInstance.loadVideoById(mediaData.id);
    } else {
      activeAudio.src = mediaData.streamUrl;
      activeAudio.load();

      if (mode === "video" && videoEl) {
        videoEl.muted = true;
        videoEl.src = mediaData.videoStreamUrl;
        videoEl.load();
        videoEl.play().catch(() => {});
      }

      setLoading(false);
      await activeAudio.play();
    }

    updateProgressUI();
    updateMediaPositionState();
    prepareNextTrack(index + 1);
  } catch (err) {
    if (current !== request) return;
    setLoading(false);
    setStatus(`${err.message} — наступний…`);
    toast(err.message);
    skipAfter(index);
  }
};

export const playList = (list, index = 0, meta = null) => {
  const safeList = [...(list || [])];
  if (shuffleEnabled && safeList.length > 1) {
    unshuffledQueue = safeList;
    const chosen = safeList[index] || safeList[0];
    const rest = safeList.filter((_, i) => i !== index);
    queue = [chosen, ...shuffle(rest)];
    index = 0;
  } else {
    unshuffledQueue = null;
    queue = safeList;
  }
  queueMeta = meta;
  queueGen++;
  queueLowFired = false;
  queueHadSuccess = false;
  queueRefreshPending = false;
  prefetched = null;
  syncQueueControlsUI();
  hooks.onQueueChange();
  return playIndex(index);
};

// ── Ініціалізація плеєра та елементів керування ─────────────────────
export const initPlayer = (options) => {
  Object.assign(hooks, options);

  syncModeUI();
  syncQueueControlsUI();
  applyVolume();
  bindMediaSessionHandlers();

  const videoEl = getVideoEl();
  if (videoEl) {
    videoEl.muted = true;
    videoEl.addEventListener("click", togglePlay);
  }

  $("#prev")?.addEventListener("click", playPrev);
  $("#next")?.addEventListener("click", playNext);
  $("#toggle")?.addEventListener("click", togglePlay);

  $("#mini-prev")?.addEventListener("click", playPrev);
  $("#mini-next")?.addEventListener("click", playNext);
  $("#mini-toggle")?.addEventListener("click", togglePlay);

  $("#repeat-btn")?.addEventListener("click", cycleRepeat);
  $("#shuffle-btn")?.addEventListener("click", toggleShuffle);

  // Перемикач «Пісня | Відео»
  $("#mode-song")?.addEventListener("click", () => setMode("song"));
  $("#mode-video")?.addEventListener("click", () => setMode("video"));

  // Клік по обкладинці на аудіо-сцені також перемикає Play / Pause
  $("#player-cover-wrap")?.addEventListener("click", () => {
    if (currentTrack()) togglePlay();
  });

  // Інтерактивний прогрес-бар (Seek)
  const seekBar = $("#seek-bar");
  if (seekBar) {
    seekBar.addEventListener("input", () => {
      isSeeking = true;
      const { dur } = getPlaybackMetrics();
      const previewSec = (Number(seekBar.value) / 100) * dur;
      const curEl = $("#time-cur");
      if (curEl) curEl.textContent = fmtTime(previewSec);
    });

    seekBar.addEventListener("change", () => {
      const { dur } = getPlaybackMetrics();
      const targetSec = (Number(seekBar.value) / 100) * dur;
      if (dur > 0) seekToSec(targetSec);
      isSeeking = false;
      updateProgressUI();
    });
  }

  // Керування гучністю та Mute
  const volBar = $("#vol-bar");
  if (volBar) {
    volBar.addEventListener("input", () => setVolume(volBar.value));
  }

  $("#mute-btn")?.addEventListener("click", () => {
    muted = !muted;
    if (!muted && volume === 0) volume = 0.5;
    writeJSON(LS_VOL, { volume, muted });
    applyVolume();
  });

  window.addEventListener("online", () => {
    flushOfflineScrobbles();
  });
  flushOfflineScrobbles();

  setInterval(tick, 1000);
};
