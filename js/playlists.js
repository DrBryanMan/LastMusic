import {
  $, h, fmt, ago, toast, icon, trackCoverEl, key,
  attachDialogLightDismiss, confirmDialog, createCustomSelect,
} from "./utils.js";
import { lfm } from "./lastfm.js";
import { playList, appendToQueue } from "./player.js";
import { createTrackRow, enableDragReorder } from "./ui-shared.js";
import {
  getSpotifyConfig,
  getSpotifyUserPlaylists,
  getSpotifyPlaylistTracks,
  getSpotifyPlaylist,
  searchSpotifyPlaylists,
  extractSpotifyPlaylistId,
  startSpotifyAuth,
} from "./spotify.js";
import {
  formatTrackCount,
  formatPlaylistCount,
  refreshTrackPlaylistIndex,
  isTrackInAnyPlaylist,
  getTrackPlaylistNames,
  updateTrackPlaylistButtons,
  formatPlBtnTitle,
  getPlaylists,
  savePlaylists,
  getPlaylist,
  createPlaylist,
  updatePlaylist,
  deletePlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
  moveTrackInPlaylist,
  syncPlaylistFromSpotify,
  exportPlaylistToSpotify,
  SMART_RULES,
  playlistToM3U,
  parseM3U,
  playlistToCSV,
  parseCSV,
} from "./playlist-store.js";

export {
  formatTrackCount,
  formatPlaylistCount,
  refreshTrackPlaylistIndex,
  isTrackInAnyPlaylist,
  getTrackPlaylistNames,
  updateTrackPlaylistButtons,
  getPlaylists,
  savePlaylists,
  getPlaylist,
  createPlaylist,
  updatePlaylist,
  deletePlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
  moveTrackInPlaylist,
  syncPlaylistFromSpotify,
  exportPlaylistToSpotify,
};

const downloadTextFile = (content, filename, mime = "text/plain;charset=utf-8") => {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

// ── Reusable "Add to Playlist" Button ────────────────────────────────
export const createAddPlBtn = (track, cls = "btn icon btn-add-pl") => {
  const names = getTrackPlaylistNames(track?.artist, track?.title);
  const inPlaylists = names.length > 0;
  const trackKey = track?.artist && track?.title ? key(track.artist, track.title) : null;
  const props = {
    type: "button",
    class: `${cls}${inPlaylists ? " in-playlist" : ""}`,
    title: formatPlBtnTitle(names),
    "aria-label": formatPlBtnTitle(names),
    onclick: (e) => {
      e.stopPropagation();
      openAddToPlaylistModal(track);
    },
  };
  if (trackKey) props["data-key"] = trackKey;
  return h("button", props, h("svg", { class: "i" }, h("use", { href: "#i-playlist-add" })));
};

// ── Cover Generator (2x2 Mosaic / Single / Placeholder) ──────────────
export const createPlaylistCoverEl = (playlist, className = "playlist-cover-wrap") => {
  const wrap = h("div", { class: className });
  const tracks = playlist?.tracks || [];
  const tracksWithImg = tracks.filter((t) => t.img);

  const uniqueImgs = [...new Set(tracksWithImg.map((t) => t.img))];
  if (uniqueImgs.length >= 4) {
    wrap.append(
      h("div", { class: "playlist-mosaic" },
        ...uniqueImgs.slice(0, 4).map((src) => h("img", { src, alt: "", loading: "lazy" }))
      )
    );
    return wrap;
  }

  if (tracksWithImg.length > 0) {
    wrap.append(h("img", { class: "playlist-cover-single", src: tracksWithImg[0].img, alt: "", loading: "lazy" }));
    return wrap;
  }

  if (tracks.length > 0) {
    wrap.append(trackCoverEl(tracks[0], "playlist-cover-single", lfm));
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

  const titleId = "pl-picker-title";
  const dialog = h("dialog", {
    class: "playlist-dialog",
    id: "playlist-picker-dialog",
    closedby: "any",
    "aria-labelledby": titleId,
  });
  attachDialogLightDismiss(dialog);

  const closeDialog = () => {
    dialog.close();
    dialog.remove();
  };

  const trackPreview = h("div", { class: "picker-track-preview" },
    trackCoverEl(track, "picker-track-thumb", lfm),
    h("div", { class: "picker-track-meta" },
      h("strong", {}, track.title),
      h("span", {}, track.artist),
    ),
  );

  let filterQuery = "";
  const listContainer = h("div", { class: "picker-list" });

  const renderList = () => {
    const playlists = getPlaylists().filter((p) => p.origin !== "smart");
    const filtered = playlists.filter((p) =>
      p.title.toLowerCase().includes(filterQuery.toLowerCase())
    );

    if (!filtered.length) {
      listContainer.replaceChildren(
        h("div", { class: "picker-empty" },
          playlists.length === 0
            ? "У вас ще немає ручних плейлистів. Створіть перший нижче!"
            : "Плейлистів за таким запитом не знайдено"
        ),
      );
      return;
    }

    const trackK = key(track.artist, track.title);
    listContainer.replaceChildren(...filtered.map((pl) => {
      const inPlaylist = (pl.tracks || []).some((t) => key(t.artist, t.title) === trackK);
      const originBadge = pl.origin === "spotify"
        ? h("span", { class: "badge-origin spotify", style: "font-size:10px;padding:1px 5px;" }, icon("spotify"), "Spotify")
        : h("span", { class: "badge-origin local", style: "font-size:10px;padding:1px 5px;" }, "Локальний");

      const infoEl = h("div", { class: "picker-item-info" },
        h("div", { style: "display:flex;align-items:center;gap:6px;" }, h("b", {}, pl.title), originBadge),
        h("span", {}, `${pl.tracks.length} ${formatTrackCount(pl.tracks.length)}`),
      );

      const statusBtn = h("button", {
        type: "button",
        class: `btn sm ${inPlaylist ? "subtle" : "accent"}`,
        onclick: async (e) => {
          e.stopPropagation();
          let res = addTrackToPlaylist(pl.id, track);
          if (res.duplicate) {
            const addAnyway = await confirmDialog({
              title: "Трек вже у плейлисті",
              message: `«${track.title}» вже є в «${pl.title}». Додати ще раз?`,
              confirmText: "Додати копію",
              cancelText: "Залишити один",
            });
            if (!addAnyway) return;
            res = addTrackToPlaylist(pl.id, track, { allowDuplicate: true });
          }
          if (res.success) {
            toast(`Додано «${track.title}» до «${pl.title}»`);
            closeDialog();
          }
        },
      }, inPlaylist ? "Є · + Ще" : "Додати");

      return h("div", {
        class: "picker-item",
        onclick: () => statusBtn.click(),
      },
        createPlaylistCoverEl(pl, "picker-item-cover"),
        infoEl,
        statusBtn,
      );
    }));
  };

  const searchInput = h("input", {
    type: "search",
    class: "picker-search-input",
    placeholder: "Пошук серед ваших плейлистів…",
    "aria-label": "Пошук плейлиста",
    oninput: (e) => {
      filterQuery = e.target.value;
      renderList();
    },
  });

  const quickTitleInput = h("input", {
    type: "text",
    class: "picker-quick-input",
    placeholder: "Назва нового плейлиста…",
  });

  const quickCreateBtn = h("button", {
    type: "button",
    class: "btn accent sm",
    onclick: () => {
      const title = quickTitleInput.value.trim();
      if (!title) {
        toast("Введіть назву плейлиста");
        quickTitleInput.focus();
        return;
      }
      const newPl = createPlaylist(title);
      addTrackToPlaylist(newPl.id, track);
      toast(`Створено «${newPl.title}» та додано «${track.title}»`);
      closeDialog();
    },
  }, icon("plus"), "Створити");

  quickTitleInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); quickCreateBtn.click(); }
  });

  dialog.append(
    h("div", { class: "dialog-header" },
      h("h3", { id: titleId }, "Додати до плейлиста"),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити", onclick: closeDialog }, "×"),
    ),
    trackPreview,
    h("div", { class: "picker-search-wrap" }, searchInput),
    listContainer,
    h("div", { class: "picker-quick-create" }, quickTitleInput, quickCreateBtn),
  );

  document.body.append(dialog);
  renderList();
  dialog.showModal();
};

// ── Modal: Import from Spotify (My Playlists + URL + Catalog Search) ─
export const openSpotifyImportModal = (onComplete) => {
  document.getElementById("spotify-import-dialog")?.remove();

  const titleId = "sp-import-title";
  const dialog = h("dialog", {
    class: "playlist-dialog spotify-import-dialog",
    id: "spotify-import-dialog",
    closedby: "any",
    "aria-labelledby": titleId,
  });
  attachDialogLightDismiss(dialog);

  const closeDialog = () => {
    dialog.close();
    dialog.remove();
  };

  const spCfg = getSpotifyConfig();
  const bodyContainer = h("div", { class: "dialog-body" });
  dialog.append(
    h("div", { class: "dialog-header" },
      h("h3", { id: titleId, style: "display:flex;align-items:center;gap:8px;" },
        h("svg", { class: "i", style: "color:#1ed760;fill:currentColor;" }, h("use", { href: "#i-spotify" })),
        "Імпорт зі Spotify",
      ),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити", onclick: closeDialog }, "×"),
    ),
    bodyContainer,
  );
  document.body.append(dialog);
  dialog.showModal();

  if (!spCfg.connected) {
    bodyContainer.append(
      h("div", { style: "padding:24px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:14px;" },
        h("p", { style: "color:var(--text-2);margin:0;line-height:1.5;" },
          "Щоб імпортувати плейлисти зі Spotify та синхронізувати зміни, авторизуйтесь у своєму акаунті Spotify.",
        ),
        h("button", {
          type: "button",
          class: "btn btn-spotify",
          onclick: async () => {
            if (!getSpotifyConfig().clientId) {
              closeDialog();
              toast("Спочатку вкажіть Spotify Client ID у налаштуваннях");
              document.querySelector("#settings")?.showModal();
              return;
            }
            try { await startSpotifyAuth(); } catch (err) { toast(err.message); }
          },
        }, icon("spotify"), "Підключити Spotify"),
      ),
    );
    return;
  }

  let activeTab = "mine";
  const myTabBtn = h("button", { type: "button", class: "btn sm active" }, "Мої плейлисти");
  const searchTabBtn = h("button", { type: "button", class: "btn sm" }, "Пошук в каталозі");

  const tabsRow = h("div", { class: "spotify-import-tabs" }, myTabBtn, searchTabBtn);
  const urlInput = h("input", {
    type: "url",
    class: "form-input",
    style: "flex:1;padding:6px 10px;font-size:13px;",
    placeholder: "Або вставте посилання / URI плейлиста Spotify…",
  });
  const urlBtn = h("button", { type: "button", class: "btn accent sm" }, "Завантажити");
  const urlRow = h("div", { class: "spotify-url-box" }, urlInput, urlBtn);

  const searchBarInput = h("input", {
    type: "search",
    class: "form-input",
    style: "flex:1;padding:6px 10px;font-size:13px;",
    placeholder: "Назва плейлиста у каталозі Spotify…",
  });
  const searchBarBtn = h("button", { type: "button", class: "btn sm" }, "Шукати");
  const searchRow = h("div", { class: "spotify-url-box", hidden: true }, searchBarInput, searchBarBtn);

  const listBox = h("div", { class: "sp-import-list", style: "max-height:360px;overflow-y:auto;" });
  const footerBox = h("div", { class: "dialog-footer" },
    h("button", { type: "button", class: "btn", onclick: closeDialog }, "Закрити"),
  );

  bodyContainer.append(tabsRow, urlRow, searchRow, listBox, footerBox);

  const importPlaylistItem = async (spPl, btn) => {
    const existingAll = getPlaylists();
    const match = existingAll.find((p) => p.spotifyId === spPl.id);
    btn.disabled = true;
    btn.textContent = "Завантаження…";
    try {
      const tracks = await getSpotifyPlaylistTracks(spPl.id);
      if (match) {
        updatePlaylist(match.id, {
          title: spPl.name || match.title,
          description: spPl.description ?? match.description,
          tracks,
          spotifySyncedAt: Date.now(),
        });
        toast(`Оновлено «${spPl.name}» (${tracks.length} треків)`);
        btn.textContent = "Оновлено ✓";
      } else {
        createPlaylist(spPl.name, spPl.description || "", "spotify", {
          spotifyId: spPl.id,
          spotifyUri: spPl.uri,
          spotifySnapshotId: spPl.snapshot_id,
          spotifySyncedAt: Date.now(),
          tracks,
        });
        toast(`Імпортовано «${spPl.name}» (${tracks.length} треків)`);
        btn.textContent = "Імпортовано ✓";
      }
      if (onComplete) onComplete();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = match ? "Оновити" : "Імпортувати";
      toast(`Помилка: ${err.message}`);
    }
  };

  const renderSpotifyRows = (items) => {
    if (!items.length) {
      listBox.replaceChildren(h("div", { style: "padding:24px;text-align:center;color:var(--text-3);" }, "Плейлисти не знайдено"));
      return;
    }
    const existingIds = new Set(getPlaylists().map((p) => p.spotifyId).filter(Boolean));
    listBox.replaceChildren(...items.map((spPl) => {
      const already = existingIds.has(spPl.id);
      const thumb = spPl.images?.[0]?.url
        ? h("img", { src: spPl.images[0].url, class: "sp-import-thumb", alt: "" })
        : h("div", { class: "sp-import-thumb ph" }, icon("spotify"));
      const actBtn = h("button", {
        type: "button",
        class: `btn sm ${already ? "subtle" : "btn-spotify"}`,
        onclick: () => importPlaylistItem(spPl, actBtn),
      }, already ? "Оновити" : "Імпортувати");

      return h("div", { class: "sp-import-row" },
        thumb,
        h("div", { class: "sp-import-meta" },
          h("b", {}, spPl.name || "Без назви"),
          h("span", {}, `${spPl.tracks?.total ?? 0} треків${spPl.owner?.display_name ? ` · ${spPl.owner.display_name}` : ""}`),
        ),
        actBtn,
      );
    }));
  };

  const loadMyPlaylists = async () => {
    listBox.replaceChildren(h("div", { style: "padding:24px;text-align:center;color:var(--text-2);" }, "Завантаження ваших плейлистів Spotify…"));
    try {
      const items = await getSpotifyUserPlaylists();
      renderSpotifyRows(items);
    } catch (err) {
      listBox.replaceChildren(h("div", { style: "padding:20px;color:#f43f5e;" }, err.message));
    }
  };

  const runCatalogSearch = async () => {
    const q = searchBarInput.value.trim();
    if (!q) return;
    listBox.replaceChildren(h("div", { style: "padding:24px;text-align:center;color:var(--text-2);" }, "Пошук у Spotify…"));
    try {
      const items = await searchSpotifyPlaylists(q, 20);
      renderSpotifyRows(items);
    } catch (err) {
      listBox.replaceChildren(h("div", { style: "padding:20px;color:#f43f5e;" }, err.message));
    }
  };

  urlBtn.onclick = async () => {
    const plId = extractSpotifyPlaylistId(urlInput.value);
    if (!plId) {
      toast("Не розпізнано ID або посилання на плейлист Spotify");
      return;
    }
    urlBtn.disabled = true;
    try {
      const spPl = await getSpotifyPlaylist(plId);
      await importPlaylistItem(spPl, urlBtn);
      urlInput.value = "";
    } catch (err) {
      toast(`Помилка: ${err.message}`);
    } finally {
      urlBtn.disabled = false;
      urlBtn.textContent = "Завантажити";
    }
  };

  searchBarBtn.onclick = runCatalogSearch;
  searchBarInput.addEventListener("keydown", (e) => { if (e.key === "Enter") runCatalogSearch(); });

  myTabBtn.onclick = () => {
    if (activeTab === "mine") return;
    activeTab = "mine";
    myTabBtn.classList.add("active");
    searchTabBtn.classList.remove("active");
    urlRow.hidden = false;
    searchRow.hidden = true;
    loadMyPlaylists();
  };

  searchTabBtn.onclick = () => {
    if (activeTab === "search") return;
    activeTab = "search";
    searchTabBtn.classList.add("active");
    myTabBtn.classList.remove("active");
    urlRow.hidden = true;
    searchRow.hidden = false;
    listBox.replaceChildren(h("div", { style: "padding:24px;text-align:center;color:var(--text-3);" }, "Введіть запит для пошуку публічних плейлистів Spotify"));
    searchBarInput.focus();
  };

  loadMyPlaylists();
};

// ── Create / Edit Playlist Modals ────────────────────────────────────
export const openCreatePlaylistModal = (onSuccess) => {
  document.getElementById("playlist-form-dialog")?.remove();

  const titleId = "pl-create-title";
  const dialog = h("dialog", {
    class: "playlist-dialog",
    id: "playlist-form-dialog",
    closedby: "any",
    "aria-labelledby": titleId,
  });
  attachDialogLightDismiss(dialog);

  const closeDialog = () => { dialog.close(); dialog.remove(); };
  const titleInput = h("input", { type: "text", class: "form-input", placeholder: "Наприклад: Вечірній драйв", required: true });
  const descInput = h("textarea", { class: "form-textarea", placeholder: "Необов'язковий опис або настрій плейлиста…", rows: 3 });

  let modeType = "local";
  let smartRule = "loved_recent";
  const typeSelect = createCustomSelect({
    ariaLabel: "Тип плейлиста",
    options: [
      { value: "local", label: "Звичайний (ручне наповнення)" },
      { value: "smart", label: "Смарт-плейлист (оновлюється автоматично)" },
    ],
    value: modeType,
    onChange: (val) => {
      modeType = val;
      smartWrap.hidden = modeType !== "smart";
    },
  });

  const ruleSelect = createCustomSelect({
    ariaLabel: "Правило смарт-плейлиста",
    options: Object.entries(SMART_RULES).map(([value, label]) => ({ value, label })),
    value: smartRule,
    onChange: (val) => { smartRule = val; },
  });
  const smartWrap = h("div", { class: "form-group", hidden: true },
    h("label", {}, "Автоматичне правило"),
    ruleSelect.el,
  );

  const form = h("form", {
    class: "dialog-form",
    onsubmit: (e) => {
      e.preventDefault();
      const title = titleInput.value.trim();
      if (!title) {
        toast("Введіть назву плейлиста");
        titleInput.focus();
        return;
      }
      const created = modeType === "smart"
        ? createPlaylist(title, descInput.value, "smart", { smartRule })
        : createPlaylist(title, descInput.value);
      toast(`Створено плейлист «${created.title}»`);
      closeDialog();
      if (onSuccess) onSuccess(created);
    },
  },
    h("div", { class: "form-group" }, h("label", {}, "Назва плейлиста *"), titleInput),
    h("div", { class: "form-group" }, h("label", {}, "Тип"), typeSelect.el),
    smartWrap,
    h("div", { class: "form-group" }, h("label", {}, "Опис"), descInput),
    h("div", { class: "dialog-footer" },
      h("button", { type: "button", class: "btn", onclick: closeDialog }, "Скасувати"),
      h("button", { type: "submit", class: "btn accent" }, "Створити"),
    ),
  );

  dialog.append(
    h("div", { class: "dialog-header" },
      h("h3", { id: titleId }, "Новий плейлист"),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити", onclick: closeDialog }, "×"),
    ),
    form,
  );

  document.body.append(dialog);
  dialog.showModal();
  setTimeout(() => titleInput.focus(), 50);
};

export const openEditPlaylistModal = (playlist, onSuccess) => {
  document.getElementById("playlist-form-dialog")?.remove();
  const titleId = "pl-edit-title";
  const dialog = h("dialog", {
    class: "playlist-dialog",
    id: "playlist-form-dialog",
    closedby: "any",
    "aria-labelledby": titleId,
  });
  attachDialogLightDismiss(dialog);
  const closeDialog = () => { dialog.close(); dialog.remove(); };

  const titleInput = h("input", { type: "text", class: "form-input", value: playlist.title || "", required: true });
  const descInput = h("textarea", { class: "form-textarea", rows: 3 });
  descInput.value = playlist.description || "";

  const form = h("form", {
    class: "dialog-form",
    onsubmit: (e) => {
      e.preventDefault();
      const title = titleInput.value.trim();
      if (!title) { toast("Назва не може бути порожньою"); titleInput.focus(); return; }
      const updated = updatePlaylist(playlist.id, { title, description: descInput.value.trim() });
      toast("Плейлист оновлено");
      closeDialog();
      if (onSuccess) onSuccess(updated);
    },
  },
    h("div", { class: "form-group" }, h("label", {}, "Назва плейлиста *"), titleInput),
    h("div", { class: "form-group" }, h("label", {}, "Опис"), descInput),
    h("div", { class: "dialog-footer" },
      h("button", { type: "button", class: "btn", onclick: closeDialog }, "Скасувати"),
      h("button", { type: "submit", class: "btn accent" }, "Зберегти"),
    ),
  );

  dialog.append(
    h("div", { class: "dialog-header" },
      h("h3", { id: titleId }, "Редагувати плейлист"),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити", onclick: closeDialog }, "×"),
    ),
    form,
  );

  document.body.append(dialog);
  dialog.showModal();
};

// ── Export & Import (JSON / M3U8 / CSV) ──────────────────────────────
export const exportPlaylistsJSON = () => {
  const playlists = getPlaylists();
  const dateStr = new Date().toISOString().slice(0, 10);
  downloadTextFile(JSON.stringify(playlists, null, 2), `lastmusic-playlists-${dateStr}.json`, "application/json");
  toast(`Експортовано ${playlists.length} ${formatPlaylistCount(playlists.length)}`);
};

export const importPlaylistsFile = (file, onSuccess) => {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      const content = String(ev.target.result || "");
      const ext = file.name.split(".").pop()?.toLowerCase();
      const baseTitle = file.name.replace(/\.[^.]+$/, "");

      if (ext === "m3u" || ext === "m3u8") {
        const parsed = parseM3U(content, baseTitle);
        if (!parsed.tracks.length) throw new Error("У M3U файлі не знайдено треків");
        createPlaylist(parsed.title, "Імпортовано з M3U8", "local", { tracks: parsed.tracks });
        toast(`Імпортовано плейлист «${parsed.title}» (${parsed.tracks.length} треків)`);
        onSuccess?.();
        return;
      }

      if (ext === "csv") {
        const parsed = parseCSV(content, baseTitle);
        if (!parsed.tracks.length) throw new Error("У CSV файлі не знайдено треків");
        createPlaylist(parsed.title, "Імпортовано з CSV", "local", { tracks: parsed.tracks });
        toast(`Імпортовано плейлист «${parsed.title}» (${parsed.tracks.length} треків)`);
        onSuccess?.();
        return;
      }

      const data = JSON.parse(content);
      const list = Array.isArray(data) ? data : [data];
      const existing = getPlaylists();
      const existingIds = new Set(existing.map((p) => p.id));
      let importedCount = 0;

      for (const pl of list) {
        if (!pl?.title) continue;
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
      onSuccess?.();
    } catch (err) {
      toast(`Помилка імпорту: ${err.message}`);
    }
  };
  reader.readAsText(file);
};
export const importPlaylistsJSON = importPlaylistsFile;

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

  const importFileInput = h("input", {
    type: "file",
    accept: ".json,.m3u,.m3u8,.csv",
    style: "display:none",
    onchange: (e) => {
      const file = e.target.files?.[0];
      if (file) importPlaylistsFile(file, renderGrid);
      importFileInput.value = "";
    },
  });

  const rightGroup = h("div", { class: "playlists-header-right" },
    importFileInput,
    h("button", {
      type: "button",
      class: "btn sm",
      style: "border-color:rgba(30,215,96,0.35);",
      onclick: () => openSpotifyImportModal(renderGrid),
    }, h("svg", { class: "i", style: "color:#1ed760;fill:currentColor;width:14px;height:14px;" }, h("use", { href: "#i-spotify" })), "Імпорт Spotify"),
    h("button", {
      type: "button",
      class: "btn sm",
      title: "Експортувати всі плейлисти у JSON",
      onclick: exportPlaylistsJSON,
    }, icon("external"), "Експорт JSON"),
    h("button", {
      type: "button",
      class: "btn sm",
      title: "Імпортувати JSON, M3U8 або CSV",
      onclick: () => importFileInput.click(),
    }, icon("refresh"), "Імпорт файлу"),
    h("button", {
      type: "button",
      class: "btn accent sm",
      onclick: () => openCreatePlaylistModal(renderGrid),
    }, icon("plus"), "Створити"),
  );

  headerBar.append(leftGroup, rightGroup);
  const contentBox = h("div", { id: "playlists-content-box" });
  card.append(headerBar, contentBox);
  container.append(card);

  const renderGrid = () => {
    const rawPlaylists = getPlaylists();
    const playlists = rawPlaylists.map((p) => (p.origin === "smart" ? getPlaylist(p.id) : p));
    countLabel.textContent = `${fmt.format(playlists.length)} ${formatPlaylistCount(playlists.length)}`;

    if (!playlists.length) {
      contentBox.replaceChildren(
        h("div", { style: "padding:48px 24px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:14px;" },
          h("div", { style: "width:64px;height:64px;border-radius:50%;background:var(--subtle);display:grid;place-items:center;color:var(--text-3);" },
            icon("playlist"),
          ),
          h("h3", { style: "margin:0;font-size:18px;font-weight:600;" }, "У вас ще немає плейлистів"),
          h("p", { style: "margin:0;max-width:440px;color:var(--text-2);font-size:14px;line-height:20px;" },
            "Створюйте власні або смарт-плейлисти, імпортуйте добірки зі Spotify чи M3U8/CSV."
          ),
          h("div", { style: "display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:6px;" },
            h("button", { type: "button", class: "btn accent", onclick: () => openCreatePlaylistModal(renderGrid) }, icon("plus"), "Створити плейлист"),
            h("button", { type: "button", class: "btn btn-spotify", onclick: () => openSpotifyImportModal(renderGrid) }, icon("spotify"), "Імпортувати зі Spotify"),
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
        "aria-label": `Грати «${pl.title}»`,
        onclick: (e) => {
          e.stopPropagation();
          if (!pl.tracks?.length) { toast("У плейлисті немає треків"); return; }
          playList(pl.tracks, 0);
        },
      }, icon("play"));
      coverEl.append(playBtn);

      const isSpotify = pl.origin === "spotify" || !!pl.spotifyId;
      const isSmart = pl.origin === "smart";
      const originBadge = isSpotify
        ? h("span", { class: "badge-origin spotify" }, icon("spotify"), "Spotify")
        : isSmart
          ? h("span", { class: "badge-origin smart" }, icon("star"), "Смарт")
          : h("span", { class: "badge-origin local" }, "Локальний");

      const updatedTs = pl.updatedAt || pl.createdAt;
      const updatedLabel = updatedTs ? ago(Math.floor(updatedTs / 1000)) : "";

      const openPl = () => { location.hash = `#/playlists?id=${encodeURIComponent(pl.id)}`; };

      return h("div", {
        class: "playlist-card",
        tabindex: 0,
        role: "button",
        onclick: openPl,
        onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPl(); } },
      },
        coverEl,
        h("div", { class: "playlist-card-info" },
          h("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:6px;" },
            h("div", { class: "playlist-card-title", title: pl.title }, pl.title),
            originBadge,
          ),
          pl.description ? h("div", { class: "playlist-card-desc", title: pl.description }, pl.description) : null,
          h("div", { class: "playlist-card-meta" },
            h("span", {}, `${pl.tracks?.length || 0} ${formatTrackCount(pl.tracks?.length || 0)}`),
            updatedLabel ? h("span", {}, updatedLabel) : null,
          ),
        ),
      );
    }));

    contentBox.replaceChildren(grid);
  };

  renderGrid();
};

// ── SPA View: Playlist Detail ────────────────────────────────────────
const mountPlaylistDetail = (container, playlistId) => {
  container.innerHTML = "";
  let playlist = getPlaylist(playlistId);

  if (!playlist) {
    container.append(
      h("div", { class: "card subpage-card", style: "padding:40px 24px;text-align:center;" },
        h("h3", {}, "Плейлист не знайдено"),
        h("p", { style: "color:var(--text-2);margin-bottom:16px;" }, "Можливо, його було видалено."),
        h("a", { class: "btn accent", href: "#/playlists" }, "← Назад до плейлистів"),
      ),
    );
    return;
  }

  const card = h("div", { class: "card subpage-card" });
  const backBar = h("div", { class: "back-bar" },
    h("a", { class: "btn sm", href: "#/playlists" }, "← Мої плейлисти"),
  );

  const heroSection = h("div", { class: "playlist-detail-hero" });
  const trackListContainer = h("div", { class: "playlist-tracks-box" });

  let searchQuery = "";
  let sortMode = "default"; // "default" | "title" | "artist"

  const renderHero = () => {
    playlist = getPlaylist(playlistId);
    if (!playlist) return;

    const isSpotify = playlist.origin === "spotify" || !!playlist.spotifyId;
    const isSmart = playlist.origin === "smart";
    const coverEl = createPlaylistCoverEl(playlist, "playlist-detail-cover");

    const originBadge = isSpotify
      ? h("span", { class: "badge-origin spotify" }, icon("spotify"), "Spotify")
      : isSmart
        ? h("span", { class: "badge-origin smart" }, icon("star"), "Смарт-плейлист")
        : h("span", { class: "badge-origin local" }, "Локальний");

    const actions = h("div", { class: "playlist-hero-actions" },
      h("button", {
        type: "button",
        class: "btn accent",
        onclick: () => {
          if (!playlist.tracks?.length) { toast("У плейлисті немає треків"); return; }
          playList(playlist.tracks, 0);
        },
      }, icon("play"), "Слухати"),
      h("button", {
        type: "button",
        class: "btn",
        onclick: () => {
          if (!playlist.tracks?.length) { toast("У плейлисті немає треків"); return; }
          appendToQueue(playlist.tracks);
          toast(`Додано ${playlist.tracks.length} треків у чергу`);
        },
      }, icon("plus"), "У чергу"),
      h("button", {
        type: "button",
        class: "btn",
        title: "Редагувати назву й опис",
        onclick: () => openEditPlaylistModal(playlist, () => renderHero()),
      }, icon("edit"), "Редагувати"),
      h("button", {
        type: "button",
        class: "btn",
        title: "Експорт у M3U8",
        onclick: () => downloadTextFile(playlistToM3U(playlist), `${playlist.title}.m3u8`, "audio/x-mpegurl;charset=utf-8"),
      }, "M3U8"),
      h("button", {
        type: "button",
        class: "btn",
        title: "Експорт у CSV",
        onclick: () => downloadTextFile(playlistToCSV(playlist), `${playlist.title}.csv`, "text/csv;charset=utf-8"),
      }, "CSV"),
    );

    if (isSpotify) {
      actions.append(
        h("button", {
          type: "button",
          class: "btn btn-spotify",
          onclick: async () => {
            try {
              const updated = await syncPlaylistFromSpotify(playlist);
              if (updated) { renderHero(); renderTracks(); }
            } catch {}
          },
        }, icon("refresh"), "Синхронізувати Spotify"),
      );
    } else if (!isSmart) {
      actions.append(
        h("button", {
          type: "button",
          class: "btn btn-spotify",
          onclick: async () => {
            try {
              const updated = await exportPlaylistToSpotify(playlist);
              if (updated) { renderHero(); renderTracks(); }
            } catch {}
          },
        }, icon("spotify"), "Експорт у Spotify"),
      );
    }

    actions.append(
      h("button", {
        type: "button",
        class: "btn btn-danger sm",
        title: "Видалити плейлист",
        onclick: async () => {
          const ok = await confirmDialog({
            title: "Видалити плейлист?",
            message: `Плейлист «${playlist.title}» буде видалено локально. Цю дію неможливо скасувати.`,
            confirmText: "Видалити",
            cancelText: "Скасувати",
            danger: true,
          });
          if (!ok) return;
          deletePlaylist(playlist.id);
          toast(`Плейлист «${playlist.title}» видалено`);
          location.hash = "#/playlists";
        },
      }, icon("trash"), "Видалити"),
    );

    heroSection.replaceChildren(
      coverEl,
      h("div", { class: "playlist-hero-info" },
        h("div", { class: "playlist-hero-badges" }, originBadge),
        h("h1", { class: "playlist-hero-title" }, playlist.title),
        playlist.description ? h("p", { class: "playlist-hero-desc" }, playlist.description) : null,
        h("div", { class: "playlist-hero-meta" },
          `${playlist.tracks?.length || 0} ${formatTrackCount(playlist.tracks?.length || 0)}`,
          playlist.smartRule ? ` · ${SMART_RULES[playlist.smartRule] || ""}` : "",
        ),
        actions,
      ),
    );
  };

  renderHero();

  const renderTracks = () => {
    playlist = getPlaylist(playlistId);
    if (!playlist) return;

    const rawTracks = playlist.tracks || [];
    const q = searchQuery.toLowerCase().trim();
    const canReorder = !playlist.origin || playlist.origin !== "smart";
    const dragAllowed = canReorder && !q && sortMode === "default";

    let indexed = rawTracks.map((t, realIndex) => ({ t, realIndex }));
    if (q) {
      indexed = indexed.filter(({ t }) =>
        (t.title || "").toLowerCase().includes(q) || (t.artist || "").toLowerCase().includes(q)
      );
    }
    if (sortMode === "title") {
      indexed.sort((a, b) => (a.t.title || "").localeCompare(b.t.title || "", "uk"));
    } else if (sortMode === "artist") {
      indexed.sort((a, b) => (a.t.artist || "").localeCompare(b.t.artist || "", "uk"));
    }

    if (!indexed.length) {
      trackListContainer.replaceChildren(
        h("div", { style: "padding:40px 24px;text-align:center;color:var(--text-2);" },
          rawTracks.length === 0
            ? "У цьому плейлисті ще немає треків. Додавайте улюблені треки кнопкою «+» у будь-якому списку!"
            : "За вашим запитом треків не знайдено",
        ),
      );
      return;
    }

    const displayList = indexed.map((x) => x.t);
    const ul = h("ol", { class: "list" });

    ul.append(...indexed.map(({ t, realIndex }, viewIdx) => {
      const dragHandle = dragAllowed
        ? h("span", {
            class: "drag-handle",
            title: "Перетягніть для зміни порядку",
            "aria-hidden": "true",
          }, "⋮⋮")
        : null;

      const extraActions = [];
      if (canReorder && !q && sortMode === "default") {
        const upBtn = h("button", {
          type: "button",
          class: "btn icon",
          title: "Перемістити вище",
          "aria-label": `Перемістити «${t.title}» вище`,
          disabled: realIndex === 0,
          onclick: (e) => {
            e.stopPropagation();
            if (moveTrackInPlaylist(playlist.id, realIndex, realIndex - 1)) renderTracks();
          },
        }, h("svg", { class: "i", style: "width:13px;height:13px;" }, h("use", { href: "#i-arrow-up" })));

        const downBtn = h("button", {
          type: "button",
          class: "btn icon",
          title: "Перемістити нижче",
          "aria-label": `Перемістити «${t.title}» нижче`,
          disabled: realIndex === rawTracks.length - 1,
          onclick: (e) => {
            e.stopPropagation();
            if (moveTrackInPlaylist(playlist.id, realIndex, realIndex + 1)) renderTracks();
          },
        }, h("svg", { class: "i", style: "width:13px;height:13px;" }, h("use", { href: "#i-arrow-down" })));

        const removeBtn = h("button", {
          type: "button",
          class: "btn icon btn-remove-track",
          title: "Видалити з цього плейлиста",
          "aria-label": `Видалити «${t.title}» з плейлиста`,
          onclick: (e) => {
            e.stopPropagation();
            removeTrackFromPlaylist(playlist.id, realIndex);
            toast(`«${t.title}» видалено з плейлиста`);
            renderTracks();
            renderHero();
          },
        }, h("svg", { class: "i" }, h("use", { href: "#i-trash" })));

        extraActions.push(h("div", { class: "playlist-reorder-group" }, upBtn, downBtn), removeBtn);
      }

      const spotifyTrackTag = t.spotifyUri
        ? h("span", { class: "spotify-track-tag", title: "Синхронізовано зі Spotify" },
            h("svg", { class: "i" }, h("use", { href: "#i-spotify" })),
          )
        : null;

      return createTrackRow(t, viewIdx, displayList, {
        rank: true,
        rankNumber: realIndex + 1,
        createPlaylistBtn: null,
        dragHandle,
        titleExtra: spotifyTrackTag,
        extraActions,
      });
    }));

    if (dragAllowed) {
      enableDragReorder(ul, {
        onReorder: (fromIdx, toIdx) => {
          if (moveTrackInPlaylist(playlist.id, fromIdx, toIdx)) {
            renderTracks();
          }
        },
      });
    }

    trackListContainer.replaceChildren(ul);
  };

  const controlsBar = h("div", { class: "playlist-controls-bar" },
    h("input", {
      type: "search",
      placeholder: "Фільтр у цьому плейлисті…",
      class: "form-input playlist-filter-input",
      "aria-label": "Фільтр у плейлисті",
      oninput: (e) => {
        searchQuery = e.target.value;
        renderTracks();
      },
    }),
    createCustomSelect({
      ariaLabel: "Сортування треків",
      options: [
        { value: "default", label: "Порядок у плейлисті" },
        { value: "title", label: "За назвою" },
        { value: "artist", label: "За виконавцем" },
      ],
      value: sortMode,
      onChange: (val) => {
        sortMode = val;
        renderTracks();
      },
    }).el,
  );

  card.append(backBar, heroSection, controlsBar, trackListContainer);
  container.append(card);
  renderTracks();
};

// ── Main Entrypoint for router ───────────────────────────────────────
export const mountPlaylistsView = (container, playlistId) => {
  if (playlistId) mountPlaylistDetail(container, playlistId);
  else mountPlaylistsOverview(container);
};
