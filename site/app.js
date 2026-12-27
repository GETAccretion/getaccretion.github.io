// Accretion store. Loads data/store.json once and filters in memory; an app's full
// details come from its shard (data/apps/NNN.json) when its page opens.
// Routes: #/ (with ?q=&c=&s=&src=&fit=), #/app/<bundle id>, #/sources, #/saved
(() => {
  "use strict";

  const PAGE = 60;
  const SHELF = 20; // apps per home section: pages of LIST rows, swiped sideways
  const LIST = 5; // rows per page
  const CATEGORY_NAMES = {
    games: "Games", utilities: "Utilities", "photo-video": "Photo & Video", entertainment: "Entertainment",
    social: "Social", lifestyle: "Lifestyle", developer: "Developer", other: "Other",
  };
  const SOURCE_URL = {
    full: "https://getaccretion.app/source.json",
    core: "https://getaccretion.app/curated.json",
  };
  const QR_LIB = "vendor/qrcode-generator-1.4.4.min.js"; // copied in (MIT), so no outside script runs here

  const $ = (id) => document.getElementById(id);
  const state = { apps: [], byId: new Map(), sources: [], shards: 128, list: [], shown: PAGE, f: {}, trend: new Map(), from: null, support: {} };
  const shardCache = new Map();

  // ---- small helpers ------------------------------------------------------------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
    return el;
  }
  const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u) ? u : null);
  const fmt = (n) => Number(n || 0).toLocaleString("en-US");
  const DAY = 864e5;
  const dayMs = (d) => Date.parse(`${d}T00:00:00Z`);
  function bytes(n) {
    if (!n) return "–";
    const u = ["B", "KB", "MB", "GB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
  }
  function ago(day) {
    const d = dayMs(day);
    if (!d) return day || "";
    const days = Math.floor((Date.now() - d) / DAY);
    if (days <= 0) return "today";
    if (days === 1) return "yesterday";
    if (days < 30) return `${days}d ago`;
    if (days < 365) return `${Math.floor(days / 30)}mo ago`;
    return `${Math.floor(days / 365)}y ago`;
  }
  function fnv1a(text) {
    let x = 0x811c9dc5;
    for (const byte of new TextEncoder().encode(text)) {
      x ^= byte;
      x = Math.imul(x, 0x01000193) >>> 0;
    }
    return x >>> 0;
  }
  const verParts = (v) => (String(v || "").match(/\d+/g) || []).slice(0, 4).map(Number);
  function verCmp(a, b) {
    const x = verParts(a), y = verParts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d;
    }
    return 0;
  }
  function icon(url, name, cls) {
    const src = safeUrl(url);
    const ph = () => h("div", { class: `${cls} ph`, "aria-hidden": "true" }, (name || "?").trim().charAt(0).toUpperCase());
    if (!src) return ph();
    const img = h("img", { class: cls, src, alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => img.replaceWith(ph()), { once: true });
    return img;
  }
  let toastTimer;
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("on"), 1800);
  }
  async function copy(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      toast(label || "Copied");
    } catch {
      window.prompt("Copy this link:", text);
    }
  }
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  // ---- device + saved apps -----------------------------------------------------
  const iosMatch = navigator.userAgent.match(/(?:iPhone|iPad|iPod)[^)]*? OS (\d+)_(\d+)(?:_(\d+))?/);
  const deviceIOS = iosMatch ? `${iosMatch[1]}.${iosMatch[2]}${iosMatch[3] ? `.${iosMatch[3]}` : ""}` : null;
  const fits = (a) => !deviceIOS || !a.m || verCmp(a.m, deviceIOS) <= 0;

  let saved = store.get("acc.saved", {});          // bundle id -> version when saved
  const lastVisit = store.get("acc.visit", null);  // YYYY-MM-DD of the previous visit
  store.set("acc.visit", new Date().toISOString().slice(0, 10));
  // fo: listed since the store opened, with no older release date, so its age is unknown
  const isNew = (a) => !a.u && !a.fo && Date.now() - dayMs(a.f) < 30 * DAY;
  // apps whose source gives no real release date sort as oldest and never count as fresh
  const when = (a) => (a.u ? "" : a.t);
  const since = (a) => (a.u ? "date unknown" : ago(a.t));
  const hasUpdate = (a) => saved[a.i] !== undefined && saved[a.i] !== a.v;
  function toggleSave(a) {
    if (saved[a.i] !== undefined) {
      delete saved[a.i];
      toast("Removed from saved");
    } else {
      saved[a.i] = a.v;
      toast("Saved. You'll see when it updates.");
    }
    store.set("acc.saved", saved);
    updateSavedCount();
  }
  function updateSavedCount() {
    const ids = Object.keys(saved).filter((id) => state.byId.has(id));
    const updates = ids.filter((id) => hasUpdate(state.byId.get(id))).length;
    const pill = $("saved-n");
    pill.hidden = !ids.length;
    pill.textContent = updates ? `${updates} new` : String(ids.length);
    pill.classList.toggle("hot", updates > 0);
  }

  // ---- routing + filters ---------------------------------------------------------
  function parse() {
    const raw = location.hash.replace(/^#/, "") || "/";
    const [pathPart, query = ""] = raw.split("?");
    const p = new URLSearchParams(query);
    const app = pathPart.match(/^\/app\/(.+)$/);
    if (app) return { view: "app", bid: decodeURIComponent(app[1]) };
    if (pathPart === "/sources") return { view: "sources" };
    if (pathPart === "/support") return { view: "support" };
    if (pathPart === "/status") return { view: "status" };
    if (pathPart === "/sign") return { view: "sign" };
    if (/^\/(feed|u\/.+|notifications|mod|me|signin|new-password|link)$/.test(pathPart)) return { view: "social", path: pathPart, params: Object.fromEntries(p) };
    return {
      view: "home",
      saved: pathPart === "/saved",
      q: p.get("q") || "",
      c: p.get("c") || "all",
      s: p.get("s") || "updated",
      src: p.has("src") ? Number(p.get("src")) : null,
      fit: p.has("fit") ? p.get("fit") === "1" : Boolean(deviceIOS),
      l: p.get("l") === "1", // full list (See all), without the home sections
    };
  }
  function homeHash(f) {
    const p = new URLSearchParams();
    if (f.q) p.set("q", f.q);
    if (f.c && f.c !== "all") p.set("c", f.c);
    if (f.s && f.s !== "updated" && !(f.s === "recent" && !f.q)) p.set("s", f.s);
    if (f.src !== null && f.src !== undefined) p.set("src", f.src);
    if (deviceIOS && !f.fit) p.set("fit", "0");
    if (f.l) p.set("l", "1");
    const qs = p.toString();
    return `#${f.saved ? "/saved" : "/"}${qs ? `?${qs}` : ""}`;
  }
  // The sort menu: "Best match" exists only while searching (iOS ignores hidden options)
  function syncSort(f) {
    const sel = $("sort");
    let match = sel.querySelector('option[value="match"]');
    if (f.q && !match) {
      match = document.createElement("option");
      match.value = "match";
      match.textContent = "Best match";
      sel.prepend(match);
    } else if (!f.q && match) {
      match.remove();
    }
    sel.value = f.q ? (f.s === "updated" ? "match" : f.s === "recent" ? "updated" : f.s) : f.s === "recent" ? "updated" : f.s;
  }
  function go(partial, { replace = false } = {}) {
    const next = homeHash({ ...state.f, ...partial });
    if (replace) {
      history.replaceState(null, "", next);
      route();
    } else if (location.hash !== next) {
      location.hash = next;
    } else {
      route();
    }
  }

  function route() {
    const r = parse();
    for (const a of document.querySelectorAll("[data-nav]")) {
      const on = (r.view === "home" && !r.saved && a.dataset.nav === "home") || (r.view === "sources" && a.dataset.nav === "sources") || (r.view === "home" && r.saved && a.dataset.nav === "saved") || (r.view === "social" && r.path === "/feed" && a.dataset.nav === "feed") || (r.view === "support" && a.dataset.nav === "support");
      a.classList.toggle("on", on);
      if (on) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
    $("home").hidden = r.view !== "home";
    $("detail").hidden = r.view !== "app";
    $("sources").hidden = r.view !== "sources";
    $("support").hidden = r.view !== "support";
    $("status").hidden = r.view !== "status";
    $("sign").hidden = r.view !== "sign";
    $("social").hidden = r.view !== "social";
    // the search text belongs to the results; Back brings it back from the address
    if (r.view !== "home" && document.activeElement !== $("q")) $("q").value = "";
    if (r.view === "social") {
      window.scrollTo(0, 0);
      document.dispatchEvent(new CustomEvent("acc:route", { detail: r }));
      return;
    }
    if (r.view === "app") return openApp(r.bid);
    if (r.view === "sources") {
      document.title = "Sources · Accretion";
      window.scrollTo(0, 0);
      return renderSources();
    }
    if (r.view === "sign") {
      document.title = "Sign your own apps · Accretion";
      window.scrollTo(0, 0);
      return renderSign();
    }
    if (r.view === "support") {
      document.title = "Support · Accretion";
      window.scrollTo(0, 0);
      return renderSupport();
    }
    if (r.view === "status") {
      document.title = "Status · Accretion";
      window.scrollTo(0, 0);
      return renderStatus();
    }
    document.title = r.saved ? "Saved · Accretion" : "Accretion: every AltStore & SideStore app in one store";
    const changed = JSON.stringify(r) !== JSON.stringify(state.f);
    const leavingHome = changed && state.f.view === "home" && defaultView(state.f) && !defaultView(r) && !r.q;
    state.f = r;
    if ($("q").value !== r.q && document.activeElement !== $("q")) $("q").value = r.q;
    syncSort(r);
    if (changed || !state.list.length) apply();
    if (leavingHome && state.scroll === undefined) window.scrollTo(0, 0);
    if (state.scroll !== undefined) {
      window.scrollTo(0, state.scroll);
      state.scroll = undefined;
    }
  }

  // ---- demand: anonymous counts (sent by social.js; nothing leaves the page without it) ----
  const counted = new Set();
  function track(kind, app, q) {
    const key = `${kind}|${app || q}`;
    if (counted.has(key)) return;
    counted.add(key);
    document.dispatchEvent(new CustomEvent("acc:track", { detail: { kind, app: app || null, q: q || null } }));
  }
  let missTimer;
  function trackMiss(q) {
    clearTimeout(missTimer);
    missTimer = setTimeout(() => { if (state.f.q === q && !state.list.length) track("miss", null, q); }, 1500);
  }
  const trendScore = (a) => state.trend.get(a.i) || 0;
  // a.p: how many sources carry the app, plus a boost for the apps guides and communities name
  // most (popular.txt). Live store searches add on top; the square root keeps a few visits from
  // outranking Spotify, while steady demand still climbs the list.
  const popScore = (a) => (a.p || 0) + 4 * Math.sqrt(trendScore(a));

  // ---- closest working apps --------------------------------------------------------
  // When an app has no working download (or a search finds nothing), point to the apps that
  // are most likely what the person wanted: same name words, same maker, same category.
  const NOISE = new Set("the app apps for ios ipa and by mod mods hack hacked tweak tweaked patched beta free premium plus pro lite official unlocked cracked paid edition version new client mobile com org net io www".split(" "));
  function words(text) {
    return (text || "")
      .toLowerCase()
      .replace(/\(.*?\)|\[.*?\]/g, " ")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !NOISE.has(w) && !/^v?\d+$/.test(w));
  }
  const appWords = (a) => (a._w ||= new Set([...words(a.n), ...words(a.i.replace(/\./g, " "))]));
  function closest({ name = "", bid = "", dev = "", cat = "" }, n = 6) {
    const want = [...new Set([...words(name), ...words(bid.replace(/\./g, " "))])];
    const vendor = bid.split(".").slice(0, 2).join(".").toLowerCase();
    const scored = [];
    for (const a of state.apps) {
      if (a.i === bid) continue;
      const have = appWords(a);
      let hit = 0;
      for (const w of want) {
        if (have.has(w)) hit += 1;
        else if (w.length >= 4 && [...have].some((x) => x.length >= 4 && (x.startsWith(w) || w.startsWith(x)))) hit += 0.6;
      }
      let score = want.length ? (hit / want.length) * 10 : 0;
      if (vendor.includes(".") && a.i.toLowerCase().startsWith(`${vendor}.`)) score += 4;
      if (dev && a.d === dev) score += 2;
      if (cat && a.c === cat && cat !== "other") score += 1;
      if (score >= 4) scored.push([score + popScore(a) / 8, a]); // popular apps first among equals
    }
    return scored.sort((x, y) => y[0] - x[0]).slice(0, n).map((x) => x[1]);
  }
  let goneData;
  const loadGone = () => (goneData ||= fetch("data/gone.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({})));

  // ---- home: shelves + grid -----------------------------------------------------
  const defaultView = (f) => !f.q && f.c === "all" && f.src === null && !f.saved && !f.l;
  const LIST_TITLES = { popular: "Most popular", updated: "Recently updated", recent: "Recently updated", new: "Newest apps", name: "All apps A–Z", size: "Largest apps" };

  function apply() {
    const f = state.f;
    const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
    let list = state.apps.filter(
      (a) =>
        (f.c === "all" || a.c === f.c) &&
        (f.src === null || a.o === f.src) &&
        (!f.saved || saved[a.i] !== undefined) &&
        (!f.fit || fits(a)) &&
        words.every((w) => a._s.includes(w)),
    );
    const byDate = (a, b) => (when(a) < when(b) ? 1 : when(a) > when(b) ? -1 : a.n.localeCompare(b.n));
    const by = {
      updated: byDate,
      recent: byDate, // "Recently updated" picked during a search (updated is then Best match)
      new: (a, b) => {
        const fa = a.fo ? "" : a.f, fb = b.fo ? "" : b.f; // unknown age sorts last
        return fa < fb ? 1 : fa > fb ? -1 : a.n.localeCompare(b.n);
      },
      name: (a, b) => a.n.localeCompare(b.n, undefined, { sensitivity: "base" }),
      size: (a, b) => (b.z || 0) - (a.z || 0),
      popular: (a, b) => popScore(b) - popScore(a) || (a.t < b.t ? 1 : -1),
    }[f.s] || ((a, b) => (a.t < b.t ? 1 : -1));
    if (f.saved) {
      list.sort((a, b) => hasUpdate(b) - hasUpdate(a) || by(a, b));
    } else if (words.length && f.s === "updated") {
      // Best match, the default while searching; any sort picked in the menu wins
      const rank = (a) => (a.n.toLowerCase().startsWith(words[0]) ? 0 : a.n.toLowerCase().includes(words[0]) ? 1 : 2);
      list.sort((a, b) => rank(a) - rank(b) || popScore(b) - popScore(a) || by(a, b));
    } else {
      list.sort(by);
    }
    state.list = list;
    state.shown = PAGE;
    if (words.length && !list.length && !f.saved && f.src === null) trackMiss(f.q);

    const def = defaultView(f);
    $("hero").hidden = !def;
    renderShelves(def);
    $("all-title").textContent = f.saved
      ? "Saved apps"
      : f.src !== null
        ? (state.sources[f.src] || {}).name || "Source"
        : f.q
          ? "Results"
          : f.c !== "all"
            ? CATEGORY_NAMES[f.c] || "Apps"
            : f.l
              ? LIST_TITLES[f.s] || "All apps"
              : "All apps";
    // chip counts: matches for the search, or the whole store without one
    const counts = { all: 0 };
    for (const a of words.length ? state.apps.filter((a) => words.every((w) => a._s.includes(w))) : state.apps) {
      counts.all++;
      counts[a.c] = (counts[a.c] || 0) + 1;
    }
    for (const el of $("cats").children) {
      el.setAttribute("aria-selected", String(el.dataset.cat === f.c));
      el.lastChild.textContent = fmt(counts[el.dataset.cat] || 0);
    }
    renderFit();
    renderGrid();
  }

  // apps built by Accretion itself (the AccretionMods/mods source; site.py marks it)
  const isMod = (a) => !!(state.sources[a.o] || {}).mod;
  const modBadge = (a) => h("em", { class: "badge mod" }, a && a.tw ? "Accretion Tweak" : "Accretion Mod");

  function card(a) {
    const badges = [];
    if (isMod(a)) badges.push(modBadge(a));
    if (hasUpdate(a)) badges.push(h("em", { class: "badge hot" }, "update"));
    else if (isNew(a)) badges.push(h("em", { class: "badge" }, "new"));
    return h(
      "a",
      { class: "card", href: `#/app/${encodeURIComponent(a.i)}`, onclick: () => { state.scroll = window.scrollY; state.from = state.f.q ? "search" : null; } },
      icon(a.ic, a.n, "icon"),
      h(
        "div",
        { class: "card-body" },
        h("div", { class: "card-name" }, h("span", {}, a.n), badges),
        h("div", { class: "card-dev" }, a.d),
        h("div", { class: "card-meta" }, h("span", { class: "v" }, `v${a.v}`), h("span", {}, since(a)), a.z ? h("span", {}, bytes(a.z)) : null),
      ),
    );
  }

  function renderGrid() {
    const f = state.f;
    $("grid").replaceChildren(...state.list.slice(0, state.shown).map(card));
    const bits = [`${fmt(state.list.length)} ${state.list.length === 1 ? "app" : "apps"}`];
    if (f.c !== "all") bits.push(`in ${CATEGORY_NAMES[f.c]}`);
    if (f.q) bits.push(`matching "${f.q}"`);
    $("count").textContent = bits.join(" ");
    $("more").hidden = state.shown >= state.list.length;
    const empty = $("empty");
    empty.hidden = state.list.length > 0;
    const near = !state.list.length && f.q && !f.saved ? closest({ name: f.q }) : [];
    $("closest").hidden = !near.length;
    $("closest").replaceChildren(near.length ? shelf("Closest matches", "apps that work", near, null) : "");
    empty.textContent = f.saved
      ? "Nothing saved yet. Open any app and tap Save to get a heads-up when it updates."
      : near.length
        ? `Nothing named "${f.q}". These are the closest apps that work:`
        : "No apps match. Try a shorter word, another category, or turn off the iOS filter.";
    const note = $("filter-note");
    const hidden = f.fit && deviceIOS ? state.apps.filter((a) => !fits(a)).length : 0;
    note.hidden = !(f.src !== null || hidden);
    note.replaceChildren(
      f.src !== null ? h("span", {}, "Showing one source. ", h("a", { href: homeHash({ ...f, src: null }) }, "Show all sources")) : "",
      hidden && f.src === null ? h("span", {}, `${fmt(hidden)} apps that need a newer iOS than ${deviceIOS} are hidden.`) : "",
    );
  }

  function showMore() {
    const from = state.shown;
    state.shown += PAGE;
    $("grid").append(...state.list.slice(from, state.shown).map(card));
    $("more").hidden = state.shown >= state.list.length;
  }

  function renderFit() {
    const b = $("fit");
    if (!deviceIOS) return;
    b.hidden = false;
    b.setAttribute("aria-pressed", String(state.f.fit));
    b.textContent = state.f.fit ? `Works on iOS ${deviceIOS} ✓` : `Show only apps for iOS ${deviceIOS}`;
  }

  // home and app-page sections: a short vertical list (top 5) with a link to the full list
  function listRow(a, rank) {
    return h(
      "li",
      {},
      h(
        "a",
        { class: "row", href: `#/app/${encodeURIComponent(a.i)}`, onclick: () => { state.scroll = window.scrollY; } },
        rank ? h("span", { class: "row-rank" }, String(rank)) : null,
        icon(a.ic, a.n, "icon row-icon"),
        h(
          "span",
          { class: "row-body" },
          h("span", { class: "row-name" }, a.n),
          h("span", { class: "row-meta" }, isMod(a) ? modBadge(a) : null, [`v${a.v}`, CATEGORY_NAMES[a.c], since(a)].filter(Boolean).join(" · ")),
        ),
        h("span", { class: "row-go", "aria-hidden": "true" }, "›"),
      ),
    );
  }

  // own: Accretion's own mods, the one shelf that carries the moving edge
  function shelf(title, note, apps, seeAll, { ranked = false, own = false } = {}) {
    if (!apps.length) return null;
    const list = apps.slice(0, SHELF);
    const pages = [];
    for (let i = 0; i < list.length; i += LIST) pages.push(list.slice(i, i + LIST));
    const scroller = h(
      "div",
      { class: `shelf-pages${pages.length > 1 ? " multi" : ""}` },
      pages.map((page, p) => h("ol", { class: "shelf-list", start: String(p * LIST + 1) }, page.map((a, i) => listRow(a, ranked ? p * LIST + i + 1 : 0)))),
    );
    const step = (dir) => scroller.scrollBy({ left: dir * scroller.clientWidth, behavior: "smooth" });
    const arrows = pages.length > 1
      ? h("span", { class: "shelf-nav" },
          h("button", { type: "button", "aria-label": `Previous ${title}`, onclick: () => step(-1) }, "‹"),
          h("button", { type: "button", "aria-label": `More ${title}`, onclick: () => step(1) }, "›"))
      : null;
    return h(
      "section",
      { class: `shelf${list.length <= 2 ? " short" : ""}${own ? " own" : ""}` },
      h("div", { class: "shelf-head" }, h("h2", {}, title, note ? h("span", {}, note) : null), h("span", { class: "shelf-tools" }, arrows, seeAll ? h("a", { href: seeAll }, "See all") : null)),
      scroller,
    );
  }

  function renderShelves(show) {
    const box = $("shelves");
    if (!show) return box.replaceChildren();
    const pool = state.apps.filter((a) => !state.f.fit || fits(a));
    // dates are whole days: same-day apps go by popularity, then name
    const tie = (a, b) => popScore(b) - popScore(a) || a.n.localeCompare(b.n);
    const byUpdated = [...pool].sort((a, b) => (when(a) < when(b) ? 1 : when(a) > when(b) ? -1 : tie(a, b)));
    const byNew = [...pool].filter(isNew).sort((a, b) => (a.f < b.f ? 1 : a.f > b.f ? -1 : tie(a, b)));
    // one app per name family on a shelf ("X (Patched - A)", "X (Patched - B)", "X+" show once)
    const family = (a) => a.n.toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, "").replace(/[^a-z0-9]/g, "") || a.i;
    const varied = (list) => {
      const seen = new Set();
      return list.filter((a) => !seen.has(family(a)) && seen.add(family(a)));
    };
    const top = (list) => varied(list).slice(0, SHELF);
    const core = byUpdated.filter((a) => (state.sources[a.o] || {}).core);
    const mods = byUpdated.filter(isMod);
    const modSrc = state.sources.findIndex((s) => s.mod);
    const savedUpd = pool.filter(hasUpdate);
    const today = new Date().toISOString().slice(0, 10);
    const fresh = byUpdated.filter((a) => !a.u && (a.t >= today || Date.now() - dayMs(a.t) < 2 * DAY));
    const socialShelves = h("div", { id: "social-shelves" });
    const popular = pool.filter((a) => popScore(a) > 0).sort((a, b) => popScore(b) - popScore(a) || (a.t < b.t ? 1 : -1));
    box.replaceChildren(
      ...[
        shelf("Most popular", "this week", popular, homeHash({ ...state.f, s: "popular", l: true }), { ranked: true }),
        (() => {
          const card = sponsorCard(null);
          return card && h("div", { class: "sponsor-slot" }, card);
        })(),
        shelf("Made by Accretion", "our own mods", mods.slice(0, SHELF), mods.length > SHELF ? homeHash({ ...state.f, src: modSrc, s: "updated", l: true }) : null, { own: true }),
        shelf("Updates for your saved apps", `${savedUpd.length}`, savedUpd.slice(0, SHELF), "#/saved"),
        shelf("Fresh today", `${fmt(fresh.length)} updated`, top(fresh), homeHash({ ...state.f, s: "updated", l: true })),
        shelf("New this month", `${fmt(byNew.length)} apps`, top(byNew), homeHash({ ...state.f, s: "new", l: true })),
        shelf("From Accretion Core", "hand-picked sources", top(core), null),
        shelf("Games", "just updated", top(byUpdated.filter((a) => a.c === "games")), homeHash({ ...state.f, c: "games" })),
        socialShelves,
        shelf("Utilities", "just updated", top(byUpdated.filter((a) => a.c === "utilities")), homeHash({ ...state.f, c: "utilities" })),
      ].filter(Boolean),
    );
    document.dispatchEvent(new CustomEvent("acc:home", { detail: { mount: socialShelves } }));
  }

  function buildChips() {
    const counts = { all: state.apps.length };
    for (const a of state.apps) counts[a.c] = (counts[a.c] || 0) + 1;
    const order = ["all", ...Object.keys(CATEGORY_NAMES).filter((c) => counts[c]).sort((x, y) => (x === "other") - (y === "other") || counts[y] - counts[x])];
    $("cats").replaceChildren(
      ...order.map((c) =>
        h(
          "button",
          { class: "chip", type: "button", role: "tab", "data-cat": c, "aria-selected": "false", onclick: () => go({ c }) },
          c === "all" ? "All" : CATEGORY_NAMES[c],
          h("span", {}, fmt(counts[c])),
        ),
      ),
    );
  }

  // ---- sources directory ----------------------------------------------------------
  function renderSources() {
    const counts = new Map();
    for (const a of state.apps) counts.set(a.o, (counts.get(a.o) || 0) + 1);
    const rows = state.sources
      .map((s, i) => ({ ...s, i, n: counts.get(i) || 0 }))
      .sort((a, b) => b.core - a.core || b.n - a.n || a.name.localeCompare(b.name));
    $("sources").replaceChildren(
      h("div", { class: "view-head" }, h("h1", { class: "view-title" }, "Sources"), h("p", { class: "muted" }, `${fmt(rows.length)} sources feed Accretion. "Apps" counts the apps where that source has the newest version.`)),
      h(
        "ul",
        { class: "src-list" },
        rows.map((s) =>
          h(
            "li",
            {},
            h("div", { class: "src-main" }, h("span", { class: "src-name" }, s.name, s.core ? h("em", { class: "badge core" }, "core") : null), s.url ? h("code", { class: "src-url" }, s.url) : null),
            h("span", { class: "src-n" }, h("b", {}, fmt(s.n)), " apps"),
            h(
              "div",
              { class: "src-act" },
              s.n ? h("a", { class: "btn", href: homeHash({ q: "", c: "all", s: "updated", src: s.i, fit: state.f.fit, saved: false }) }, "Browse") : null,
              s.url ? h("button", { class: "btn ghost", type: "button", onclick: () => copy(s.url, "Source link copied") }, "Copy") : null,
            ),
          ),
        ),
      ),
    );
  }

  // ---- install links for on-device signers -------------------------------------------------
  // Feather takes the plain https link after the prefix (see its FeatherApp.swift URL handler).
  const featherInstall = (url) => `feather://install/${url}`;
  const featherSource = (url) => `feather://source/${url}`;
  // The Accretion app (github.com/GETAccretion/accretion-app) is a Feather fork with the same
  // links under its own accretion:// scheme.
  const ACCRETION_ID = "io.github.getaccretion.Accretion";
  const accretionInstall = (url) => `accretion://install/${url}`;
  const accretionSource = (url) => `accretion://source/${url}`;

  // One-tap install: each app page's Install button hands the IPA to the installer the visitor
  // picked once. The choice stays on this device (localStorage); nothing is sent anywhere.
  const INSTALLERS = [
    { id: "accretion", name: "Accretion", note: "Our app: signs and installs with your own certificate.", link: (u) => accretionInstall(u) },
    { id: "feather", name: "Feather", note: "Signs and installs with your own certificate (2.0 or newer).", link: (u) => featherInstall(u) },
    { id: "altstore", name: "AltStore", note: "Signs with your Apple ID, refreshes every 7 days.", link: (u) => `altstore://install?url=${encodeURIComponent(u)}` },
    { id: "sidestore", name: "SideStore", note: "Signs with your Apple ID, refreshes on the phone.", link: (u) => `sidestore://install?url=${encodeURIComponent(u)}` },
    { id: "trollstore", name: "TrollStore", note: "Permanent installs, on the iOS versions it supports.", link: (u) => `apple-magnifier://install?url=${encodeURIComponent(u)}` },
  ].map((i) => ({ ...i, icon: `assets/store-${i.id}.webp` })); // each app's own icon, 96px WebP

  // Small line icons for rows that aren't a store (24px grid, drawn in the current text colour)
  const GLYPHS = {
    download: "M12 4v11M7 10l5 5 5-5M5 19h14",
    copy: "M9 9h10v10H9zM5 15V5h10",
    cert: "M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6zM9 12l2 2 4-4",
  };
  function glyph(name) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", GLYPHS[name]);
    svg.append(path);
    return svg;
  }
  const logo = (src) => h("img", { src, alt: "", width: 32, height: 32, loading: "lazy", decoding: "async" });
  const installer = () => INSTALLERS.find((i) => i.id === store.get("acc.installer", null)) || null;

  // Pick an installer. With a url it also starts the install; without one it only saves the choice.
  function chooseInstaller(url, done) {
    const remember = h("input", { type: "checkbox", checked: true });
    const pick = (i) => {
      if (!url || remember.checked) store.set("acc.installer", i ? i.id : null);
      dlg.close();
      if (done) done();
      if (url && i) window.location.href = i.link(url);
    };
    const dlg = h("dialog", { class: "dl-screen", "aria-labelledby": "inst-title" },
      h("h2", { id: "inst-title" }, url ? "Install with…" : "Install button uses…"),
      h("p", { class: "muted small" }, "The app downloads, signs and installs in the installer you pick. ", h("a", { href: "#/sign", onclick: () => dlg.close() }, "Need one? Sign your own apps"), "."),
      h("ul", { class: "cert-list" }, INSTALLERS.map((i) => h("li", {},
        h("div", {}, h("b", {}, i.name), h("span", { class: "muted small" }, i.note)),
        h("button", { class: "btn", type: "button", "aria-label": `${url ? "Install with" : "Use"} ${i.name}`, onclick: () => pick(i) }, url ? "Install" : "Use")))),
      url
        ? h("label", { class: "muted small" }, remember, " Remember my choice (change it later on the app page or Sign your own apps)")
        : h("p", {}, h("button", { class: "btn ghost", type: "button", onclick: () => pick(null) }, "Ask each time")),
      h("div", { class: "dl-actions" }, h("button", { class: "btn ghost", type: "button", onclick: () => dlg.close() }, "Cancel")));
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }

  // "More ways" on the app page: every other way to get the app, one row each (like the app's install sheet)
  function moreWays(a, ipa, pref, installed, file = ipa) {
    const way = (attrs, mark, name, note) => h("li", {}, h("a", { class: "way", ...attrs },
      h("span", { class: `way-ic${mark.tagName === "IMG" ? " logo" : ""}`, "aria-hidden": "true" }, mark),
      h("span", { class: "way-txt" }, h("b", {}, name), note ? h("span", { class: "muted small" }, note) : null),
      h("span", { class: "way-go", "aria-hidden": "true" }, "›")));
    const dlg = h("dialog", { class: "dl-screen", "aria-labelledby": "ways-title" },
      h("h2", { id: "ways-title" }, "More ways to install"),
      h("ul", { class: "ways" },
        way({ href: file, rel: "nofollow noopener", onclick: (e) => { dlg.close(); installed(); downloadScreen(e, a, file); } }, glyph("download"), "Download IPA", "Save the file and sign it yourself."),
        ...INSTALLERS.filter((i) => i !== pref).map((i) => way({ href: i.link(ipa), onclick: () => { dlg.close(); installed(); } }, logo(i.icon), i.name, i.note)),
        ...certs().map((c) => way({ href: certUrl(c, a), target: "_blank", rel: "sponsored noopener", onclick: () => dlg.close() }, /^assets\/[\w.-]+$/.test(c.icon || "") ? logo(c.icon) : glyph("cert"), `Sign with ${c.name}`, c.note)),
        // the copied link never carries your personal key: whoever opens it signs in as themselves
        way({ href: file, onclick: (e) => { e.preventDefault(); copy(String(file).replace(/[?&]key=[0-9a-f]+/, ""), "IPA link copied"); dlg.close(); } }, glyph("copy"), "Copy IPA link", null)),
      h("div", { class: "dl-actions" }, h("button", { class: "btn ghost", type: "button", onclick: () => dlg.close() }, "Cancel")));
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
  }

  function installButtons(url) {
    const main = installer() || INSTALLERS[0]; // the Accretion app unless the visitor picked another
    return [
      h("a", { class: "btn primary", href: main.link(url) }, `Sign & install in ${main.name}`),
      ...INSTALLERS.filter((i) => i !== main).map((i) => h("a", { class: "btn", href: i.link(url), title: i.note }, i.name)),
      h("a", { class: "btn ghost", href: url, rel: "nofollow noopener" }, "Download"),
    ];
  }

  // "Install button uses: Feather · Change" on the Sign page
  function installerSetting() {
    const line = h("p", { class: "muted small", id: "installer-setting" });
    const draw = () => {
      const i = installer();
      line.replaceChildren("Install buttons in Accretion use ", h("b", {}, i ? i.name : "whatever you pick each time"), ". ",
        h("button", { class: "btn ghost", type: "button", onclick: () => chooseInstaller(null, draw) }, "Change"));
    };
    draw();
    return line;
  }

  // Sign your own apps: certificate -> Feather -> any app -> customize. Everything happens on the
  // device; the certificate import builds Feather's own link in the browser and uploads nothing.
  // the official Feather release (github.com/claration/Feather); a reupload as fallback
  const FEATHER_IDS = ["thewonderofyou.Feather", "kh.crysalis.feather"];
  const FEATHER_NOTE = "Needs Feather 2.2 or newer (2.0 for installs). Feather 1.x ignores these links: update it first.";
  // paths as they appear on Feather's signing screen (checked against its source, 2026-09)
  const CUSTOMIZE = [
    ["New app name", "Name", "Emojis work too."],
    ["New bundle ID (install twice)", "Identifier", "Some apps lose their login or data when duplicated."],
    ["New version number", "Version", ""],
    ["Custom app icon", "Customization → Choose from Photos / Choose from Files", ""],
    ["Install on an older iOS", "Advanced → Properties → Minimum Requirement", "Lowers the iOS version the app asks for. It may still crash if it really needs newer iOS."],
    ["Browse the app's files", "Advanced → Properties → File Sharing / iTunes File Sharing", "Shows its Documents folder in the Files app."],
    ["Remove PlugIns", "Advanced → Modify → Frameworks & PlugIns", "Removing extensions often fixes apps that won't sign."],
    ["Inject tweaks (.dylib, .deb)", "Advanced → Modify → Tweaks", "Can inject into extensions too."],
    ["iPad full screen, ProMotion, Game Mode", "Advanced → Properties → App Features", ""],
  ];

  const b64 = (buf) => {
    let bin = "";
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };

  function certImport() {
    const p12 = h("input", { type: "file", id: "imp-p12", accept: ".p12,application/x-pkcs12" });
    const prov = h("input", { type: "file", id: "imp-prov", accept: ".mobileprovision" });
    const pass = h("input", { class: "input", type: "password", id: "imp-pass", placeholder: "Certificate password (if it has one)", autocomplete: "off" });
    const msg = h("p", { class: "muted small", "aria-live": "polite" });
    // Accretion and Feather take the same import link under their own scheme
    const apps = { accretion: "Accretion", feather: "Feather" };
    const form = h("form", { class: "card-form imp" },
      h("label", {}, h("span", {}, "Certificate (.p12)"), p12),
      h("label", {}, h("span", {}, "Profile (.mobileprovision)"), prov),
      h("label", {}, h("span", {}, "Password"), pass),
      h("div", { class: "row" },
        h("button", { class: "btn primary", type: "submit", value: "accretion" }, "Add to Accretion"),
        h("button", { class: "btn", type: "submit", value: "feather" }, "Add to Feather")),
      msg,
      h("p", { class: "muted small" }, "Your files stay on this device: the page only hands them to the app you pick. Nothing is uploaded to Accretion or anyone else."));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const scheme = e.submitter && apps[e.submitter.value] ? e.submitter.value : "accretion";
      const [a, b] = [p12.files[0], prov.files[0]];
      if (!a || !b) { msg.textContent = "Pick both files first: the .p12 and the .mobileprovision."; return; }
      try {
        const [ca, cb] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
        const pw = b64(new TextEncoder().encode(pass.value));
        const link = `${scheme}://import-certificate?p12=${encodeURIComponent(b64(ca))}&mobileprovision=${encodeURIComponent(b64(cb))}&password=${encodeURIComponent(pw)}`;
        form.dataset.link = link; // lets the browser tests read what the app receives
        msg.textContent = `Opening ${apps[scheme]}…`;
        window.location.href = link;
      } catch {
        msg.textContent = "Couldn't read those files. Try picking them again.";
      }
    });
    return form;
  }

  function linkInstaller() {
    const input = h("input", { class: "input", id: "sign-url", type: "url", inputmode: "url", placeholder: "https://…/App.ipa", autocomplete: "off", spellcheck: "false" });
    const out = h("div", { class: "sign-out", "aria-live": "polite" });
    const show = () => {
      const url = safeUrl(input.value.trim());
      if (!url) {
        out.replaceChildren(input.value.trim() ? h("p", { class: "warn" }, "That isn't an https link. Use the direct link to the .ipa file.") : "");
        return;
      }
      const name = decodeURIComponent(url.split("?")[0].split("/").pop() || "").replace(/\.t?ipa$/i, "").replace(/[_+.-]+/g, " ").trim();
      const near = name ? closest({ name }, 4) : [];
      out.replaceChildren(...[
        h("div", { class: "actions" }, installButtons(url)),
        /\.t?ipa(\?|$)/i.test(url) ? null : h("p", { class: "muted small" }, "This link doesn't end in .ipa. If it opens a web page instead of the file, the installers can't use it."),
        near.length ? shelf("Already in Accretion", "checked links, kept up to date", near, null) : null,
      ].filter(Boolean));
    };
    input.addEventListener("input", show);
    const pre = new URLSearchParams(location.hash.split("?")[1] || "").get("url");
    if (pre) { input.value = pre; setTimeout(show); }
    return [h("label", { class: "sign-field" }, h("span", {}, "Paste an IPA link"), input), out];
  }

  function renderSign() {
    const featherId = FEATHER_IDS.find((id) => state.byId.has(id));
    const feather = featherId && state.byId.get(featherId);
    const ours = state.byId.get(ACCRETION_ID);
    const step = (n, title, ...kids) => h("section", { class: "sec sign-step" }, h("h2", {}, h("span", { class: "step-n" }, String(n)), title), ...kids);
    $("sign").replaceChildren(...[
      h("div", { class: "view-head" },
        h("h1", { class: "view-title" }, "Sign your own apps"),
        h("p", { class: "muted" }, "Install any app on your iPhone, even one that isn't in Accretion yet: a tweaked YouTube the day it drops, or your own IPA. No computer, no 7-day limit. The Accretion app (or Feather) signs it on your phone with your certificate.")),
      step(1, "Get a certificate",
        h("p", { class: "muted" }, "A paid certificate (a .p12 file, a .mobileprovision file and a password) installs apps for about a year without a computer."),
        certs().length
          ? h("div", {},
              h("ul", { class: "cert-list" }, certs().map((c) => h("li", {},
                h("div", {}, h("b", {}, c.name), c.note ? h("span", { class: "muted small" }, c.note) : null),
                h("a", { class: "btn", href: safeUrl(c.url), target: "_blank", rel: "sponsored noopener" }, "Get certificate")))),
              h("p", { class: "muted small" }, "Affiliate links: Accretion earns a commission, at no extra cost to you."))
          : h("p", { class: "muted small" }, "Pick a seller that replaces or refunds certificates Apple revokes."),
        h("p", { class: "muted small" }, "Free alternative: AltStore or SideStore with your own Apple ID (needs a computer once, apps refresh every 7 days). ", h("a", { href: "install-without-computer.html" }, "Full guide"))),
      step(2, "Add it to the Accretion app",
        h("p", {},
          ours ? h("a", { class: "btn primary", href: `#/app/${encodeURIComponent(ACCRETION_ID)}` }, `Get Accretion ${ours.v}`) : null,
          feather ? h("a", { class: "btn", href: `#/app/${encodeURIComponent(featherId)}` }, `Get Feather ${feather.v}`) : null,
          h("span", { class: "muted small" }, " Accretion is our free, open-source app, built on Feather. Install it once with your certificate seller's signer or Sideloadly. Feather works the same way.")),
        h("p", { class: "warn small" }, FEATHER_NOTE),
        h("p", { class: "muted" }, "Then add your certificate in one tap:"),
        certImport(),
        h("p", { class: "muted small" }, "Or in the app: Settings → Certificates → + and pick the same files.")),
      step(3, "Pick an app",
        h("p", { class: "muted" }, "From Accretion: open any app and tap Install. ", h("a", { href: "#/" }, "Browse apps"), " or search above."),
        installerSetting(),
        ...linkInstaller(),
        h("p", { class: "muted small" }, "File already on your iPhone? Open it from Files or Safari downloads, tap Share and pick Feather.")),
      step(4, "Customize before installing",
        h("p", { class: "muted" }, "Feather opens the app's signing screen. Everything below is optional:"),
        h("ul", { class: "custom-list" }, CUSTOMIZE.map(([what, where, note]) => h("li", {},
          h("b", {}, what),
          h("span", { class: "where" }, where),
          note ? h("span", { class: "muted small" }, note) : null))),
        h("p", { class: "muted small" }, "Then tap Start Signing. With Install After Signing on (Advanced → Properties → Post Signing), it installs right away.")),
      h("section", { class: "sec" },
        h("h2", {}, "If something goes wrong"),
        h("dl", { class: "faq" },
          h("dt", {}, "The app won't open after installing"),
          h("dd", {}, "Your certificate may be revoked. Check its status in Feather (Settings → Certificates); sellers usually replace revoked ones."),
          h("dt", {}, "\"Redirected to a host outside the allowed list\" (iOSGods app)"),
          h("dd", {}, "The iOSGods signer only takes links from certain hosts. Download the IPA instead and pick it with \"Tap to select .IPA file\", or use Feather, which follows any link."),
          h("dt", {}, "Tapping a Feather button does nothing"),
          h("dd", {}, "Your Feather is too old. Check Settings in Feather for the version; 1.x doesn't understand these links. Install the current Feather, then try again."),
          h("dt", {}, "It fails to sign"),
          h("dd", {}, "Remove the PlugIns (Advanced → Modify → Frameworks & PlugIns) and try again."))),
    ].filter(Boolean));
  }

  // ---- support: donations, supporter badge, signing certificates (support.json) -------------
  const certs = () => (state.support.certificates || []).filter((c) => c && c.name && safeUrl(c.url));
  const wallets = () => (state.support.crypto || []).filter((w) => w && w.name && w.address);
  const kofi = () => safeUrl(state.support.kofi || "");
  const hasSupport = () => Boolean(kofi() || wallets().length || certs().length);

  // ---- ads by page type ---------------------------------------------------------------------
  // Google's ads run only on pages with Accretion's own content: our own app and mod pages, Sign
  // your own apps and Support (social.js loads them). Pages that list other sources' apps (home,
  // search, their app pages) get a sponsor card instead: support.json "sponsors" first, then the
  // certificate offers, then Ko-fi, in the same order as the iOS app's sponsor card.
  const OWN_PREFIXES = ["io.github.getaccretion.", "io.github.accretionmods."];
  // Our own tweaks (row "tw") are cheats for other people's games: their pages are treated like catalogue pages
  const isOwnApp = (id) => OWN_PREFIXES.some((p) => String(id || "").startsWith(p)) && !((state.byId && state.byId.get(id)) || {}).tw;
  function adRoute(r = parse()) {
    return r.view === "sign" || r.view === "support" || (r.view === "app" && isOwnApp(r.bid));
  }
  const localIcon = (src) => (/^assets\/[\w.-]+$/.test(src || "") ? src : safeUrl(src || ""));
  function sponsorOffer(a) {
    const paid = [
      ...(state.support.sponsors || [])
        .filter((s) => s && s.name && safeUrl(s.url))
        .map((s) => ({ name: s.name, text: s.text || s.note || "", url: safeUrl(s.url), icon: localIcon(s.icon), own: false })),
      ...certs().map((c) => ({ name: c.name, text: c.note || "Signing certificate", url: certUrl(c, a), icon: localIcon(c.icon), own: false })),
    ];
    if (paid.length) return paid[Math.floor(Math.random() * paid.length)];
    if (kofi()) return { name: "Support Accretion", text: "Accretion is free. A coffee on Ko-fi keeps it running.", url: kofi(), icon: null, own: true };
    return null;
  }
  function sponsorCard(a) {
    const o = sponsorOffer(a);
    if (!o) return null;
    return h(
      "a",
      { class: "sponsor-card", href: o.url, target: "_blank", rel: "sponsored noopener" },
      o.icon ? logo(o.icon) : h("span", { class: "sponsor-mark", "aria-hidden": "true" }, o.own ? "♥" : "✓"),
      h(
        "span",
        { class: "sponsor-body" },
        h("span", { class: "sponsor-name" }, h("span", {}, o.name), h("span", { class: "badge" }, o.own ? "Accretion" : "Sponsored")),
        h("span", { class: "sponsor-text" }, o.text),
      ),
      h("span", { class: "sponsor-go", "aria-hidden": "true" }, "›"),
    );
  }

  // ---- status: the whole index at a glance (data/stats.json, rebuilt every 6 hours) ------------
  // The live dot's colour: green within 8 hours of the last build (it runs every 6), amber within
  // a day, red after that. `updated` is "2026-10-11 13:12 UTC".
  function liveTone(updated) {
    const at = updated ? Date.parse(updated.replace(" UTC", "Z").replace(" ", "T")) : NaN;
    if (Number.isNaN(at)) return "";
    const hours = (Date.now() - at) / 3600000;
    return hours < 8 ? "" : hours < 24 ? "warn" : "bad";
  }

  function renderStatus() {
    const s = state.stats || {};
    const box = $("status");
    if (!s.apps) {
      box.replaceChildren(h("div", { class: "view-head" }, h("h1", { class: "view-title" }, "Status")), h("p", { class: "muted" }, "Loading…"));
      return;
    }
    const tile = (label, value, note, tone) =>
      h("div", { class: "st-tile" }, h("span", { class: "st-label" }, label), h("b", { class: `st-value${tone ? ` ${tone}` : ""}` }, value), note ? h("span", { class: "st-note" }, note) : null);
    const down = (s.sources_failed || 0) + (s.sources_cached || 0);
    const perApp = s.apps ? (s.listings / s.apps).toFixed(1) : "–";

    // categories: the five biggest, then the rest together
    const cats = Object.entries(s.categories || {}).sort((a, b) => b[1] - a[1]);
    const top = cats.slice(0, 5);
    const rest = cats.slice(5).reduce((sum, [, n]) => sum + n, 0);
    if (rest) top.push(["rest", rest]);
    const most = Math.max(1, ...top.map(([, n]) => n));
    const bars = h("div", { class: "st-bars" }, top.map(([name, n]) =>
      h("div", { class: "st-bar" },
        h("span", {}, CATEGORY_NAMES[name] || name),
        h("i", { style: `--w:${Math.max(4, Math.round((n / most) * 100))}%` }),
        h("b", {}, fmt(n)))));

    // growth: apps per month, as a line
    const timeline = s.timeline || [];
    const first = timeline[0];
    const last = timeline[timeline.length - 1];
    const yearAgo = timeline.slice(-13)[0];
    const growth = h("div", { class: "st-growth" },
      h("div", { class: "st-growth-head" }, h("span", { class: "st-label" }, "Growth"), h("b", {}, `${fmt(s.apps)} apps`)),
      growthChart(timeline),
      h("div", { class: "st-axis" }, h("span", {}, first ? first.month : ""), h("span", {}, "now")),
      h("p", { class: "st-note" }, yearAgo && last ? `+${fmt(last.apps - yearAgo.apps)} new apps in 12 months` : ""),
      h("p", { class: "st-note" }, `core ${fmt(s.curated_apps || 0)} apps / ${s.curated_size_mb ?? "–"} MB · full ${s.size_mb ?? "–"} MB · `,
        h("span", { class: down ? "st-warn" : "st-good" }, down ? `${down} source${down > 1 ? "s" : ""} down` : "all sources up")));

    box.replaceChildren(
      h("div", { class: "view-head" },
        h("p", { class: "eyebrow" }, h("span", { class: `live ${liveTone(s.updated)}`, "aria-hidden": "true" }), `Index · built ${s.updated || ""}`),
        h("h1", { class: "view-title" }, "Status"),
        h("p", { class: "muted" }, "The whole index at a glance. Rebuilt every 6 hours from every source.")),
      h("div", { class: "st-grid" },
        tile("Apps", fmt(s.apps), "newest build of each"),
        tile("Sources", `${fmt((s.sources_total || 0) - down)}/${fmt(s.sources_total || 0)}`, `${fmt(s.sources_discovered || 0)} auto-discovered`),
        tile("Listings scanned", fmt(s.listings || 0), `${perApp} listings per app`),
        tile("Duplicates resolved", fmt(s.duplicates || 0), "apps found on 2+ sources"),
        tile("Updated 7d", fmt(s.updated_7d || 0), null, "good"),
        tile("Updated 30d", fmt(s.updated_30d || 0)),
        tile("Dead links purged", fmt(s.dead_links_removed || 0)),
        tile("Failed spec", fmt(s.rejected || 0), null, "warn"),
        tile("Developers", fmt(s.developers || 0)),
        tile("Excluded", fmt(s.excluded || 0), "Patreon-only or PAL")),
      h("div", { class: "st-split" },
        h("section", { class: "sec" }, h("h2", {}, "Categories"), bars),
        h("section", { class: "sec" }, growth)),
      h("div", { class: "st-split" },
        h("section", { class: "sec" }, h("h2", {}, "Biggest sources"),
          h("ol", { class: "st-list" }, (s.top_sources || []).map((t) => h("li", {}, h("span", {}, t.name), h("b", {}, `${fmt(t.apps)} apps`))))),
        h("section", { class: "sec" }, h("h2", {}, "Just updated"),
          h("ol", { class: "st-list" }, (s.recent || []).map((r) => h("li", {}, h("span", {}, `${r.name} ${r.version}`), h("b", {}, ago(r.date))))))),
      h("p", { class: "muted small" }, "Per-source details: ", h("a", { href: "https://github.com/GETAccretion/getaccretion.github.io/blob/main/REPORT.md" }, "source report"), "."),
    );
    // moderators and admins also see the community stats here
    const auth = window.AccAuth;
    if (auth && auth.isMod && auth.isMod()) {
      const community = h("section", { class: "mod-stats" });
      box.append(community);
      auth.renderModStats(community);
    }
  }

  // a small line chart of apps per month (SVG, no library)
  function growthChart(points) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 300 80");
    svg.setAttribute("class", "st-chart");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", points.length ? `Apps per month, from ${points[0].apps} to ${points[points.length - 1].apps}` : "No history yet");
    if (points.length < 2) return svg;
    const min = Math.min(...points.map((p) => p.apps));
    const max = Math.max(...points.map((p) => p.apps));
    const xy = points.map((p, i) => [(i / (points.length - 1)) * 296 + 2, 76 - ((p.apps - min) / Math.max(1, max - min)) * 70]);
    const d = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const area = document.createElementNS(NS, "path");
    area.setAttribute("d", `${d} L298,78 L2,78 Z`);
    area.setAttribute("class", "st-area");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", "st-line");
    const dot = document.createElementNS(NS, "circle");
    const [lx, ly] = xy[xy.length - 1];
    dot.setAttribute("cx", lx);
    dot.setAttribute("cy", ly);
    dot.setAttribute("r", "3");
    dot.setAttribute("class", "st-dot");
    svg.append(area, path, dot);
    return svg;
  }

  function renderSupport() {
    const donate = kofi() || wallets().length;
    $("support").replaceChildren(...[
      h("div", { class: "view-head" },
        h("h1", { class: "view-title" }, "Support Accretion"),
        h("p", { class: "muted" }, "Accretion is free. The iOS app shows a small ad while apps download; supporters don't see ads. If it saves you time, you can help keep it running.")),
      donate
        ? h("section", { class: "sec support-card" },
            h("h2", {}, "Donate"),
            kofi() ? h("p", {}, h("a", { class: "btn primary", href: kofi(), target: "_blank", rel: "noopener" }, "♥ Donate on Ko-fi")) : null,
            wallets().length
              ? h("ul", { class: "wallets" }, wallets().map((w) => h("li", {},
                  h("b", {}, w.name),
                  h("code", {}, w.address),
                  h("button", { class: "btn ghost", type: "button", onclick: () => copy(w.address, `${w.name} address copied`) }, "Copy"))))
              : null,
            h("p", { class: "muted small" }, h("em", { class: "badge supporter" }, "♥ supporter"), " Supporters get this badge on their profile, posts and comments. Add your Accretion username to the Ko-fi message, or send it after a crypto donation, and it's added within a day."))
        : null,
      certs().length
        ? h("section", { class: "sec support-card" },
            h("h2", {}, "Signing certificates"),
            h("p", { class: "muted" }, "A paid certificate installs apps from your iPhone for a year, with no computer and no weekly refresh."),
            h("ul", { class: "cert-list" }, certs().map((c) => h("li", {},
              h("div", {}, h("b", {}, c.name), c.note ? h("span", { class: "muted small" }, c.note) : null),
              h("a", { class: "btn", href: safeUrl(c.url), target: "_blank", rel: "sponsored noopener" }, "Get certificate")))),
            h("p", { class: "muted small" }, "Affiliate links: Accretion earns a commission when you buy, at no extra cost to you."))
        : null,
      !hasSupport() ? h("p", { class: "empty" }, "Support options are coming soon.") : null,
    ].filter(Boolean));
  }

  // A seller's optional "app_url" fills {name} and {icon} with this app (e.g. Signulous's
  // sign-apps page); without it, or for a non-https result, the plain "url" is used.
  function certUrl(c, a) {
    if (!a || typeof c.app_url !== "string") return safeUrl(c.url);
    const ic = safeUrl(a.ic) || "";
    const url = c.app_url.replace(/\{name\}/g, encodeURIComponent(a.n || "")).replace(/\{icon\}/g, encodeURIComponent(ic));
    return safeUrl(url) || safeUrl(c.url);
  }

  function certLine(a) {
    if (!certs().length) return null;
    const links = [];
    certs().forEach((c, i) => {
      if (i) links.push(" · ");
      links.push(h("a", { href: certUrl(c, a), target: "_blank", rel: "sponsored noopener" }, c.name));
    });
    return h("p", { class: "cert-line" }, "Need a signing certificate? ", ...links);
  }

  // A short screen before a direct IPA download: the download starts by itself after a few
  // seconds (or right away with "Download now"), with certificate offers and donations meanwhile.
  // Only the store's own Download buttons use it; AltStore/SideStore links and the sources stay direct.
  const WAIT = 4;
  function downloadScreen(e, a, url, version) {
    if (!hasSupport() || e.metaKey || e.ctrlKey || e.shiftKey) return; // nothing to show, or a new tab
    e.preventDefault();
    let left = WAIT;
    let timer;
    const go = () => { clearInterval(timer); dlg.close(); window.location.href = url; };
    const count = h("b", {}, String(left));
    const now = h("a", { class: "btn primary", href: url, rel: "nofollow noopener", onclick: (ev) => { ev.preventDefault(); go(); } }, "Download now");
    const offers = certs().length
      ? h("div", { class: "dl-offers" },
          h("p", { class: "dl-label" }, "Install it without a computer"),
          h("ul", { class: "cert-list" }, certs().map((c) => h("li", {},
            h("div", {}, h("b", {}, c.name), c.note ? h("span", { class: "muted small" }, c.note) : null),
            h("a", { class: "btn", href: safeUrl(c.url), target: "_blank", rel: "sponsored noopener", onclick: () => clearInterval(timer) }, "Get certificate")))),
          h("p", { class: "muted small" }, "Affiliate links: Accretion earns a commission, at no extra cost to you."))
      : null;
    const support = kofi() || wallets().length
      ? h("p", { class: "dl-support" }, "Accretion is free; supporters get the app without ads. ",
          h("a", { href: kofi() || "#/support", target: kofi() ? "_blank" : null, rel: "noopener", onclick: () => { clearInterval(timer); if (!kofi()) dlg.close(); } }, "♥ Support it"))
      : null;
    const dlg = h("dialog", { class: "dl-screen", "aria-labelledby": "dl-title" },
      h("div", { class: "dl-head" },
        icon(a.ic, a.n, "icon"),
        h("div", {},
          h("h2", { id: "dl-title" }, `${a.n}${version ? ` ${version}` : ""}`),
          h("p", { class: "muted", "aria-live": "polite" }, "Your download starts in ", count, " s…"))),
      h("div", { class: "dl-actions" }, now, h("button", { class: "btn ghost", type: "button", onclick: () => { clearInterval(timer); dlg.close(); } }, "Cancel")),
      offers,
      support);
    dlg.addEventListener("close", () => { clearInterval(timer); dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
    timer = setInterval(() => {
      left -= 1;
      count.textContent = String(left);
      if (left <= 0) go();
    }, 1000);
  }

  function showSupportLinks() {
    const on = hasSupport();
    $("nav-support").hidden = !on;
    $("nav-support-m").hidden = !on;
    $("foot-support").hidden = !on;
    $("foot-support-sep").hidden = !on;
  }

  // ---- app page ---------------------------------------------------------------------
  async function details(bid) {
    const n = fnv1a(bid) % state.shards;
    if (!shardCache.has(n)) {
      shardCache.set(n, fetch(`data/apps/${String(n).padStart(3, "0")}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({})));
    }
    return (await shardCache.get(n))[bid];
  }
  // a fact the source doesn't give is left out instead of shown as "–"
  const fact = (label, value) => (value ? h("div", {}, h("dt", {}, label), h("dd", {}, value)) : null);
  const shareUrl = (bid) => new URL(`app/${bid}/`, location.href.split("#")[0]).href;
  const desktop = () => window.matchMedia("(hover: hover) and (pointer: fine)").matches;

  // Loading placeholders: the shape of what's coming, with a soft shimmer (style.css .skel)
  const skelLines = (...widths) => h("div", { class: "skel-lines" }, widths.map((w) => h("div", { class: "skel skel-line", style: `width:${w}` })));
  function detailSkeleton() {
    return h(
      "div",
      { class: "skel-detail" },
      h("p", { class: "sr" }, "Loading details…"),
      h("div", { class: "skel-shots", "aria-hidden": "true" }, h("div", { class: "skel skel-shot" }), h("div", { class: "skel skel-shot" }), h("div", { class: "skel skel-shot" })),
      h("div", { "aria-hidden": "true" }, skelLines("100%", "92%", "60%")),
    );
  }
  function shelvesSkeleton() {
    const row = () => h("div", { class: "skel-card" }, h("div", { class: "skel skel-icon" }), skelLines("70%", "45%"));
    const one = () => h("section", { class: "skel-shelf", "aria-hidden": "true" }, h("div", { class: "skel skel-title" }), h("div", { class: "skel-grid" }, row(), row(), row(), row()));
    const box = $("shelves");
    box.setAttribute("aria-busy", "true");
    box.replaceChildren(one(), one());
  }

  async function openApp(bid) {
    const a = state.byId.get(bid);
    const view = $("detail");
    window.scrollTo(0, 0);
    const back = h("a", { class: "btn back", href: homeHash(state.f.view ? state.f : { q: "", c: "all", s: "updated", src: null, fit: Boolean(deviceIOS) }) }, "← Back");
    if (!a) {
      view.replaceChildren(back, h("p", { class: "muted" }, "Looking for the closest working app…"));
      const g = (await loadGone())[bid];
      if (parse().bid !== bid) return;
      const near = closest({ name: g ? g.n : "", bid, dev: g ? g.d : "", cat: g ? g.c : "" }, 8);
      if (g) track("miss", null, g.n);
      document.title = `${g ? g.n : "App"} unavailable · Accretion`;
      view.replaceChildren(
        back,
        h(
          "section",
          { class: "gone" },
          g ? icon(g.ic, g.n, "icon d-icon") : null,
          h("div", {},
            h("h1", { class: "d-name" }, g ? g.n : "App not found"),
            h("p", { class: "muted" }, g
              ? "Every download link for this app is broken right now, so it's hidden until a source fixes it. These are the closest apps that work:"
              : "This app isn't in Accretion anymore. These are the closest apps that work:")),
        ),
        shelf(near.length ? "Closest working apps" : "", null, near, null) || h("p", { class: "empty" }, "Nothing close yet. Try searching for it."),
      );
      return;
    }
    document.title = `${a.n} · Accretion`;
    if (state.from === "search") track("search", a.i);
    state.from = null;
    track("view", a.i);
    view.replaceChildren(back, head(a, null), detailSkeleton());
    const d = await details(bid);
    if (parse().bid !== bid) return;
    const social = h("div", { id: "social-app" }); // like + rating, under the header
    const comments = h("div", { id: "social-comments" }); // comments, at the very bottom
    view.replaceChildren(back, head(a, d), social, ...body(a, d), comments);
    if (desktop()) addQr(a);
    document.dispatchEvent(new CustomEvent("acc:app", { detail: { app: a, mount: social, comments } }));
  }

  // Accretion's own builds download through the download server with the visitor's personal key
  // (social.js). The server only has the newest version, so older ones keep their links. With
  // private links every version's link is already a download-server link: it only needs the key.
  function hostedLink(a, url, version) {
    const auth = window.AccAuth;
    if (!auth || !auth.link) return url;
    if (/\/functions\/v1\/download\?/.test(url)) return auth.link(a.i, url);
    if (version && a.v && version.v !== a.v) return url;
    return auth.link(a.i, url);
  }

  // The file itself ("Download IPA"): other sources' apps go through the download proxy when it's on
  // (named "<App>_<version>.ipa", source URL hidden); otherwise the same link installers get.
  function fileLink(a, url, version) {
    const auth = window.AccAuth;
    return (auth && auth.file && version && auth.file(a.i, version.v)) || hostedLink(a, url, version);
  }

  // The card's glow in the app logo's own colour: the icon's average vivid pixel, read once per icon. When the icon
  // can't be read (another site without CORS), the source's tint stays, or the accent.
  const logoTints = new Map();
  function logoTint(url, el) {
    const apply = (c) => { if (c) el.style.setProperty("--tint", c); };
    if (!url) return;
    if (logoTints.has(url)) { apply(logoTints.get(url)); return; }
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => {
      try {
        const n = 24, cv = document.createElement("canvas");
        cv.width = cv.height = n;
        const g = cv.getContext("2d", { willReadFrequently: true });
        g.drawImage(img, 0, 0, n, n);
        const px = g.getImageData(0, 0, n, n).data;
        let r = 0, gr = 0, b = 0, w = 0;
        for (let i = 0; i < px.length; i += 4) {
          const R = px[i], G = px[i + 1], B = px[i + 2], A = px[i + 3];
          const max = Math.max(R, G, B), min = Math.min(R, G, B);
          const sat = max ? (max - min) / max : 0;
          if (A < 128 || max < 40 || sat < 0.25) continue;  // transparent, near black, greys and whites say nothing
          const k = sat * sat;
          r += R * k; gr += G * k; b += B * k; w += k;
        }
        const c = w ? `rgb(${Math.round(r / w)}, ${Math.round(gr / w)}, ${Math.round(b / w)})` : null;
        logoTints.set(url, c);
        apply(c);
      } catch { logoTints.set(url, null); }  // a canvas the browser won't read: keep the tint we have
    };
    img.src = url;
  }

  function head(a, d) {
    const latest = d && d.versions && d.versions[0];
    const ipa = latest && safeUrl(hostedLink(a, latest.url));
    const file = latest && safeUrl(fileLink(a, latest.url, latest));
    const tint = d && /^[0-9A-F]{6}$/i.test(d.tint || "") ? `#${d.tint}` : null;
    const isSaved = saved[a.i] !== undefined;
    const tooNew = deviceIOS && a.m && !fits(a);
    const installed = () => track("install", a.i);
    const pref = installer();
    const redraw = () => { const old = $("detail").querySelector(".d-head"); if (old) old.replaceWith(head(a, d)); };
    const actions = h(
      "div",
      { class: "actions" },
      ipa
        ? h("a", { class: "btn primary", href: pref ? pref.link(ipa) : ipa, rel: "nofollow noopener", title: "Download, sign and install", onclick: (e) => { installed(); if (!pref) { e.preventDefault(); chooseInstaller(ipa, redraw); } } }, pref ? `Install with ${pref.name}` : "Install")
        : null,
      ipa && pref ? h("button", { class: "btn ghost", type: "button", onclick: () => chooseInstaller(null, redraw) }, "Change") : null,
      ipa ? h("button", { class: "btn", type: "button", "aria-haspopup": "dialog", onclick: () => moreWays(a, ipa, pref, installed, file || ipa) }, "More ways ▾") : null,
      h("button", { class: `btn${isSaved ? " on" : ""}`, type: "button", "aria-pressed": String(isSaved), onclick: (e) => { toggleSave(a); const on = saved[a.i] !== undefined; e.currentTarget.classList.toggle("on", on); e.currentTarget.setAttribute("aria-pressed", String(on)); e.currentTarget.textContent = on ? "Saved" : "Save"; } }, isSaved ? "Saved" : "Save"),
      h("button", { class: "btn ghost", type: "button", onclick: () => share(a) }, "Share"),
    );
    if (isSaved && hasUpdate(a)) {
      saved[a.i] = a.v; // seen now
      store.set("acc.saved", saved);
      updateSavedCount();
    }
    const card = h(
      "section",
      { class: "d-head", style: tint ? `--tint:${tint}` : null },
      icon(a.ic, a.n, "icon d-icon"),
      h(
        "div",
        { class: "d-main" },
        h("h1", { class: "d-name" }, a.n),
        h("p", { class: "d-dev" }, h("a", { href: homeHash({ q: a.d, c: "all", s: "updated", src: null, fit: state.f.fit, saved: false }) }, a.d)),
        a.s ? h("p", { class: "d-sub" }, a.s) : null,
        tooNew ? h("p", { class: "warn" }, `Needs iOS ${a.m} or later. This device is on ${deviceIOS}.`) : null,
        d ? actions : null,
        d && ipa ? certLine(a) : null,
        d && ipa ? h("p", { class: "cert-line" }, h("a", { href: "#/sign" }, "How to sign your own apps →")) : null,
      ),
      h("div", { class: "qr", id: "qr", hidden: true }),
    );
    logoTint(a.ic, card);
    return card;
  }

  async function share(a) {
    const url = shareUrl(a.i);
    if (navigator.share && !desktop()) {
      try { await navigator.share({ title: a.n, text: `${a.n} on Accretion`, url }); return; } catch { /* cancelled */ }
    }
    copy(url, "Link copied");
  }

  function addQr(a) {
    const box = $("qr");
    if (!box) return;
    const draw = () => {
      if (!window.qrcode) return;
      const qr = window.qrcode(0, "M");
      qr.addData(shareUrl(a.i));
      qr.make();
      box.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 2, scalable: true }); // SVG built by the QR library
      box.append(h("span", {}, "Scan to open on your phone"));
      box.hidden = false;
    };
    if (window.qrcode) return draw();
    const s = document.createElement("script");
    s.src = QR_LIB;
    s.onload = draw;
    document.head.append(s);
  }

  function shot(u) {
    const img = h("img", { src: u, alt: "Screenshot", loading: "lazy", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => {
      const row = img.parentElement;
      img.remove();
      if (row && !row.children.length) row.closest(".sec").remove();
    }, { once: true });
    return img;
  }

  // Our own tweaks have no .ipa: people inject them into their own copy of the game in Accretion
  function tweakHow(a, t) {
    const game = t.game || "the game";
    const deb = safeUrl(t.deb);
    const project = safeUrl(t.project);
    return h(
      "section",
      { class: "sec" },
      h("h2", {}, "How to get it"),
      h(
        "ol",
        { class: "prose" },
        h("li", {}, `Bring your own decrypted copy of ${game}.`),
        h("li", {}, "In Accretion, sign it and open Advanced → Modify → Tweaks."),
        h("li", {}, `Pick ${a.n}: Accretion injects it, then installs ${game}.`),
      ),
      h(
        "div",
        { class: "actions" },
        deb ? h("a", { class: "btn", href: deb, rel: "nofollow noopener" }, "Download .dylib") : null,
        project ? h("a", { class: "btn ghost", href: project, rel: "noopener" }, "Source") : null,
      ),
    );
  }

  function body(a, d) {
    if (!d) return [h("p", { class: "muted" }, "Details couldn't load. Check your connection and refresh.")];
    const latest = d.versions[0] || {};
    const src = state.sources[a.o];
    const out = [
      h(
        "dl",
        { class: "facts" },
        fact("Version", latest.v),
        fact("Build", latest.b),
        fact("Released", a.u ? "Unknown (the source gives no date)" : latest.t ? `${latest.t} · ${ago(latest.t)}` : ""),
        fact("Size", latest.z ? bytes(latest.z) : ""),
        fact("Min iOS", latest.min),
        fact("Category", CATEGORY_NAMES[a.c] || a.c),
      ),
    ];
    if (d.tweak) out.push(tweakHow(a, d.tweak));
    if (!isOwnApp(a.i)) out.push(sponsorCard(a));
    // screenshots first, like the App Store: they show what the app is before the release notes
    const shots = (d.shots || []).map(safeUrl).filter(Boolean);
    if (shots.length) out.push(h("section", { class: "sec" }, h("h2", {}, "Screenshots"), h("div", { class: "shots" }, shots.map(shot))));
    if (latest.notes) out.push(h("section", { class: "sec" }, h("h2", {}, "What's new"), h("p", { class: "prose" }, latest.notes)));
    if (d.feat && d.feat.length) out.push(h("div", { class: "feats" }, d.feat.map((f) => h("span", { class: "feat" }, f))));
    if (d.desc) out.push(h("section", { class: "sec" }, h("h2", {}, "About"), h("p", { class: "prose" }, d.desc)));
    if (!d.tweak) out.push(
      h(
        "section",
        { class: "sec" },
        h("h2", {}, "Versions"),
        h(
          "ul",
          { class: "vers" },
          d.versions.map((v) =>
            h(
              "li",
              {},
              h("span", {}, `v${v.v}${v.b && v.b !== v.v ? ` (${v.b})` : ""}`),
              h("span", { class: "muted" }, `${v.t} · ${bytes(v.z)}${v.min ? ` · iOS ${v.min}+` : ""}`),
              safeUrl(v.url) ? h("a", { href: fileLink(a, v.url, v), rel: "nofollow noopener", onclick: (e) => downloadScreen(e, a, fileLink(a, v.url, v), v.v) }, "Download") : null,
              v.notes && v !== latest ? h("span", { class: "notes" }, v.notes) : null,
            ),
          ),
        ),
      ),
    );
    const ents = (d.perms && d.perms.entitlements) || [];
    const priv = Object.keys((d.perms && d.perms.privacy) || {});
    if (ents.length || priv.length) {
      out.push(h("section", { class: "sec" }, h("h2", {}, "Permissions"), h("div", { class: "perm" }, priv.map((p) => h("span", {}, p.replace(/^NS|UsageDescription$/g, ""))), ents.map((e) => h("span", {}, e)))));
    }
    const sameDev = state.apps.filter((x) => x.d === a.d && x.i !== a.i).sort((x, y) => (x.t < y.t ? 1 : -1)).slice(0, SHELF);
    const similar = state.apps.filter((x) => x.c === a.c && x.i !== a.i && x.d !== a.d && x.c !== "other").sort((x, y) => (x.t < y.t ? 1 : -1)).slice(0, SHELF);
    const simApps = (d.sim || []).map((id) => state.byId.get(id)).filter(Boolean);
    out.push(shelf("Similar apps", "by what they do", simApps, null));
    out.push(shelf(`More from ${a.d}`, null, sameDev, null));
    out.push(shelf(`More ${CATEGORY_NAMES[a.c] || ""}`.trim(), "recently updated", similar, homeHash({ q: "", c: a.c, s: "updated", src: null, fit: state.f.fit, saved: false })));
    out.push(
      h(
        "section",
        { class: "sec" },
        h("h2", {}, "Info"),
        h(
          "dl",
          { class: "facts" },
          // line breaks only after a dot: io.github. / getaccretion. / Accretion
          fact("Bundle ID", h("span", {}, ...a.i.split(".").flatMap((p, n, all) => (n < all.length - 1 ? [`${p}.`, h("wbr")] : [p])))),
          fact("Listed by", src ? h("a", { href: homeHash({ q: "", c: "all", s: "updated", src: a.o, fit: state.f.fit, saved: false }) }, src.name) : "–"),
          fact("First seen", a.fo ? `Since the store opened (${a.f})` : a.f),
        ),
        isMod(a)
          ? h("p", { class: "muted small" }, modBadge(a), a.tw ? " A tweak by Accretion: no game files are hosted here, you inject it into your own copy. Source and build scripts: " : " Built by Accretion from a free or open-source app. Unsigned: sign it with your own tool. Source and build scripts: ", h("a", { href: "https://github.com/AccretionMods/mods", rel: "noopener" }, "AccretionMods/mods"), ".")
          : h("p", { class: "muted small" }, a.i === "io.github.getaccretion.Accretion"
            ? "This build is hosted privately by Accretion. Sign in to download it."
            : "Files are hosted by the source above. Install what you trust."),
      ),
    );
    return out.filter(Boolean);
  }

  // ---- add-source dialog -------------------------------------------------------------
  function updateAdd() {
    const which = document.querySelector('input[name="list"]:checked').value;
    const pub = SOURCE_URL[which];
    // with private links, apps that can't sign in need your personal copy (it carries your key);
    // the Accretion app signs in itself, so it keeps the public list
    const priv = (window.ACCRETION_CONFIG || {}).privateLinks;
    const auth = window.AccAuth;
    const personal = priv && auth && auth.personalSource ? auth.personalSource(which === "full" ? "store" : "curated") : null;
    const url = personal || pub;
    $("add-url").dataset.url = url;
    $("add-url").textContent = personal ? url.replace(/key=([0-9a-f]{6})[0-9a-f]+/, "key=$1…") : url;
    $("add-note").hidden = !(priv && !personal);
    $("add-altstore").href = `altstore://source?url=${encodeURIComponent(url)}`;
    $("add-sidestore").href = `sidestore://source?url=${encodeURIComponent(url)}`;
    $("add-feather").href = featherSource(url);
    $("add-accretion").href = accretionSource(pub);
  }
  $("open-add").addEventListener("click", () => {
    updateAdd();
    $("add").showModal();
  });
  document.querySelectorAll('input[name="list"]').forEach((r) => r.addEventListener("change", updateAdd));
  $("add-copy").addEventListener("click", () => copy($("add-url").dataset.url || $("add-url").textContent, "Source link copied"));

  // ---- inputs ---------------------------------------------------------------------------
  let timer;
  $("q").addEventListener("input", (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = e.target.value.trim();
      const base = parse().view === "home" ? state.f : { c: "all", s: "updated", src: null, fit: Boolean(deviceIOS), saved: false };
      const next = homeHash({ ...base, q });
      if (parse().view !== "home") location.hash = next;
      else { history.replaceState(null, "", next); route(); }
    }, 140);
  });
  $("q").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.target.value = ""; go({ q: "" }, { replace: true }); e.target.blur(); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      e.preventDefault();
      $("q").focus();
    }
  });
  // while searching, the default sort is Best match (s=updated) and "Recently updated" is s=recent
  $("sort").addEventListener("change", (e) => {
    const v = e.target.value;
    go({ s: v === "match" ? "updated" : v === "updated" && state.f.q ? "recent" : v });
  });
  $("fit").addEventListener("click", () => go({ fit: !state.f.fit }));
  $("more-btn").addEventListener("click", showMore);
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => entries.some((x) => x.isIntersecting) && !$("more").hidden && showMore(), { rootMargin: "800px" }).observe($("more"));
  }
  // Page changes cross-fade and an app's icon grows into its page, and back (browsers with View
  // Transitions, not with Reduce Motion). The icon a visitor clicked is remembered on click.
  let shown = null;
  let clickedIcon = null;
  document.addEventListener("click", (e) => {
    const link = e.target.closest && e.target.closest('a[href^="#/app/"]');
    clickedIcon = link ? link.querySelector("img, .icon") : null;
  }, true);
  function navigate() {
    const to = parse();
    const from = shown;
    shown = to;
    if (!from || !document.startViewTransition || document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return route();
    const named = [];
    const name = (el) => { if (el) { el.style.viewTransitionName = "app-icon"; named.push(el); } };
    const opening = to.view === "app" && from.view !== "app";
    const closing = from.view === "app" && to.view !== "app";
    const source = opening ? (clickedIcon && clickedIcon.isConnected ? clickedIcon : null) : closing ? $("detail").querySelector(".d-icon") : null;
    clickedIcon = null;
    name(source);
    // The page must always change, animated or not: a transition that is aborted, or never
    // starts because the page isn't drawing frames, would leave the old view. After 400 ms
    // without the update the transition is skipped and the page routes directly.
    let routed = false;
    const t = document.startViewTransition(() => {
      if (routed) return;
      routed = true;
      for (const el of named.splice(0)) el.style.viewTransitionName = "";
      route(); // not awaited: an app page's details keep loading after the transition
      if (!source) return;
      if (opening) return name($("detail").querySelector(".d-icon"));
      const link = `#home a[href="#/app/${encodeURIComponent(from.bid)}"]`;
      name(document.querySelector(`${link} img, ${link} .icon`));
    });
    setTimeout(() => {
      if (routed || shown !== to) return;
      routed = true;
      t.skipTransition();
      for (const el of named.splice(0)) el.style.viewTransitionName = "";
      route();
    }, 400);
    t.ready.catch(() => {}); // an aborted transition is not an error
    t.updateCallbackDone.catch(() => {});
    t.finished
      .catch(() => {})
      .finally(() => {
        for (const el of named) el.style.viewTransitionName = "";
        if (!routed && shown === to) route();
      });
  }
  window.addEventListener("hashchange", navigate);
  // Likes, Save and other toggles pop when switched on (style.css .pop)
  new MutationObserver((changes) => {
    for (const c of changes) {
      const el = c.target;
      if (el.getAttribute("aria-pressed") !== "true" || c.oldValue === "true") continue;
      el.classList.remove("pop");
      void el.offsetWidth; // restart the animation
      el.classList.add("pop");
    }
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["aria-pressed"], attributeOldValue: true });
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  // helpers shared with social.js
  // rows from the app_trending view: [{ app_id, score }]
  function setTrending(rows) {
    state.trend = new Map(rows.filter((r) => state.byId.has(r.app_id) && r.score > 0).map((r) => [r.app_id, r.score]));
    if (parse().view === "home") apply();
  }
  // ---- downloads need an account -------------------------------------------------------
  // Any click on a download or install link (an .ipa, or an installer's install:// link) goes to
  // sign-in first when nobody is signed in. Adding sources stays open. Only when the community
  // (social.js) is set up; without it there are no accounts, so nothing is gated.
  const isDownload = (el) => {
    if (el.dataset && el.dataset.download !== undefined) return true;
    const href = el.getAttribute && el.getAttribute("href");
    if (!href) return false;
    return /\.t?ipa(\?|$)/i.test(href) || /^[a-z-]+:\/\/install/i.test(href) || /\/functions\/v1\/download\?/.test(href);
  };
  document.addEventListener("click", (e) => {
    const auth = window.AccAuth;
    if (!auth || auth.signedIn()) return;
    const el = e.target.closest && e.target.closest("a, button");
    if (!el || !isDownload(el)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    toast("Sign in to download apps");
    auth.require();
  }, true);

  window.Acc = { h, toast, copy, fmt, ago, icon, safeUrl, shelf, homeHash, CATEGORY_NAMES, growthChart, app: (id) => state.byId.get(id), apps: () => state.apps, route, setTrending, adRoute };

  // ---- boot -------------------------------------------------------------------------------
  // The hero logo plays the app's launch animation once per visitor (style.css .hero-mark.pull)
  const mark = document.querySelector(".hero-mark");
  if (mark) {
    let seen = false;
    try {
      seen = localStorage.getItem("acc.markSeen") === "1";
      localStorage.setItem("acc.markSeen", "1");
    } catch {}
    if (!seen) mark.classList.add("pull");
  }
  shelvesSkeleton();
  Promise.all([
    fetch("data/store.json").then((r) => r.json()),
    fetch("data/stats.json").then((r) => r.json()).catch(() => ({})),
    fetch("support.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
  ])
    .then(([index, stats, support]) => {
      state.support = support || {};
      state.stats = stats || {};
      showSupportLinks();
      state.sources = index.sources;
      state.shards = index.shards;
      state.apps = index.apps.map((a) => ({ ...a, _s: `${a.n} ${a.d} ${a.i} ${a.s} ${(a.k || []).join(" ")}`.toLowerCase() }));
      for (const a of state.apps) state.byId.set(a.i, a);
      $("s-apps").textContent = fmt(stats.apps || state.apps.length);
      $("s-sources").textContent = fmt(stats.sources || state.sources.length);
      $("h-sources").textContent = fmt(stats.sources || state.sources.length);
      $("s-7d").textContent = fmt(stats.updated_7d);
      $("s-new").textContent = fmt(stats.new_30d);
      $("built").textContent = stats.updated ? `built ${stats.updated}` : "rebuilt every 6 hours";
      $("live-dot").className = `live ${liveTone(stats.updated)}`;
      if (lastVisit) {
        const since = state.apps.filter((a) => !a.u && a.t > lastVisit).length;
        if (since) $("built").textContent += ` · ${fmt(since)} updated since your last visit`;
      }
      buildChips();
      updateSavedCount();
      $("shelves").removeAttribute("aria-busy");
      $("shelves").replaceChildren();
      document.dispatchEvent(new CustomEvent("acc:ready"));
      route();
      shown = parse();
    })
    .catch(() => {
      $("shelves").removeAttribute("aria-busy");
      $("shelves").replaceChildren();
      $("count").textContent = "Couldn't load the app list. Refresh to try again.";
    });
})();
