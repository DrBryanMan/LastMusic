import {
  $, h, fmt, ago, asArray, toast, icon, trackCoverEl, artistHref, key,
  readJSON, writeJSON, isTrackLoved, setTrackLoved, shuffle,
} from "./utils.js";
import { config, lfm, loveTrack, unloveTrack } from "./lastfm.js";
import { playList } from "./player.js";
import {
  getSpotifyConfig,
  getSpotifyUserPlaylists,
  getSpotifyPlaylistTracks,
  getSpotifyPlaylist,
  searchSpotifyPlaylists,
  extractSpotifyPlaylistId,
  createSpotifyPlaylist,
  updateSpotifyPlaylistDetails,
  addTracksToSpotifyPlaylist,
  removeTracksFromSpotifyPlaylist,
  replaceSpotifyPlaylistTracks,
  searchSpotifyTrack,
  startSpotifyAuth,
} from "./spotify.js";

const LS_PLAYLISTS = "scrobble-deck:playlists";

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
// Map: trackKey -> Set of playlist titles
const trackPlaylistIndex = new Map();
let indexInitialized = false;

export const refreshTrackPlaylistIndex = () => {
  trackPlaylistIndex.clear();
  indexInitialized = true;
  const playlists = getPlaylists();
  for (const pl of playlists) {
    for (const t of pl.tracks || []) {
      if (!t.artist || !t.title) continue;
      const k = key(t.artist, t.title);
      if (!trackPlaylistIndex.has(k)) {
        trackPlaylistIndex.set(k, new Set());
      }
      trackPlaylistIndex.get(k).add(pl.title);
    }
  }
};

const ensureTrackPlaylistIndex = () => {
  if (!indexInitialized) refreshTrackPlaylistIndex();
};

const formatPlBtnTitle = (names) => (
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
  document.querySelectorAll(".btn-add-pl, .now-playlist-btn").forEach((btn) => {
    const k = btn.dataset?.key || btn.closest("[data-key]")?.dataset?.key;
    if (!k) return;
    const names = Array.from(trackPlaylistIndex.get(k) || []);
    const inAny = names.length > 0;
    btn.classList.toggle("in-playlist", inAny);
    btn.title = formatPlBtnTitle(names);
  });
};

export const createAddPlBtn = (track, cls = "btn icon btn-add-pl") => {
  const names = getTrackPlaylistNames(track?.artist, track?.title);
  const inPlaylists = names.length > 0;
  const trackKey = track?.artist && track?.title ? key(track.artist, track.title) : null;
  const props = {
    type: "button",
    class: `${cls}${inPlaylists ? " in-playlist" : ""}`,
    title: formatPlBtnTitle(names),
    onclick: (e) => {
      e.stopPropagation();
      openAddToPlaylistModal(track);
    },
  };
  if (trackKey) props["data-key"] = trackKey;

  return h("button", props, h("svg", { class: "i" }, h("use", { href: "#i-playlist-add" })));
};

// ── Playlists Storage & CRUD ─────────────────────────────────────────
export const getPlaylists = () => {
  return readJSON(LS_PLAYLISTS, []);
};

export const savePlaylists = (playlists) => {
  writeJSON(LS_PLAYLISTS, playlists);
  updateTrackPlaylistButtons();
};

export const getPlaylist = (id) => {
  return getPlaylists().find((p) => p.id === id) || null;
};

export const createPlaylist = (title, description = "", origin = "local", spotifyData = {}) => {
  const playlists = getPlaylists();
  const newPl = {
    id: "pl_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
    title: (title || "").trim() || "Мій плейлист",
    description: (description || "").trim(),
    origin: origin, // "local" | "spotify"
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...spotifyData,
    tracks: [],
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

  // Синхронізація назви/опису в Spotify, якщо це плейлист Spotify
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

export const addTrackToPlaylist = (playlistId, track) => {
  const playlists = getPlaylists();
  const pl = playlists.find((p) => p.id === playlistId);
  if (!pl) return { success: false, error: "Плейлист не знайдено" };

  const trackKey = key(track.artist, track.title);
  const alreadyExists = pl.tracks.some((t) => key(t.artist, t.title) === trackKey);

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

  // Фонова синхронізація додавання треку в Spotify
  if (pl.origin === "spotify" && pl.spotifyId) {
    syncAddTrackToSpotify(pl, newTrack);
  }

  return { success: true, alreadyExists, playlist: pl };
};

export const removeTrackFromPlaylist = (playlistId, trackIndex) => {
  const playlists = getPlaylists();
  const pl = playlists.find((p) => p.id === playlistId);
  if (!pl || !pl.tracks[trackIndex]) return false;
  const [removedTrack] = pl.tracks.splice(trackIndex, 1);
  pl.updatedAt = Date.now();
  savePlaylists(playlists);

  // Фонова синхронізація видалення треку в Spotify
  if (pl.origin === "spotify" && pl.spotifyId && removedTrack?.spotifyUri) {
    removeTracksFromSpotifyPlaylist(pl.spotifyId, [removedTrack.spotifyUri])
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

  // Синхронізація нового порядку у Spotify
  if (pl.origin === "spotify" && pl.spotifyId) {
    const uris = pl.tracks.map((t) => t.spotifyUri).filter(Boolean);
    if (uris.length > 0) {
      replaceSpotifyPlaylistTracks(pl.spotifyId, uris)
        .catch((err) => console.warn("Spotify sync reorder error:", err));
    }
  }

  return true;
};

// ── Spotify Background Sync Helpers ──────────────────────────────────
const syncAddTrackToSpotify = async (playlist, track) => {
  const spCfg = getSpotifyConfig();
  if (!spCfg.connected || !playlist.spotifyId) return;

  try {
    let uri = track.spotifyUri;
    if (!uri) {
      const match = await searchSpotifyTrack(track.artist, track.title);
      if (match?.spotifyUri) {
        uri = match.spotifyUri;
        track.spotifyUri = uri;
        if (!track.img && match.img) track.img = match.img;
        savePlaylists(getPlaylists());
      }
    }
    if (uri) {
      await addTracksToSpotifyPlaylist(playlist.spotifyId, [uri]);
    }
  } catch (err) {
    console.warn("Spotify sync add error:", err);
  }
};

export const syncPlaylistFromSpotify = async (playlist) => {
  if (!playlist.spotifyId) return;
  toast(`Синхронізація «${playlist.title}» зі Spotify… ⏳`);
  try {
    const tracks = await getSpotifyPlaylistTracks(playlist.spotifyId);
    playlist.tracks = tracks;
    playlist.spotifySyncedAt = Date.now();
    playlist.updatedAt = Date.now();
    const playlists = getPlaylists();
    const idx = playlists.findIndex((p) => p.id === playlist.id);
    if (idx !== -1) playlists[idx] = playlist;
    savePlaylists(playlists);
    toast(`«${playlist.title}» синхронізовано! (${tracks.length} треків) 🟢`);
    return playlist;
  } catch (err) {
    toast(`Помилка синхронізації: ${err.message}`);
    throw err;
  }
};

export const exportPlaylistToSpotify = async (playlist) => {
  const spCfg = getSpotifyConfig();
  if (!spCfg.connected) {
    toast("Спочатку підключіть Spotify у налаштуваннях");
    return;
  }

  toast(`Створення плейлиста «${playlist.title}» у Spotify… ⏳`);
  try {
    const created = await createSpotifyPlaylist(
      playlist.title,
      playlist.description || "Створено у LastMusic",
      false,
    );

    playlist.origin = "spotify";
    playlist.spotifyId = created.id;
    playlist.spotifyUri = created.uri;
    playlist.spotifySnapshotId = created.snapshot_id;
    playlist.spotifySyncedAt = Date.now();

    toast(`Пошук та зіставлення треків у Spotify… ⏳`);
    const uris = [];
    for (const t of playlist.tracks) {
      let u = t.spotifyUri;
      if (!u) {
        const match = await searchSpotifyTrack(t.artist, t.title);
        if (match?.spotifyUri) {
          u = match.spotifyUri;
          t.spotifyUri = u;
          if (!t.img && match.img) t.img = match.img;
        }
      }
      if (u) uris.push(u);
    }

    if (uris.length > 0) {
      await addTracksToSpotifyPlaylist(created.id, uris);
    }

    savePlaylists(getPlaylists());
    toast(`«${playlist.title}» експортовано у Spotify! 🟢 (${uris.length}/${playlist.tracks.length} треків додано)`);
    return playlist;
  } catch (err) {
    toast(`Помилка експорту у Spotify: ${err.message}`);
    throw err;
  }
};

// ── Cover Generator (2x2 Mosaic or Single or Note Placeholder) ───────
export const createPlaylistCoverEl = (playlist, className = "playlist-cover-wrap") => {
  const wrap = h("div", { class: className });
  const tracksWithImg = (playlist?.tracks || []).filter((t) => t.img);

  const uniqueImgs = [...new Set(tracksWithImg.map((t) => t.img))];
  if (uniqueImgs.length >= 4) {
    const mosaic = h("div", { class: "playlist-mosaic" },
      ...uniqueImgs.slice(0, 4).map((src) => h("img", { src, alt: "", loading: "lazy" }))
    );
    wrap.append(mosaic);
    return wrap;
  }

  if (tracksWithImg.length > 0) {
    wrap.append(h("img", { class: "playlist-cover-single", src: tracksWithImg[0].img, alt: "", loading: "lazy" }));
    return wrap;
  }

  if (playlist?.tracks?.length > 0) {
    const first = playlist.tracks[0];
    const el = trackCoverEl(first, "playlist-cover-single", lfm);
    wrap.append(el);
    return wrap;
  }

  wrap.append(h("div", { class: "playlist-cover-ph" }, icon("playlist")));
  return wrap;
};

// ── Global "Add to Playlist" Dialog ──────────────────────────────────
export const openAddToPlaylistModal = (track) => {
  if (!track || !track.artist || !track.title) {
    toast("Неможливо додати порожній трек");
    return;
  }

  document.getElementById("playlist-picker-dialog")?.remove();

  const dialog = h("dialog", { class: "playlist-dialog", id: "playlist-picker-dialog" });

  const closeDialog = () => {
    dialog.close();
    dialog.remove();
  };

  const header = h("div", { class: "dialog-header" },
    h("h3", {}, "Додати до плейлиста"),
  );

  const thumbEl = trackCoverEl(track, "picker-track-thumb", lfm);
  const trackPreview = h("div", { class: "picker-track-preview" },
    thumbEl,
    h("div", { class: "picker-track-meta" },
      h("strong", {}, track.title),
      h("span", {}, track.artist),
    ),
  );

  let playlists = getPlaylists();
  let filterQuery = "";
  const listContainer = h("div", { class: "picker-list" });

  const renderList = () => {
    playlists = getPlaylists();
    const filtered = playlists.filter((p) =>
      p.title.toLowerCase().includes(filterQuery.toLowerCase())
    );

    if (!filtered.length) {
      listContainer.replaceChildren(
        h("div", { class: "picker-empty" },
          playlists.length === 0
            ? "У вас ще немає плейлистів. Створіть перший нижче!"
            : "Плейлистів за таким запитом не знайдено"
        ),
      );
      return;
    }

    const trackK = key(track.artist, track.title);
    listContainer.replaceChildren(...filtered.map((pl) => {
      const inPlaylist = pl.tracks.some((t) => key(t.artist, t.title) === trackK);
      const coverEl = createPlaylistCoverEl(pl, "picker-item-cover");

      const originBadge = pl.origin === "spotify"
        ? h("span", { class: "badge-origin spotify", style: "font-size:10px;padding:1px 5px;" }, icon("spotify"), "Spotify")
        : h("span", { class: "badge-origin local", style: "font-size:10px;padding:1px 5px;" }, "Локальний");

      const infoEl = h("div", { class: "picker-item-info" },
        h("div", { style: "display:flex;align-items:center;gap:6px;" },
          h("b", {}, pl.title),
          originBadge,
        ),
        h("span", {}, `${pl.tracks.length} ${formatTrackCount(pl.tracks.length)}`),
      );

      let actionEl;
      if (inPlaylist) {
        actionEl = h("div", { style: "display:flex;align-items:center;gap:6px;" },
          h("span", { class: "picker-badge-in" }, "✓ Вже є"),
          h("button", {
            type: "button",
            class: "btn sm",
            title: "Прибрати з цього плейлиста",
            style: "color:var(--text-3);padding:2px 8px;font-size:11px;",
            onmouseenter: (e) => { e.currentTarget.style.color = "#f43f5e"; },
            onmouseleave: (e) => { e.currentTarget.style.color = "var(--text-3)"; },
            onclick: (e) => {
              e.stopPropagation();
              const idx = pl.tracks.findIndex((t) => key(t.artist, t.title) === trackK);
              if (idx !== -1) {
                removeTrackFromPlaylist(pl.id, idx);
                toast(`«${track.title}» видалено з «${pl.title}»`);
                renderList();
              }
            },
          }, "Прибрати"),
        );
      } else {
        actionEl = h("span", { class: "picker-badge-add" }, "+");
      }

      return h("div", {
        class: "picker-item" + (inPlaylist ? " in-playlist" : ""),
        onclick: () => {
          if (!inPlaylist) {
            addTrackToPlaylist(pl.id, track);
            toast(`«${track.title}» додано до «${pl.title}»! 🎵`);
            closeDialog();
          }
        },
      },
        coverEl,
        infoEl,
        actionEl,
      );
    }));
  };

  renderList();

  const searchInput = playlists.length >= 4 ? h("input", {
    type: "search",
    placeholder: "Пошук плейлиста…",
    class: "picker-search",
    oninput: (e) => {
      filterQuery = e.target.value;
      renderList();
    },
  }) : null;

  const newNameInput = h("input", {
    type: "text",
    placeholder: "Назва нового плейлиста…",
    class: "picker-new-input",
    onkeydown: (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        createAndAdd();
      }
    },
  });

  const createAndAdd = () => {
    const title = newNameInput.value.trim();
    if (!title) {
      newNameInput.focus();
      return;
    }
    const newPl = createPlaylist(title);
    addTrackToPlaylist(newPl.id, track);
    toast(`Створено плейлист «${title}» та додано трек! ✨`);
    closeDialog();
  };

  const createBtn = h("button", {
    type: "button",
    class: "btn accent sm",
    onclick: createAndAdd,
  }, icon("plus"), "Створити й додати");

  const newSection = h("div", { class: "picker-new-section" },
    h("span", { class: "picker-new-label" }, "Або створи новий плейлист:"),
    h("div", { style: "display:flex;gap:8px;" },
      newNameInput,
      createBtn,
    ),
  );

  const footer = h("div", { class: "dialog-footer btns" },
    h("button", {
      type: "button",
      class: "btn",
      onclick: closeDialog,
    }, "Закрити"),
  );

  dialog.append(header, trackPreview, ...(searchInput ? [searchInput] : []), listContainer, newSection, footer);
  document.body.append(dialog);

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeDialog();
  });
  dialog.showModal();
};

// ── Spotify Import Modal ─────────────────────────────────────────────
export const openSpotifyImportModal = async (onImported) => {
  const spCfg = getSpotifyConfig();
  if (!spCfg.connected) {
    // Show prompt to connect in settings
    document.getElementById("spotify-notice-dialog")?.remove();
    const noticeDialog = h("dialog", { class: "playlist-dialog", id: "spotify-notice-dialog" });
    const closeNotice = () => { noticeDialog.close(); noticeDialog.remove(); };

    noticeDialog.append(
      h("div", { style: "text-align:center;padding:12px 6px;" },
        h("svg", { class: "i", style: "width:48px;height:48px;color:#1ed760;fill:currentColor;margin-bottom:12px;" },
          h("use", { href: "#i-spotify" }),
        ),
        h("h3", { style: "margin:0 0 8px;" }, "Spotify не підключено"),
        h("p", { style: "color:var(--text-2);font-size:13px;line-height:1.5;margin:0 0 16px;" },
          "Щоб імпортувати плейлисти зі Spotify, спочатку відкрийте «Налаштування» та підключіть ваш акаунт Spotify за допомогою Client ID."
        ),
        h("div", { class: "btns", style: "justify-content:center;" },
          h("button", { type: "button", class: "btn", onclick: closeNotice }, "Зрозуміло"),
          h("button", {
            type: "button",
            class: "btn accent",
            onclick: () => {
              closeNotice();
              document.getElementById("open-settings")?.click();
            },
          }, "Відкрити налаштування"),
        ),
      ),
    );
    document.body.append(noticeDialog);
    noticeDialog.showModal();
    return;
  }

  document.getElementById("spotify-import-dialog")?.remove();
  const dialog = h("dialog", { class: "spotify-import-dialog", id: "spotify-import-dialog" });

  const closeDialog = () => {
    dialog.close();
    dialog.remove();
  };

  const header = h("div", { class: "dialog-header" },
    h("div", { style: "display:flex;align-items:center;gap:8px;" },
      h("svg", { class: "i", style: "width:22px;height:22px;color:#1ed760;fill:currentColor;" }, h("use", { href: "#i-spotify" })),
      h("h3", { style: "margin:0;" }, "Імпорт плейлистів зі Spotify"),
    ),
    h("button", { class: "btn icon sm", onclick: closeDialog }, "✕"),
  );

  const searchInput = h("input", {
    type: "search",
    placeholder: "🔍 Фільтр за назвою або посилання open.spotify.com...",
    autocomplete: "off",
  });

  const searchBox = h("div", { class: "spotify-import-search-box" },
    searchInput,
  );

  const statusLabel = h("div", {
    style: "display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--text-2);margin:4px 0 10px;",
  },
    h("span", { id: "spotify-pl-counter" }, "Завантаження медіатеки Spotify…"),
    h("button", {
      type: "button",
      class: "btn sm",
      style: "font-size:11px;padding:2px 8px;",
      onclick: () => loadPlaylists(),
    }, "⟳ Оновити список"),
  );

  const listContainer = h("div", { class: "spotify-import-list" },
    h("p", { class: "empty", style: "text-align:center;padding:24px;" }, "Завантаження плейлистів зі Spotify… ⏳"),
  );

  const footer = h("div", { class: "dialog-footer btns" },
    h("button", { type: "button", class: "btn", onclick: closeDialog }, "Закрити"),
  );

  dialog.append(header, searchBox, statusLabel, listContainer, footer);
  document.body.append(dialog);

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeDialog();
  });
  dialog.showModal();

  let userPlaylists = [];

  const createPlaylistItemEl = (spPl) => {
    const currentPls = getPlaylists();
    const alreadyImported = currentPls.some((p) => p.spotifyId === spPl.id);
    const imgUrl = spPl.images?.[0]?.url || null;
    const thumbEl = imgUrl
      ? h("img", { class: "spotify-import-thumb", src: imgUrl, alt: "" })
      : h("div", { class: "spotify-import-thumb ph" }, icon("note"));

    const importBtn = h("button", {
      type: "button",
      class: alreadyImported ? "btn sm" : "btn btn-spotify sm",
      disabled: alreadyImported || undefined,
      onclick: async () => {
        importBtn.disabled = true;
        importBtn.textContent = "Завантаження…";
        try {
          toast(`Завантаження треків з «${spPl.name}»… ⏳`);
          const tracks = await getSpotifyPlaylistTracks(spPl.id);
          const newPl = {
            id: "pl_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
            title: spPl.name,
            description: spPl.description || "",
            origin: "spotify",
            spotifyId: spPl.id,
            spotifyUri: spPl.uri || `spotify:playlist:${spPl.id}`,
            spotifySnapshotId: spPl.snapshot_id || null,
            spotifySyncedAt: Date.now(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
            tracks,
          };
          const pls = getPlaylists();
          pls.unshift(newPl);
          savePlaylists(pls);
          importBtn.className = "btn sm";
          importBtn.textContent = "✓ Імпортовано";
          toast(`Плейлист «${spPl.name}» успішно імпортовано! 🟢 (${tracks.length} треків)`);
          if (onImported) onImported();
        } catch (err) {
          importBtn.disabled = false;
          importBtn.className = "btn btn-spotify sm";
          importBtn.textContent = "Імпортувати";
          toast(`Помилка імпорту: ${err.message}`);
        }
      },
    }, alreadyImported ? "✓ Вже є" : "Імпортувати");

    const trackCount = spPl.tracks?.total !== undefined ? spPl.tracks.total : (spPl.tracks?.length || 0);

    return h("div", { class: "spotify-import-item" },
      thumbEl,
      h("div", { class: "spotify-import-info" },
        h("b", {}, spPl.name),
        h("span", {}, `${trackCount} треків · ${spPl.owner?.display_name || "Spotify"}`),
      ),
      importBtn,
    );
  };

  const renderUserList = () => {
    const rawInput = searchInput.value.trim();
    const plId = extractSpotifyPlaylistId(rawInput);
    if (plId) {
      renderDirectPlaylist(plId);
      return;
    }

    const query = rawInput.toLowerCase();
    let filtered = userPlaylists;
    if (query) {
      filtered = userPlaylists.filter((p) => p.name?.toLowerCase().includes(query));
    }

    const counterEl = document.getElementById("spotify-pl-counter");
    if (counterEl) {
      counterEl.textContent = query
        ? `Знайдено за назвою «${rawInput}»: ${filtered.length} з ${userPlaylists.length}`
        : `Плейлисти у вашій медіатеці Spotify (${userPlaylists.length}):`;
    }

    if (!userPlaylists.length) {
      listContainer.replaceChildren(
        h("div", { style: "text-align:center;padding:24px;line-height:1.6;" },
          h("p", { class: "empty", style: "margin:0 0 10px;" }, "У вашій медіатеці Spotify не знайдено плейлистів"),
          h("p", { style: "font-size:12px;color:var(--text-3);margin:0;" },
            "💡 Відкрийте будь-який плейлист у Spotify і натисніть «+ Додати до медіатеки», після чого натисніть кнопку «⟳ Оновити список» вище."
          ),
        ),
      );
      return;
    }

    if (!filtered.length) {
      listContainer.replaceChildren(
        h("div", { style: "text-align:center;padding:24px;line-height:1.6;" },
          h("p", { class: "empty", style: "margin:0 0 10px;" }, `У вашій медіатеці не знайдено плейлиста з назвою «${rawInput}»`),
          h("p", { style: "font-size:12px;color:var(--text-3);margin:0;" },
            "💡 Якщо цей плейлист ще не у вашій медіатеці, знайдіть його у Spotify та додайте до себе (натисніть «+»), або вставте пряме посилання на нього сюди."
          ),
        ),
      );
      return;
    }

    listContainer.replaceChildren(...filtered.map(createPlaylistItemEl));
  };

  const renderDirectPlaylist = async (playlistId) => {
    listContainer.replaceChildren(
      h("p", { class: "empty", style: "text-align:center;padding:24px;" }, "Завантаження інформації про плейлист за посиланням… ⏳"),
    );
    try {
      const directPl = await getSpotifyPlaylist(playlistId);
      if (!directPl || !directPl.name) {
        listContainer.replaceChildren(
          h("p", { class: "empty", style: "text-align:center;padding:24px;color:#f43f5e;" }, "Не вдалося отримати плейлист за цим посиланням або ID"),
        );
        return;
      }
      const label = h("div", { style: "font-size:12px;color:#1ed760;font-weight:600;margin-bottom:6px;" }, "🔗 Знайдено за посиланням:");
      const itemEl = createPlaylistItemEl(directPl);
      listContainer.replaceChildren(label, itemEl);
    } catch (err) {
      listContainer.replaceChildren(
        h("div", { style: "padding:20px;text-align:center;line-height:1.5;" },
          h("p", { style: "color:#f43f5e;margin-bottom:8px;" }, `Не вдалося завантажити: ${err.message}`),
          h("p", { style: "font-size:12px;color:var(--text-3);" },
            "💡 У режимі розробника Spotify дозволяє доступ лише до ваших власних плейлистів. Додайте цей плейлист у свою медіатеку у додатку Spotify (натисніть «+»), і він з'явиться у списку!"
          ),
        ),
      );
    }
  };

  const loadPlaylists = async () => {
    listContainer.replaceChildren(
      h("p", { class: "empty", style: "text-align:center;padding:24px;" }, "Завантаження плейлистів зі Spotify… ⏳"),
    );
    try {
      userPlaylists = await getSpotifyUserPlaylists();
      renderUserList();
    } catch (err) {
      const counterEl = document.getElementById("spotify-pl-counter");
      if (counterEl) counterEl.textContent = "Помилка доступу до медіатеки Spotify";
      const is403 = String(err.message).includes("403");
      listContainer.replaceChildren(
        h("div", { style: "padding:16px;text-align:left;color:var(--text-2);font-size:13px;line-height:1.55;" },
          h("p", { style: "color:#f43f5e;font-weight:600;margin:0 0 10px;" }, `Помилка завантаження плейлистів: ${err.message}`),
          is403 ? h("div", { style: "background:var(--subtle);padding:12px;border-radius:8px;margin-bottom:14px;border:1px solid var(--stroke);" },
            h("div", { style: "font-weight:600;color:var(--text);margin-bottom:6px;" }, "Чому Spotify повертає 403 Forbidden для /me/playlists:"),
            h("ol", { style: "margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;" },
              h("li", {}, "Перейдіть у ", h("a", { href: "https://developer.spotify.com/dashboard", target: "_blank", rel: "noopener", style: "color:#1ed760;" }, "Spotify Developer Dashboard"), " → ваш додаток → вкладка ", h("b", {}, "User Management"), " та додайте туди ім'я і точний ", h("b", {}, "Email"), " вашого акаунта Spotify."),
              h("li", {}, "З березня 2026 року Spotify вимагає наявність активної підписки ", h("b", {}, "Spotify Premium"), " на акаунті власника тестового додатку (Development Mode). На безкоштовному плані Free Spotify блокує всі запити до Web API кодом 403."),
              h("li", {}, "Після додавання користувача в User Management натисніть кнопку нижче, щоб переавторизуватись і отримати новий токен:"),
            ),
          ) : null,
          h("div", { style: "text-align:center;" },
            h("button", {
              type: "button",
              class: "btn btn-spotify sm",
              onclick: () => startSpotifyAuth().catch((e) => toast(e.message)),
            }, "Авторизуватись у Spotify знову"),
          ),
        ),
      );
    }
  };

  searchInput.addEventListener("input", () => {
    renderUserList();
  });

  await loadPlaylists();
};

// ── Create Playlist Dialog ───────────────────────────────────────────
export const openCreatePlaylistModal = (onDone) => {
  document.getElementById("playlist-create-dialog")?.remove();

  const dialog = h("dialog", { class: "playlist-dialog", id: "playlist-create-dialog" });

  const closeDialog = () => {
    dialog.close();
    dialog.remove();
  };

  const titleInput = h("input", {
    type: "text",
    placeholder: "Наприклад: Найкращий рок, Чілвечір…",
    required: true,
  });

  const descTextarea = h("textarea", {
    class: "dialog-textarea",
    placeholder: "Короткий опис або настрій плейлиста (необов'язково)",
    rows: 3,
  });

  const submit = (e) => {
    e?.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      titleInput.focus();
      return;
    }
    const newPl = createPlaylist(title, descTextarea.value, "local");
    toast(`Плейлист «${newPl.title}» створено! 🎉`);
    closeDialog();
    if (onDone) onDone(newPl);
  };

  const form = h("form", { onsubmit: submit },
    h("h3", {}, "Створити новий плейлист"),
    h("label", {}, "Назва плейлиста", titleInput),
    h("label", { style: "margin-top:12px;" }, "Опис", descTextarea),
    h("div", { class: "btns", style: "margin-top:16px;" },
      h("button", { type: "button", class: "btn", onclick: closeDialog }, "Скасувати"),
      h("button", { type: "submit", class: "btn accent" }, "Створити"),
    ),
    h("div", { style: "margin-top:14px;text-align:center;font-size:12px;color:var(--text-3);" },
      "Хочете завантажити готовий? ",
      h("a", {
        href: "#",
        style: "color:#1ed760;text-decoration:underline;cursor:pointer;",
        onclick: (e) => {
          e.preventDefault();
          closeDialog();
          openSpotifyImportModal(onDone);
        },
      }, "Імпортувати зі Spotify"),
    ),
  );

  dialog.append(form);
  document.body.append(dialog);

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeDialog();
  });
  dialog.showModal();
  setTimeout(() => titleInput.focus(), 50);
};

// ── Edit Playlist Dialog ─────────────────────────────────────────────
export const openEditPlaylistModal = (playlist, onDone) => {
  document.getElementById("playlist-edit-dialog")?.remove();

  const dialog = h("dialog", { class: "playlist-dialog", id: "playlist-edit-dialog" });

  const closeDialog = () => {
    dialog.close();
    dialog.remove();
  };

  const titleInput = h("input", {
    type: "text",
    value: playlist.title,
    required: true,
  });

  const descTextarea = h("textarea", {
    class: "dialog-textarea",
    placeholder: "Короткий опис або настрій плейлиста",
    rows: 3,
  });
  descTextarea.value = playlist.description || "";

  const submit = (e) => {
    e?.preventDefault();
    const title = titleInput.value.trim();
    if (!title) {
      titleInput.focus();
      return;
    }
    const updated = updatePlaylist(playlist.id, {
      title,
      description: descTextarea.value.trim(),
    });
    toast(`Плейлист «${updated.title}» оновлено! ✅`);
    closeDialog();
    if (onDone) onDone(updated);
  };

  const form = h("form", { onsubmit: submit },
    h("h3", {}, "Редагувати плейлист"),
    h("label", {}, "Назва плейлиста", titleInput),
    h("label", { style: "margin-top:12px;" }, "Опис", descTextarea),
    h("div", { class: "btns", style: "margin-top:16px;" },
      h("button", { type: "button", class: "btn", onclick: closeDialog }, "Скасувати"),
      h("button", { type: "submit", class: "btn accent" }, "Зберегти"),
    ),
  );

  dialog.append(form);
  document.body.append(dialog);

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeDialog();
  });
  dialog.showModal();
};

// ── Export & Import Playlists ────────────────────────────────────────
export const exportPlaylistsJSON = () => {
  const playlists = getPlaylists();
  const blob = new Blob([JSON.stringify(playlists, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `lastmusic-playlists-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast("Плейлисти експортовано у файл");
};

export const importPlaylistsJSON = (file, onSuccess) => {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const data = JSON.parse(e.target.result);
      if (!Array.isArray(data)) {
        throw new Error("Невірний формат файлу (очікувався список плейлистів)");
      }
      const existing = getPlaylists();
      const existingIds = new Set(existing.map((p) => p.id));
      let importedCount = 0;
      for (const pl of data) {
        if (!pl.title) continue;
        if (!pl.id || existingIds.has(pl.id)) {
          pl.id = "pl_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
        }
        if (!pl.origin) pl.origin = pl.spotifyId ? "spotify" : "local";
        existing.push(pl);
        existingIds.add(pl.id);
        importedCount++;
      }
      savePlaylists(existing);
      toast(`Успішно імпортовано ${importedCount} ${formatPlaylistCount(importedCount)}! ✅`);
      if (onSuccess) onSuccess();
    } catch (err) {
      toast(`Помилка імпорту: ${err.message}`);
    }
  };
  reader.readAsText(file);
};

// ── SPA View: Playlists Overview ─────────────────────────────────────
const mountPlaylistsOverview = (container) => {
  container.innerHTML = "";

  const card = h("div", { class: "card subpage-card" });

  const headerBar = h("div", { class: "playlists-header-bar" });
  const countLabel = h("span", { style: "font-size:13px;color:var(--text-2);" });

  const leftGroup = h("div", { class: "playlists-header-left" },
    h("h2", { style: "margin:0;padding:0;" }, "Мої плейлисти"),
    countLabel,
  );

  const newBtn = h("button", {
    class: "btn accent sm",
    onclick: () => openCreatePlaylistModal(renderGrid),
  }, icon("plus"), "Створити");

  const spotifyImportBtn = h("button", {
    class: "btn sm",
    style: "border-color:rgba(30,215,96,0.35);",
    title: "Імпортувати плейлисти зі Spotify",
    onclick: () => openSpotifyImportModal(renderGrid),
  }, h("svg", { class: "i", style: "color:#1ed760;fill:currentColor;width:14px;height:14px;" }, h("use", { href: "#i-spotify" })), "Імпорт зі Spotify");

  const exportBtn = h("button", {
    class: "btn sm",
    title: "Зберегти копію плейлистів у JSON",
    onclick: exportPlaylistsJSON,
  }, icon("external"), "Експорт");

  const importFileInput = h("input", {
    type: "file",
    accept: ".json",
    style: "display:none",
    onchange: (e) => {
      const file = e.target.files?.[0];
      if (file) importPlaylistsJSON(file, renderGrid);
      importFileInput.value = "";
    },
  });

  const importBtn = h("button", {
    class: "btn sm",
    title: "Завантажити плейлисти з JSON-файлу",
    onclick: () => importFileInput.click(),
  }, icon("refresh"), "Імпорт JSON");

  const rightGroup = h("div", { class: "playlists-header-right" },
    importFileInput,
    spotifyImportBtn,
    exportBtn,
    importBtn,
    newBtn,
  );

  headerBar.append(leftGroup, rightGroup);

  const contentBox = h("div", { id: "playlists-content-box" });
  card.append(headerBar, contentBox);
  container.append(card);

  const renderGrid = () => {
    const playlists = getPlaylists();
    countLabel.textContent = `${fmt.format(playlists.length)} ${formatPlaylistCount(playlists.length)}`;

    if (!playlists.length) {
      contentBox.replaceChildren(
        h("div", { style: "padding:48px 24px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:14px;" },
          h("div", { style: "width:64px;height:64px;border-radius:50%;background:var(--subtle);display:grid;place-items:center;color:var(--text-3);" },
            icon("playlist"),
          ),
          h("h3", { style: "margin:0;font-size:18px;font-weight:600;" }, "У вас ще немає плейлистів"),
          h("p", { style: "margin:0;max-width:440px;color:var(--text-2);font-size:14px;line-height:20px;" },
            "Створюйте власні добірки пісень або імпортуйте їх зі Spotify в один клік."
          ),
          h("div", { style: "display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:6px;" },
            h("button", {
              class: "btn accent",
              onclick: () => openCreatePlaylistModal(renderGrid),
            }, icon("plus"), "Створити плейлист"),
            h("button", {
              class: "btn btn-spotify",
              onclick: () => openSpotifyImportModal(renderGrid),
            }, h("svg", { class: "i" }, h("use", { href: "#i-spotify" })), "Імпортувати зі Spotify"),
          ),
        ),
      );
      return;
    }

    const grid = h("div", { class: "playlists-grid" });

    grid.append(...playlists.map((pl) => {
      const coverEl = createPlaylistCoverEl(pl, "playlist-cover-wrap");

      const playBtn = h("button", {
        type: "button",
        class: "playlist-card-play-btn",
        title: "Грати плейлист",
        onclick: (e) => {
          e.stopPropagation();
          if (!pl.tracks?.length) {
            toast("У плейлисті немає треків");
            return;
          }
          playList(pl.tracks, 0);
        },
      }, icon("play"));

      coverEl.append(playBtn);

      const isSpotify = pl.origin === "spotify" || !!pl.spotifyId;
      const originBadge = isSpotify
        ? h("span", { class: "badge-origin spotify" }, icon("spotify"), "Spotify")
        : h("span", { class: "badge-origin local" }, "Локальний");

      const titleRow = h("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:6px;" },
        h("div", { class: "playlist-card-title", title: pl.title }, pl.title),
        originBadge,
      );

      const descEl = pl.description ? h("div", { class: "playlist-card-desc", title: pl.description }, pl.description) : null;
      const updatedTs = pl.updatedAt || pl.createdAt;
      const updatedLabel = updatedTs ? ago(Math.floor(updatedTs / 1000)) : "";
      const metaEl = h("div", { class: "playlist-card-meta" },
        h("span", {}, `${pl.tracks?.length || 0} ${formatTrackCount(pl.tracks?.length || 0)}`),
        updatedLabel ? h("span", {}, updatedLabel) : null,
      );

      const infoEl = h("div", { class: "playlist-card-info" }, titleRow, descEl, metaEl);

      return h("div", {
        class: "playlist-card",
        tabindex: 0,
        role: "button",
        onclick: () => {
          location.hash = `#/playlists?id=${encodeURIComponent(pl.id)}`;
        },
        onkeydown: (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            location.hash = `#/playlists?id=${encodeURIComponent(pl.id)}`;
          }
        },
      },
        coverEl,
        infoEl,
      );
    }));

    contentBox.replaceChildren(grid);
  };

  renderGrid();
};

// ── SPA View: Playlist Detail ────────────────────────────────────────
const mountPlaylistDetail = (container, playlistId) => {
  container.innerHTML = "";

  const playlist = getPlaylist(playlistId);
  if (!playlist) {
    container.append(
      h("div", { class: "card subpage-card", style: "padding:32px;text-align:center;" },
        h("h3", {}, "Плейлист не знайдено"),
        h("p", { style: "color:var(--text-2);margin:12px 0 16px;" }, "Можливо, його було видалено."),
        h("a", { class: "btn accent", href: "#/playlists" }, "← До всіх плейлистів"),
      ),
    );
    return;
  }

  document.title = `${playlist.title} — LastMusic`;

  const card = h("div", { class: "card subpage-card" });

  const backBar = h("div", { style: "display:flex;align-items:center;gap:12px;padding:10px 16px;border-bottom:1px solid var(--stroke);" },
    h("a", { href: "#/playlists", class: "btn sm", style: "font-size:12px;" }, "← До всіх плейлистів"),
  );

  const heroSection = h("div", { class: "playlist-hero" });

  const renderHero = () => {
    const coverEl = createPlaylistCoverEl(playlist, "playlist-hero-cover");

    const isSpotify = playlist.origin === "spotify" || !!playlist.spotifyId;

    const originBadge = isSpotify
      ? h("span", { class: "badge-origin spotify", style: "font-size:12px;padding:3px 10px;" }, icon("spotify"), "Spotify")
      : h("span", { class: "badge-origin local", style: "font-size:12px;padding:3px 10px;" }, "Локальний");

    const titleRow = h("div", { style: "display:flex;align-items:center;gap:10px;flex-wrap:wrap;" },
      h("h1", { class: "playlist-hero-title" }, playlist.title),
      originBadge,
    );

    const descEl = playlist.description ? h("p", { class: "playlist-hero-desc" }, playlist.description) : null;

    const metaItems = [
      `${playlist.tracks?.length || 0} ${formatTrackCount(playlist.tracks?.length || 0)}`,
    ];
    if (playlist.createdAt) {
      metaItems.push(`Створено ${new Date(playlist.createdAt).toLocaleDateString("uk-UA")}`);
    }
    if (isSpotify && playlist.spotifySyncedAt) {
      metaItems.push(`Остання синхронізація: ${ago(Math.floor(playlist.spotifySyncedAt / 1000))}`);
    }

    const metaEl = h("div", { class: "playlist-hero-meta" },
      ...metaItems.map((m) => h("span", {}, m)),
    );

    const playAllBtn = h("button", {
      class: "btn accent sm",
      disabled: !playlist.tracks?.length || undefined,
      onclick: () => playlist.tracks?.length && playList(playlist.tracks, 0),
    }, icon("play"), "Грати всі");

    const shuffleBtn = h("button", {
      class: "btn sm",
      disabled: !playlist.tracks?.length || undefined,
      onclick: () => {
        if (!playlist.tracks?.length) return;
        playList(shuffle(playlist.tracks), 0);
      },
    }, icon("shuffle"), "Перемішати");

    const editBtn = h("button", {
      class: "btn sm",
      onclick: () => {
        openEditPlaylistModal(playlist, (updated) => {
          Object.assign(playlist, updated);
          renderHero();
          document.title = `${playlist.title} — LastMusic`;
        });
      },
    }, icon("edit"), "Редагувати");

    let spotifyActionBtn = null;
    if (isSpotify) {
      spotifyActionBtn = h("button", {
        class: "btn sm",
        style: "border-color:rgba(30,215,96,0.4);",
        title: "Оновити треки та метадані зі Spotify",
        onclick: async () => {
          try {
            await syncPlaylistFromSpotify(playlist);
            renderHero();
            renderTracks();
          } catch {}
        },
      }, h("svg", { class: "i", style: "color:#1ed760;fill:currentColor;" }, h("use", { href: "#i-spotify" })), "Синхронізувати");
    } else {
      spotifyActionBtn = h("button", {
        class: "btn btn-spotify sm",
        title: "Створити копію цього плейлиста у вашому акаунті Spotify",
        onclick: async () => {
          try {
            await exportPlaylistToSpotify(playlist);
            renderHero();
            renderTracks();
          } catch {}
        },
      }, h("svg", { class: "i" }, h("use", { href: "#i-spotify" })), "Експортувати в Spotify");
    }

    const spotifyLink = isSpotify && playlist.spotifyId
      ? h("a", {
          class: "btn sm",
          href: `https://open.spotify.com/playlist/${playlist.spotifyId}`,
          target: "_blank",
          rel: "noopener",
          title: "Відкрити на сайті або в додатку Spotify",
        }, "Spotify ", icon("external"))
      : null;

    const deleteBtn = h("button", {
      class: "btn sm",
      style: "color:var(--text-3);margin-left:auto;",
      onmouseenter: (e) => { e.currentTarget.style.color = "#f43f5e"; },
      onmouseleave: (e) => { e.currentTarget.style.color = "var(--text-3)"; },
      onclick: () => {
        if (confirm(`Видалити плейлист «${playlist.title}»?`)) {
          deletePlaylist(playlist.id);
          toast(`Плейлист «${playlist.title}» видалено`);
          location.hash = "#/playlists";
        }
      },
    }, icon("trash"), "Видалити");

    const actionsEl = h("div", { class: "playlist-hero-actions" },
      playAllBtn,
      shuffleBtn,
      editBtn,
      spotifyActionBtn,
      ...(spotifyLink ? [spotifyLink] : []),
      deleteBtn,
    );

    const infoEl = h("div", { class: "playlist-hero-info" },
      titleRow,
      descEl,
      metaEl,
      actionsEl,
    );

    heroSection.replaceChildren(coverEl, infoEl);
  };

  renderHero();

  const trackListContainer = h("div", { id: "playlist-tracks-container" });
  let searchQuery = "";

  const renderTracks = () => {
    if (!playlist.tracks?.length) {
      trackListContainer.replaceChildren(
        h("div", { style: "padding:40px 16px;text-align:center;color:var(--text-3);font-size:14px;" },
          "У цьому плейлисті ще немає треків. Додавайте пісні з бібліотеки чи головної сторінки за допомогою кнопки «+»!"
        ),
      );
      return;
    }

    const filtered = searchQuery
      ? playlist.tracks.filter((t) =>
          t.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
          t.artist.toLowerCase().includes(searchQuery.toLowerCase())
        )
      : playlist.tracks;

    if (!filtered.length) {
      trackListContainer.replaceChildren(
        h("p", { class: "empty" }, "Треків за цим пошуковим запитом не знайдено"),
      );
      return;
    }

    const ul = h("ul", { class: "list" });

    ul.append(...filtered.map((t, idx) => {
      const realIndex = playlist.tracks.findIndex((x) => x === t);
      const play = () => playList(filtered, idx);
      const thumbEl = trackCoverEl(t, "thumb", lfm);
      const loved = isTrackLoved(t.artist, t.title);

      const loveBtn = h("button", {
        class: "btn icon btn-love" + (loved ? " loved" : ""),
        title: loved ? "В улюблених (натисни щоб видалити)" : "Додати в улюблені",
        onclick: async (e) => {
          e.stopPropagation();
          if (!config.authorized) return toast("Потрібна авторизація Last.fm у налаштуваннях");
          try {
            if (isTrackLoved(t.artist, t.title)) {
              await unloveTrack(t.artist, t.title);
              setTrackLoved(t.artist, t.title, false);
              loveBtn.classList.remove("loved");
              toast(`«${t.title}» видалено з улюблених`);
            } else {
              await loveTrack(t.artist, t.title);
              setTrackLoved(t.artist, t.title, true);
              loveBtn.classList.add("loved");
              toast(`«${t.title}» додано в улюблені! ❤️`);
            }
          } catch (err) {
            toast(`Помилка: ${err.message}`);
          }
        },
      }, h("svg", { class: "i" }, h("use", { href: "#i-heart" })));

      const upBtn = h("button", {
        type: "button",
        class: "playlist-reorder-btn",
        title: "Підняти вгору",
        disabled: realIndex === 0 || !!searchQuery || undefined,
        onclick: (e) => {
          e.stopPropagation();
          if (realIndex > 0) {
            moveTrackInPlaylist(playlist.id, realIndex, realIndex - 1);
            renderTracks();
            renderHero();
          }
        },
      }, h("svg", { class: "i" }, h("use", { href: "#i-arrow-up" })));

      const downBtn = h("button", {
        type: "button",
        class: "playlist-reorder-btn",
        title: "Опустити вниз",
        disabled: realIndex === playlist.tracks.length - 1 || !!searchQuery || undefined,
        onclick: (e) => {
          e.stopPropagation();
          if (realIndex < playlist.tracks.length - 1) {
            moveTrackInPlaylist(playlist.id, realIndex, realIndex + 1);
            renderTracks();
            renderHero();
          }
        },
      }, h("svg", { class: "i" }, h("use", { href: "#i-arrow-down" })));

      const reorderGroup = h("div", { class: "playlist-reorder-group" }, upBtn, downBtn);

      const removeBtn = h("button", {
        class: "btn icon",
        title: "Видалити з цього плейлиста",
        style: "color:var(--text-3);",
        onmouseenter: (e) => { e.currentTarget.style.color = "#f43f5e"; },
        onmouseleave: (e) => { e.currentTarget.style.color = "var(--text-3)"; },
        onclick: (e) => {
          e.stopPropagation();
          removeTrackFromPlaylist(playlist.id, realIndex);
          toast(`«${t.title}» видалено з плейлиста`);
          renderTracks();
          renderHero();
        },
      }, h("svg", { class: "i" }, h("use", { href: "#i-trash" })));

      const playBtn = h("button", {
        class: "btn icon",
        title: "Грати трек",
        onclick: (e) => {
          e.stopPropagation();
          play();
        },
      }, icon("play"));

      const rankNum = h("span", { class: "rank-num" }, `${realIndex + 1}`);

      const spotifyTrackTag = t.spotifyUri
        ? h("span", { class: "spotify-track-tag", title: "Синхронізовано зі Spotify" },
            h("svg", { class: "i" }, h("use", { href: "#i-spotify" })),
          )
        : null;

      return h("li", {
        class: "row",
        tabindex: 0,
        role: "button",
        "data-key": key(t.artist, t.title),
        onclick: play,
        onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); play(); } },
      },
        rankNum,
        thumbEl,
        h("div", { class: "meta" },
          h("div", { style: "display:flex;align-items:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" },
            h("b", {}, t.title),
            spotifyTrackTag,
          ),
          h("span", {}, h("a", {
            class: "artist-link",
            href: artistHref(t.artist),
            onclick: (e) => e.stopPropagation(),
          }, t.artist)),
        ),
        loveBtn,
        reorderGroup,
        removeBtn,
        playBtn,
      );
    }));

    trackListContainer.replaceChildren(ul);
  };

  let filterBar = null;
  if (playlist.tracks?.length > 5) {
    filterBar = h("div", { style: "padding:8px 16px;border-bottom:1px solid var(--stroke);" },
      h("input", {
        type: "search",
        placeholder: "Пошук у цьому плейлисті…",
        class: "search-input",
        style: "width:100%;max-width:320px;padding:5px 10px;background:var(--subtle);border:1px solid var(--stroke);border-radius:var(--radius-s);color:var(--text);font-size:13px;outline:none;",
        oninput: (e) => {
          searchQuery = e.target.value;
          renderTracks();
        },
      }),
    );
  }

  card.append(backBar, heroSection, ...(filterBar ? [filterBar] : []), trackListContainer);
  container.append(card);

  renderTracks();
};

// ── Main Entrypoint for router ───────────────────────────────────────
export const mountPlaylistsView = (container, playlistId) => {
  if (playlistId) {
    mountPlaylistDetail(container, playlistId);
  } else {
    mountPlaylistsOverview(container);
  }
};
