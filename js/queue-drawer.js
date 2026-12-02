import { h, icon, trackCoverEl, attachDialogLightDismiss, toast, key } from "./utils.js";
import { lfm } from "./lastfm.js";
import {
  getQueue,
  getQueueIndex,
  getRepeat,
  isShuffle,
  cycleRepeat,
  toggleShuffle,
  playIndex,
  removeFromQueue,
  moveInQueue,
  clearQueue,
  getSleepTimerRemaining,
  setSleepTimer,
  currentTrack,
  searchTrackVersions,
  switchTrackVersion,
  getCurrentMediaId,
} from "./player.js";
import { enableDragReorder } from "./ui-shared.js";
import { createPlaylist, addTrackToPlaylist } from "./playlist-store.js";

let queueDialog = null;
let sleepTicker = null;

const fmtClock = (sec) => {
  if (!sec || sec <= 0) return "";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};

export const renderQueueDrawerContent = () => {
  if (!queueDialog || !queueDialog.open) return;

  const listWrap = queueDialog.querySelector("#qd-list-wrap");
  const countEl = queueDialog.querySelector("#qd-count");
  const repeatBtn = queueDialog.querySelector("#qd-repeat");
  const shuffleBtn = queueDialog.querySelector("#qd-shuffle");
  const sleepBadge = queueDialog.querySelector("#qd-sleep-status");
  if (!listWrap) return;

  const q = getQueue();
  const activeIdx = getQueueIndex();
  const rep = getRepeat();
  const shuf = isShuffle();

  if (countEl) countEl.textContent = `${q.length} у черзі`;
  if (repeatBtn) {
    repeatBtn.classList.toggle("active", rep !== "off");
    repeatBtn.textContent = rep === "one" ? "Повтор: 1" : rep === "all" ? "Повтор: Всі" : "Повтор: Вимк.";
  }
  if (shuffleBtn) {
    shuffleBtn.classList.toggle("active", shuf);
  }

  const rem = getSleepTimerRemaining();
  if (sleepBadge) {
    sleepBadge.textContent = rem > 0 ? `Залишилось ${fmtClock(rem)}` : "";
  }

  if (!q.length) {
    listWrap.replaceChildren(
      h("div", { class: "qd-empty" }, "Черга відтворення порожня. Запустіть будь-який трек або плейлист."),
    );
    return;
  }

  const ul = h("ol", { class: "list qd-list" });
  ul.append(...q.map((t, i) => {
    const isActive = i === activeIdx;
    return h("li", {
      class: `row${isActive ? " active" : ""}`,
      "data-key": key(t.artist, t.title),
      onclick: (e) => {
        if (e.target.closest("button, .drag-handle")) return;
        playIndex(i, "manual");
      },
    },
      h("span", { class: "drag-handle", title: "Перетягнути", "aria-hidden": "true" }, "⋮⋮"),
      h("span", { class: "rank-num" }, isActive ? "▶" : String(i + 1)),
      trackCoverEl(t, "thumb", lfm),
      h("div", { class: "meta" },
        h("button", {
          type: "button",
          class: "row-title-btn",
          onclick: () => playIndex(i, "manual"),
        }, h("b", {}, t.title || t.artist)),
        h("span", {}, t.artist || ""),
      ),
      h("button", {
        type: "button",
        class: "btn icon",
        title: "Видалити з черги",
        "aria-label": `Прибрати «${t.title}» з черги`,
        onclick: (e) => {
          e.stopPropagation();
          removeFromQueue(i);
        },
      }, icon("trash")),
    );
  }));

  enableDragReorder(ul, {
    onReorder: (fromIdx, toIdx) => moveInQueue(fromIdx, toIdx),
  });

  listWrap.replaceChildren(ul);
};

export const openQueueDrawer = () => {
  if (!queueDialog) {
    const titleId = "queue-drawer-title";
    queueDialog = h("dialog", {
      id: "queue-drawer",
      class: "drawer-dialog",
      closedby: "any",
      "aria-labelledby": titleId,
    });
    attachDialogLightDismiss(queueDialog);

    const close = () => {
      clearInterval(sleepTicker);
      queueDialog.close();
    };
    queueDialog.addEventListener("close", () => clearInterval(sleepTicker));

    const sleepBtns = [0, 15, 30, 45, 60].map((mins) =>
      h("button", {
        type: "button",
        class: "btn sm",
        onclick: () => {
          setSleepTimer(mins);
          if (mins === 0) toast("Таймер сну вимкнено");
          renderQueueDrawerContent();
        },
      }, mins === 0 ? "Вимк." : `${mins} хв`)
    );

    queueDialog.append(
      h("div", { class: "drawer-head" },
        h("div", {},
          h("h2", { id: titleId }, "Черга відтворення"),
          h("span", { id: "qd-count", class: "qd-sub" }),
        ),
        h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити чергу", onclick: close }, "×"),
      ),
      h("div", { class: "qd-toolbar" },
        h("button", {
          id: "qd-shuffle",
          type: "button",
          class: "btn sm",
          onclick: () => { toggleShuffle(); renderQueueDrawerContent(); },
        }, icon("shuffle"), "Перемішати"),
        h("button", {
          id: "qd-repeat",
          type: "button",
          class: "btn sm",
          onclick: () => { cycleRepeat(); renderQueueDrawerContent(); },
        }, "Повтор: Вимк."),
        h("button", {
          type: "button",
          class: "btn sm",
          title: "Зберегти поточну чергу як новий плейлист",
          onclick: () => {
            const q = getQueue();
            if (!q.length) { toast("Черга порожня"); return; }
            const pl = createPlaylist(`Черга (${new Date().toLocaleDateString("uk-UA")})`, "Збережено з плеєра");
            q.forEach((t) => addTrackToPlaylist(pl.id, t, { allowDuplicate: false }));
            toast(`Збережено плейлист «${pl.title}» (${q.length} треків)`);
          },
        }, icon("playlist-add"), "Зберегти"),
        h("button", {
          type: "button",
          class: "btn sm",
          onclick: () => clearQueue(true),
        }, icon("trash"), "Очистити"),
      ),
      h("div", { class: "qd-sleep-bar" },
        h("span", { class: "qd-sleep-label" }, "Таймер сну:"),
        h("div", { class: "qd-sleep-pills" }, ...sleepBtns),
        h("span", { id: "qd-sleep-status", class: "qd-sleep-status" }),
      ),
      h("div", { id: "qd-list-wrap", class: "qd-list-wrap" }),
    );
    document.body.append(queueDialog);
  }

  queueDialog.showModal();
  renderQueueDrawerContent();
  clearInterval(sleepTicker);
  sleepTicker = setInterval(() => {
    if (!queueDialog?.open) return;
    const rem = getSleepTimerRemaining();
    const el = queueDialog.querySelector("#qd-sleep-status");
    if (el) el.textContent = rem > 0 ? `Залишилось ${fmtClock(rem)}` : "";
  }, 1000);
};

// ── Track Version Picker ("Інша версія") ──────────────────────────────
export const openVersionsModal = async (track = currentTrack()) => {
  if (!track) {
    toast("Спочатку оберіть трек");
    return;
  }

  document.getElementById("versions-dialog")?.remove();
  const titleId = "versions-dlg-title";
  const dialog = h("dialog", {
    class: "playlist-dialog versions-dialog",
    id: "versions-dialog",
    closedby: "any",
    "aria-labelledby": titleId,
  });
  attachDialogLightDismiss(dialog);

  const close = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove(), { once: true });

  const listBox = h("div", { class: "sp-import-list" },
    h("div", { class: "versions-state" }, "Пошук варіантів у YouTube Music…"),
  );

  dialog.append(
    h("div", { class: "dialog-header" },
      h("h3", { id: titleId }, `Варіанти: ${track.title}`),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Закрити", onclick: close }, "×"),
    ),
    listBox,
  );

  document.body.append(dialog);
  dialog.showModal();

  const curId = getCurrentMediaId();
  const items = await searchTrackVersions(track);
  if (!dialog.isConnected) return;

  if (!items.length) {
    listBox.replaceChildren(h("div", { class: "versions-state is-empty" }, "Альтернативних версій не знайдено"));
    return;
  }

  listBox.replaceChildren(...items.map((item) => {
    const isCurrent = item.id === curId;
    const durStr = item.duration ? fmtClock(item.duration) : "";
    const thumb = item.thumbnail
      ? h("img", {
          src: item.thumbnail,
          class: "sp-import-thumb",
          alt: "",
          width: "44",
          height: "44",
          loading: "lazy",
          onerror: (e) => e.currentTarget.replaceWith(h("div", { class: "sp-import-thumb ph" }, icon("note"))),
        })
      : h("div", { class: "sp-import-thumb ph" }, icon("note"));

    return h("div", { class: `sp-import-row${isCurrent ? " active" : ""}` },
      thumb,
      h("div", { class: "sp-import-meta" },
        h("b", {}, item.title || track.title),
        h("span", {}, [item.artist || track.artist, durStr].filter(Boolean).join(" · ")),
      ),
      h("button", {
        type: "button",
        class: `btn sm ${isCurrent ? "subtle" : "accent"}`,
        disabled: isCurrent,
        onclick: () => {
          close();
          switchTrackVersion(item.id);
        },
      }, isCurrent ? "Поточна" : "Обрати"),
    );
  }));
};
