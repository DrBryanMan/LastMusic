import { h, icon, artistHref, coverEl, getArtistImage, key } from "./utils.js";
import { config, lfmSearch } from "./lastfm.js";
import { playList, getUseCloudFallback } from "./player.js";
import { createTrackRow, playAlbum } from "./ui-shared.js";
import { createAddPlBtn, getPlaylists } from "./playlists.js";

const searchYtmDirect = async (q) => {
  if (!q.trim()) return [];
  if (!getUseCloudFallback()) {
    try {
      const res = await fetch(`/api/ytm/search?q=${encodeURIComponent(q)}&filter=songs&limit=12`);
      if (res.ok) {
        const data = await res.json();
        return (data?.items || []).map((x) => ({
          artist: x.artist || "YouTube Music",
          title: x.title || "",
          img: x.thumbnail || null,
          duration: x.duration || 0,
        })).filter((x) => x.title);
      }
    } catch {}
  }
  return [];
};

const searchLocalPlaylists = (q) => {
  const needle = q.toLowerCase().trim();
  if (!needle) return { playlists: [], tracks: [] };
  const playlists = [];
  const tracks = [];
  const seen = new Set();

  for (const pl of getPlaylists()) {
    if ((pl.title || "").toLowerCase().includes(needle)) {
      playlists.push(pl);
    }
    for (const t of pl.tracks || []) {
      const hay = `${t.artist || ""} ${t.title || ""}`.toLowerCase();
      if (hay.includes(needle)) {
        const k = key(t.artist, t.title);
        if (!seen.has(k)) {
          seen.add(k);
          tracks.push(t);
        }
      }
    }
  }
  return { playlists, tracks: tracks.slice(0, 20) };
};

export const mountSearchView = async (container, initialQuery = "") => {
  container.innerHTML = "";
  let q = (initialQuery || "").trim();

  const searchInput = h("input", {
    type: "search",
    class: "form-input search-hero-input",
    placeholder: "Пошук треків, виконавців, альбомів, плейлистів…",
    value: q,
    "aria-label": "Універсальний пошук",
  });

  const submitBtn = h("button", { type: "submit", class: "btn accent" }, "Знайти");
  const resultsBox = h("div", { class: "search-results-box" });

  const form = h("form", {
    class: "search-hero-form",
    onsubmit: (e) => {
      e.preventDefault();
      q = searchInput.value.trim();
      location.hash = q ? `#/search?q=${encodeURIComponent(q)}` : "#/search";
      runSearch();
    },
  }, searchInput, submitBtn);

  const card = h("div", { class: "card subpage-card" },
    h("div", { class: "search-page-head" },
      h("h2", { style: "margin:0 0 10px;padding:0;" }, "Пошук"),
      form,
    ),
    resultsBox,
  );
  container.append(card);

  const runSearch = async () => {
    if (!q) {
      resultsBox.replaceChildren(
        h("div", { style: "padding:40px 24px;text-align:center;color:var(--text-2);" },
          "Введіть назву треку, виконавця чи альбому. Натисніть / будь-де, щоб швидко перейти до пошуку."
        ),
      );
      return;
    }

    resultsBox.replaceChildren(h("div", { style: "padding:32px;text-align:center;color:var(--text-2);" }, `Пошук «${q}»…`));

    const local = searchLocalPlaylists(q);
    const [ytmTracks, lfmTracksRes, lfmArtistsRes, lfmAlbumsRes] = await Promise.all([
      searchYtmDirect(q).catch(() => []),
      config.lfmKey ? lfmSearch("tracks", q, 1, 12).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
      config.lfmKey ? lfmSearch("artists", q, 1, 8).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
      config.lfmKey ? lfmSearch("albums", q, 1, 8).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
    ]);

    const fragments = [];

    if (ytmTracks.length) {
      const ul = h("ol", { class: "list" }, ...ytmTracks.map((t, i) =>
        createTrackRow(t, i, ytmTracks, { rank: true, createPlaylistBtn: createAddPlBtn })
      ));
      fragments.push(h("section", { class: "search-section" }, h("h3", { class: "search-sec-title" }, "YouTube Music"), ul));
    }

    if (lfmTracksRes.items.length) {
      const ul = h("ol", { class: "list" }, ...lfmTracksRes.items.map((t, i) =>
        createTrackRow(t, i, lfmTracksRes.items, { rank: true, createPlaylistBtn: createAddPlBtn })
      ));
      fragments.push(h("section", { class: "search-section" }, h("h3", { class: "search-sec-title" }, "Треки Last.fm"), ul));
    }

    if (lfmArtistsRes.items.length) {
      const grid = h("div", { class: "grid-top" }, ...lfmArtistsRes.items.map((item) => {
        const imgBox = coverEl(item.img, "grid-card-img");
        if (!item.img) {
          getArtistImage(item.artist, item.mbid).then((url) => {
            if (url) imgBox.replaceWith(h("img", { class: "grid-card-img", src: url, alt: "", loading: "lazy" }));
          });
        }
        return h("a", { class: "grid-card", href: artistHref(item.artist), style: "text-decoration:none;color:inherit;" },
          imgBox,
          h("div", { class: "grid-card-info" }, h("b", {}, item.artist), h("span", {}, "Виконавець")),
        );
      }));
      fragments.push(h("section", { class: "search-section" }, h("h3", { class: "search-sec-title" }, "Виконавці"), grid));
    }

    if (lfmAlbumsRes.items.length) {
      const grid = h("div", { class: "grid-top" }, ...lfmAlbumsRes.items.map((item) => {
        const albHref = `#/album?artist=${encodeURIComponent(item.artist)}&name=${encodeURIComponent(item.title)}`;
        return h("div", {
          class: "grid-card",
          onclick: () => { location.hash = albHref; },
        },
          h("div", { style: "position:relative;" },
            coverEl(item.img, "grid-card-img"),
            h("button", {
              type: "button",
              class: "playlist-card-play-btn",
              title: "Слухати альбом",
              onclick: (e) => {
                e.stopPropagation();
                playAlbum(item.artist, item.title, item.img);
              },
            }, icon("play")),
          ),
          h("div", { class: "grid-card-info" }, h("b", {}, item.title), h("span", {}, item.artist)),
        );
      }));
      fragments.push(h("section", { class: "search-section" }, h("h3", { class: "search-sec-title" }, "Альбоми"), grid));
    }

    if (local.playlists.length || local.tracks.length) {
      const box = h("section", { class: "search-section" }, h("h3", { class: "search-sec-title" }, "У моїх плейлистах"));
      if (local.playlists.length) {
        box.append(h("div", { class: "tags-row", style: "padding:4px 16px 8px;" }, ...local.playlists.map((pl) =>
          h("a", { class: "tag-pill", href: `#/playlists?id=${encodeURIComponent(pl.id)}` }, pl.title)
        )));
      }
      if (local.tracks.length) {
        box.append(h("ol", { class: "list" }, ...local.tracks.map((t, i) =>
          createTrackRow(t, i, local.tracks, { rank: true, createPlaylistBtn: createAddPlBtn })
        )));
      }
      fragments.push(box);
    }

    if (!fragments.length) {
      resultsBox.replaceChildren(
        h("div", { style: "padding:40px 24px;text-align:center;color:var(--text-2);" },
          `За запитом «${q}» нічого не знайдено.`
        ),
      );
      return;
    }

    resultsBox.replaceChildren(...fragments);
  };

  runSearch();
};
