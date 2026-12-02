import {
  $, h, fmt, ago, asArray, cover, toast, icon, trackCoverEl, artistHref, key,
  setTrackLoved, syncLovedTracks,
} from "./utils.js";
import { config, lfm, unloveTrack } from "./lastfm.js";
import { playList } from "./player.js";
import { createAddPlBtn, createPlaylist, addTrackToPlaylist } from "./playlists.js";
import { createTrackRow, renderPagination } from "./ui-shared.js";

const PAGE_LIMIT = 48;
let page = 1;
let totalPages = 1;
let totalTracks = 0;
let tracks = [];
let filterText = "";
let viewMode = localStorage.getItem("scrobble-deck:loved-view") || "list"; // 'list' | 'grid'

const normalizeLoved = (t) => ({
  artist: t.artist.name,
  title: t.name,
  img: cover(t.image),
  ts: t.date?.uts ? Number(t.date.uts) : null,
});

export const mountLovedView = (container) => {
  page = 1;
  tracks = [];
  filterText = "";

  container.innerHTML = "";

  const card = h("div", { class: "card subpage-card" });

  // Header toolbar
  const header = h("div", { class: "tabs-header" });
  const titleGroup = h("div", { style: "display:flex;align-items:center;gap:12px;" },
    h("h2", { style: "padding:0;margin:0;" }, "Улюблені пісні"),
    h("span", { id: "loved-count", style: "font-size:13px;color:var(--text-2);" }, "Завантаження…"),
  );

  const filterInput = h("input", {
    type: "search",
    class: "form-input",
    placeholder: "Фільтр на сторінці…",
    "aria-label": "Фільтр улюблених треків",
    style: "width:180px;padding:4px 10px;font-size:13px;",
    oninput: (e) => {
      filterText = e.target.value.toLowerCase().trim();
      renderContent();
    },
  });

  const actionsGroup = h("div", { style: "display:flex;align-items:center;gap:8px;margin-left:auto;flex-wrap:wrap;" });

  const viewSwitch = h("div", { class: "view-switch" },
    h("button", {
      type: "button",
      class: viewMode === "list" ? "active" : "",
      title: "Список",
      "aria-label": "Список",
      onclick: () => switchView("list"),
    }, h("svg", { class: "i" }, h("use", { href: "#i-list" }))),
    h("button", {
      type: "button",
      class: viewMode === "grid" ? "active" : "",
      title: "Сітка",
      "aria-label": "Сітка",
      onclick: () => switchView("grid"),
    }, h("svg", { class: "i" }, h("use", { href: "#i-grid" }))),
  );

  const exportPlBtn = h("button", {
    type: "button",
    class: "btn sm",
    title: "Зберегти поточний список у локальний плейлист",
    onclick: () => {
      if (!tracks.length) return;
      const pl = createPlaylist(`Улюблені (${new Date().toLocaleDateString("uk-UA")})`, "Збережено з Last.fm Loved");
      tracks.forEach((t) => addTrackToPlaylist(pl.id, t));
      toast(`Створено плейлист «${pl.title}» (${tracks.length} треків)`);
    },
  }, icon("playlist-add"), "У плейлист");

  const playAllBtn = h("button", {
    type: "button",
    class: "btn accent sm",
    onclick: () => tracks.length && playList(tracks, 0),
  }, icon("play"), "Грати всі");

  actionsGroup.append(filterInput, viewSwitch, exportPlBtn, playAllBtn);
  header.append(titleGroup, actionsGroup);

  const contentBox = h("div", { id: "loved-content-box" });
  const paginationHost = h("div", { id: "loved-pagination" });

  card.append(header, contentBox, paginationHost);
  container.append(card);

  const switchView = (mode) => {
    viewMode = mode;
    localStorage.setItem("scrobble-deck:loved-view", mode);
    for (const b of viewSwitch.children) {
      b.classList.toggle("active", b.title === (mode === "list" ? "Список" : "Сітка"));
    }
    renderContent();
  };

  const handleUnlove = async (t, e) => {
    e?.stopPropagation?.();
    if (!config.authorized) return toast("Потрібна авторизація Last.fm у налаштуваннях");
    try {
      await unloveTrack(t.artist, t.title);
      setTrackLoved(t.artist, t.title, false);
      tracks = tracks.filter((x) => key(x.artist, x.title) !== key(t.artist, t.title));
      totalTracks = Math.max(0, totalTracks - 1);
      $("#loved-count") && ($("#loved-count").textContent = `${fmt.format(totalTracks)} треків`);
      toast(`«${t.title}» видалено з улюблених`);
      renderContent();
    } catch (err) {
      toast(`Помилка: ${err.message}`);
    }
  };

  const renderContent = () => {
    const visible = filterText
      ? tracks.filter((t) => t.title.toLowerCase().includes(filterText) || t.artist.toLowerCase().includes(filterText))
      : tracks;

    if (!visible.length) {
      contentBox.replaceChildren(h("p", { class: "empty" }, filterText ? "За фільтром нічого не знайдено" : "Улюблених треків не знайдено"));
      return;
    }

    if (viewMode === "list") {
      const ul = h("ul", { class: "list" });
      ul.append(...visible.map((t, i) => {
        const unloveBtn = h("button", {
          type: "button",
          class: "btn icon btn-remove-track",
          title: "Видалити з улюблених",
          "aria-label": `Видалити «${t.title}» з улюблених`,
          onclick: (e) => handleUnlove(t, e),
        }, icon("trash"));

        return createTrackRow(t, i, visible, {
          isRecent: true,
          createPlaylistBtn: createAddPlBtn,
          extraActions: [unloveBtn],
        });
      }));
      contentBox.replaceChildren(ul);
    } else {
      const grid = h("div", { class: "grid-tracks" });
      grid.append(...visible.map((t, i) => {
        const play = () => playList(visible, i);
        const thumbEl = trackCoverEl(t, "grid-track-thumb", lfm);
        const addPlBtn = createAddPlBtn(t, "btn icon sm btn-add-pl");
        const unloveBtn = h("button", {
          type: "button",
          class: "btn icon sm btn-remove-track",
          title: "Видалити з улюблених",
          onclick: (e) => handleUnlove(t, e),
        }, icon("trash"));

        return h("div", {
          class: "grid-track-card",
          "data-key": key(t.artist, t.title),
          onclick: (e) => { if (!e.target.closest("a, button")) play(); },
        },
          h("button", { type: "button", class: "grid-track-thumb-wrap", "aria-label": `Грати ${t.title}`, onclick: play },
            thumbEl,
            h("div", { class: "grid-track-play-btn" }, icon("play")),
          ),
          h("div", { class: "grid-track-info" },
            h("b", { title: t.title }, t.title),
            h("span", {}, h("a", {
              class: "artist-link",
              href: artistHref(t.artist),
            }, t.artist)),
          ),
          h("div", { class: "grid-track-bottom" },
            t.ts ? h("span", { class: "tag" }, ago(t.ts)) : h("span", {}),
            h("div", { style: "display:flex;gap:4px;align-items:center;" }, addPlBtn, unloveBtn),
          ),
        );
      }));
      contentBox.replaceChildren(grid);
    }
  };

  const updatePagination = () => {
    const pager = renderPagination(page, totalPages, (p) => `#/loved?page=${p}`, (nextPage) => {
      page = nextPage;
      loadPage();
      $("#view-sub")?.scrollTo({ top: 0, behavior: "smooth" });
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    paginationHost.replaceChildren(...(pager ? [pager] : []));
  };

  const loadPage = async () => {
    contentBox.replaceChildren(h("p", { class: "empty" }, "Завантаження…"));
    try {
      const data = await lfm("user.getLovedTracks", { limit: PAGE_LIMIT, page });
      const attr = data.lovedtracks?.["@attr"] || {};
      totalPages = Number(attr.totalPages || 1);
      totalTracks = Number(attr.total || 0);
      tracks = asArray(data.lovedtracks?.track).map(normalizeLoved);
      syncLovedTracks(tracks, page === 1 && totalPages === 1);

      $("#loved-count") && ($("#loved-count").textContent = `${fmt.format(totalTracks)} треків (сторінка ${page} з ${totalPages})`);
      renderContent();
      updatePagination();
    } catch (err) {
      contentBox.replaceChildren(h("p", { class: "empty" }, err.message));
      toast(err.message);
    }
  };

  if (!config.user || !config.lfmKey) {
    contentBox.replaceChildren(
      h("p", { class: "empty" }, "Налаштуй ім'я користувача та API key у налаштуваннях"),
    );
  } else {
    loadPage();
  }
};
