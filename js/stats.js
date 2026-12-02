import { h, fmt, asArray } from "./utils.js";
import { config, lfm } from "./lastfm.js";
import { getLocalPlayHistory } from "./scrobble-queue.js";

const buildBarChartSvg = (buckets, width = 560, height = 160) => {
  const maxVal = Math.max(1, ...buckets.map((b) => b.value));
  const padX = 16;
  const padTop = 18;
  const padBot = 28;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBot;
  const step = plotW / buckets.length;
  const barW = Math.max(8, Math.min(36, step * 0.62));

  const svg = h("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "stats-chart-svg",
    role: "img",
    "aria-label": "Графік прослуховувань",
  });

  buckets.forEach((b, i) => {
    const hPx = Math.max(2, (b.value / maxVal) * plotH);
    const x = padX + i * step + (step - barW) / 2;
    const y = padTop + plotH - hPx;

    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", x.toFixed(1));
    rect.setAttribute("y", y.toFixed(1));
    rect.setAttribute("width", barW.toFixed(1));
    rect.setAttribute("height", hPx.toFixed(1));
    rect.setAttribute("rx", "4");
    rect.setAttribute("class", b.value > 0 ? "chart-bar active" : "chart-bar");
    svg.append(rect);

    if (b.value > 0) {
      const valTxt = document.createElementNS("http://www.w3.org/2000/svg", "text");
      valTxt.setAttribute("x", (x + barW / 2).toFixed(1));
      valTxt.setAttribute("y", Math.max(11, y - 4).toFixed(1));
      valTxt.setAttribute("text-anchor", "middle");
      valTxt.setAttribute("class", "chart-val");
      valTxt.textContent = String(b.value);
      svg.append(valTxt);
    }

    const lbl = document.createElementNS("http://www.w3.org/2000/svg", "text");
    lbl.setAttribute("x", (x + barW / 2).toFixed(1));
    lbl.setAttribute("y", (height - 8).toFixed(1));
    lbl.setAttribute("text-anchor", "middle");
    lbl.setAttribute("class", "chart-lbl");
    lbl.textContent = b.label;
    svg.append(lbl);
  });

  return svg;
};

export const mountStatsView = async (container) => {
  container.innerHTML = "";
  const card = h("div", { class: "card subpage-card" },
    h("div", { class: "playlists-header-bar" },
      h("h2", { style: "margin:0;padding:0;" }, "Аналітика прослуховувань"),
      h("span", { style: "font-size:12px;color:var(--text-2);" }, config.user ? `@${config.user} + локальна історія` : "Локальна історія"),
    ),
  );
  const body = h("div", { class: "analytics-body" }, h("div", { class: "loading" }, "Збір статистики…"));
  card.append(body);
  container.append(card);

  const localHistory = getLocalPlayHistory();
  let recentEvents = localHistory.map((x) => ({ ts: x.ts, artist: x.artist, title: x.title }));
  let topArtists = [];
  let genres = new Map();

  if (config.lfmKey && config.user) {
    try {
      const [recRes, artRes] = await Promise.all([
        lfm("user.getRecentTracks", { limit: 200 }),
        lfm("user.getTopArtists", { period: "1month", limit: 10 }),
      ]);
      const lfmEvents = asArray(recRes?.recenttracks?.track)
        .filter((t) => t.date?.uts)
        .map((t) => ({ ts: Number(t.date.uts), artist: t.artist?.["#text"] || "", title: t.name || "" }));
      if (lfmEvents.length) recentEvents = lfmEvents;
      topArtists = asArray(artRes?.topartists?.artist);

      const tagResults = await Promise.all(
        topArtists.slice(0, 6).map((a) =>
          lfm("artist.getTopTags", { artist: a.name }).catch(() => null)
        )
      );
      tagResults.forEach((tr) => {
        asArray(tr?.toptags?.tag).slice(0, 3).forEach((tg) => {
          const name = tg.name?.toLowerCase();
          if (!name) return;
          genres.set(name, (genres.get(name) || 0) + 1);
        });
      });
    } catch {}
  }

  // 1. Активність за останні 7 днів
  const days = [];
  const now = new Date();
  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - offset);
    const startSec = Math.floor(d.getTime() / 1000);
    const endSec = startSec + 86400;
    const count = recentEvents.filter((e) => e.ts >= startSec && e.ts < endSec).length;
    const dayName = d.toLocaleDateString("uk-UA", { weekday: "short" });
    days.push({ label: dayName, value: count });
  }

  // 2. Розподіл за часом доби (4-годинні блоки)
  const hourBuckets = [
    { label: "00-04", from: 0, to: 4, value: 0 },
    { label: "04-08", from: 4, to: 8, value: 0 },
    { label: "08-12", from: 8, to: 12, value: 0 },
    { label: "12-16", from: 12, to: 16, value: 0 },
    { label: "16-20", from: 16, to: 20, value: 0 },
    { label: "20-24", from: 20, to: 24, value: 0 },
  ];
  for (const ev of recentEvents) {
    const hr = new Date(ev.ts * 1000).getHours();
    const b = hourBuckets.find((x) => hr >= x.from && hr < x.to);
    if (b) b.value++;
  }

  // 3. Зведена статистика
  const uniqueArtists = new Set(recentEvents.map((e) => e.artist.toLowerCase()).filter(Boolean));
  const summaryGrid = h("div", { class: "analytics-kpis" },
    h("div", { class: "kpi-card" }, h("b", {}, fmt.format(recentEvents.length)), h("span", {}, "Прослуховувань (вибірка)")),
    h("div", { class: "kpi-card" }, h("b", {}, fmt.format(uniqueArtists.size)), h("span", {}, "Унікальних виконавців")),
    h("div", { class: "kpi-card" }, h("b", {}, fmt.format(localHistory.length)), h("span", {}, "Записів у локальній історії")),
  );

  const genreList = [...genres.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);

  body.replaceChildren(
    summaryGrid,
    h("div", { class: "analytics-grid" },
      h("section", { class: "analytics-panel" },
        h("h3", {}, "Останні 7 днів"),
        buildBarChartSvg(days, 480, 170),
      ),
      h("section", { class: "analytics-panel" },
        h("h3", {}, "Активність за часом доби"),
        buildBarChartSvg(hourBuckets, 480, 170),
      ),
    ),
    genreList.length
      ? h("section", { class: "analytics-panel", style: "margin-top:14px;" },
          h("h3", {}, "Провідні жанри та теги (місяць)"),
          h("div", { class: "tags-row" }, ...genreList.map(([name]) => h("span", { class: "tag-pill" }, name))),
        )
      : null,
  );
};
