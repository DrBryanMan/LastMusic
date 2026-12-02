import { h, fmt, icon, coverEl, artistHref, toast } from "./utils.js";
import { config } from "./lastfm.js";
import { playList, appendToQueue } from "./player.js";
import { fetchAlbumInfo, createTrackRow } from "./ui-shared.js";
import { createAddPlBtn, createPlaylist, addTrackToPlaylist } from "./playlists.js";

export const mountAlbumView = async (container, artistName, albumName) => {
  container.innerHTML = "";
  if (!artistName || !albumName) {
    container.append(h("div", { class: "card subpage-card", style: "padding:32px;text-align:center;" }, "Альбом не вказано"));
    return;
  }

  const card = h("div", { class: "card subpage-card" });
  const backBar = h("div", { class: "back-bar" },
    h("a", { class: "btn sm", href: artistHref(artistName) }, `← ${artistName}`),
  );
  const body = h("div", {}, h("div", { class: "loading" }, "Завантаження альбому…"));
  card.append(backBar, body);
  container.append(card);

  try {
    if (!config.lfmKey) throw new Error("Вкажіть Last.fm API Key у налаштуваннях, щоб переглядати альбоми");
    const info = await fetchAlbumInfo(artistName, albumName);
    const totalSec = info.tracks.reduce((acc, t) => acc + (t.duration || 0), 0);
    const totalMin = totalSec > 0 ? Math.round(totalSec / 60) : 0;

    const hero = h("div", { class: "playlist-detail-hero" },
      coverEl(info.img, "playlist-detail-cover"),
      h("div", { class: "playlist-hero-info" },
        h("div", { class: "playlist-hero-badges" }, h("span", { class: "badge-origin local" }, "Альбом")),
        h("h1", { class: "playlist-hero-title" }, info.name),
        h("div", { style: "margin-bottom:8px;" },
          h("a", { class: "artist-link", href: artistHref(info.artist), style: "font-size:15px;font-weight:500;" }, info.artist),
        ),
        h("div", { class: "playlist-hero-meta" },
          `${info.tracks.length} треків`,
          totalMin ? ` · ~${totalMin} хв` : "",
          info.listeners ? ` · ${fmt.format(info.listeners)} слухачів` : "",
          info.playcount ? ` · ${fmt.format(info.playcount)} прослуховувань` : "",
        ),
        info.tags.length
          ? h("div", { class: "tags-row", style: "margin-top:8px;" }, ...info.tags.slice(0, 5).map((g) => h("span", { class: "tag-pill" }, g)))
          : null,
        h("div", { class: "playlist-hero-actions", style: "margin-top:12px;" },
          h("button", {
            type: "button",
            class: "btn accent",
            onclick: () => {
              if (!info.tracks.length) { playList([{ artist: info.artist, title: info.name, img: info.img }], 0); return; }
              playList(info.tracks, 0);
            },
          }, icon("play"), "Слухати альбом"),
          info.tracks.length
            ? h("button", {
                type: "button",
                class: "btn",
                onclick: () => { appendToQueue(info.tracks); toast(`Додано ${info.tracks.length} треків у чергу`); },
              }, icon("plus"), "У чергу")
            : null,
          info.tracks.length
            ? h("button", {
                type: "button",
                class: "btn",
                onclick: () => {
                  const pl = createPlaylist(`${info.artist} — ${info.name}`, "Збережено зі сторінки альбому");
                  info.tracks.forEach((t) => addTrackToPlaylist(pl.id, t));
                  toast(`Збережено плейлист «${pl.title}»`);
                },
              }, icon("playlist-add"), "Зберегти як плейлист")
            : null,
        ),
      ),
    );

    const tracksWrap = info.tracks.length
      ? h("ol", { class: "list" }, ...info.tracks.map((t, i) =>
          createTrackRow(t, i, info.tracks, { rank: true, createPlaylistBtn: createAddPlBtn })
        ))
      : h("div", { style: "padding:32px;text-align:center;color:var(--text-2);" }, "Трекліст недоступний у базі Last.fm");

    body.replaceChildren(hero, tracksWrap);
  } catch (err) {
    body.replaceChildren(h("div", { style: "padding:32px;text-align:center;color:var(--text-2);" }, err.message));
  }
};
