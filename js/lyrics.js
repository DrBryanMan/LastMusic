import { h, icon, trackCoverEl, attachDialogLightDismiss, toast } from "./utils.js";
import { lfm } from "./lastfm.js";
import { currentTrack, getPlaybackState, seekToSec } from "./player.js";

const lyricsCache = new Map();

export const parseLrc = (lrcText = "") => {
  if (!lrcText || typeof lrcText !== "string") return [];
  const lines = [];
  const tagRe = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const rawLine of lrcText.split(/\r?\n/)) {
    const matches = [...rawLine.matchAll(tagRe)];
    if (!matches.length) continue;
    const text = rawLine.replace(tagRe, "").trim();
    if (!text) continue;
    for (const m of matches) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const fracRaw = m[3] || "0";
      const ms = Number(fracRaw.padEnd(3, "0").slice(0, 3));
      const time = min * 60 + sec + ms / 1000;
      lines.push({ time, text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
};

export const fetchLyricsForTrack = async (track) => {
  if (!track?.artist || !track?.title) return null;
  const cacheKey = `${track.artist}\0${track.title}`.toLowerCase();
  if (lyricsCache.has(cacheKey)) return lyricsCache.get(cacheKey);

  const cleanTitle = track.title.replace(/\s*\([^)]*(remaster|feat|ft\.|live|version)[^)]*\)/gi, "").trim();
  const cleanArtist = track.artist.split(/[,&]|feat\.|ft\./i)[0].trim();

  const tryUrls = [
    `https://lrclib.net/api/get?artist_name=${encodeURIComponent(cleanArtist)}&track_name=${encodeURIComponent(cleanTitle)}${track.duration > 0 ? `&duration=${Math.round(track.duration)}` : ""}`,
    `https://lrclib.net/api/search?artist_name=${encodeURIComponent(cleanArtist)}&track_name=${encodeURIComponent(cleanTitle)}`,
  ];

  for (const url of tryUrls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const raw = await res.json();
      const item = Array.isArray(raw) ? raw.find((x) => x.syncedLyrics || x.plainLyrics) : raw;
      if (item && (item.syncedLyrics || item.plainLyrics)) {
        const result = {
          synced: parseLrc(item.syncedLyrics || ""),
          plain: item.plainLyrics || "",
          source: "LRCLIB",
        };
        lyricsCache.set(cacheKey, result);
        return result;
      }
    } catch {
      // Наступний спосіб
    }
  }

  lyricsCache.set(cacheKey, null);
  return null;
};

let syncTimer = null;

export const openLyricsModal = async (track = currentTrack()) => {
  if (!track) {
    toast("Спочатку увімкніть трек");
    return;
  }

  document.getElementById("lyrics-dialog")?.remove();
  clearInterval(syncTimer);

  const titleId = "lyrics-dlg-title";
  const dialog = h("dialog", {
    class: "playlist-dialog lyrics-dialog",
    id: "lyrics-dialog",
    closedby: "any",
    "aria-labelledby": titleId,
  });
  attachDialogLightDismiss(dialog);

  const closeDialog = () => {
    clearInterval(syncTimer);
    dialog.close();
    dialog.remove();
  };

  dialog.addEventListener("close", () => clearInterval(syncTimer));

  const body = h("div", { class: "lyrics-body" },
    h("div", { class: "lyrics-loading" }, "Пошук тексту пісні…"),
  );

  dialog.append(
    h("div", { class: "dialog-header" },
      h("div", { style: "display:flex;align-items:center;gap:10px;min-width:0;" },
        trackCoverEl(track, "picker-track-thumb", lfm),
        h("div", { style: "min-width:0;" },
          h("h3", { id: titleId, style: "margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" }, track.title),
          h("div", { style: "font-size:12px;color:var(--text-2);" }, track.artist),
        ),
      ),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити", onclick: closeDialog }, "×"),
    ),
    body,
  );

  document.body.append(dialog);
  dialog.showModal();

  const data = await fetchLyricsForTrack(track);
  if (!dialog.isConnected) return;

  if (!data) {
    body.replaceChildren(
      h("div", { class: "lyrics-empty" },
        h("p", {}, "Текст для цього треку не знайдено в LRCLIB."),
        h("a", {
          class: "btn sm",
          href: `https://www.google.com/search?q=${encodeURIComponent(`${track.artist} ${track.title} lyrics`)}`,
          target: "_blank",
          rel: "noopener",
        }, icon("external"), "Пошукати в Google"),
      ),
    );
    return;
  }

  if (data.synced.length > 0) {
    const lineEls = data.synced.map((line) =>
      h("button", {
        type: "button",
        class: "lyric-line synced",
        "data-time": String(line.time),
        onclick: () => seekToSec(line.time),
      }, line.text)
    );
    body.replaceChildren(
      h("div", { class: "lyrics-lines" }, ...lineEls),
      h("div", { class: "lyrics-source" }, "Синхронізований текст · LRCLIB (клік по рядку перемотує)"),
    );

    let lastActiveIdx = -1;
    const updateHighlight = () => {
      const { cur } = getPlaybackState();
      let activeIdx = -1;
      for (let i = 0; i < data.synced.length; i++) {
        if (data.synced[i].time <= cur + 0.25) activeIdx = i;
        else break;
      }
      if (activeIdx !== lastActiveIdx) {
        if (lastActiveIdx >= 0) lineEls[lastActiveIdx]?.classList.remove("active");
        if (activeIdx >= 0) {
          const el = lineEls[activeIdx];
          el?.classList.add("active");
          el?.scrollIntoView({ block: "center", behavior: "smooth" });
        }
        lastActiveIdx = activeIdx;
      }
    };
    updateHighlight();
    syncTimer = setInterval(updateHighlight, 250);
  } else {
    body.replaceChildren(
      h("pre", { class: "lyrics-plain" }, data.plain),
      h("div", { class: "lyrics-source" }, "Текст · LRCLIB"),
    );
  }
};
