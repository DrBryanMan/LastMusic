import {
  $, h, fmt, ago, asArray, key, shuffle, toast, cover, icon,
  getArtistImage, trackCoverEl, artistHref, createCustomSelect,
  isTrackLoved, setTrackLoved, attachDialogLightDismiss,
} from "./utils.js";
import {
  config, loadConfig, saveConfig, startAuth, finishAuth, lfm, normalize, TOP,
  loveTrack, unloveTrack,
} from "./lastfm.js";
import {
  initPlayer, playList, appendToQueue, activeKey, currentTrack, togglePlay, isPlaying, getQueueGen,
  seekBy, playPrev, playNext, cycleRepeat, toggleShuffle, flushOfflineScrobbles,
} from "./player.js";
import { getPlayerSettings, savePlayerSettings, getPendingScrobbles } from "./scrobble-queue.js";
import { applyTheme, setTheme, cycleTheme, createTrackRow, playAlbum } from "./ui-shared.js";
import { openQueueDrawer, renderQueueDrawerContent, openVersionsModal } from "./queue-drawer.js";
import { openLyricsModal } from "./lyrics.js";
import { mountLovedView } from "./loved.js";
import { mountPlaylistsView, openAddToPlaylistModal, getPlaylists, savePlaylists, createAddPlBtn } from "./playlists.js";
import {
  getSpotifyConfig,
  saveSpotifyConfig,
  getRedirectUri,
  startSpotifyAuth,
  handleSpotifyCallback,
  disconnectSpotify,
} from "./spotify.js";
import { mountLibraryView } from "./library.js";
import { mountArtistView } from "./artist.js";
import { mountSearchView } from "./search.js";
import { mountAlbumView } from "./album.js";
import { mountStatsView } from "./stats.js";

applyTheme();

// ── Localhost -> 127.0.0.1 Auto-migration (Spotify OAuth compatibility) ──
if (location.hostname === "localhost") {
  const payload = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith("scrobble-deck:")) {
      payload[k] = localStorage.getItem(k);
    }
  }
  const target = new URL(location.href);
  target.hostname = "127.0.0.1";
  if (Object.keys(payload).length > 0) {
    const rawData = encodeURIComponent(JSON.stringify(payload));
    const nextHash = encodeURIComponent(location.hash || "");
    target.hash = `_migrate=${rawData}&next=${nextHash}`;
  }
  location.replace(target.toString());
} else if (location.hash.includes("_migrate=")) {
  try {
    const hashStr = location.hash.replace(/^#/, "");
    const params = new URLSearchParams(hashStr);
    const raw = params.get("_migrate");
    if (raw) {
      const payload = JSON.parse(decodeURIComponent(raw));
      for (const [k, v] of Object.entries(payload)) {
        if (k.startsWith("scrobble-deck:") && !localStorage.getItem(k)) {
          localStorage.setItem(k, v);
        }
      }
    }
    const next = params.get("next");
    const restoredHash = next ? decodeURIComponent(next) : "";
    window.history.replaceState(null, document.title, location.pathname + location.search + restoredHash);
  } catch (e) {
    console.warn("Migration from localhost error:", e);
  }
}

const POLL_MS = 15_000;
const STATS_POLL_MS = 30_000;

const top = { type: "tracks", period: "1month" };
let recs = [];
let pollId;
let statsId;

// Cache for Now Playing metadata: key -> { trackPlays, artistPlays, userLoved }
const nowMetaCache = new Map();
let currentNowTrack = null;
let playerCardVisible = true;

const initPlayerObserver = () => {
  const card = document.querySelector(".player-card");
  if (!card || !("IntersectionObserver" in window)) return;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        playerCardVisible = entry.isIntersecting;
        updateMiniPlayerBar();
      }
    },
    { threshold: 0.1 }
  );
  observer.observe(card);
};

// ── Active row highlight ────────────────────────────────────────────
const markActive = () => {
  const active = activeKey();
  for (const row of document.querySelectorAll(".row, .grid-track-card")) {
    row.classList.toggle("active", row.dataset.key === active);
  }
  const cur = currentTrack();
  if (cur && cur.title) {
    renderNow({ ...cur, live: true });
  }
  updateNowCoverIcon();
  updateMiniPlayerBar();
};

const updateNowCoverIcon = () => {
  const iconEl = $("#now-cover-play-icon");
  if (!iconEl) return;
  const active = activeKey();
  const nowKey = currentNowTrack && key(currentNowTrack.artist, currentNowTrack.title);
  const playing = isPlaying() && active && nowKey && active === nowKey;
  iconEl.setAttribute("href", playing ? "#i-pause" : "#i-play");
};

const updateMiniPlayerBar = () => {
  const track = currentTrack();
  const miniBar = $("#mini-player-bar");
  if (!miniBar) return;
  const isHome = !location.hash || location.hash === "#" || location.hash === "#/";
  if (isHome) {
    // On home view, only show mini-player if track exists AND main player card is scrolled out of view
    if (!track || playerCardVisible) {
      miniBar.hidden = true;
      return;
    }
  } else {
    // On subpages (loved, library, artist), show whenever a track is active
    if (!track) {
      miniBar.hidden = true;
      return;
    }
  }
  miniBar.hidden = false;

  $("#mini-title").textContent = track.title || track.artist || "Обери трек";
  $("#mini-artist").textContent = track.artist || "";

  const miniThumb = $("#mini-thumb");
  if (miniThumb) {
    if (track.img) {
      miniThumb.src = track.img;
      miniThumb.style.display = "block";
    } else {
      miniThumb.style.display = "none";
    }
  }

  const toggleIcon = $("#mini-toggle-icon");
  if (toggleIcon) {
    toggleIcon.setAttribute("href", isPlaying() ? "#i-pause" : "#i-play");
  }
};

// ── Track row ────────────────────────────────────────────────────────
const trackRow = (t, list, index, tag, fraction, queueMeta = null) => {
  const row = createTrackRow(t, index, list, {
    createPlaylistBtn: createAddPlBtn,
    isRecent: false,
  });
  if (tag) {
    let tagEl = row.querySelector(".tag");
    if (!tagEl) {
      tagEl = h("span", { class: "tag" }, tag);
      const meta = row.querySelector(".meta");
      meta?.after(tagEl);
    } else {
      tagEl.textContent = tag;
    }
  }
  if (fraction != null) {
    let bar = row.querySelector(".bar");
    if (!bar) {
      bar = h("i", { class: "bar", style: `--w:${(fraction * 100).toFixed(1)}%` });
      row.append(bar);
    }
  }
  if (queueMeta) {
    row.querySelectorAll(".row-cover-btn, .row-title-btn").forEach((btn) => {
      btn.onclick = (e) => { e.stopPropagation(); playList(list, index, queueMeta); };
    });
    row.onclick = (e) => {
      if (e.target.closest("a, button, .drag-handle")) return;
      playList(list, index, queueMeta);
    };
  }
  return row;
};

const fillList = (selector, rows, emptyText) =>
  $(selector).replaceChildren(...(rows.length ? rows : [h("li", { class: "empty" }, emptyText)]));

// ── Redesigned Now Playing Card (No flicker, 2 square cards, Love heart, Play overlay)
const renderNow = async (t) => {
  const box = $("#now");
  if (!t) {
    box.replaceChildren(h("p", { class: "empty" }, "Скроблів ще немає"));
    currentNowTrack = null;
    return;
  }

  const trackK = key(t.artist, t.title);
  const prevK = currentNowTrack ? key(currentNowTrack.artist, currentNowTrack.title) : null;

  // If same track, do not destroy DOM — just update live badge and cover if resolved
  if (trackK === prevK && box.querySelector(".now-main")) {
    const badge = box.querySelector(".badge");
    if (badge) {
      badge.className = t.live ? "badge live" : "badge";
      badge.textContent = t.live ? "Зараз грає" : `Останній скробл, ${ago(t.ts)}`;
    }
    const phEl = box.querySelector(".now-cover-wrap .ph");
    if (phEl && t.img) {
      const img = h("img", { class: "cover", src: t.img, alt: "", loading: "lazy" });
      phEl.replaceWith(img);
    }
    updateNowCoverIcon();
    return;
  }

  currentNowTrack = t;

  const cached = nowMetaCache.get(trackK) || {};
  const isLoved = cached.userLoved ?? isTrackLoved(t.artist, t.title);

  // Cover with Play overlay
  const thumbImg = trackCoverEl(t, "cover", lfm);
  const coverWrap = h("div", {
    class: "now-cover-wrap",
    title: "Слухати трек",
    onclick: () => {
      const active = activeKey();
      if (active === trackK) togglePlay();
      else playList([t], 0);
    },
  },
    thumbImg,
    h("div", { class: "now-cover-play-btn" },
      h("svg", { class: "i" },
        h("use", { id: "now-cover-play-icon", href: isPlaying() && activeKey() === trackK ? "#i-pause" : "#i-play" }),
      ),
    ),
  );

  // Middle info
  const infoEl = h("div", { class: "now-info" },
    h("span", { class: t.live ? "badge live" : "badge" }, t.live ? "Зараз грає" : `Останній скробл, ${ago(t.ts)}`),
    h("h3", { title: t.title || t.artist }, t.title || t.artist),
    t.title && h("p", { class: "artist" },
      h("a", { href: artistHref(t.artist), class: "link" }, t.artist),
    ),
  );

  // Right square stat cards + Love button
  const trackPlaysStr = cached.trackPlays != null ? fmt.format(cached.trackPlays) : "—";
  const artistPlaysStr = cached.artistPlays != null ? fmt.format(cached.artistPlays) : "—";

  const trackStatCard = h("div", { class: "now-square-stat now-stat-track" },
    h("span", { class: "now-stat-icon", "aria-hidden": "true" }, "♪"),
    h("strong", { id: "now-stat-track-num" }, trackPlaysStr),
    h("small", {}, "Скробли треку"),
  );

  const artistStatCard = h("div", { class: "now-square-stat now-stat-artist" },
    h("span", { class: "now-stat-icon", "aria-hidden": "true" }, "🎤"),
    h("strong", { id: "now-stat-artist-num" }, artistPlaysStr),
    h("small", {}, "Скроблів автора"),
  );

  const loveBtn = h("button", {
    class: "now-love-btn" + (isLoved ? " loved" : ""),
    title: isLoved ? "В улюблених (натисни щоб видалити)" : "Додати в улюблені",
    onclick: async (e) => {
      e.stopPropagation();
      if (!config.authorized) return toast("Потрібна авторизація Last.fm у налаштуваннях");
      try {
        const currentlyLoved = loveBtn.classList.contains("loved");
        if (currentlyLoved) {
          await unloveTrack(t.artist, t.title);
          loveBtn.classList.remove("loved");
          setTrackLoved(t.artist, t.title, false);
          cached.userLoved = false;
          nowMetaCache.set(trackK, cached);
          toast(`«${t.title}» видалено з улюблених`);
        } else {
          await loveTrack(t.artist, t.title);
          loveBtn.classList.add("loved");
          setTrackLoved(t.artist, t.title, true);
          cached.userLoved = true;
          nowMetaCache.set(trackK, cached);
          toast(`«${t.title}» додано в улюблені! ❤️`);
        }
      } catch (err) {
        toast(`Помилка: ${err.message}`);
      }
    },
  }, h("svg", { class: "i" }, h("use", { href: "#i-heart" })));

  const addPlBtn = createAddPlBtn(t, "now-playlist-btn");

  const rightStats = h("div", { class: "now-right-stats" },
    trackStatCard,
    artistStatCard,
    addPlBtn,
    loveBtn,
  );

  box.replaceChildren(
    h("div", { class: "now-main" },
      h("div", { class: "now-left-group" }, coverWrap, infoEl),
      rightStats,
    ),
  );

  // Async meta enrichment
  if (t.title && config.lfmKey) {
    Promise.all([
      lfm("track.getInfo", { artist: t.artist, track: t.title, username: config.user, autocorrect: 1 }),
      lfm("artist.getInfo", { artist: t.artist, username: config.user, autocorrect: 1 }),
    ]).then(([td, ad]) => {
      const trackPlays = td?.track?.userplaycount != null ? Number(td.track.userplaycount) : 0;
      const artistPlays = ad?.artist?.stats?.userplaycount != null ? Number(ad.artist.stats.userplaycount) : 0;
      const userLoved = td?.track?.userloved === "1" || isTrackLoved(t.artist, t.title);

      nowMetaCache.set(trackK, { trackPlays, artistPlays, userLoved });

      const trackNum = $("#now-stat-track-num");
      const artistNum = $("#now-stat-artist-num");
      if (trackNum) trackNum.textContent = fmt.format(trackPlays);
      if (artistNum) artistNum.textContent = fmt.format(artistPlays);

      if (userLoved) {
        loveBtn.classList.add("loved");
        setTrackLoved(t.artist, t.title, true);
      }
    }).catch(() => {});
  }
};

// ── Stats (5 окремих кольорових карток над колонками) ────────────────
const updateWhoLink = (name, url) => {
  const whoEl = $("#who");
  if (!whoEl) return;
  if (!name) {
    whoEl.hidden = true;
    return;
  }
  whoEl.textContent = name;
  whoEl.href = url || `https://www.last.fm/user/${encodeURIComponent(name)}`;
  whoEl.hidden = false;
};

const renderStats = async () => {
  const { user } = await lfm("user.getInfo");
  updateWhoLink(user.name, user.url);
  const cells = [
    ["Скроблів", fmt.format(user.playcount), "stat-1"],
    ["Артистів", fmt.format(user.artist_count), "stat-2"],
    ["Треків",   fmt.format(user.track_count), "stat-3"],
    ["Альбомів", fmt.format(user.album_count), "stat-4"],
  ];
  const statsEl = $("#stats");
  const streamCard = $("#stat-stream-card") || statsEl.querySelector(".stat-stream");
  statsEl.replaceChildren(
    ...cells.map(([label, value, cls]) =>
      h("div", { class: `stat ${cls}` }, h("small", {}, label), h("strong", {}, value))),
    ...(streamCard ? [streamCard] : []),
  );
};

const renderScrobbleState = () => {
  const chip = $("#scrobble-chip");
  chip.classList.toggle("on", config.authorized);
  const textEl = chip.querySelector(".chip-text");
  const label = config.authorized ? "Скроблінг увімкнено" : "Скроблінг вимкнено";
  if (textEl) textEl.textContent = label;
  else chip.textContent = label;
  updateWhoLink(config.user);
  $("#auth-state").textContent = config.authorized
    ? `Підключено: ${config.user}`
    : "Не авторизовано — відтворені треки не потраплять в історію";
};

// ── Tabs (Home view) ─────────────────────────────────────────────────
let currentTab = "recent";
const tabBtns = document.querySelectorAll(".tab");
const panels = {
  recent: $("#panel-recent"),
  top: $("#panel-top"),
  recs: $("#panel-recs"),
};

const switchTab = (tab) => {
  currentTab = tab;
  tabBtns.forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  Object.entries(panels).forEach(([id, el]) => { el.hidden = id !== tab; });

  const recentCtrl = $("#recent-controls");
  const topCtrl = $("#top-controls");
  const recsCtrl = $("#recs-controls");
  if (recentCtrl) recentCtrl.style.display = tab === "recent" ? "flex" : "none";
  if (topCtrl) topCtrl.style.display = tab === "top" ? "flex" : "none";
  if (recsCtrl) recsCtrl.style.display = tab === "recs" ? "flex" : "none";

  if (tab === "top") loadTop();
  if (tab === "recs" && recs.length === 0) loadRecs();
};

$("#main-tabs").addEventListener("click", ({ target }) => {
  const tab = target.dataset.tab;
  if (tab) switchTab(tab);
});

// Custom Select for Top period
const topPeriodSelect = createCustomSelect({
  options: [
    { value: "7day", label: "7 днів" },
    { value: "1month", label: "Місяць" },
    { value: "3month", label: "3 місяці" },
    { value: "6month", label: "6 місяців" },
    { value: "12month", label: "Рік" },
    { value: "overall", label: "Увесь час" },
  ],
  value: top.period,
  onChange: (val) => {
    top.period = val;
    loadTop();
  },
});
$("#top-period-container").replaceChildren(topPeriodSelect.el);

// ── Grid rendering (artists / albums) ────────────────────────────────
const renderGrid = (items, type) => {
  const box = $("#top-list");
  if (type === "tracks") {
    const max = items[0]?.plays || 1;
    box.className = "list";
    box.replaceChildren(...items.map((t, i) => trackRow(t, items, i, fmt.format(t.plays), t.plays / max)));
    if (!items.length) box.replaceChildren(h("li", { class: "empty" }, "Даних за цей період немає"));
    markActive();
    return;
  }
  box.className = "";
  const grid = h("div", { class: "grid-top" });
  grid.append(...items.map((item) => {
    const albHref = `#/album?artist=${encodeURIComponent(item.artist)}&name=${encodeURIComponent(item.title)}`;
    const onCardClick = () => {
      location.hash = type === "artists" ? artistHref(item.artist) : albHref;
    };

    const imgWrap = h("div", { class: "grid-card-ph" }, icon("note"));
    imgWrap.dataset.pending = "1";

    const thumbBox = type === "albums"
      ? h("div", { style: "position:relative;" },
          imgWrap,
          h("button", {
            type: "button",
            class: "playlist-card-play-btn",
            title: "Слухати альбом",
            "aria-label": `Слухати «${item.title}»`,
            onclick: (e) => { e.stopPropagation(); playAlbum(item.artist, item.title, item.img); },
          }, icon("play")),
        )
      : imgWrap;

    const label = type === "albums"
      ? h("div", { class: "grid-card-info" },
          h("b", { title: item.title }, item.title),
          h("span", {}, h("a", {
            class: "artist-link",
            href: artistHref(item.artist),
            onclick: (e) => e.stopPropagation(),
          }, item.artist)),
          h("span", {}, `${fmt.format(item.plays)} скроблів`),
        )
      : h("div", { class: "grid-card-info" },
          h("b", { title: item.artist }, item.artist),
          h("span", {}, `${fmt.format(item.plays)} скроблів`),
        );

    const card = h("div", {
      class: "grid-card", tabindex: 0, role: "button",
      onclick: (e) => { if (!e.target.closest("a, button")) onCardClick(); },
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onCardClick(); } },
    }, thumbBox, label);

    if (type === "artists") {
      const tryImg = item.img
        ? Promise.resolve(item.img)
        : getArtistImage(item.artist, item.mbid);

      tryImg.then((url) => {
        if (!url || !imgWrap.dataset.pending) return;
        const img = h("img", { class: "grid-card-img", src: url, alt: "", loading: "lazy" });
        img.onerror = () => {};
        imgWrap.replaceWith(img);
      }).catch(() => {});
    } else if (item.img) {
      const img = h("img", { class: "grid-card-img", src: item.img, alt: "", loading: "lazy" });
      imgWrap.replaceWith(img);
    }

    return card;
  }));
  if (!items.length) grid.append(h("p", { class: "empty" }, "Даних за цей період немає"));
  box.replaceChildren(grid);
};

// ── Load data ─────────────────────────────────────────────────────────
const loadRecent = async () => {
  if (document.hidden) return;
  try {
    const data = await lfm("user.getRecentTracks", { limit: 15 });
    const tracks = asArray(data.recenttracks.track)
      .map(normalize.recent)
      .filter((t) => t.title && t.title !== "undefined");
    const cur = currentTrack();
    const localLive = cur && cur.title && isPlaying();
    renderNow(localLive ? { ...cur, live: true } : tracks[0]);
    const finished = tracks.filter((t) => !t.live);
    fillList("#recent", finished.map((t, i) => trackRow(t, finished, i, ago(t.ts))), "Порожньо");
    markActive();
  } catch (err) {
    toast(err.message);
  }
};

const loadTop = async () => {
  const { type, period } = top;
  const cfg = TOP[type];
  const box = $("#top-list");
  box.className = "list";
  box.replaceChildren(h("li", { class: "empty" }, "Завантаження…"));
  try {
    const raw = await lfm(cfg.method, { period, limit: 24 });
    const items = asArray(cfg.items(raw)).map(cfg.map);
    renderGrid(items, type);
  } catch (err) {
    box.className = "list";
    box.replaceChildren(h("li", { class: "empty" }, err.message));
  }
};

let recsLoadId = 0;

const loadRecs = async ({ excludePrev = false } = {}) => {
  const myId = ++recsLoadId;
  const prevKeys = excludePrev ? new Set(recs.map((t) => key(t.artist, t.title))) : new Set();
  fillList("#recs", [], "Шукаємо схожі треки…");
  try {
    const periods = excludePrev ? ["3month", "1month", "6month", "overall"] : ["3month"];
    const period = periods[Math.floor(Math.random() * periods.length)];
    const data = await lfm("user.getTopTracks", { period, limit: 60 });
    if (myId !== recsLoadId) return false;

    let topTracks = asArray(data.toptracks?.track).map(normalize.track);
    if (!topTracks.length && period !== "overall") {
      const fallback = await lfm("user.getTopTracks", { period: "overall", limit: 60 });
      if (myId !== recsLoadId) return false;
      topTracks = asArray(fallback.toptracks?.track).map(normalize.track);
    }
    const known = new Set(topTracks.map((t) => key(t.artist, t.title)));

    const settled = await Promise.allSettled(
      shuffle(topTracks).slice(0, 8).map((s) =>
        lfm("track.getSimilar", { artist: s.artist, track: s.title, limit: 15, autocorrect: 1 })),
    );
    if (myId !== recsLoadId) return false;

    const foundFresh = new Map();
    const foundRepeat = new Map();
    for (const result of settled) {
      if (result.status !== "fulfilled") continue;
      for (const t of asArray(result.value.similartracks?.track)) {
        const artist = t.artist?.name || (typeof t.artist === "string" ? t.artist : "");
        if (!artist || !t.name) continue;
        const k = key(artist, t.name);
        if (known.has(k)) continue;
        const item = { artist, title: t.name, img: cover(t.image), match: Number(t.match || 0) };
        if (prevKeys.has(k)) {
          if (!foundRepeat.has(k)) foundRepeat.set(k, item);
        } else if (!foundFresh.has(k)) {
          foundFresh.set(k, item);
        }
      }
    }

    const freshSorted = [...foundFresh.values()].sort((a, b) => b.match - a.match);
    const repeatSorted = [...foundRepeat.values()].sort((a, b) => b.match - a.match);
    recs = [...freshSorted, ...repeatSorted].slice(0, 30);

    fillList("#recs",
      recs.map((t, i) => trackRow(t, recs, i, `${Math.round(t.match * 100)}%`, null, { type: "recs-tab" })),
      "Не вдалося знайти схожі треки");
    markActive();
    return recs.length > 0;
  } catch (err) {
    if (myId !== recsLoadId) return false;
    fillList("#recs", [], err.message);
    return false;
  }
};

// ── Infinite stream ───────────────────────────────────────────────────
const RADIO_POOL_TTL = 10 * 60 * 1000;
const RADIO_HISTORY_LIMIT = 250;
let stationProxyAvailable = !(
  /\.github\.io$/i.test(location.hostname) || location.protocol === "file:"
);
let radioPoolCache = { user: "", ts: 0, data: null };
const recsRadioHistory = new Set();
let streamReqId = 0;

const rememberRadioTracks = (tracks) => {
  for (const t of tracks) {
    const k = key(t.artist, t.title);
    if (recsRadioHistory.has(k)) recsRadioHistory.delete(k);
    recsRadioHistory.add(k);
  }
  while (recsRadioHistory.size > RADIO_HISTORY_LIMIT) {
    const oldest = recsRadioHistory.values().next().value;
    recsRadioHistory.delete(oldest);
  }
};

const fetchLastfmStation = async (station) => {
  if (!stationProxyAvailable || !config.user) return [];
  try {
    const url = new URL("/api/lfm/station", location.origin);
    url.search = new URLSearchParams({ user: config.user, station });
    const res = await fetch(url);
    const contentType = res.headers.get("content-type") || "";
    if (res.status === 404 || !contentType.includes("application/json")) {
      stationProxyAvailable = false;
      return [];
    }
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data?.tracks)) return [];
    return data.tracks
      .filter((t) => t?.artist && t?.title)
      .map((t) => ({ artist: t.artist, title: t.title, img: null, duration: t.duration || 0 }));
  } catch {
    return [];
  }
};

const getRadioSeedPool = async () => {
  const userKey = (config.user || "").toLowerCase();
  if (
    radioPoolCache.data &&
    radioPoolCache.user === userKey &&
    Date.now() - radioPoolCache.ts < RADIO_POOL_TTL
  ) {
    return radioPoolCache.data;
  }
  if (radioPoolCache.user !== userKey) {
    recsRadioHistory.clear();
  }

  const [overallRes, monthRes, artistsRes, monthArtistsRes, lovedRes, recentRes] = await Promise.allSettled([
    lfm("user.getTopTracks", { period: "overall", limit: 150 }),
    lfm("user.getTopTracks", { period: "1month", limit: 50 }),
    lfm("user.getTopArtists", { period: "overall", limit: 80 }),
    lfm("user.getTopArtists", { period: "1month", limit: 40 }),
    lfm("user.getLovedTracks", { limit: 60 }),
    lfm("user.getRecentTracks", { limit: 30 }),
  ]);

  const firstErr = [overallRes, monthRes, artistsRes, monthArtistsRes, recentRes].find(
    (r) => r.status === "rejected",
  )?.reason;
  const safe = (r, extract) => (r.status === "fulfilled" ? asArray(extract(r.value)) : []);

  const overallTracks = safe(overallRes, (d) => d.toptracks?.track).map(normalize.track);
  const monthTracks = safe(monthRes, (d) => d.toptracks?.track).map(normalize.track);
  const lovedTracks = safe(lovedRes, (d) => d.lovedtracks?.track)
    .map((t) => ({ artist: t.artist?.name || t.artist?.["#text"] || "", title: t.name, img: cover(t.image) }))
    .filter((t) => t.artist && t.title);
  const recentTracks = safe(recentRes, (d) => d.recenttracks?.track)
    .map(normalize.recent)
    .filter((t) => t.artist && t.title);

  const trackMap = new Map();
  for (const t of [...overallTracks, ...monthTracks, ...lovedTracks, ...recentTracks]) {
    if (!t.artist || !t.title) continue;
    const k = key(t.artist, t.title);
    if (!trackMap.has(k)) trackMap.set(k, t);
  }

  const overallArtists = safe(artistsRes, (d) => d.topartists?.artist).map(normalize.artist);
  const monthArtists = safe(monthArtistsRes, (d) => d.topartists?.artist).map(normalize.artist);
  const artistMap = new Map();
  for (const a of [...overallArtists, ...monthArtists]) {
    if (!a.artist) continue;
    const ak = a.artist.toLowerCase();
    if (!artistMap.has(ak)) artistMap.set(ak, a.artist);
  }
  if (artistMap.size < 10) {
    for (const t of trackMap.values()) {
      const ak = t.artist.toLowerCase();
      if (!artistMap.has(ak)) artistMap.set(ak, t.artist);
    }
  }

  if (!trackMap.size && !artistMap.size && firstErr) throw firstErr;

  const data = {
    allUserTracks: [...trackMap.values()],
    knownTrackKeys: new Set(trackMap.keys()),
    allUserArtists: [...artistMap.values()],
    topArtistKeys: new Set([...artistMap.keys()].slice(0, 40)),
  };
  radioPoolCache = { user: userKey, ts: Date.now(), data };
  return data;
};

const fetchRandomRecommendedTracksViaApi = async (excludeKeys = new Set(), targetCount = 25) => {
  const pool = await getRadioSeedPool();
  if (!pool.allUserTracks.length && !pool.allUserArtists.length) return [];

  const trackSeeds = shuffle(pool.allUserTracks).slice(0, 4);
  const artistSeeds = shuffle(pool.allUserArtists).slice(0, 3);

  const [simTracksRes, simArtistsRes] = await Promise.all([
    Promise.allSettled(
      trackSeeds.map((s) =>
        lfm("track.getSimilar", { artist: s.artist, track: s.title, limit: 25, autocorrect: 1 })),
    ),
    Promise.allSettled(
      artistSeeds.map((artist) =>
        lfm("artist.getSimilar", { artist, limit: 20, autocorrect: 1 })),
    ),
  ]);

  const candidates = [];
  for (const r of simTracksRes) {
    if (r.status !== "fulfilled") continue;
    for (const t of asArray(r.value.similartracks?.track)) {
      const artist = t.artist?.name || (typeof t.artist === "string" ? t.artist : "");
      if (artist && t.name) {
        candidates.push({ artist, title: t.name, img: cover(t.image) });
      }
    }
  }

  const discoveredArtists = [];
  const fallbackArtists = [];
  const seenArtists = new Set();
  for (const r of simArtistsRes) {
    if (r.status !== "fulfilled") continue;
    for (const a of asArray(r.value.similarartists?.artist)) {
      const name = a?.name?.trim();
      if (!name) continue;
      const ak = name.toLowerCase();
      if (seenArtists.has(ak)) continue;
      seenArtists.add(ak);
      if (pool.topArtistKeys.has(ak)) fallbackArtists.push(name);
      else discoveredArtists.push(name);
    }
  }

  const chosenArtists = shuffle(discoveredArtists).slice(0, 4);
  if (chosenArtists.length < 4) {
    chosenArtists.push(...shuffle(fallbackArtists).slice(0, 4 - chosenArtists.length));
  }

  if (chosenArtists.length) {
    const artistTracksRes = await Promise.allSettled(
      chosenArtists.map((artist) =>
        lfm("artist.getTopTracks", { artist, limit: 25, autocorrect: 1 })),
    );
    for (let i = 0; i < artistTracksRes.length; i++) {
      const r = artistTracksRes[i];
      if (r.status !== "fulfilled") continue;
      const fallbackArtist = chosenArtists[i];
      const tracks = shuffle(asArray(r.value.toptracks?.track)).slice(0, 8);
      for (const t of tracks) {
        const artist = t.artist?.name || fallbackArtist;
        if (artist && t.name) {
          candidates.push({ artist, title: t.name, img: cover(t.image) });
        }
      }
    }
  }

  const picked = [];
  const pickedKeys = new Set();
  const artistCounts = new Map();

  const tryPick = (allowKnown, allowExcluded, maxPerArtist) => {
    for (const t of shuffle(candidates)) {
      if (picked.length >= targetCount) break;
      const k = key(t.artist, t.title);
      if (pickedKeys.has(k)) continue;
      if (!allowExcluded && excludeKeys.has(k)) continue;
      if (!allowKnown && pool.knownTrackKeys.has(k)) continue;
      const ak = t.artist.toLowerCase();
      const count = artistCounts.get(ak) || 0;
      if (count >= maxPerArtist) continue;
      picked.push(t);
      pickedKeys.add(k);
      artistCounts.set(ak, count + 1);
    }
  };

  tryPick(false, false, 2);
  if (picked.length < 12) tryPick(false, false, 4);
  if (picked.length < 10) tryPick(true, false, 4);
  if (picked.length < 6) tryPick(true, true, 5);

  return shuffle(picked);
};

const STREAM_SOURCES = {
  library: async () => {
    const data = await lfm("user.getTopTracks", { period: "overall", limit: 200 });
    return shuffle(asArray(data.toptracks.track).map(normalize.track));
  },
  mix: async () => {
    const [topData, lovedData] = await Promise.all([
      lfm("user.getTopTracks", { period: "overall", limit: 50 }),
      lfm("user.getLovedTracks", { limit: 50 }).catch(() => null),
    ]);
    const topItems = asArray(topData.toptracks.track).map(normalize.track);
    const lovedItems = asArray(lovedData?.lovedtracks?.track).map((t) => ({
      artist: t.artist.name, title: t.name, img: cover(t.image),
    }));
    const seeds = shuffle([...topItems, ...lovedItems]).slice(0, 6);
    const settled = await Promise.allSettled(
      seeds.map((s) => lfm("track.getSimilar", { artist: s.artist, track: s.title, limit: 12, autocorrect: 1 })),
    );
    const extra = [];
    const known = new Set(topItems.map((t) => key(t.artist, t.title)));
    for (const r of settled) {
      if (r.status !== "fulfilled") continue;
      for (const t of asArray(r.value.similartracks?.track)) {
        const k = key(t.artist.name, t.name);
        if (!known.has(k)) {
          extra.push({ artist: t.artist.name, title: t.name, img: cover(t.image) });
          known.add(k);
        }
      }
    }
    return shuffle([...topItems, ...lovedItems, ...extra]);
  },
  recs: async () => {
    const stationTracks = await fetchLastfmStation("recommended");
    const unseenStation = shuffle(stationTracks).filter(
      (t) => !recsRadioHistory.has(key(t.artist, t.title)),
    );

    let batch = unseenStation.slice(0, 25);
    if (batch.length < 8) {
      const exclude = new Set(recsRadioHistory);
      for (const t of batch) exclude.add(key(t.artist, t.title));
      try {
        const apiTracks = await fetchRandomRecommendedTracksViaApi(exclude, 25 - batch.length);
        for (const t of apiTracks) {
          const k = key(t.artist, t.title);
          if (!exclude.has(k)) {
            batch.push(t);
            exclude.add(k);
          }
        }
      } catch (err) {
        if (!batch.length && !stationTracks.length) throw err;
      }
      if (!batch.length && stationTracks.length) {
        batch = shuffle(stationTracks).slice(0, 25);
      }
    }

    batch = shuffle(batch);
    rememberRadioTracks(batch);
    return batch;
  },
};

const startStream = async (mode) => {
  const myReq = ++streamReqId;
  const startGen = getQueueGen();
  const titles = { library: "Бібліотека", mix: "Мікс", recs: "Рекомендації" };
  try {
    toast(`Запуск потоку: ${titles[mode]}…`);
    const tracks = await STREAM_SOURCES[mode]();
    if (myReq !== streamReqId || startGen !== getQueueGen()) return;
    if (!tracks.length) return toast("Не вдалося знайти треки");
    playList(tracks, 0, { type: "stream", mode });
  } catch (err) {
    if (myReq !== streamReqId || startGen !== getQueueGen()) return;
    toast(err.message);
  }
};

const refillStream = async (meta, { isCurrent }) => {
  if (meta?.type !== "stream" || !STREAM_SOURCES[meta.mode]) return;
  try {
    const more = await STREAM_SOURCES[meta.mode]();
    if (!isCurrent()) return;
    if (more.length) appendToQueue(more);
  } catch { /* silent */ }
};

const handleQueueEnd = async (meta, { isCurrent }) => {
  if (!meta) return false;

  if (meta.type === "recs-tab") {
    toast("Оновлюємо список рекомендацій…");
    const ok = await loadRecs({ excludePrev: true });
    if (!isCurrent()) return true;
    if (!ok || !recs.length) return false;
    playList(recs, 0, { type: "recs-tab" });
    return true;
  }

  if (meta.type === "stream" && STREAM_SOURCES[meta.mode]) {
    try {
      const more = await STREAM_SOURCES[meta.mode]();
      if (!isCurrent()) return true;
      if (!more.length) return false;
      playList(more, 0, meta);
      return true;
    } catch {
      return false;
    }
  }

  return false;
};

["library", "mix", "recs"].forEach((mode) => {
  const el = $(`#stream-${mode}`);
  if (el) el.addEventListener("click", () => startStream(mode));
});

// ── Settings & auth ───────────────────────────────────────────────────
const dialog = $("#settings");
attachDialogLightDismiss(dialog);
const form = $("#settings-form");
const formValues = () => Object.fromEntries(new FormData(form));

const renderSpotifyState = () => {
  const spCfg = getSpotifyConfig();
  const stateEl = $("#spotify-auth-state");
  const connectBtn = $("#spotify-connect-btn");
  const disconnectBtn = $("#spotify-disconnect-btn");
  const clientIdInput = $("#spotify-client-id");
  const redirectUriDisplay = $("#spotify-redirect-uri-display");

  if (clientIdInput) clientIdInput.value = spCfg.clientId || "";
  if (redirectUriDisplay) redirectUriDisplay.textContent = getRedirectUri();

  if (spCfg.connected && spCfg.user) {
    if (stateEl) stateEl.textContent = `Підключено: ${spCfg.user.name || spCfg.user.id}`;
    if (connectBtn) connectBtn.hidden = true;
    if (disconnectBtn) disconnectBtn.hidden = false;
  } else {
    if (stateEl) stateEl.textContent = "Spotify не підключено";
    if (connectBtn) connectBtn.hidden = false;
    if (disconnectBtn) disconnectBtn.hidden = true;
  }
};

const renderPendingScrobblesState = () => {
  const count = getPendingScrobbles().length;
  const infoEl = $("#pending-scrobbles-info");
  const flushBtn = $("#flush-scrobbles-btn");
  if (infoEl) infoEl.textContent = count > 0 ? `У черзі: ${count}` : "Черга порожня";
  if (flushBtn) flushBtn.hidden = count === 0;
};

const openSettings = () => {
  for (const name of ["user", "lfmKey"]) form.elements[name].value = config[name] ?? "";
  form.elements.lfmSecret.value = "";
  form.elements.lfmSecret.placeholder = config.hasSecret ? "Збережено у localStorage — залиш порожнім" : "";
  const pSettings = getPlayerSettings();
  if (form.elements.theme) form.elements.theme.value = pSettings.theme;
  if (form.elements.scrobblePercent) form.elements.scrobblePercent.value = String(pSettings.scrobblePercent);
  if (form.elements.customPipedUrl) form.elements.customPipedUrl.value = pSettings.customPipedUrl;
  $("#auth-finish").hidden = !sessionStorage.getItem("scrobble-deck:pendingToken");
  renderScrobbleState();
  renderSpotifyState();
  renderPendingScrobblesState();
  dialog.showModal();
};

form.addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  const vals = formValues();
  if (vals.spotifyClientId !== undefined) {
    saveSpotifyConfig({ clientId: vals.spotifyClientId.trim() });
  }
  const savedP = savePlayerSettings({
    ...(vals.theme ? { theme: vals.theme } : {}),
    ...(vals.scrobblePercent ? { scrobblePercent: Number(vals.scrobblePercent) } : {}),
    customPipedUrl: vals.customPipedUrl || "",
  });
  setTheme(savedP.theme);
  try {
    await saveConfig(vals);
  } catch (err) {
    return toast(err.message);
  }
  start();
});

$("#flush-scrobbles-btn")?.addEventListener("click", async () => {
  const sent = await flushOfflineScrobbles();
  renderPendingScrobblesState();
  if (!sent) toast("Не вдалося відправити — перевірте підключення або авторизацію Last.fm");
});

$("#spotify-copy-uri")?.addEventListener("click", () => {
  navigator.clipboard.writeText(getRedirectUri())
    .then(() => toast("Redirect URI скопійовано в буфер! 📋"))
    .catch(() => toast(getRedirectUri()));
});

$("#spotify-connect-btn")?.addEventListener("click", async () => {
  const input = $("#spotify-client-id");
  const clientId = input?.value?.trim();
  if (!clientId) {
    input?.focus();
    return toast("Введіть Spotify Client ID");
  }
  saveSpotifyConfig({ clientId });
  try {
    toast("Перенаправлення на сторінку Spotify…");
    await startSpotifyAuth();
  } catch (err) {
    toast(err.message);
  }
});

$("#spotify-disconnect-btn")?.addEventListener("click", () => {
  disconnectSpotify();
  renderSpotifyState();
});

$("#auth-start").addEventListener("click", async () => {
  try {
    await saveConfig(formValues());
    const { url } = await startAuth();
    window.open(url, "_blank", "noopener");
    $("#auth-finish").hidden = false;
    toast("Дозволь доступ на сторінці Last.fm і натисни «Завершити»");
  } catch (err) {
    toast(err.message);
  }
});

$("#auth-finish").addEventListener("click", async () => {
  try {
    await finishAuth();
    $("#auth-finish").hidden = true;
    renderScrobbleState();
    toast("Last.fm підключено — відтворені треки скроблитимуться");
    start();
  } catch (err) {
    toast(err.message);
  }
});

// Експорт та імпорт конфігурації (секрети додаються тільки за явною згодою)
$("#export-config")?.addEventListener("click", () => {
  const includeSecrets = Boolean($("#export-include-secrets")?.checked);
  const spCfg = getSpotifyConfig();
  const exportData = {
    user: config.user,
    playerSettings: getPlayerSettings(),
    spotifyClientId: spCfg.clientId || "",
    playlists: getPlaylists(),
    ...(includeSecrets ? {
      lfmKey: config.lfmKey,
      lfmSecret: config.lfmSecret,
      sk: config.sk,
    } : {}),
  };
  const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `lastmusic-${includeSecrets ? "full" : "safe"}-${config.user || "backup"}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast(includeSecrets ? "Повний бекап з ключами експортовано" : "Безпечний бекап експортовано (без секретних ключів)");
});

const importFile = $("#import-file");
$("#import-config")?.addEventListener("click", () => importFile?.click());
importFile?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    await saveConfig(data);
    if (data.playerSettings) {
      savePlayerSettings(data.playerSettings);
      applyTheme();
    }
    if (data.spotifyClientId) {
      saveSpotifyConfig({ clientId: data.spotifyClientId });
    }
    if (Array.isArray(data.playlists) && data.playlists.length > 0) {
      const existing = getPlaylists();
      const existingIds = new Set(existing.map((p) => p.id));
      for (const pl of data.playlists) {
        if (!existingIds.has(pl.id)) existing.push(pl);
      }
      savePlaylists(existing);
    }
    openSettings();
    toast("Конфігурацію та плейлисти успішно імпортовано! ✅");
    start();
  } catch (err) {
    toast(`Помилка імпорту: ${err.message}`);
  }
  importFile.value = "";
});

$("#settings-cancel").addEventListener("click", () => dialog.close("cancel"));
$("#open-settings").addEventListener("click", openSettings);
$("#scrobble-chip").addEventListener("click", openSettings);
$("#theme-toggle-btn")?.addEventListener("click", cycleTheme);
$("#queue-btn")?.addEventListener("click", openQueueDrawer);
$("#mini-queue-btn")?.addEventListener("click", openQueueDrawer);
$("#lyrics-btn")?.addEventListener("click", () => openLyricsModal());
$("#versions-btn")?.addEventListener("click", () => openVersionsModal());

// Appbar universal search
$("#global-search-form")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#global-search-input")?.value.trim() || "";
  location.hash = q ? `#/search?q=${encodeURIComponent(q)}` : "#/search";
});

// Global Keyboard Shortcuts
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = document.activeElement?.tagName;
  const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable;
  if (inInput || document.querySelector("dialog[open]")) return;

  switch (e.key) {
    case " ":
      e.preventDefault();
      togglePlay();
      break;
    case "ArrowLeft":
    case "j":
    case "J":
      e.preventDefault();
      if (e.shiftKey) playPrev();
      else seekBy(-5);
      break;
    case "ArrowRight":
    case "l":
    case "L":
      e.preventDefault();
      if (e.shiftKey) playNext();
      else seekBy(5);
      break;
    case "m":
    case "M":
      $("#mute-btn")?.click();
      break;
    case "r":
    case "R":
      cycleRepeat();
      break;
    case "s":
    case "S":
      toggleShuffle();
      break;
    case "q":
    case "Q":
      openQueueDrawer();
      break;
    case "t":
    case "T":
      openLyricsModal();
      break;
    case "/":
      e.preventDefault();
      $("#global-search-input")?.focus();
      break;
  }
});

// ── Top controls ──────────────────────────────────────────────────────
$("#recs-refresh").addEventListener("click", () => loadRecs({ excludePrev: true }));
$("#recs-play").addEventListener("click", () => recs.length && playList(recs, 0, { type: "recs-tab" }));

$("#top-tabs").addEventListener("click", ({ target }) => {
  const { type } = target.dataset;
  if (!type) return;
  top.type = type;
  for (const btn of $("#top-tabs").children) btn.setAttribute("aria-pressed", String(btn === target));
  loadTop();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && config.user && config.lfmKey) {
    loadRecent();
    renderStats();
  }
});

// ── SPA Router ────────────────────────────────────────────────────────
const handleRoute = () => {
  const hash = location.hash.replace(/^#/, "") || "/";
  const [path, queryString] = hash.split("?");
  const qParams = new URLSearchParams(queryString || "");

  // Update nav links active status (both desktop and mobile bottom nav)
  document.querySelectorAll("#appbar-nav .nav-link, #mobile-bottom-nav .mobile-nav-link").forEach((link) => {
    const route = link.dataset.route;
    if (!route) return;
    if (path === "/" || path === "") {
      link.classList.toggle("active", route === "home");
    } else if (path.startsWith("/loved")) {
      link.classList.toggle("active", route === "loved");
    } else if (path.startsWith("/playlists")) {
      link.classList.toggle("active", route === "playlists");
    } else if (path.startsWith("/library")) {
      link.classList.toggle("active", route === "library");
    } else if (path.startsWith("/search")) {
      link.classList.toggle("active", route === "search");
    } else if (path.startsWith("/stats")) {
      link.classList.toggle("active", route === "stats");
    } else {
      link.classList.remove("active");
    }
  });

  const viewHome = $("#view-home");
  const viewSub = $("#view-sub");
  const subContent = $("#spa-sub-content");
  const miniBar = $("#mini-player-bar");

  if (path === "/" || path === "") {
    viewHome.hidden = false;
    viewSub.hidden = true;
    if (miniBar) miniBar.hidden = true;
    document.title = "LastMusic";
    updateNowCoverIcon();
  } else {
    viewHome.hidden = true;
    viewSub.hidden = false;
    viewSub.scrollTop = 0;
    if (miniBar && currentTrack()) {
      miniBar.hidden = false;
      updateMiniPlayerBar();
    }

    if (path.startsWith("/loved")) {
      document.title = "Улюблені — LastMusic";
      mountLovedView(subContent);
    } else if (path.startsWith("/playlists")) {
      document.title = "Плейлисти — LastMusic";
      const plId = qParams.get("id");
      mountPlaylistsView(subContent, plId);
    } else if (path.startsWith("/library")) {
      document.title = "Бібліотека — LastMusic";
      const initialTab = qParams.get("tab") || "recent";
      mountLibraryView(subContent, initialTab);
    } else if (path.startsWith("/artist")) {
      const artistName = qParams.get("name") || "";
      document.title = `${artistName || "Виконавець"} — LastMusic`;
      mountArtistView(subContent, artistName);
    } else if (path.startsWith("/album")) {
      const artistName = qParams.get("artist") || "";
      const albumName = qParams.get("name") || "";
      document.title = `${albumName || "Альбом"} — LastMusic`;
      mountAlbumView(subContent, artistName, albumName);
    } else if (path.startsWith("/search")) {
      const q = qParams.get("q") || "";
      document.title = q ? `Пошук: ${q} — LastMusic` : "Пошук — LastMusic";
      if ($("#global-search-input") && q) $("#global-search-input").value = q;
      mountSearchView(subContent, q);
    } else if (path.startsWith("/stats")) {
      document.title = "Аналітика — LastMusic";
      mountStatsView(subContent);
    }
  }
};

window.addEventListener("hashchange", handleRoute);

// Mini-player add to playlist button
$("#mini-add-pl")?.addEventListener("click", () => {
  const cur = currentTrack();
  if (cur) openAddToPlaylistModal(cur);
  else toast("Зараз нічого не грає");
});

// Mini-player click to return home or scroll to big player
$("#mini-go-home")?.addEventListener("click", () => {
  if (location.hash && location.hash !== "#/" && location.hash !== "#") {
    location.hash = "#/";
  } else {
    $("#player-screen")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
});

// Mobile bottom nav settings trigger
$("#mobile-nav-settings")?.addEventListener("click", openSettings);

// Tapping "Головна" tab when already on home view smoothly scrolls to top
document.querySelector('#mobile-bottom-nav a[data-route="home"]')?.addEventListener("click", () => {
  if (!location.hash || location.hash === "#" || location.hash === "#/") {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
});

// ── Start (Не блокує інтерфейс без Last.fm, lazy load recs) ──────────
const showGuestNotice = () => {
  const recBox = $("#recent");
  if (recBox) {
    recBox.replaceChildren(
      h("li", { class: "empty guest-banner" },
        h("div", {}, "Last.fm ще не підключено. Ви можете користуватись пошуком, плейлистами та Spotify уже зараз!"),
        h("button", { type: "button", class: "btn accent sm", onclick: openSettings }, "Налаштувати Last.fm"),
      ),
    );
  }
  const topBox = $("#top-list");
  if (topBox) topBox.replaceChildren(h("li", { class: "empty" }, "Підключіть Last.fm у налаштуваннях, щоб бачити ваш чарт."));
};

const start = async () => {
  clearInterval(pollId);
  clearInterval(statsId);
  renderScrobbleState();
  initPlayerObserver();
  if (!config.user || !config.lfmKey) {
    showGuestNotice();
    return;
  }

  try {
    await renderStats();
  } catch (err) {
    toast(err.message);
    return;
  }

  await Promise.all([
    loadRecent(),
    loadTop(),
    ...(currentTab === "recs" ? [loadRecs()] : []),
  ]);

  pollId = setInterval(loadRecent, POLL_MS);
  statsId = setInterval(renderStats, STATS_POLL_MS);
};

initPlayer({
  onChange: markActive,
  onQueueChange: renderQueueDrawerContent,
  onScrobbled: () => { loadRecent(); renderStats(); },
  onQueueLow: refillStream,
  onQueueEnd: handleQueueEnd,
});

try {
  await loadConfig();
} catch {}

// Check for Spotify OAuth callback in URL
const urlQuery = new URLSearchParams(location.search);
const spotifyCode = urlQuery.get("code");
const spotifyState = urlQuery.get("state");
const spotifyError = urlQuery.get("error");

if (spotifyError) {
  const cleanUrl = `${location.origin}${location.pathname}${location.hash}`;
  window.history.replaceState({}, document.title, cleanUrl);
  toast(`Spotify: помилка авторизації (${spotifyError})`);
} else if (spotifyCode && !urlQuery.get("token")) {
  const cleanUrl = `${location.origin}${location.pathname}${location.hash}`;
  window.history.replaceState({}, document.title, cleanUrl);
  try {
    const spCfg = await handleSpotifyCallback(spotifyCode, spotifyState);
    toast(`Spotify успішно підключено як ${spCfg.user?.name || "користувач"}! 🟢`);
    renderSpotifyState();
  } catch (err) {
    toast(`Помилка підключення Spotify: ${err.message}`);
    console.error("Spotify auth error:", err);
  }
}

start();
handleRoute();

// ── Service Worker (PWA) ──────────────────────────────────────────────
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "127.0.0.1" || location.hostname === "localhost")) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
