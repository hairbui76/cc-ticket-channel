// Goal 9 home: the header's home links, the Overview "Token usage" card and the theme-color sync.
// app.js mounts it with hooks marked `g9 home`. The pure helpers are exported for the tests; nothing
// here touches the DOM until createHomeUI runs.
import { formatTokenMoney, formatTokens } from "./logic.js";

/** Days in the card's chart, ending today (the 7d range covers them). */
export const USAGE_DAYS = 7;
/** Reload when the card is shown and its data is older than this (also catches midnight). */
export const USAGE_MAX_AGE = 5 * 60 * 1000;
export const USAGE_NO_PRICE = "No priced usage in the last 7 days.";
/** The theme-color for each theme: the app bar's surface token (app.css --surface). */
export const THEME_COLORS = { light: "#ffffff", dark: "#17191c" };

/** GET /api/tokens for the card: the 7-day range by day (its kpi has today and 7 days). */
export function usagePath(tz) {
  return `/api/tokens?${new URLSearchParams({ range: "7d", group: "day", by: "actor", tz })}`;
}

/** The calendar day of `date` in the time zone, as YYYY-MM-DD (the broker's day keys). */
export function dayKey(date, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** The `count` day keys ending with `today`, oldest first. */
export function lastDays(today, count = USAGE_DAYS) {
  const [year, month, day] = today.split("-").map(Number);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(year, month - 1, day - (count - 1 - i))).toISOString().slice(0, 10));
}

/** The card's data from a GET /api/tokens (group=day) answer: KPI figures and one total per day. */
export function usageSummary(stats, today) {
  const totals = new Map();
  for (const row of stats.rows ?? []) totals.set(row.day, (totals.get(row.day) ?? 0) + row.total);
  const kpi = stats.kpi ?? {};
  return {
    today: kpi.today ?? null, week: kpi.d7 ?? null,
    // Goal 6: real spend and the API-list-price estimate are separate figures, never added up.
    spent: kpi.spent_d7 ?? null, apiEquivalent: kpi.api_equivalent_d7 ?? null,
    days: lastDays(today).map(day => ({ day, total: totals.get(day) ?? 0 })),
  };
}

/** The four figures in display order. Each money figure is formatted on its own. */
export function usageFigures(summary) {
  const tokens = (key, label, value) => ({ key, label, note: null, text: formatTokens(value, true), title: formatTokens(value), missing: null });
  const money = (key, label, value) => ({ key, label, note: "7 days", text: formatTokenMoney(value), title: null,
    missing: value == null ? USAGE_NO_PRICE : null });
  return [
    tokens("today", "Tokens today", summary.today),
    tokens("week", "Tokens · 7 days", summary.week),
    money("spent", "Spent (API key)", summary.spent),
    money("api-equivalent", "API-equivalent (estimate)", summary.apiEquivalent),
  ];
}

/** A clean axis ceiling at or above `max` (1, 2, 2.5 or 5 times a power of ten). */
export function niceCeiling(max) {
  if (!(max > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 2.5, 5, 10].map(step => step * power).find(value => value >= max);
}

/** Compact axis label: 0, 900, 2.5K, 2M. */
export function axisLabel(value) {
  if (value < 1000) return String(value);
  const [unit, size] = value >= 1e9 ? ["B", 1e9] : value >= 1e6 ? ["M", 1e6] : ["K", 1e3];
  return `${Number((value / size).toFixed(1))}${unit}`;
}

/**
 * Column geometry for the mini chart. Columns are at most 24 px wide with a 4 px rounded top and a
 * square foot on the baseline. Each hit target spans the column's whole band and the plot height.
 */
export function usageBars(days, width, { height = 92, left = 34, right = 4, top = 10, bottom = 20 } = {}) {
  const ceiling = niceCeiling(Math.max(0, ...days.map(day => day.total)));
  const plot = { left, right: width - right, top, bottom: height - bottom };
  const band = (plot.right - plot.left) / Math.max(1, days.length);
  const barWidth = Math.max(4, Math.min(24, band * 0.6));
  const bars = days.map((day, index) => {
    const x = plot.left + band * index + (band - barWidth) / 2;
    const full = (plot.bottom - plot.top) * day.total / ceiling;
    const tall = day.total > 0 ? Math.max(2, full) : 0;
    const y = plot.bottom - tall;
    const r = Math.min(4, tall, barWidth / 2);
    const path = tall ? `M${x},${plot.bottom}V${y + r}Q${x},${y} ${x + r},${y}H${x + barWidth - r}Q${x + barWidth},${y} ${x + barWidth},${y + r}V${plot.bottom}Z` : null;
    return { ...day, x, y, width: barWidth, height: tall, path, center: x + barWidth / 2,
      hit: { x: plot.left + band * index, y: 0, width: band, height } };
  });
  return { ceiling, plot, band, bars, height };
}

const dayDate = day => new Date(`${day}T12:00:00Z`);
const shortDay = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });
const longDay = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const mediumDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/**
 * The home UI. deps: h, svg and $ (app.js DOM helpers), api (fetch JSON; 401 signs out),
 * hideTooltip, and visible() (whether Overview is on screen).
 */
export function createHomeUI({ h, svg, $, api, hideTooltip, visible }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const body = $("overview-usage-body");
  const note = $("overview-usage-error");
  let summary = null;
  let loadedAt = 0;
  let stale = true;
  let request = 0;
  let loading = false;
  let focusDay = null;
  let tableOpen = false;
  /** The plot's width at the last render: the SVG is drawn in CSS pixels, so its text never scales. */
  let width = 0;

  /** Fetch the card's data. Never rejects: a failure shows in the card. */
  async function load() {
    const id = ++request;
    loading = true;
    body.setAttribute("aria-busy", "true");
    try {
      const stats = await api(usagePath(zone));
      if (id !== request) return;
      summary = usageSummary(stats, dayKey(new Date(), zone));
      loadedAt = Date.now();
      stale = false;
      setError("");
    } catch (error) {
      if (id === request && error?.status !== 401) setError(`Token usage could not be loaded. ${error?.message ?? ""}`.trim());
    } finally {
      if (id === request) {
        loading = false;
        body.setAttribute("aria-busy", "false");
        render();
      }
    }
  }

  function setError(message) {
    if (note.textContent !== message) note.textContent = message;
    note.hidden = !message;
  }

  /** Overview rendered: draw what we have, and reload when it is missing or old. */
  function show() {
    render();
    if (!loading && (stale || Date.now() - loadedAt > USAGE_MAX_AGE)) load();
  }

  /** New token data (live update, Refresh, reconnect): reload now if Overview shows, else on show. */
  function invalidate() {
    stale = true;
    if (visible()) return load();
    return Promise.resolve();
  }

  let soon;
  function refreshSoon() {
    clearTimeout(soon);
    soon = setTimeout(invalidate, 500);
  }

  function figure(item) {
    const value = item.missing
      ? h("span", { text: item.text, title: item.missing, role: "img", "aria-label": item.missing })
      : h("span", { text: item.text, title: item.title });
    return h("div", { class: "home-usage-figure", dataset: { figure: item.key } },
      h("dt", {}, item.label, item.note ? h("span", { class: "home-usage-note", text: ` · ${item.note}` }) : null),
      h("dd", {}, value));
  }

  function showDay(target, bar) {
    const tooltip = $("tooltip");
    tooltip.replaceChildren(h("div", { class: "tt-title", text: mediumDay.format(dayDate(bar.day)) }),
      h("div", { class: "tt-row" }, h("span", { class: "key home-usage-key" }), h("strong", { text: formatTokens(bar.total) }), "tokens"));
    tooltip.hidden = false;
    const box = target.getBoundingClientRect();
    const tip = tooltip.getBoundingClientRect();
    tooltip.style.left = `${Math.min(innerWidth - tip.width - 8, Math.max(8, box.left + (box.width - tip.width) / 2))}px`;
    tooltip.style.top = `${Math.max(8, box.top - tip.height - 6)}px`;
  }

  function chart(days, width) {
    const geometry = usageBars(days, width);
    const { plot, ceiling, bars, height } = geometry;
    const current = bars.some(bar => bar.day === focusDay) ? focusDay : bars.at(-1).day;
    const root = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "group",
      "aria-label": "Tokens per day, last 7 days. Use the arrow keys to move between days." });
    // Hit targets first, under the columns (which ignore the pointer), so hover never washes a column.
    const hits = bars.map((bar, index) => {
      const label = `${longDay.format(dayDate(bar.day))}: ${formatTokens(bar.total)} tokens`;
      const hit = svg("rect", { class: "home-usage-hit", ...bar.hit, rx: 4, role: "img", "aria-label": label,
        tabindex: bar.day === current ? 0 : -1, "data-day": bar.day });
      hit.addEventListener("pointerenter", () => showDay(hit, bar));
      hit.addEventListener("pointerdown", () => showDay(hit, bar));
      hit.addEventListener("pointerleave", () => { if (document.activeElement !== hit) hideTooltip(); });
      hit.addEventListener("focus", () => { focusDay = bar.day; showDay(hit, bar); });
      hit.addEventListener("blur", hideTooltip);
      hit.addEventListener("keydown", event => {
        const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: bars.length - 1 }[event.key];
        if (event.key === "Escape") hideTooltip();
        if (target === undefined) return;
        event.preventDefault();
        const next = hits[Math.max(0, Math.min(bars.length - 1, target))];
        for (const other of hits) other.setAttribute("tabindex", other === next ? "0" : "-1");
        next.focus();
      });
      return hit;
    });
    root.append(...hits);
    for (const [value, kind] of [[ceiling, "home-usage-grid"], [0, "home-usage-baseline"]]) {
      const y = value ? plot.top : plot.bottom;
      root.append(svg("line", { class: kind, x1: plot.left, x2: plot.right, y1: y, y2: y }));
      const tick = svg("text", { class: "home-usage-tick", x: plot.left - 6, y: y + 4, "text-anchor": "end" });
      tick.textContent = axisLabel(value);
      root.append(tick);
    }
    for (const bar of bars) {
      if (bar.path) root.append(svg("path", { class: "home-usage-bar", d: bar.path }));
      const label = svg("text", { class: "home-usage-tick", x: bar.center, y: height - 5, "text-anchor": "middle" });
      label.textContent = shortDay.format(dayDate(bar.day));
      root.append(label);
    }
    return root;
  }

  function table(days) {
    const details = h("details", { class: "home-usage-table", open: tableOpen },
      h("summary", { text: "Show as table" }),
      h("table", { class: "mini-table" },
        h("caption", { class: "sr-only", text: "Tokens per day, last 7 days" }),
        h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Day" }), h("th", { scope: "col", text: "Tokens" }))),
        h("tbody", {}, days.map(day => h("tr", {}, h("td", { text: mediumDay.format(dayDate(day.day)) }),
          h("td", { text: formatTokens(day.total) }))))));
    details.addEventListener("toggle", () => { tableOpen = details.open; });
    return details;
  }

  function render() {
    if (!visible()) return;
    if (!summary) {
      if (!body.childElementCount) body.replaceChildren(h("p", { class: "muted small", text: "Loading token usage…" }));
      return;
    }
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset?.day : null;
    const plotBox = h("div", { class: "home-usage-plot" });
    body.replaceChildren(
      h("dl", { class: "home-usage-figures" }, usageFigures(summary).map(figure)),
      h("figure", { class: "home-usage-chart" },
        h("figcaption", { class: "muted small", text: "Tokens per day · last 7 days" }), plotBox, table(summary.days)));
    width = plotBox.clientWidth;
    plotBox.append(chart(summary.days, Math.max(160, Math.floor(width || 280))));
    if (focused) plotBox.querySelector(`[data-day="${focused}"]`)?.focus({ preventScroll: true });
  }

  // Redraw the chart when its width changes.
  new ResizeObserver(() => {
    const plot = body.querySelector(".home-usage-plot");
    if (!plot || plot.clientWidth === width) return;
    width = plot.clientWidth;
    if (summary) render();
  }).observe(body);

  // theme-color follows the dashboard's own theme once the page runs (the metas' media queries
  // cover the first paint and a page that never loads its script).
  const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
  const syncThemeColor = () => {
    const color = THEME_COLORS[document.documentElement.dataset.theme] ?? THEME_COLORS.light;
    for (const meta of metas) meta.setAttribute("content", color);
  };
  new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  syncThemeColor();

  // A home link on Overview already: back to the top instead of nothing.
  for (const link of document.querySelectorAll("a[data-home-link]")) {
    link.addEventListener("click", () => { if (location.hash === "#overview") window.scrollTo({ top: 0 }); });
  }

  return { show, load, invalidate, refreshSoon };
}
