import {
  $, h, fmt, ago, asArray, icon, toast, key, cover, artistHref,
  trackCoverEl, isTrackLoved, setTrackLoved,
} from "./utils.js";
import { config, lfm, loveTrack, unloveTrack } from "./lastfm.js";
import { playList, addNextInQueue, appendToQueue } from "./player.js";
import { getPlayerSettings, savePlayerSettings } from "./scrobble-queue.js";

// ── Theme Engine (Modern color-scheme meta + zero FOUC) ─────────────
export const getTheme = () => getPlayerSettings().theme;

export const applyTheme = (theme = getTheme()) => {
  const safeTheme = ["system", "light", "dark"].includes(theme) ? theme : "system";
  const content = safeTheme === "system" ? "light dark" : safeTheme;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", content);

  const btn = $("#theme-toggle-btn");
  if (btn) {
    const labels = { system: "Тема: Системна", light: "Тема: Світла", dark: "Тема: Темна" };
    btn.title = labels[safeTheme];
    btn.setAttribute("aria-label", labels[safeTheme]);
    btn.dataset.theme = safeTheme;
    const useEl = btn.querySelector("use");
    if (useEl) {
      const iconId = safeTheme === "light" ? "#i-sun" : safeTheme === "dark" ? "#i-moon" : "#i-theme-auto";
      useEl.setAttribute("href", iconId);
    }
  }
  return safeTheme;
};

export const setTheme = (theme) => {
  const saved = savePlayerSettings({ theme });
  return applyTheme(saved.theme);
};

export const cycleTheme = () => {
  const order = ["system", "light", "dark"];
  const cur = getTheme();
  const next = order[(order.indexOf(cur) + 1) % order.length];
  setTheme(next);
  const names = { system: "Системна тема", light: "Світла тема", dark: "Темна тема" };
  toast(names[next]);
  return next;
};

// ── Love / Unlove Action Helper ─────────────────────────────────────
export const toggleLoveTrack = async (track, btn, onChanged) => {
  if (!track?.artist || !track?.title) return false;
  if (!config.authorized) {
    toast("Увійди в Last.fm для оцінювання треків");
    return false;
  }
  const nowLoved = !isTrackLoved(track.artist, track.title);
  setTrackLoved(track.artist, track.title, nowLoved);

  if (btn) {
    btn.classList.toggle("loved", nowLoved);
    btn.classList.toggle("active", nowLoved);
    btn.setAttribute("aria-pressed", nowLoved ? "true" : "false");
    btn.title = nowLoved ? "Видалити з улюблених" : "Додати до улюблених";
    btn.querySelector("use")?.setAttribute("href", nowLoved ? "#i-heart" : "#i-heart-outline");
  }

  try {
    if (nowLoved) await loveTrack(track.artist, track.title);
    else await unloveTrack(track.artist, track.title);
    toast(nowLoved ? `Вподобано: ${track.title} ♥` : `Видалено з улюблених: ${track.title}`);
    onChanged?.(nowLoved);
    return true;
  } catch (err) {
    setTrackLoved(track.artist, track.title, !nowLoved);
    if (btn) {
      btn.classList.toggle("loved", !nowLoved);
      btn.classList.toggle("active", !nowLoved);
      btn.setAttribute("aria-pressed", !nowLoved ? "true" : "false");
      btn.querySelector("use")?.setAttribute("href", !nowLoved ? "#i-heart" : "#i-heart-outline");
    }
    toast(`Помилка Last.fm: ${err.message}`);
    return false;
  }
};

// ── Shared Album Playback (album.getInfo -> tracklist) ──────────────
export const fetchAlbumInfo = async (artist, albumName) => {
  const data = await lfm("album.getInfo", {
    artist,
    album: albumName,
    autocorrect: 1,
  });
  const alb = data?.album || {};
  const img = cover(alb.image, "extralarge") || cover(alb.image, "large") || null;
  const rawTracks = asArray(alb.tracks?.track);
  const tracks = rawTracks.map((t) => ({
    artist: t.artist?.name || alb.artist || artist,
    title: t.name,
    img,
    duration: Number(t.duration) || 0,
    album: alb.name || albumName,
  })).filter((t) => t.title);
  return {
    name: alb.name || albumName,
    artist: alb.artist || artist,
    img,
    playcount: Number(alb.playcount || 0),
    listeners: Number(alb.listeners || 0),
    tags: asArray(alb.tags?.tag).map((g) => g.name).filter(Boolean),
    wiki: alb.wiki?.summary || "",
    tracks,
  };
};

export const playAlbum = async (artist, albumName, fallbackImg = null) => {
  if (!artist || !albumName) return;
  toast(`Завантаження альбому «${albumName}»…`);
  try {
    const info = await fetchAlbumInfo(artist, albumName);
    if (info.tracks.length > 0) {
      const tracks = info.tracks.map((t) => ({ ...t, img: t.img || fallbackImg }));
      playList(tracks, 0, { kind: "album", artist: info.artist, album: info.name });
      return;
    }
  } catch {
    // Фолбек нижче, якщо альбом не знайдено або немає API-ключа
  }
  playList([{ artist, title: albumName, img: fallbackImg }], 0);
};

// ── Accessible Track Row Builder ────────────────────────────────────
// Уникаємо <li role="button"> навколо вкладених <button>/<a> (WCAG/HTML spec)
export const createTrackRow = (track, index, list, {
  rank = false,
  rankNumber = null,
  maxPlays = 0,
  isRecent = false,
  lfmFn = lfm,
  createPlaylistBtn = null,
  showQueueActions = true,
  extraActions = [],
  dragHandle = null,
  titleExtra = null,
  onLoveChange = null,
} = {}) => {
  const play = () => playList(list, index);
  const loved = isTrackLoved(track.artist, track.title);

  const loveBtn = h("button", {
    type: "button",
    class: `btn icon btn-love${loved ? " loved" : ""}`,
    title: loved ? "Видалити з улюблених" : "Додати до улюблених",
    "aria-label": loved ? `Видалити «${track.title}» з улюблених` : `Додати «${track.title}» до улюблених`,
    "aria-pressed": loved ? "true" : "false",
    onclick: (e) => {
      e.stopPropagation();
      toggleLoveTrack(track, loveBtn, onLoveChange);
    },
  }, h("svg", { class: "i" }, h("use", { href: loved ? "#i-heart" : "#i-heart-outline" })));

  const queueNextBtn = showQueueActions
    ? h("button", {
        type: "button",
        class: "btn icon btn-queue-next",
        title: "Грати наступним",
        "aria-label": `Грати «${track.title}» наступним`,
        onclick: (e) => {
          e.stopPropagation();
          addNextInQueue(track);
        },
      }, icon("queue-next"))
    : null;

  const queueAppendBtn = showQueueActions
    ? h("button", {
        type: "button",
        class: "btn icon btn-queue-add",
        title: "Додати в кінець черги",
        "aria-label": `Додати «${track.title}» в чергу`,
        onclick: (e) => {
          e.stopPropagation();
          appendToQueue([track]);
          toast(`Додано в чергу: ${track.title}`);
        },
      }, icon("plus"))
    : null;

  const addPlBtn = createPlaylistBtn ? createPlaylistBtn(track) : null;

  const rankNum = rank
    ? h("span", { class: "rank-num" }, String(rankNumber ?? index + 1))
    : null;

  const right = isRecent
    ? (track.live ? h("span", { class: "pill live" }, "Зараз грає") : track.ts ? ago(track.ts) : "")
    : (track.plays ? fmt.format(track.plays) : "");

  const width = maxPlays > 0 && track.plays ? Math.round((track.plays / maxPlays) * 100) : 0;

  const coverTrigger = h("button", {
    type: "button",
    class: "row-cover-btn",
    "aria-label": `Відтворити «${track.title}» — ${track.artist}`,
    onclick: (e) => {
      e.stopPropagation();
      play();
    },
  },
    trackCoverEl(track, "thumb", lfmFn),
  );

  const titleBtn = h("button", {
    type: "button",
    class: "row-title-btn",
    onclick: (e) => {
      e.stopPropagation();
      play();
    },
  },
    h("b", {}, track.title || track.artist),
    titleExtra,
  );

  const artistEl = track.artist
    ? h("span", {}, h("a", {
        class: "artist-link",
        href: artistHref(track.primaryArtist || track.artist),
        onclick: (e) => e.stopPropagation(),
      }, track.artist))
    : null;

  const row = h("li", {
    class: "row",
    "data-key": key(track.artist, track.title),
    onclick: (e) => {
      if (e.target.closest("a, button, .drag-handle")) return;
      play();
    },
  },
    dragHandle,
    rankNum,
    coverTrigger,
    h("div", { class: "meta" },
      titleBtn,
      artistEl,
    ),
    right ? h("span", { class: "tag" }, right) : null,
    queueNextBtn,
    queueAppendBtn,
    loveBtn,
    addPlBtn,
    ...extraActions,
    width ? h("i", { class: "bar", style: `--w:${width}%` }) : null,
  );

  return row;
};

// ── Shared Pagination ───────────────────────────────────────────────
export const renderPagination = (page, totalPages, makeHref, onNavigate = null) => {
  if (totalPages <= 1) return null;

  const nav = h("nav", { class: "pagination", "aria-label": "Сторінки" });

  const go = (p, e) => {
    if (onNavigate) {
      e.preventDefault();
      onNavigate(p);
    }
  };

  if (page > 1) {
    nav.append(h("a", { class: "page-btn", href: makeHref(page - 1), onclick: (e) => go(page - 1, e) }, "← Попередня"));
  }

  const pages = new Set([1, totalPages]);
  for (let i = Math.max(1, page - 2); i <= Math.min(totalPages, page + 2); i++) pages.add(i);
  const sorted = [...pages].sort((a, b) => a - b);

  let last = 0;
  for (const p of sorted) {
    if (p - last > 1) nav.append(h("span", { class: "page-dots" }, "…"));
    nav.append(h("a", {
      class: `page-btn${p === page ? " active" : ""}`,
      href: makeHref(p),
      ...(p === page ? { "aria-current": "page" } : {}),
      onclick: (e) => go(p, e),
    }, fmt.format(p)));
    last = p;
  }

  if (page < totalPages) {
    nav.append(h("a", { class: "page-btn", href: makeHref(page + 1), onclick: (e) => go(page + 1, e) }, "Наступна →"));
  }

  return nav;
};

// ── Pointer-based Drag-and-Drop Reorder (moveBefore + FLIP) ─────────
export const enableDragReorder = (listEl, {
  itemSelector = "li.row",
  handleSelector = ".drag-handle",
  onReorder,
} = {}) => {
  if (!listEl || typeof onReorder !== "function") return;
  let dragging = null;
  let startIndex = -1;
  let targetEl = null;
  let dropPos = null; // "before" | "after"
  let activePointerId = null;

  const clearMarkers = () => {
    listEl.querySelectorAll("[data-drop]").forEach((el) => el.removeAttribute("data-drop"));
  };

  const cleanup = () => {
    if (dragging) dragging.removeAttribute("data-dragging");
    clearMarkers();
    listEl.classList.remove("is-reordering");
    dragging = null;
    startIndex = -1;
    targetEl = null;
    dropPos = null;
    activePointerId = null;
  };

  listEl.addEventListener("pointerdown", (e) => {
    const handle = e.target.closest(handleSelector);
    if (!handle || !listEl.contains(handle)) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const item = handle.closest(itemSelector);
    if (!item || !listEl.contains(item)) return;

    e.preventDefault();
    const items = [...listEl.querySelectorAll(itemSelector)];
    startIndex = items.indexOf(item);
    if (startIndex < 0) return;

    dragging = item;
    activePointerId = e.pointerId;
    item.setAttribute("data-dragging", "true");
    listEl.classList.add("is-reordering");
    try { handle.setPointerCapture(e.pointerId); } catch {}
  });

  listEl.addEventListener("pointermove", (e) => {
    if (!dragging || e.pointerId !== activePointerId) return;
    const items = [...listEl.querySelectorAll(itemSelector)].filter((el) => el !== dragging);
    clearMarkers();
    targetEl = null;
    dropPos = null;
    if (!items.length) return;

    let best = null;
    for (const el of items) {
      const rect = el.getBoundingClientRect();
      const mid = rect.top + rect.height / 2;
      if (e.clientY <= mid) {
        best = { el, pos: "before" };
        break;
      }
    }
    if (!best) best = { el: items[items.length - 1], pos: "after" };
    targetEl = best.el;
    dropPos = best.pos;
    targetEl.setAttribute("data-drop", dropPos);
  });

  const finishDrag = (e) => {
    if (!dragging || e.pointerId !== activePointerId) return;
    const fromIdx = startIndex;
    const destEl = targetEl;
    const pos = dropPos;

    if (destEl && pos) {
      const all = [...listEl.querySelectorAll(itemSelector)];
      const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      const prevTops = reducedMotion ? null : new Map(all.map((el) => [el, el.getBoundingClientRect().top]));

      const insertBeforeNode = pos === "before" ? destEl : destEl.nextElementSibling;
      if ("moveBefore" in Element.prototype) {
        try {
          listEl.moveBefore(dragging, insertBeforeNode);
        } catch {
          if (insertBeforeNode) insertBeforeNode.before(dragging);
          else listEl.append(dragging);
        }
      } else {
        if (insertBeforeNode) insertBeforeNode.before(dragging);
        else listEl.append(dragging);
      }

      if (prevTops) {
        for (const el of all) {
          const oldTop = prevTops.get(el);
          const newTop = el.getBoundingClientRect().top;
          const dy = oldTop - newTop;
          if (Math.abs(dy) > 1) {
            el.animate(
              [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
              { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
            );
          }
        }
      }

      const afterItems = [...listEl.querySelectorAll(itemSelector)];
      const toIdx = afterItems.indexOf(dragging);
      cleanup();
      if (toIdx >= 0 && toIdx !== fromIdx) {
        onReorder(fromIdx, toIdx);
      }
      return;
    }

    cleanup();
  };

  listEl.addEventListener("pointerup", finishDrag);
  listEl.addEventListener("pointercancel", cleanup);
};
