const SVG_NS = "http://www.w3.org/2000/svg";
const PLACEHOLDER_HASH = "2a96cbd8b46e442fc41c2b86b821562f"; // зірочка-заглушка Last.fm

export const $ = (selector, root = document) => root.querySelector(selector);
export const fmt = new Intl.NumberFormat("uk-UA");
const rtf = new Intl.RelativeTimeFormat("uk", { numeric: "auto" });

// ── Мережа ──────────────────────────────────────────────────────────
export const fetchJSON = async (url, init) => {
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${res.statusText || url}`);
  }
  return res.json();
};

// ── Сховище ─────────────────────────────────────────────────────────
export const readJSON = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback; }
  catch { return fallback; }
};
export const writeJSON = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* квота */ }
};

// ── DOM ─────────────────────────────────────────────────────────────
const SVG_TAGS = new Set(["svg", "use", "path", "circle", "rect", "g", "line", "polyline", "polygon"]);

export const h = (tag, props = {}, ...kids) => {
  const isSvg = SVG_TAGS.has(tag);
  const el = isSvg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name === "class") {
      if (isSvg) el.setAttribute("class", value);
      else el.className = value;
    }
    else if (value != null && value !== false) el.setAttribute(name, value === true ? "" : value);
  }
  el.append(...kids.flat().filter((k) => k != null && k !== false));
  return el;
};

export const icon = (name) => {
  const svg = document.createElementNS(SVG_NS, "svg");
  const use = document.createElementNS(SVG_NS, "use");
  svg.setAttribute("class", "i");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
};

let toastTimer;
export const toast = (message) => {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 4000);
};

// ── Дані ────────────────────────────────────────────────────────────
export const asArray = (value) => (value == null ? [] : [value].flat());
export const key = (artist, title) => `${artist}\u0000${title}`.toLowerCase();
export const query = ({ artist, title }) => `${artist} ${title}`.trim();

// Fisher–Yates: `sort(() => Math.random() - .5)` дає нерівномірне перемішування
export const shuffle = (list) => {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

export const ago = (ts) => {
  const n = Number(ts);
  if (!ts || !Number.isFinite(n)) return "";
  const sec = Math.round(n - Date.now() / 1000);
  const [value, unit] =
    Math.abs(sec) < 3600 ? [Math.round(sec / 60), "minute"]
    : Math.abs(sec) < 86400 ? [Math.round(sec / 3600), "hour"]
    : [Math.round(sec / 86400), "day"];
  return rtf.format(value, unit);
};

export const cover = (images = [], size = "extralarge") => {
  const url = (images.find((i) => i.size === size) ?? images.at(-1))?.["#text"];
  return url && !url.includes(PLACEHOLDER_HASH) ? url : null;
};

export const coverEl = (url, cls) =>
  url ? h("img", { class: cls, src: url, alt: "", loading: "lazy" }) : h("div", { class: `${cls} ph` }, icon("note"));

export const artistHref = (artist) => `#/artist?name=${encodeURIComponent(artist)}`;

// ── Custom Acrylic Select Component (Delegated + Accessible) ──────────
let selectListenersBound = false;
const closeAllSelects = (except = null) => {
  document.querySelectorAll(".custom-select.open").forEach((el) => {
    if (el !== except) {
      el.classList.remove("open");
      const btn = el.querySelector(".custom-select-trigger");
      if (btn) btn.setAttribute("aria-expanded", "false");
    }
  });
};

const ensureSelectGlobalListeners = () => {
  if (selectListenersBound || typeof document === "undefined") return;
  selectListenersBound = true;
  document.addEventListener("click", (e) => {
    const inside = e.target?.closest?.(".custom-select");
    closeAllSelects(inside || null);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAllSelects(null);
  });
};

export const createCustomSelect = ({ options, value, onChange, ariaLabel = "Вибір значення" }) => {
  ensureSelectGlobalListeners();
  let currentVal = value;
  let optionEls = [];
  const menuId = `cs-menu-${Math.random().toString(36).slice(2, 9)}`;
  const container = h("div", { class: "custom-select" });
  const labelEl = h("span", {}, options.find((o) => o.value === currentVal)?.label || currentVal);

  const setOpen = (open) => {
    closeAllSelects(open ? container : null);
    container.classList.toggle("open", open);
    trigger.setAttribute("aria-expanded", open ? "true" : "false");
  };

  const selectValue = (val, focusTrigger = false) => {
    const changed = currentVal !== val;
    currentVal = val;
    labelEl.textContent = options.find((o) => o.value === currentVal)?.label || currentVal;
    setOpen(false);
    renderOptions();
    if (focusTrigger) trigger.focus();
    if (changed) onChange(currentVal);
  };

  const trigger = h("button", {
    type: "button",
    class: "custom-select-trigger",
    "aria-haspopup": "listbox",
    "aria-expanded": "false",
    "aria-controls": menuId,
    "aria-label": ariaLabel,
    onclick: (e) => {
      e.stopPropagation();
      const willOpen = !container.classList.contains("open");
      setOpen(willOpen);
      if (willOpen) {
        const selectedEl = optionEls.find((el) => el.dataset.value === String(currentVal)) || optionEls[0];
        selectedEl?.focus();
      }
    },
    onkeydown: (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setOpen(true);
        const idx = Math.max(0, options.findIndex((o) => o.value === currentVal));
        optionEls[idx]?.focus();
      }
    },
  },
    labelEl,
    h("svg", { class: "i chevron" }, h("use", { href: "#i-chevron-down" })),
  );

  const menu = h("div", { id: menuId, class: "custom-select-menu", role: "listbox", "aria-label": ariaLabel });

  const renderOptions = () => {
    optionEls = options.map((opt, idx) => {
      const selected = opt.value === currentVal;
      const optEl = h("div", {
        class: "custom-select-option" + (selected ? " selected" : ""),
        role: "option",
        tabindex: "-1",
        "aria-selected": selected ? "true" : "false",
        "data-value": String(opt.value),
        onclick: (e) => {
          e.stopPropagation();
          selectValue(opt.value, true);
        },
        onkeydown: (e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            optionEls[(idx + 1) % optionEls.length]?.focus();
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            optionEls[(idx - 1 + optionEls.length) % optionEls.length]?.focus();
          } else if (e.key === "Home") {
            e.preventDefault();
            optionEls[0]?.focus();
          } else if (e.key === "End") {
            e.preventDefault();
            optionEls[optionEls.length - 1]?.focus();
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            selectValue(opt.value, true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            setOpen(false);
            trigger.focus();
          }
        },
      }, opt.label);
      return optEl;
    });
    menu.replaceChildren(...optionEls);
  };
  renderOptions();

  container.append(trigger, menu);

  return {
    el: container,
    setValue: (newVal) => {
      currentVal = newVal;
      labelEl.textContent = options.find((o) => o.value === currentVal)?.label || currentVal;
      renderOptions();
    },
    getValue: () => currentVal,
  };
};

// ── Native Modal Dialog Helpers ─────────────────────────────────────
export const attachDialogLightDismiss = (dialog) => {
  if (!dialog) return;
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close("dismiss");
    });
  }
  dialog.addEventListener("close", () => {
    // Скидання returnValue після завершення закриття, щоб наступне відкриття було чистим
    queueMicrotask(() => { dialog.returnValue = ""; });
  });
};

export const confirmDialog = ({
  title = "Підтвердження",
  message = "",
  confirmText = "Підтвердити",
  cancelText = "Скасувати",
  danger = false,
} = {}) => new Promise((resolve) => {
  const titleId = `dlg-title-${Math.random().toString(36).slice(2, 8)}`;
  let settled = false;
  const finish = (val) => {
    if (settled) return;
    settled = true;
    resolve(val);
  };

  const cancelBtn = h("button", {
    type: "button",
    class: "btn btn-ghost",
    ...(danger ? { autofocus: true } : {}),
    onclick: () => dlg.close("cancel"),
  }, cancelText);

  const okBtn = h("button", {
    type: "button",
    class: `btn ${danger ? "btn-danger" : "btn-primary"}`,
    ...(!danger ? { autofocus: true } : {}),
    onclick: () => dlg.close("confirm"),
  }, confirmText);

  const dlg = h("dialog", {
    class: "modal confirm-dialog",
    closedby: "any",
    "aria-labelledby": titleId,
  },
    h("div", { class: "modal-h" },
      h("h2", { id: titleId }, title),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити", onclick: () => dlg.close("cancel") }, "×"),
    ),
    h("div", { class: "confirm-dialog-body" }, h("p", {}, message)),
    h("div", { class: "confirm-dialog-actions" }, cancelBtn, okBtn),
  );

  attachDialogLightDismiss(dlg);
  dlg.addEventListener("close", () => {
    const confirmed = dlg.returnValue === "confirm";
    dlg.remove();
    finish(confirmed);
  });

  document.body.append(dlg);
  dlg.showModal();
});

// ── Loved tracks local cache ─────────────────────────────────────────
const LS_LOVED = "scrobble-deck:loved-tracks";
const lovedSet = new Set(readJSON(LS_LOVED, []));

export const isTrackLoved = (artist, title) => {
  if (!artist || !title) return false;
  return lovedSet.has(key(artist, title));
};

export const setTrackLoved = (artist, title, loved) => {
  if (!artist || !title) return;
  const k = key(artist, title);
  if (loved) lovedSet.add(k);
  else lovedSet.delete(k);
  writeJSON(LS_LOVED, [...lovedSet]);
};

export const syncLovedTracks = (tracks, replace = false) => {
  if (replace) lovedSet.clear();
  for (const t of tracks) {
    if (t.artist && t.title) lovedSet.add(key(t.artist, t.title));
  }
  writeJSON(LS_LOVED, [...lovedSet]);
};

// ── Artist & Track image resolution ──────────────────────────────────
// Last.fm публічний API не повертає фото виконавців і часто не дає обкладинку в getTopTracks / getLovedTracks.
// Кешуємо знайдені URL у localStorage на 14 днів з LRU-обмеженням розміру.
const LS_ART = "scrobble-deck:artist-img-v2";
const LS_TRK = "scrobble-deck:track-img-v2";
const IMG_TTL = 14 * 24 * 3600 * 1000;
const MAX_IMG_CACHE = 350;

export const pruneTimedStore = (store, ttl = IMG_TTL, maxEntries = MAX_IMG_CACHE, now = Date.now()) => {
  const entries = Object.entries(store).filter(([, v]) => v && typeof v === "object" && now - v.ts < ttl);
  if (entries.length > maxEntries) {
    entries.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
    entries.length = maxEntries;
  }
  return Object.fromEntries(entries);
};

const loadStore = (k) => {
  try {
    const parsed = JSON.parse(localStorage.getItem(k) ?? "{}");
    return parsed && typeof parsed === "object" ? pruneTimedStore(parsed) : {};
  } catch { return {}; }
};
const saveStore = (k, store) => {
  try {
    const pruned = pruneTimedStore(store);
    localStorage.setItem(k, JSON.stringify(pruned));
    return pruned;
  } catch { /* квота */ return store; }
};

let artStore = loadStore(LS_ART);
let trkStore = loadStore(LS_TRK);
const inflightArt = new Map();
const inflightTrk = new Map();

// Обмежувач паралельних запитів до зовнішніх API обкладинок
const createSemaphore = (limit = 4) => {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
};
const withImgLimit = createSemaphore(4);

async function resolveArtistImg(name, mbid) {
  // 1. TheAudioDB
  try {
    const res = await fetch(
      `https://www.theaudiodb.com/api/v1/json/2/search.php?s=${encodeURIComponent(name)}`
    );
    if (res.ok) {
      const data = await res.json();
      const url = data?.artists?.[0]?.strArtistThumb;
      if (url) return url;
    }
  } catch { /* далі */ }

  // 2. MusicBrainz → Wikidata → Wikimedia Commons
  if (mbid) {
    try {
      const mbRes = await fetch(
        `https://musicbrainz.org/ws/2/artist/${mbid}?inc=url-rels&fmt=json`
      );
      if (mbRes.ok) {
        const mbData = await mbRes.json();
        const wdRel = mbData.relations?.find((r) => r.type === "wikidata");
        if (wdRel) {
          const wdId = wdRel.url.resource.split("/").pop();
          const wdRes = await fetch(
            `https://www.wikidata.org/w/api.php?action=wbgetclaims&entity=${wdId}&property=P18&format=json&origin=*`
          );
          if (wdRes.ok) {
            const wdData = await wdRes.json();
            const imgName = wdData?.claims?.P18?.[0]?.mainsnak?.datavalue?.value;
            if (imgName) {
              return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(imgName)}?width=300`;
            }
          }
        }
      }
    } catch { /* далі */ }
  }

  // 3. iTunes Search API — обкладинка найпопулярнішого релізу виконавця
  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(name)}&entity=album&limit=1`
    );
    if (res.ok) {
      const data = await res.json();
      const art = data?.results?.[0]?.artworkUrl100;
      if (art) return art.replace("100x100bb", "300x300bb");
    }
  } catch { /* далі */ }

  return null;
}

export const getArtistImage = async (name, mbid = "") => {
  if (!name) return null;
  const k = name.toLowerCase();
  const cached = artStore[k];
  if (cached && Date.now() - cached.ts < IMG_TTL) return cached.url;
  if (inflightArt.has(k)) return inflightArt.get(k);

  const p = withImgLimit(() => resolveArtistImg(name, mbid)).then((url) => {
    artStore[k] = { url, ts: Date.now() };
    artStore = saveStore(LS_ART, artStore);
    inflightArt.delete(k);
    return url;
  });
  inflightArt.set(k, p);
  return p;
};

async function resolveTrackImg(artist, title, lfmFn) {
  // 1. Last.fm track.getInfo → album.image
  if (lfmFn) {
    try {
      const data = await lfmFn("track.getInfo", { artist, track: title, autocorrect: 1 });
      const url = cover(data?.track?.album?.image);
      if (url) return url;
    } catch { /* далі */ }
  }

  // 2. iTunes Search API — обкладинка альбому треку
  try {
    const q = `${artist} ${title}`.trim();
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&limit=1`
    );
    if (res.ok) {
      const data = await res.json();
      const art = data?.results?.[0]?.artworkUrl100;
      if (art) return art.replace("100x100bb", "300x300bb");
    }
  } catch { /* далі */ }

  return null;
}

export const getTrackImage = async (artist, title, lfmFn) => {
  if (!artist || !title) return null;
  const k = key(artist, title);
  const cached = trkStore[k];
  if (cached && Date.now() - cached.ts < IMG_TTL) return cached.url;
  if (inflightTrk.has(k)) return inflightTrk.get(k);

  const p = withImgLimit(() => resolveTrackImg(artist, title, lfmFn)).then((url) => {
    trkStore[k] = { url, ts: Date.now() };
    trkStore = saveStore(LS_TRK, trkStore);
    inflightTrk.delete(k);
    return url;
  });
  inflightTrk.set(k, p);
  return p;
};

// Створює DOM-елемент обкладинки треку з автоматичним підвантаженням обкладинки альбому
export const trackCoverEl = (track, cls, lfmFn) => {
  if (track.img) {
    return h("img", { class: cls, src: track.img, alt: "", loading: "lazy" });
  }
  const k = track.artist && track.title ? key(track.artist, track.title) : null;
  const cachedUrl = k && trkStore[k] && (Date.now() - trkStore[k].ts < IMG_TTL) ? trkStore[k].url : null;
  if (cachedUrl) {
    track.img = cachedUrl;
    return h("img", { class: cls, src: cachedUrl, alt: "", loading: "lazy" });
  }
  const ph = h("div", { class: `${cls} ph` }, icon("note"));
  if (track.artist && track.title) {
    getTrackImage(track.artist, track.title, lfmFn).then((url) => {
      if (!url) return;
      track.img = url;
      const img = h("img", { class: cls, src: url, alt: "", loading: "lazy" });
      img.onerror = () => {};
      ph.replaceWith(img);
    }).catch(() => {});
  }
  return ph;
};