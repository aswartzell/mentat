/* Mentat: coordinate schedules from Google Calendar free/busy.
 * Everything runs in the browser. No build step, no backend. */
(() => {
  "use strict";

  const SCOPE = "https://www.googleapis.com/auth/calendar.freebusy";
  const PHONE_SCOPE = "https://www.googleapis.com/auth/user.phonenumbers.read";
  // Basic "Sign in with Google" profile: name and email, non-sensitive. Asked for at every
  // sign-in so we can fill in "Answer a Summons", but never required.
  const PROFILE_SCOPES = ["openid", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"];
  const DEFAULT_TITLE = "Dune game time";
  const STORE_KEY = "mentat:v1";
  const TOKEN_KEY = "mentat:token";
  const CLIENT_ID_KEY = "mentat:clientId";
  const MIN = 60000;
  const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  const $ = (id) => document.getElementById(id);
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  /* ---------------- Time zone helpers ---------------- */

  const fmtCache = new Map();
  function partsFormatter(tz) {
    if (!fmtCache.has(tz)) {
      fmtCache.set(tz, new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric",
        day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
      }));
    }
    return fmtCache.get(tz);
  }
  function partsIn(tz, t) {
    const out = {};
    for (const p of partsFormatter(tz).formatToParts(new Date(t))) {
      if (p.type !== "literal") out[p.type] = Number(p.value);
    }
    return out;
  }
  function tzOffsetMin(tz, t) {
    const p = partsIn(tz, t);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
    return (asUtc - Math.floor(t / 1000) * 1000) / MIN;
  }
  /** UTC ms for wall-clock `minutes` after midnight of `dateStr` in `tz`. */
  function zonedToUtc(dateStr, minutes, tz) {
    const [y, m, d] = dateStr.split("-").map(Number);
    const guess = Date.UTC(y, m - 1, d, 0, minutes);
    const o1 = tzOffsetMin(tz, guess);
    let t = guess - o1 * MIN;
    const o2 = tzOffsetMin(tz, t);
    if (o2 !== o1) t = guess - o2 * MIN;
    return t;
  }
  function addDays(dateStr, n) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
  }
  function dayOfWeek(dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  }
  function todayIn(tz) {
    const p = partsIn(tz, Date.now());
    return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  }
  const hhmmToMin = (s) => { const [h, m] = (s || "0:0").split(":").map(Number); return h * 60 + (m || 0); };
  function fmt(t, tz, opts) {
    return new Intl.DateTimeFormat(undefined, { timeZone: tz, ...opts }).format(new Date(t));
  }
  function fmtRange(a, b, tz) {
    const day = fmt(a, tz, { weekday: "short", month: "short", day: "numeric" });
    const t = { hour: "numeric", minute: "2-digit" };
    return `${day}, ${fmt(a, tz, t)} – ${fmt(b, tz, { ...t, timeZoneName: "short" })}`;
  }

  /* ---------------- Encoding helpers ---------------- */

  function b64e(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function b64d(str) {
    let s = str.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    const bin = atob(s);
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
  }
  function mergeIntervals(list) {
    const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const [a, b] of sorted) {
      const last = out[out.length - 1];
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
    }
    return out;
  }

  /* ---------------- State ---------------- */

  const defaultPlan = () => ({
    title: "", startDate: todayIn(browserTz), days: 28, workStart: "12:00", workEnd: "23:00",
    duration: 240, step: 30, tz: browserTz, daysOfWeek: [6, 0], from: "",
    startMode: "blocks", blocks: [480, 600, 720, 840, 960, 1080],
  });

  let state = load();
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY));
      if (s && s.plan) return { plan: { ...defaultPlan(), ...s.plan }, people: s.people || [], me: s.me || {} };
    } catch (_) { /* ignore */ }
    return { plan: defaultPlan(), people: [], me: {} };
  }
  function save() { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }

  function planWindow(plan = state.plan) {
    return {
      start: zonedToUtc(plan.startDate, 0, plan.tz),
      end: zonedToUtc(addDays(plan.startDate, plan.days), 0, plan.tz),
    };
  }

  /* ---------------- Google auth ---------------- */

  let token = null;
  try {
    const t = JSON.parse(sessionStorage.getItem(TOKEN_KEY));
    if (t && t.exp > Date.now() + 60000) token = t;
  } catch (_) { /* ignore */ }

  function clientId() {
    const local = localStorage.getItem(CLIENT_ID_KEY);
    if (local) return local;
    const cfg = (window.MENTAT_CONFIG || {}).googleClientId || "";
    return cfg.startsWith("__") ? "" : cfg;
  }
  const hasToken = () => !!token && token.exp > Date.now() + 30000;

  const tokenHas = (scopes) => hasToken() && scopes.every((s) => (token.scope || SCOPE).split(" ").includes(s));

  function ensureToken(extraScopes = []) {
    const needed = [SCOPE, ...extraScopes];
    if (tokenHas(needed)) return Promise.resolve(token.value);
    const id = clientId();
    if (!id) {
      showBanner("Google sign-in isn't configured yet. Add an OAuth Client ID in Settings (see the README), or click “Load demo data” to try the app.", "error");
      return Promise.reject(new Error("no-client-id"));
    }
    if (!window.google?.accounts?.oauth2) {
      showBanner("Google sign-in is still loading. Try again in a moment.", "error");
      return Promise.reject(new Error("gis-not-loaded"));
    }
    return new Promise((resolve, reject) => {
      const client = google.accounts.oauth2.initTokenClient({
        client_id: id,
        scope: [...needed, ...PROFILE_SCOPES].join(" "),
        callback: (resp) => {
          if (resp.error) { reject(new Error(resp.error)); return; }
          if (!google.accounts.oauth2.hasGrantedAllScopes(resp, ...needed)) {
            reject(new Error("Google permission wasn't granted. Try again and tick the box for each permission."));
            return;
          }
          token = { value: resp.access_token, scope: resp.scope || needed.join(" "), exp: Date.now() + Number(resp.expires_in || 3600) * 1000 };
          sessionStorage.setItem(TOKEN_KEY, JSON.stringify(token));
          renderAuth();
          profileReady = fillFromGoogleProfile();
          resolve(token.value);
        },
        error_callback: (err) => reject(new Error(err?.type || "popup-error")),
      });
      client.requestAccessToken({ prompt: "" });
    });
  }

  function signOut() {
    if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token.value, () => {});
    token = null;
    sessionStorage.removeItem(TOKEN_KEY);
    state.people = state.people.filter((p) => p.kind !== "me");
    save();
    renderAuth();
    render();
  }

  async function freeBusy(ids, tMin, tMax) {
    const out = {};
    for (let i = 0; i < ids.length; i += 50) {
      const res = await fetch("https://www.googleapis.com/calendar/v3/freeBusy", {
        method: "POST",
        headers: { Authorization: `Bearer ${token.value}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          timeMin: new Date(tMin).toISOString(),
          timeMax: new Date(tMax).toISOString(),
          items: ids.slice(i, i + 50).map((id) => ({ id })),
        }),
      });
      if (res.status === 401) {
        token = null; sessionStorage.removeItem(TOKEN_KEY); renderAuth();
        throw new Error("Your Google session expired. Sign in again.");
      }
      if (!res.ok) {
        let msg = `Google Calendar returned ${res.status}`;
        try { msg = (await res.json()).error.message || msg; } catch (_) { /* ignore */ }
        throw new Error(msg);
      }
      Object.assign(out, (await res.json()).calendars || {});
    }
    return out;
  }

  /* ---------------- People ---------------- */

  function upsertPerson(p) {
    const i = state.people.findIndex((x) => x.id === p.id);
    if (i >= 0) state.people[i] = { ...state.people[i], ...p };
    else if (p.kind === "me") state.people.unshift(p);
    else state.people.push(p);
  }

  async function refreshAvailability() {
    const btn = $("refresh-btn");
    btn.disabled = true;
    btn.textContent = "Computing…";
    try {
      await ensureToken();
      await profileReady;
      const { start, end } = planWindow();
      upsertPerson({ id: "primary", kind: "me", label: state.me.name ? `${state.me.name} (you)` : "You", enabled: true });
      const targets = state.people.filter((p) => p.kind === "me" || p.kind === "email");
      targets.forEach((p) => { p.status = "loading"; });
      renderPeople();
      const cals = await freeBusy(targets.map((p) => p.id), start, end);
      for (const p of targets) {
        const c = cals[p.id];
        if (!c || (c.errors && c.errors.length)) {
          const reason = c?.errors?.[0]?.reason;
          p.status = "error";
          p.error = reason === "notFound" ? "Not shared with you yet" : (reason || "No data");
          p.busy = null;
        } else {
          p.status = "ok";
          p.error = "";
          p.busy = mergeIntervals(c.busy.map((b) => [Date.parse(b.start), Date.parse(b.end)]));
          p.cover = [start, end];
        }
      }
      hideBanner();
    } catch (e) {
      state.people.forEach((p) => { if (p.status === "loading") p.status = ""; });
      if (e.message !== "no-client-id" && e.message !== "gis-not-loaded") showBanner(e.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Begin the computation";
      save();
      render();
    }
  }

  function addEmail(raw) {
    const emails = raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    let added = 0;
    for (const email of emails) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { showBanner(`“${email}” doesn't look like an email address.`, "error"); continue; }
      if (state.people.some((p) => p.id === email)) continue;
      state.people.push({ id: email, kind: "email", label: email, email, enabled: true, status: "" });
      added++;
    }
    save();
    render();
    if (added && hasToken()) refreshAvailability();
  }

  /* ---------------- Share links ---------------- */

  function baseUrl() { return location.origin + location.pathname; }

  function planPayload() {
    const p = state.plan;
    return { t: p.title, s: p.startDate, n: p.days, a: p.workStart, b: p.workEnd, d: p.duration, g: p.step, z: p.tz, k: p.daysOfWeek.reduce((m, d) => m | (1 << d), 0), m: p.startMode === "any" ? "a" : "b", x: p.blocks, f: state.me.name || "", ...(state.me.email ? { oe: state.me.email } : {}), ...(state.me.phone ? { op: state.me.phone } : {}) };
  }
  function applyPlanPayload(x) {
    state.plan = {
      ...state.plan,
      title: String(x.t || ""), startDate: /^\d{4}-\d{2}-\d{2}$/.test(x.s) ? x.s : state.plan.startDate,
      days: clamp(Number(x.n) || 28, 1, 90), workStart: x.a || "12:00", workEnd: x.b || "23:00",
      duration: Number(x.d) || 240, step: Number(x.g) || 30, tz: isValidTz(x.z) ? x.z : browserTz,
      daysOfWeek: Number.isInteger(x.k) && x.k > 0 ? [0, 1, 2, 3, 4, 5, 6].filter((d) => x.k & (1 << d))
        : x.w !== undefined ? (x.w ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6]) : [6, 0],
      startMode: x.m === "a" ? "any" : "blocks",
      blocks: Array.isArray(x.x) && x.x.length ? x.x.map(Number).filter((n) => n >= 0 && n < 1440).slice(0, 24) : defaultPlan().blocks,
      from: String(x.f || ""), fromEmail: String(x.oe || "").slice(0, 200), fromPhone: normalizePhone(x.op),
    };
  }

  /** Encode busy intervals into a response link, show it, copy it. */
  async function finishResponse(name, busy, start, end, extra, summary) {
    const s = Math.floor(start / MIN);
    const enc = busy.map(([a, b]) => `${(Math.floor(a / MIN) - s).toString(36)}.${(Math.ceil(b / MIN) - Math.floor(a / MIN)).toString(36)}`).join(",");
    const payload = { v: 1, n: name, e: $("my-email").value.trim(), s, d: Math.floor(end / MIN), b: enc, ...extra };
    const phone = normalizePhone($("my-phone").value);
    if (phone) payload.p = phone;
    const link = `${baseUrl()}#r=${b64e(payload)}`;
    $("share-link").value = link;
    $("share-output").hidden = false;
    $("share-output").scrollIntoView({ behavior: "smooth", block: "nearest" });
    await copy(link);
    showBanner(`Response link copied (${summary}). Send it back to ${state.plan.from || "whoever summoned you"}.`);
  }

  function parseResponse(text) {
    const m = String(text).match(/#r=([A-Za-z0-9_-]+)/) || String(text).match(/^([A-Za-z0-9_-]{20,})$/);
    if (!m) throw new Error("That doesn't look like a Mentat response link.");
    const x = b64d(m[1]);
    if (x.v !== 1 || !Number.isFinite(x.s) || !Number.isFinite(x.d) || x.d <= x.s) throw new Error("That response link is damaged.");
    const busy = [];
    for (const pair of String(x.b || "").split(",").filter(Boolean).slice(0, 5000)) {
      const [o, l] = pair.split(".").map((v) => parseInt(v, 36));
      if (Number.isFinite(o) && Number.isFinite(l)) busy.push([(x.s + o) * MIN, (x.s + o + l) * MIN]);
    }
    const name = String(x.n || "Someone").slice(0, 80);
    const email = String(x.e || "").slice(0, 200);
    const out = {
      id: `link:${(email || name).toLowerCase()}`, kind: "link", label: name, email,
      enabled: true, status: "ok", busy: mergeIntervals(busy), cover: [x.s * MIN, x.d * MIN],
    };
    const phone = normalizePhone(x.p);
    if (phone) out.phone = phone; // only set, so re-adding a link never wipes a number typed in by hand
    out.manual = x.h === 1;
    return out;
  }

  function addResponse(text) {
    try {
      const p = parseResponse(text);
      upsertPerson(p);
      save();
      render();
      showBanner(`Added ${p.label}'s availability.`);
      return true;
    } catch (e) {
      showBanner(e.message, "error");
      return false;
    }
  }

  /* ---------------- Scoring ---------------- */

  function counted() { return state.people.filter((p) => p.enabled && p.status === "ok" && p.busy); }

  function freeIn(p, a, b) {
    if (!p.cover || a < p.cover[0] || b > p.cover[1]) return null; // unknown
    for (const [x, y] of p.busy) {
      if (x >= b) break;
      if (y > a) return false;
    }
    return true;
  }

  function evaluate(a, b, people) {
    const free = [], busy = [], unknown = [];
    for (const p of people) {
      const f = freeIn(p, a, b);
      (f === null ? unknown : f ? free : busy).push(p);
    }
    return { free, busy, unknown, total: free.length + busy.length };
  }

  function visibleDays() {
    const days = [];
    for (let i = 0; i < state.plan.days; i++) {
      const d = addDays(state.plan.startDate, i);
      const dow = dayOfWeek(d);
      if (!state.plan.daysOfWeek.includes(dow)) continue;
      days.push(d);
    }
    return days;
  }

  function bestTimes(people) {
    const { duration, tz } = state.plan;
    const now = Date.now();
    const cands = [];
    const starts = candidateStarts();
    for (const d of visibleDays()) {
      for (const m of starts) {
        const a = zonedToUtc(d, m, tz), b = zonedToUtc(d, m + duration, tz);
        if (a < now) continue;
        const r = evaluate(a, b, people);
        if (r.total === 0 || r.free.length === 0) continue;
        cands.push({ a, b, ...r });
      }
    }
    cands.sort((x, y) => (y.free.length / y.total) - (x.free.length / x.total) || y.free.length - x.free.length || x.a - y.a);
    const picked = [];
    for (const c of cands) {
      if (picked.length >= 12) break;
      if (picked.some((p) => c.a < p.b && c.b > p.a)) continue;
      picked.push(c);
    }
    return picked;
  }

  /* ---------------- Rendering ---------------- */

  function renderAuth() {
    const signedIn = hasToken();
    $("signin-btn").hidden = signedIn;
    $("signout-btn").hidden = !signedIn;
    $("auth-status").textContent = signedIn ? "Signed in to Google Calendar" : "Not signed in";
  }

  function renderPlanInputs() {
    const p = state.plan;
    $("title").value = p.title;
    $("start-date").value = p.startDate;
    $("num-days").value = p.days;
    $("work-start").value = p.workStart;
    $("work-end").value = p.workEnd;
    $("duration").value = String(p.duration);
    $("step").value = String(p.step);
    $("start-mode").value = p.startMode;
    $("blocks").value = p.blocks.map(fmtMin).join(", ");
    renderBlocksUi();
    $("timezone").value = p.tz;
    renderDow();
    $("my-name").value = state.me.name || "";
    $("my-phone").value = state.me.phone || "";
    $("my-email").value = state.me.email || "";
    $("client-id").value = localStorage.getItem(CLIENT_ID_KEY) || "";
  }

  function renderPeople() {
    const ul = $("people");
    ul.replaceChildren();
    if (!state.people.length) {
      const li = document.createElement("li");
      li.className = "muted";
      li.textContent = "No one has been summoned. Sign in and begin the computation to start with your own calendar.";
      ul.append(li);
      return;
    }
    for (const p of state.people) {
      const li = document.createElement("li");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = p.enabled !== false;
      cb.title = "Include in results";
      cb.addEventListener("change", () => { p.enabled = cb.checked; save(); render(); });
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = p.label;
      who.title = p.email || p.label;
      if (p.phone) { const sm = document.createElement("small"); sm.textContent = p.phone; who.append(sm); }
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = p.kind === "link" && p.manual ? "by hand" : ({ me: "you", email: "calendar", link: "link", demo: "demo" }[p.kind] || "");
      const st = document.createElement("span");
      st.className = "state" + (p.status === "error" ? " err" : "");
      st.textContent = p.status === "loading" ? "…" : p.status === "error" ? p.error : p.status === "ok" ? "✓" : "";
      const x = document.createElement("button");
      x.className = "x";
      x.textContent = "×";
      x.title = "Remove";
      x.addEventListener("click", () => { state.people = state.people.filter((q) => q !== p); save(); render(); });
      const ph = document.createElement("button");
      ph.className = "ph" + (p.phone ? " has" : "");
      ph.textContent = "☎";
      ph.title = p.phone ? `Mobile: ${p.phone} (click to change)` : "Add a mobile number for group texts";
      ph.addEventListener("click", () => {
        const v = prompt(`Mobile number for ${p.label}`, p.phone || "");
        if (v === null) return;
        p.phone = normalizePhone(v);
        save();
        render();
      });
      li.append(cb, who, tag, st, ph, x);
      ul.append(li);
    }
  }

  function shade(free, total) {
    if (!total) return "s0";
    if (free === total) return "s4";
    const f = free / total;
    return f >= 0.75 ? "s3" : f >= 0.5 ? "s2" : f > 0 ? "s1" : "s0";
  }

  function renderGrid(people) {
    const grid = $("grid");
    grid.replaceChildren();
    const { step, tz } = state.plan;
    const [ws, we] = hourRange();
    const days = visibleDays();
    if (!days.length || we <= ws) {
      grid.textContent = "Adjust the plan: there are no hours to show.";
      return;
    }
    grid.style.gridTemplateColumns = `auto repeat(${days.length}, minmax(64px, 1fr))`;
    grid.append(el("div", "h"));
    for (const d of days) {
      const h = el("div", "h");
      const [, m, dd] = d.split("-").map(Number);
      h.innerHTML = `${DAY_NAMES[dayOfWeek(d)]}<b>${m}/${dd}</b>`;
      grid.append(h);
    }
    const now = Date.now();
    for (let m = ws; m < we; m += step) {
      const t = el("div", "t");
      if (m % 60 === 0 || step >= 60) {
        const h = Math.floor(m / 60) % 24, mm = m % 60;
        t.textContent = `${((h + 11) % 12) + 1}${mm ? ":" + String(mm).padStart(2, "0") : ""}${h < 12 ? "am" : "pm"}`;
      }
      grid.append(t);
      for (const d of days) {
        const a = zonedToUtc(d, m, tz), b = zonedToUtc(d, Math.min(m + step, we), tz);
        const r = evaluate(a, b, people);
        const c = el("div", `c ${shade(r.free.length, r.total)}${b <= now ? " past" : ""}`);
        c.dataset.a = a;
        c.dataset.b = b;
        c.addEventListener("mouseenter", (ev) => showTip(ev, a, b, r));
        c.addEventListener("mousemove", moveTip);
        c.addEventListener("mouseleave", hideTip);
        grid.append(c);
      }
    }
  }

  function renderBest(people) {
    const ol = $("best");
    ol.replaceChildren();
    if (!people.length) {
      const li = el("li", "empty");
      li.textContent = "The mentat needs data. Add people and begin the computation, or load demo data under Settings.";
      ol.append(li);
      return;
    }
    const list = bestTimes(people);
    if (!list.length) {
      const li = el("li", "empty");
      li.textContent = "Even a mentat finds no common hour. Widen the days or the hours.";
      ol.append(li);
      return;
    }
    const tz = state.plan.tz;
    for (const c of list) {
      const li = document.createElement("li");
      const when = el("div", "when");
      when.textContent = fmtRange(c.a, c.b, tz);
      const score = el("div", "score");
      score.textContent = c.free.length === c.total
        ? `All ${c.total} can gather`
        : `${c.free.length} of ${c.total} free · busy: ${c.busy.map((p) => p.label).join(", ")}`;
      if (c.unknown.length) score.textContent += ` · unknown: ${c.unknown.map((p) => p.label).join(", ")}`;
      const actions = el("div", "actions");
      const add = el("a", "btn");
      add.textContent = "Add to Google Calendar";
      add.href = gcalLink(c);
      add.target = "_blank";
      add.rel = "noopener";
      const msg = slotMessage(c);
      const phones = groupPhones();
      const txt = el("a", "btn primary");
      txt.textContent = phones.length ? `Text group (${phones.length})` : "Text";
      txt.title = phones.length ? "Open Messages with everyone's number and a draft" : "Open Messages with a draft (add mobile numbers to fill in recipients)";
      txt.href = smsHref(phones, msg);
      const cp = el("button", "btn ghost");
      cp.textContent = "Copy";
      cp.title = "Copy the message text";
      cp.addEventListener("click", () => copy(msg).then(() => { cp.textContent = "Copied"; }));
      actions.append(txt, add, cp);
      li.append(when, score, actions);
      li.addEventListener("mouseenter", () => highlight(c.a, c.b, true));
      li.addEventListener("mouseleave", () => highlight(c.a, c.b, false));
      ol.append(li);
    }
  }

  function highlight(a, b, on) {
    for (const c of $("grid").querySelectorAll(".c")) {
      if (Number(c.dataset.a) >= a && Number(c.dataset.b) <= b) c.classList.toggle("hl", on);
    }
  }

  function gcalLink(c) {
    const z = (t) => new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const guests = state.people.filter((p) => p.enabled && p.kind !== "me" && p.email).map((p) => p.email);
    const q = new URLSearchParams({
      action: "TEMPLATE", text: state.plan.title || DEFAULT_TITLE, dates: `${z(c.a)}/${z(c.b)}`,
      details: "Computed by Mentat", ctz: state.plan.tz,
    });
    if (guests.length) q.set("add", guests.join(","));
    return `https://calendar.google.com/calendar/render?${q}`;
  }

  function render() {
    renderPeople();
    renderManual();
    renderShareCal();
    const people = counted();
    renderGrid(people);
    renderBest(people);
  }

  /* ---------------- Tooltip, banner, misc UI ---------------- */

  function el(tag, cls) { const e = document.createElement(tag); if (cls) e.className = cls; return e; }
  function showTip(ev, a, b, r) {
    const tip = $("tooltip");
    tip.replaceChildren();
    const h = document.createElement("b");
    h.textContent = fmtRange(a, b, state.plan.tz);
    tip.append(h);
    const line = (label, list) => {
      if (!list.length) return;
      const d = document.createElement("div");
      d.textContent = `${label}: ${list.map((p) => p.label).join(", ")}`;
      tip.append(d);
    };
    if (!r.total && !r.unknown.length) tip.append("No availability loaded yet");
    line("Free", r.free);
    line("Busy", r.busy);
    line("Unknown", r.unknown);
    tip.hidden = false;
    moveTip(ev);
  }
  function moveTip(ev) {
    const tip = $("tooltip");
    const x = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
    tip.style.left = `${x}px`;
    tip.style.top = `${ev.clientY + 14}px`;
  }
  function hideTip() { $("tooltip").hidden = true; }

  function showBanner(text, kind) {
    const b = $("banner");
    b.textContent = text;
    b.className = `banner${kind === "error" ? " error" : ""}`;
    b.hidden = false;
  }
  function hideBanner() { $("banner").hidden = true; }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function isValidTz(tz) { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return !!tz; } catch (_) { return false; } }

  /* ---------------- Demo data ---------------- */

  function loadDemo() {
    const { start, end } = planWindow();
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const names = ["Jessica", "Thufir", "Gurney", "Stilgar"];
    state.people = state.people.filter((p) => p.kind !== "demo");
    for (const name of names) {
      const busy = [];
      for (let i = 0; i < state.plan.days; i++) {
        const d = addDays(state.plan.startDate, i);
        const n = 1 + Math.floor(rand() * 4);
        for (let k = 0; k < n; k++) {
          const m = 10 * 60 + Math.floor(rand() * 24) * 30;
          const len = (1 + Math.floor(rand() * 4)) * 30;
          busy.push([zonedToUtc(d, m, state.plan.tz), zonedToUtc(d, m + len, state.plan.tz)]);
        }
      }
      state.people.push({ id: `demo:${name}`, kind: "demo", label: name, phone: `+1555555010${names.indexOf(name) + 1}`, enabled: true, status: "ok", busy: mergeIntervals(busy), cover: [start, end] });
    }
    save();
    render();
    showBanner("Four demo attendees have answered the summons with invented calendars. Remove them from The Summoned anytime.");
  }

  /* ---------------- Wiring ---------------- */

  function initTimezones() {
    const sel = $("timezone");
    let zones = [];
    try { zones = Intl.supportedValuesOf("timeZone"); } catch (_) { /* old browser */ }
    for (const z of [browserTz, state.plan.tz]) if (!zones.includes(z)) zones.unshift(z);
    for (const z of zones) {
      const o = document.createElement("option");
      o.value = z;
      o.textContent = z.replace(/_/g, " ");
      sel.append(o);
    }
  }

  let refetchTimer = null;
  function onPlanChange() {
    const p = state.plan;
    p.title = $("title").value;
    p.startDate = $("start-date").value || p.startDate;
    p.days = clamp(Number($("num-days").value) || 1, 1, 90);
    p.workStart = $("work-start").value || "09:00";
    p.workEnd = $("work-end").value || "17:00";
    p.duration = Number($("duration").value);
    p.step = Number($("step").value);
    p.startMode = $("start-mode").value;
    const parsed = parseBlocks($("blocks").value);
    if (parsed.length) p.blocks = parsed;
    $("blocks").value = p.blocks.map(fmtMin).join(", ");
    renderBlocksUi();
    p.tz = $("timezone").value;
    save();
    render();
    // Calendars we query directly can be re-fetched for the new window.
    if (hasToken() && state.people.some((x) => x.kind === "me" || x.kind === "email")) {
      clearTimeout(refetchTimer);
      refetchTimer = setTimeout(refreshAvailability, 600);
    }
    if (myBusy && hasToken()) { clearTimeout(myBusyTimer); myBusyTimer = setTimeout(() => checkMyCalendar(true), 600); }
  }

  function handleHash() {
    const h = location.hash;
    if (h.startsWith("#p=")) {
      try {
        const x = b64d(h.slice(3));
        applyPlanPayload(x);
        save();
        showBanner(`${x.f ? x.f + " summons you" : "You have been summoned"} to share availability${x.t ? ` for “${x.t}”` : ""}. Enter your name below, tap the blocks you're free (checking your Google Calendar first is optional), and send back the link it gives you.`);
        setTimeout(() => $("respond-section").scrollIntoView({ behavior: "smooth" }), 100);
      } catch (_) { showBanner("That invite link is damaged.", "error"); }
    } else if (h.startsWith("#r=")) {
      addResponse(h);
    }
    if (h) history.replaceState(null, "", baseUrl());
  }

  /* ---------------- Self-update after a deploy (cache busting) ---------------- */

  const BUILD = document.querySelector('meta[name="mentat-version"]')?.content || "dev";
  const initialHash = location.hash; // so an invite/response link survives an update reload
  const loadedAt = Date.now();

  function renderBuild() {
    const el = $("build");
    if (BUILD === "dev") { el.textContent = "Build: local copy"; return; }
    const a = document.createElement("a");
    a.href = `https://github.com/aswartzell/mentat/commit/${encodeURIComponent(BUILD)}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = BUILD;
    el.append("Build ", a);
  }

  async function checkForUpdate() {
    if (BUILD === "dev") return; // local copy, not a deploy
    try {
      const res = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return;
      const { version } = await res.json();
      if (!version || version === BUILD) return;
      if (sessionStorage.getItem("mentat:updatedTo") === version) {
        // Already tried once and still got the old page: don't loop, just offer it,
        // without covering a message that's already showing (like invite instructions).
        if ($("banner").hidden) showBanner("A newer version of Mentat is out. Close and reopen this page to get it.");
        return;
      }
      sessionStorage.setItem("mentat:updatedTo", version);
      // A new query string sidesteps the cached page. Carry the original link along
      // if we're still starting up, so an invite opened on a stale page isn't lost.
      const hash = Date.now() - loadedAt < 15000 ? initialHash : "";
      location.replace(`${baseUrl()}?v=${encodeURIComponent(version)}${hash}`);
    } catch (_) { /* offline: try again next time */ }
  }

  function init() {
    if (location.search) history.replaceState(null, "", baseUrl() + location.hash);
    initTimezones();
    handleHash();
    renderPlanInputs();
    renderAuth();
    render();

    for (const id of ["title", "start-date", "num-days", "work-start", "work-end", "duration", "step", "timezone", "start-mode", "blocks"]) {
      $(id).addEventListener("change", onPlanChange);
    }
    $("title").addEventListener("input", () => { state.plan.title = $("title").value; save(); });
    for (const id of ["my-name", "my-email", "my-phone"]) $(id).addEventListener("input", saveMe);
    $("my-phone").addEventListener("change", () => { $("my-phone").value = normalizePhone($("my-phone").value); saveMe(); });
    $("phone-from-google").addEventListener("click", fillPhoneFromGoogle);
    for (const b of $("dow").querySelectorAll("button")) {
      b.addEventListener("click", () => {
        const d = Number(b.dataset.d);
        const set = new Set(state.plan.daysOfWeek);
        if (set.has(d)) { if (set.size > 1) set.delete(d); } else set.add(d);
        state.plan.daysOfWeek = [...set];
        renderDow();
        onPlanChange();
      });
    }
    $("text-invite").addEventListener("click", () => {
      const link = `${baseUrl()}#p=${b64e(planPayload())}`;
      const who = state.me.name ? `${state.me.name} summons you` : "You're summoned";
      location.href = smsHref([], `${who} to ${state.plan.title || DEFAULT_TITLE}! Tap to share when you're free (it only reads busy times from your Google Calendar): ${link}`);
    });

    $("signin-btn").addEventListener("click", () => refreshAvailability());
    $("signout-btn").addEventListener("click", signOut);
    $("refresh-btn").addEventListener("click", refreshAvailability);
    $("add-email-form").addEventListener("submit", (e) => {
      e.preventDefault();
      addEmail($("email-input").value);
      $("email-input").value = "";
    });
    $("add-link-form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (addResponse($("link-input").value.trim())) $("link-input").value = "";
    });
    $("copy-invite").addEventListener("click", async () => {
      const link = `${baseUrl()}#p=${b64e(planPayload())}`;
      await copy(link);
      showBanner(state.me.name
        ? "Invite link copied. Send this message cylinder to anyone whose calendar you can't see directly."
        : "Invite link copied. Tip: fill in “Your name” under Share my availability so invitees know who it's from.");
    });
    $("cal-check").addEventListener("click", checkMyCalendar);
    $("manual-btn").addEventListener("click", createManualLink);
    $("tell-organizer").addEventListener("click", tellOrganizer);
    for (const id of ["my-name", "my-email"]) $(id).addEventListener("input", renderShareCal);
    $("copy-share").addEventListener("click", () => copy($("share-link").value));
    $("save-client-id").addEventListener("click", () => {
      const v = $("client-id").value.trim();
      if (v) localStorage.setItem(CLIENT_ID_KEY, v); else localStorage.removeItem(CLIENT_ID_KEY);
      showBanner(v ? "Client ID saved in this browser." : "Using the deployed Client ID.");
    });
    $("load-demo").addEventListener("click", loadDemo);
    $("clear-all").addEventListener("click", () => {
      if (!confirm("Remove all people and reset the plan?")) return;
      localStorage.removeItem(STORE_KEY);
      state = { plan: defaultPlan(), people: [], me: {} };
      renderPlanInputs();
      render();
      hideBanner();
    });
    window.addEventListener("hashchange", () => { handleHash(); renderPlanInputs(); render(); });
    renderBuild();
    // Open the organizer's guide on a first visit, but not for friends arriving from an invite.
    const guide = $("guide");
    guide.open = !localStorage.getItem("mentat:guideSeen") && !state.plan.from;
    guide.addEventListener("toggle", () => { if (!guide.open) localStorage.setItem("mentat:guideSeen", "1"); });
    checkForUpdate();
    // Phones keep tabs alive for days: check again whenever the page comes back into view.
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkForUpdate(); });
  }

  /* ---------------- Mark my free blocks by hand ---------------- */

  /** The windows people tap: the plan's blocks, or hourly slots for "any time in a range". */
  function manualSlots() {
    const p = state.plan;
    if (p.startMode !== "any") return p.blocks.map((m) => [m, m + p.duration]);
    const out = [];
    for (let m = hhmmToMin(p.workStart); m + 60 <= hhmmToMin(p.workEnd); m += 60) out.push([m, m + 60]);
    return out;
  }
  const slotKey = (d, m) => `${d}|${m}`;

  function renderManual() {
    const box = $("manual-days");
    box.replaceChildren();
    const sel = new Set(state.manualFree || []);
    const tz = state.plan.tz, blocks = state.plan.startMode !== "any", now = Date.now();
    let clashes = 0;
    for (const d of visibleDays()) {
      const slots = manualSlots().filter(([a]) => zonedToUtc(d, a, tz) > now);
      if (!slots.length) continue;
      const row = el("div", "manual-day");
      const label = el("div", "manual-label");
      label.textContent = fmt(zonedToUtc(d, 720, tz), tz, { weekday: "long", month: "short", day: "numeric" });
      const chips = el("div", "chips");
      for (const [a, b] of slots) {
        const key = slotKey(d, a);
        const chip = el("button", "chip" + (sel.has(key) ? " on" : ""));
        chip.type = "button";
        chip.textContent = blocks ? `${fmtMin(a)}–${fmtMin(b)}` : fmtMin(a);
        if (clashesWithMyCalendar(zonedToUtc(d, a, tz), zonedToUtc(d, b, tz))) {
          chip.disabled = true;
          chip.classList.add("conflict");
          chip.title = "Clashes with your Google Calendar";
          chip.setAttribute("aria-label", `${chip.textContent}, clashes with your calendar`);
          clashes++;
          chips.append(chip);
          continue;
        }
        chip.setAttribute("aria-pressed", String(sel.has(key)));
        chip.addEventListener("click", () => {
          const set = new Set(state.manualFree || []);
          if (set.has(key)) set.delete(key); else set.add(key);
          state.manualFree = [...set];
          save();
          chip.classList.toggle("on", set.has(key));
          chip.setAttribute("aria-pressed", String(set.has(key)));
        });
        chips.append(chip);
      }
      row.append(label, chips);
      box.append(row);
    }
    if (!box.children.length) {
      const p = el("p", "hint");
      p.textContent = "No upcoming days in this plan.";
      box.append(p);
    }
    if (myBusy) {
      $("cal-check").textContent = "Re-check calendar";
      $("cal-status").textContent = clashes
        ? `${clashes} block${clashes === 1 ? "" : "s"} clash with your Google Calendar and ${clashes === 1 ? "is" : "are"} grayed out.`
        : "Checked: nothing in your Google Calendar clashes with these blocks.";
    }
  }

  /* Optional add-on: read your own free/busy to gray out clashing blocks. Kept in memory only. */
  let myBusy = null, myBusyTimer = null;
  function clashesWithMyCalendar(a, b) {
    if (!myBusy || a < myBusy.cover[0] || b > myBusy.cover[1]) return false;
    return myBusy.busy.some(([x, y]) => x < b && y > a);
  }
  async function checkMyCalendar(quiet) {
    const btn = $("cal-check");
    btn.disabled = true;
    if (!quiet) $("cal-status").textContent = "Checking your calendar…";
    try {
      await ensureToken();
      await profileReady; // sign-in fills in your name and email if blank
      const { start, end } = planWindow();
      const cals = await freeBusy(["primary"], start, end);
      const c = cals.primary;
      if (!c || (c.errors && c.errors.length)) throw new Error("Google didn't return your calendar's free/busy. Try again, or just tap your blocks.");
      myBusy = { cover: [start, end], busy: mergeIntervals(c.busy.map((x) => [Date.parse(x.start), Date.parse(x.end)])) };
      // Drop any picks that turn out to clash.
      const tz = state.plan.tz;
      state.manualFree = (state.manualFree || []).filter((k) => {
        const [d, m] = k.split("|");
        const slot = manualSlots().find(([a]) => a === Number(m));
        return !slot || !clashesWithMyCalendar(zonedToUtc(d, slot[0], tz), zonedToUtc(d, slot[1], tz));
      });
      save();
      renderManual();
    } catch (e) {
      if (!myBusy) $("cal-status").textContent = "Optional: grays out blocks that clash with your calendar.";
      if (!quiet && e.message !== "no-client-id" && e.message !== "gis-not-loaded") showBanner(e.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function createManualLink() {
    const name = $("my-name").value.trim();
    if (!name) { showBanner("Add your name so the organizer knows whose availability this is.", "error"); $("my-name").focus(); return; }
    const { start, end } = planWindow();
    const tz = state.plan.tz;
    const valid = new Map();
    for (const d of visibleDays()) for (const [a, b] of manualSlots()) valid.set(slotKey(d, a), [zonedToUtc(d, a, tz), zonedToUtc(d, b, tz)]);
    const free = mergeIntervals((state.manualFree || []).filter((k) => valid.has(k)).map((k) => valid.get(k))
      .map(([a, b]) => [Math.max(start, a), Math.min(end, b)]));
    if (!free.length) { showBanner("Tap at least one block when you're free.", "error"); return; }
    // Everything you didn't mark counts as busy.
    const busy = [];
    let cur = start;
    for (const [a, b] of free) { if (a > cur) busy.push([cur, a]); cur = Math.max(cur, b); }
    if (cur < end) busy.push([cur, end]);
    const n = (state.manualFree || []).filter((k) => valid.has(k)).length;
    await finishResponse(name, busy, start, end, { h: 1 }, `${n} free block${n === 1 ? "" : "s"} marked by hand`);
  }

  /* ---------------- Share my calendar instead ---------------- */

  function renderShareCal() {
    const ol = $("sharecal-steps");
    ol.replaceChildren();
    const who = state.plan.from || "the organizer";
    const step = (...parts) => { const li = document.createElement("li"); li.append(...parts); ol.append(li); };
    const link = el("a");
    link.href = "https://calendar.google.com/calendar/r/settings";
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Google Calendar settings";
    step("Open ", link, " on a computer. (On a phone, open it in your browser and switch to the desktop site: the Calendar app can't share.)");
    step("Under “Settings for my calendars”, pick your calendar, then “Share with specific people or groups” → “Add people and groups”.");
    const target = el("b");
    target.textContent = state.plan.fromEmail || `${who}'s Google email`;
    step("Add ", target, ", set the permission to “See only free/busy (hide details)”, and send.");
    step(`Fill in “Your Google email” above, then tap below so ${who} can add you.`);
    $("tell-organizer").textContent = state.plan.from ? `Text ${state.plan.from} my Google email` : "Text my Google email";
  }

  function tellOrganizer() {
    const email = $("my-email").value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      showBanner("Fill in “Your Google email” first: it's the address you shared your calendar from.", "error");
      $("my-email").focus();
      return;
    }
    const name = $("my-name").value.trim();
    const body = `I shared my calendar's free/busy with you for ${state.plan.title || DEFAULT_TITLE}. Add me in Mentat with: ${email}${name ? ` (${name})` : ""}`;
    location.href = smsHref(state.plan.fromPhone ? [state.plan.fromPhone] : [], body);
  }

  /* ---------------- Phones & texting ---------------- */

  function normalizePhone(v) {
    const t = String(v || "").trim().replace(/[^\d+]/g, "");
    return t.replace(/(?!^)\+/g, "").slice(0, 20);
  }
  function saveMe() {
    state.me = { name: $("my-name").value.trim(), email: $("my-email").value.trim(), phone: normalizePhone($("my-phone").value) };
    save();
  }
  function groupPhones() {
    return [...new Set(state.people.filter((p) => p.enabled !== false && p.kind !== "me" && p.phone).map((p) => p.phone))];
  }
  function slotMessage(c) {
    const range = fmtRange(c.a, c.b, state.plan.tz);
    const who = c.free.length === c.total ? "Everyone's calendar is clear." : `Free: ${c.free.map((p) => p.label).join(", ")}.`;
    return `The mentat has computed: ${state.plan.title || DEFAULT_TITLE}, ${range}. ${who} Who's in?`;
  }
  /** sms: link that opens Messages with recipients and a draft. Apple and Android differ. */
  function smsHref(numbers, body) {
    const apple = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
    const b = encodeURIComponent(body);
    if (!numbers.length) return `sms:${apple ? "&" : "?"}body=${b}`;
    if (apple) return numbers.length > 1 ? `sms://open?addresses=${numbers.join(",")}&body=${b}` : `sms:${numbers[0]}&body=${b}`;
    return `sms:${numbers.join(",")}?body=${b}`;
  }
  async function fetchGooglePhone() {
    const res = await fetch("https://people.googleapis.com/v1/people/me?personFields=phoneNumbers", {
      headers: { Authorization: `Bearer ${token.value}` },
    });
    if (!res.ok) {
      throw new Error(res.status === 403
        ? "Google wouldn't share a phone number (the People API may not be turned on for this app). Type your number in instead."
        : `Google returned ${res.status}. Type your number in instead.`);
    }
    const nums = (await res.json()).phoneNumbers || [];
    const best = nums.find((n) => n.metadata?.primary) || nums[0];
    return best ? normalizePhone(best.canonicalForm || best.value) : "";
  }

  /** After sign-in: fill blank name/email (and phone, if that's already allowed). Never overwrites. */
  let profileReady = Promise.resolve();
  async function fillFromGoogleProfile() {
    try {
      const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { Authorization: `Bearer ${token.value}` },
      });
      if (!res.ok) return;
      const u = await res.json();
      let changed = false;
      if (!$("my-name").value.trim() && (u.given_name || u.name)) { $("my-name").value = u.given_name || u.name; changed = true; }
      if (!$("my-email").value.trim() && u.email) { $("my-email").value = u.email; changed = true; }
      if (!$("my-phone").value.trim() && tokenHas([PHONE_SCOPE])) {
        try { const phone = await fetchGooglePhone(); if (phone) { $("my-phone").value = phone; changed = true; } } catch (_) { /* button still works */ }
      }
      if (!changed) return;
      saveMe();
      const me = state.people.find((p) => p.kind === "me");
      if (me && state.me.name) { me.label = `${state.me.name} (you)`; save(); }
      render();
    } catch (_) { /* profile is a convenience: ignore failures */ }
  }

  async function fillPhoneFromGoogle() {
    try {
      await ensureToken([PHONE_SCOPE]);
      const phone = await fetchGooglePhone();
      if (!phone) { showBanner("There's no phone number on your Google profile. Type it in instead.", "error"); return; }
      $("my-phone").value = phone;
      saveMe();
      showBanner("Filled in your number from your Google profile.");
    } catch (e) {
      if (e.message !== "no-client-id" && e.message !== "gis-not-loaded") showBanner(e.message, "error");
    }
  }
  /* ---------------- Start times: fixed blocks or any time in a range ---------------- */

  function fmtMin(m) {
    const h = Math.floor(m / 60) % 24, mm = m % 60;
    return `${((h + 11) % 12) + 1}${mm ? ":" + String(mm).padStart(2, "0") : ""}${h < 12 ? "am" : "pm"}`;
  }
  /** "8am, 10, 14:30, 2pm" -> sorted minutes after midnight. Bare 1-7 are read as pm. */
  function parseBlocks(text) {
    const out = new Set();
    for (const tok of String(text).toLowerCase().split(/[,;\s]+(?![ap]m)/)) {
      const m = tok.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?m?\.?$/);
      if (!m) continue;
      let h = Number(m[1]);
      const min = Number(m[2] || 0);
      if (m[3] === "p" && h < 12) h += 12;
      else if (m[3] === "a" && h === 12) h = 0;
      else if (!m[3] && h >= 1 && h <= 7) h += 12;
      if (h < 24 && min < 60) out.add(h * 60 + min);
    }
    return [...out].sort((a, b) => a - b);
  }
  function candidateStarts() {
    const { startMode, blocks, step, duration, workStart, workEnd } = state.plan;
    if (startMode !== "any") return blocks;
    const out = [];
    for (let m = hhmmToMin(workStart); m + duration <= hhmmToMin(workEnd); m += step) out.push(m);
    return out;
  }
  /** Rows the grid shows: the block span, or the chosen range. */
  function hourRange() {
    const p = state.plan;
    if (p.startMode !== "any" && p.blocks.length) {
      return [Math.min(...p.blocks), Math.max(...p.blocks) + p.duration];
    }
    return [hhmmToMin(p.workStart), hhmmToMin(p.workEnd)];
  }
  function renderBlocksUi() {
    const p = state.plan;
    const blocks = p.startMode !== "any";
    $("blocks-row").hidden = !blocks;
    $("hours-row").hidden = blocks;
    $("blocks-preview").textContent = p.blocks.map((m) => `${fmtMin(m)}–${fmtMin(m + p.duration)}`).join(" · ");
  }

  function renderDow() {
    for (const b of $("dow").querySelectorAll("button")) {
      const on = state.plan.daysOfWeek.includes(Number(b.dataset.d));
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }

  init();
})();
