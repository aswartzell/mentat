/* Mentat: coordinate schedules from Google Calendar free/busy and hand-marked blocks.
 * Everything runs in the browser. No build step, no backend.
 *
 * Two views:
 *  - Organizer: three tabs (The Gathering → The Summoned → Projections).
 *  - Attendee: opened from an invite link; one screen, pick blocks, "Send to <organizer>".
 * Answers travel back as reply links that the organizer taps in Messages.
 * Links are short (?s=<id>, see Short links; older ones #s=<id>) or, as a fallback, carry
 * everything (#p=… invites, #r=… replies). "/" in place of "=" also opens, as links sent for a
 * while used it. Mentat lives at mentat.lentil.red; the old GitHub Pages address forwards there
 * (see Moving house). */
(() => {
  "use strict";

  const SCOPE = "https://www.googleapis.com/auth/calendar.freebusy";
  const PHONE_SCOPE = "https://www.googleapis.com/auth/user.phonenumbers.read";
  // Opt-in Google Sheets copy: drive.file lets Mentat open only the files it creates, nothing else in Drive.
  const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
  // Basic "Sign in with Google" profile: name and email, non-sensitive. Used to fill in blank fields.
  const PROFILE_SCOPES = ["openid", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"];
  const DEFAULT_TITLE = "Dune game time";
  const STORE_KEY = "mentat:v1";
  const TOKEN_KEY = "mentat:token";
  const CLIENT_ID_KEY = "mentat:clientId";
  const MIN = 60000;
  const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const DAY_LONG = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
  const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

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
  function fmtMin(m) {
    const h = Math.floor(m / 60) % 24, mm = m % 60;
    return `${((h + 11) % 12) + 1}${mm ? ":" + String(mm).padStart(2, "0") : ""}${h < 12 ? "am" : "pm"}`;
  }
  function ago(t) {
    const m = Math.round((Date.now() - t) / MIN);
    if (m < 1) return "just now";
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} hr ago`;
    const d = Math.round(h / 24);
    return `${d} day${d === 1 ? "" : "s"} ago`;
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
  const newId = (prefix) => prefix + Math.random().toString(36).slice(2, 9);
  const normName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

  /* ---------------- State ---------------- */

  const defaultPlan = () => ({
    id: newId(""), title: "", startDate: todayIn(browserTz), days: 28, workStart: "12:00", workEnd: "23:00",
    duration: 240, step: 30, tz: browserTz, daysOfWeek: [6, 0],
    startMode: "blocks", blocks: [540, 600, 660, 720],
    key: "", registered: false, cancelledAt: 0, // the plan's secret for cancelling it (see planStatus)
    movie: null, // "movie" mode: { film, near, at, theaters: [{name, address, distance}], shows: [{date, time, theater, type}], sel: [theater indices] }
  });
  const freshState = () => ({
    view: "organize", plan: defaultPlan(), people: [], me: {}, myPicks: [],
    invite: null, answer: { name: "", email: "", picks: [], forRef: "", sentAt: 0 }, // the invite on screen
    invites: [], // every invite opened here: [{ invite, answer, seenAt }]; the one on screen is synced into it
    drive: { on: false, asked: false }, // the organizer's choice about Google Sheets; kept across plans
    sheet: null, // { id, url, planId, at }: this plan's spreadsheet
    quicks: [], // quick replies sent from here, newest first (see Quick reply)
    ours: [], // names on our side of earlier quick replies, so the next message is read right
  });

  /**
   * people[]: { id, name, phone, calEmail, enabled, invitedAt, demo,
   *   resp: { busy, cover, at, manual, sig } | null   (a reply link)
   *   cal:  { status, error, busy, cover, at }        (a calendar shared with the organizer) }
   */
  let state = load();
  function load() {
    let s = null;
    try { s = JSON.parse(localStorage.getItem(STORE_KEY)); } catch (_) { /* ignore */ }
    if (!s || !s.plan) return freshState();
    const out = { ...freshState(), ...s, plan: { ...defaultPlan(), ...s.plan } };
    out.answer = { ...freshState().answer, ...(s.answer || {}) };
    out.drive = { ...freshState().drive, ...(s.drive || {}) };
    if (!Array.isArray(out.invites)) out.invites = [];
    if (out.invite && !out.invites.some((e) => e.invite.id === out.invite.id)) out.invites.push({ invite: out.invite, answer: out.answer, seenAt: Date.now() });
    if (!Array.isArray(out.quicks)) out.quicks = [];
    out.quicks = out.quicks.filter((q) => q && q.id && inviteEnd(q) > Date.now() - 7 * 86400000);
    // Invites whose dates ended more than a week ago drop off.
    out.invites = out.invites.filter((e) => e && e.invite && inviteEnd(e.invite) > Date.now() - 7 * 86400000);
    if (out.invite && !out.invites.some((e) => e.invite.id === out.invite.id)) { out.invite = null; out.view = "organize"; }
    if (!s.plan.id) migrateOld(out, s);
    return out;
  }
  /** Saved data from before the organizer/attendee split. */
  function migrateOld(out, s) {
    out.plan.id = newId("");
    if (s.plan.from) { // they were answering someone else's invite
      out.invite = { ...out.plan, ref: "", fromEmail: s.plan.fromEmail || "", fromPhone: s.plan.fromPhone || "", w: "", wn: "" };
      out.plan = defaultPlan();
      out.answer = { name: s.me?.name || "", email: s.me?.email || "", picks: s.manualFree || [], forRef: "", sentAt: 0 };
      out.view = "attend";
    } else {
      out.myPicks = s.manualFree || [];
    }
    out.people = [];
    for (const p of s.people || []) {
      if (p.kind === "me") continue;
      const base = { id: newId("p"), name: p.label || p.email || "Someone", phone: p.phone || "", enabled: p.enabled !== false, invitedAt: 0, resp: null, cal: null };
      if (p.kind === "email") out.people.push({ ...base, calEmail: p.email || p.id, name: p.email || p.id });
      else if (p.busy && p.cover) out.people.push({ ...base, demo: p.kind === "demo", resp: { busy: p.busy, cover: p.cover, at: Date.now(), manual: !!p.manual, sig: "" } });
    }
    delete out.manualFree;
  }
  function store() { syncActiveInvite(); localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
  /** Copy the invite on screen (and the answer in progress) into the list of invites. */
  function syncActiveInvite() {
    if (!state.invite) return;
    const i = state.invites.findIndex((e) => e.invite.id === state.invite.id);
    const entry = { invite: state.invite, answer: state.answer, seenAt: i >= 0 ? state.invites[i].seenAt : Date.now() };
    if (i >= 0) state.invites[i] = entry; else state.invites.unshift(entry);
  }
  /** When an invite's dates end (from the plan's own fields, so it works before anything else loads). */
  function inviteEnd(inv) {
    if (inv.startMode === "movie" && inv.movie && inv.movie.shows && inv.movie.shows.length) {
      const last = inv.movie.shows.map((x) => x.date).sort().pop();
      return Date.parse(last) + 2 * 86400000;
    }
    return Date.parse(inv.startDate || "1970-01-01") + ((inv.days || 28) + 1) * 86400000;
  }
  /** Save locally and, if the organizer turned on Google Sheets, queue an update of their sheet. */
  function save() {
    store();
    if (state.drive.on && currentView() === "organize") scheduleSheetSync();
  }

  function planWindow(plan) {
    if (plan.startMode === "movie") {
      const dates = movieShows(plan, true).map((x) => x.date).sort();
      if (dates.length) return { start: zonedToUtc(dates[0], 0, plan.tz), end: zonedToUtc(addDays(dates[dates.length - 1], 1), 0, plan.tz) };
    }
    return {
      start: zonedToUtc(plan.startDate, 0, plan.tz),
      end: zonedToUtc(addDays(plan.startDate, plan.days), 0, plan.tz),
    };
  }
  /** Fingerprint of everything that decides which blocks exist; answers to an older plan are flagged. */
  function planSig(p) {
    const movie = p.startMode === "movie" ? movieShows(p, true).map((x) => `${x.date}.${x.time}.${p.movie.theaters[x.theater]?.name}`).join(",") : "";
    const s = [p.startDate, p.days, p.tz, [...p.daysOfWeek].sort().join(""), p.duration, p.startMode, p.blocks.join("."), p.workStart, p.workEnd, movie].join("|");
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function visibleDays(plan) {
    if (plan.startMode === "movie") return [...new Set(movieShows(plan).map((x) => x.date))].sort();
    const days = [];
    for (let i = 0; i < plan.days; i++) {
      const d = addDays(plan.startDate, i);
      if (plan.daysOfWeek.includes(dayOfWeek(d))) days.push(d);
    }
    return days;
  }
  /** The windows people tap: the plan's blocks, or hourly slots for "any time in a range". */
  function manualSlots(plan) {
    if (plan.startMode !== "any") return plan.blocks.map((m) => [m, m + plan.duration]);
    const out = [];
    for (let m = hhmmToMin(plan.workStart); m + 60 <= hhmmToMin(plan.workEnd); m += 60) out.push([m, m + 60]);
    return out;
  }
  const slotKey = (d, m) => `${d}|${m}`;
  /** Movie mode: the showings at the chosen theaters (on the chosen days of the week unless allDays). */
  function movieShows(plan, allDays) {
    const mv = plan.movie;
    if (!mv) return [];
    const sel = new Set(mv.sel || []);
    return (mv.shows || []).filter((x) => sel.has(x.theater) && (allDays || plan.daysOfWeek.includes(dayOfWeek(x.date))));
  }
  /** Every block people can tap, in order: { d, key, a, b } in minutes, plus theater and type for showings. */
  function planSlots(plan) {
    if (plan.startMode === "movie") {
      return movieShows(plan).map((x) => ({ d: x.date, key: `${x.date}|${x.time}|${x.theater}|${x.type}`, a: x.time, b: x.time + plan.duration, theater: x.theater, type: x.type }));
    }
    const out = [];
    for (const d of visibleDays(plan)) for (const [a, b] of manualSlots(plan)) out.push({ d, key: slotKey(d, a), a, b });
    if (!Array.isArray(plan.only)) return out;
    const only = new Set(plan.only); // an invite offers only the organizer's picks
    return out.filter((x) => only.has(x.key));
  }
  /** The organizer's own upcoming picks: what invites offer. Null when they haven't picked any (offer everything). */
  function offeredKeys() {
    const p = state.plan, now = Date.now();
    const valid = new Set(planSlots(p).filter((x) => zonedToUtc(x.d, x.a, p.tz) > now).map((x) => x.key));
    const keys = (state.myPicks || []).filter((k) => valid.has(k));
    return keys.length ? new Set(keys) : null;
  }
  const theaterName = (plan, i) => plan.movie?.theaters[i]?.name || "";
  /** "7pm" or "7pm IMAX": a showing's start and any special format. */
  const showLabel = (x) => `${fmtMin(x.a)}${x.type && x.type !== "Standard" ? " " + x.type : ""}`;
  /** Picks → busy intervals: everything not marked free counts as busy. */
  function picksToBusy(plan, picks) {
    const { start, end } = planWindow(plan);
    const valid = new Map();
    for (const x of planSlots(plan)) valid.set(x.key, [zonedToUtc(x.d, x.a, plan.tz), zonedToUtc(x.d, x.b, plan.tz)]);
    const keys = (picks || []).filter((k) => valid.has(k));
    const free = mergeIntervals(keys.map((k) => valid.get(k)).map(([a, b]) => [Math.max(start, a), Math.min(end, b)]));
    const busy = [];
    let cur = start;
    for (const [a, b] of free) { if (a > cur) busy.push([cur, a]); cur = Math.max(cur, b); }
    if (cur < end) busy.push([cur, end]);
    return { busy, cover: [start, end], n: keys.length };
  }

  /* ---------------- Google auth ---------------- */

  let token = null;
  try {
    const t = JSON.parse(sessionStorage.getItem(TOKEN_KEY));
    if (t && t.exp > Date.now() + 60000) token = t;
  } catch (_) { /* ignore */ }

  /** True when the deploy filled in config.js, so Settings isn't needed. */
  const deployedClientId = () => !((window.MENTAT_CONFIG || {}).googleClientId || "__").startsWith("__");
  function showSettings(force) {
    const s = $("settings");
    s.hidden = deployedClientId() && !force;
    if (force) { s.open = true; setTimeout(() => s.scrollIntoView({ behavior: "smooth", block: "center" }), 50); }
  }

  function clientId() {
    const local = localStorage.getItem(CLIENT_ID_KEY);
    if (local) return local;
    const cfg = (window.MENTAT_CONFIG || {}).googleClientId || "";
    return cfg.startsWith("__") ? "" : cfg;
  }
  const hasToken = () => !!token && token.exp > Date.now() + 30000;
  const tokenHas = (scopes) => hasToken() && scopes.every((s) => (token.scope || SCOPE).split(" ").includes(s));
  const quietErr = (e) => e.message === "no-client-id" || e.message === "gis-not-loaded";

  function ensureToken(extraScopes = []) {
    const needed = [SCOPE, ...extraScopes];
    if (tokenHas(needed)) return Promise.resolve(token.value);
    const id = clientId();
    if (!id) {
      showBanner("Google sign-in isn't configured yet. Add an OAuth Client ID in Settings (see the README), or just tap your blocks.", "error");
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
          afterSignIn(needed);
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
    orgPicker.forget();
    attPicker.forget();
    quickPicker.forget();
    $("drive-offer").hidden = true;
    renderAuth();
    renderAll();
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

  /* ---------------- Google Sheets (opt-in, organizer only) ----------------
   * The organizer can keep a copy of the plan in a spreadsheet in their own Drive.
   * Local storage stays the source of truth: each update rewrites Mentat's tabs from it.
   * Access tokens last about an hour and can't be renewed in the background, so the
   * sheet is updated only while the organizer has Mentat open and is signed in. */

  const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
  const TABS = ["Best times", "Responses", "Grid", "Plan"];
  let sheetTimer = null, sheetBusy = false, sheetAgain = false, sheetDirty = false, sheetErr = "";

  const canSync = () => state.drive.on && tokenHas([DRIVE_SCOPE]);
  const sheetName = () => `Mentat · ${planTitle(state.plan)}`;
  const quoteTab = (t) => `'${t.replace(/'/g, "''")}'`;

  /** Something changed: update the sheet shortly (changes come in bursts, e.g. typing a title). */
  function scheduleSheetSync(delay = 2500) {
    sheetDirty = true;
    renderSheet();
    if (!canSync()) return;
    clearTimeout(sheetTimer);
    sheetTimer = setTimeout(() => syncSheet(), delay);
  }

  /** After any organizer sign-in: update the sheet, or offer it once. */
  function afterSignIn(scopes) {
    if (currentView() !== "organize") return;
    if (state.drive.on) { if (!scopes.includes(DRIVE_SCOPE)) syncSheet(); return; }
    if (!state.drive.asked) $("drive-offer").hidden = false;
  }

  async function sheetsApi(path, method = "GET", body) {
    const res = await fetch(SHEETS_API + path, {
      method,
      headers: { Authorization: `Bearer ${token.value}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return res.json();
    let msg = `Google Sheets returned ${res.status}.`, reason = "";
    try { const e = (await res.json()).error; msg = e.message || msg; reason = JSON.stringify(e.details || "") + (e.status || ""); } catch (_) { /* ignore */ }
    if (res.status === 401) {
      token = null; sessionStorage.removeItem(TOKEN_KEY); renderAuth();
      msg = "Your Google session expired. Sign in again to update the sheet.";
    } else if (res.status === 403 && /SERVICE_DISABLED|has not been used|is disabled/i.test(msg + reason)) {
      msg = "Google Sheets isn't turned on for this copy of Mentat. Its Google Cloud project needs the Google Sheets API enabled (see the README).";
    }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }

  /** Make this plan's spreadsheet, with bold frozen headers and Free/Busy colors on the grid. */
  async function createSheet() {
    const r = await sheetsApi("", "POST", {
      properties: { title: sheetName() },
      sheets: TABS.map((title, i) => ({ properties: { sheetId: i + 1, title, gridProperties: { frozenRowCount: 1 } } })),
    });
    const s = { id: r.spreadsheetId, url: r.spreadsheetUrl, planId: state.plan.id, at: 0 };
    state.sheet = s;
    store(); // remember it at once, so a failure below can't lead to a second sheet
    const color = (rgb, text) => ({
      addConditionalFormatRule: {
        index: 0,
        rule: {
          ranges: [{ sheetId: 3, startRowIndex: 1, startColumnIndex: 6 }],
          booleanRule: { condition: { type: "TEXT_EQ", values: [{ userEnteredValue: text }] }, format: { backgroundColor: rgb } },
        },
      },
    });
    try {
      await sheetsApi(`/${encodeURIComponent(s.id)}:batchUpdate`, "POST", {
        requests: [
          ...TABS.map((_, i) => ({
            repeatCell: {
              range: { sheetId: i + 1, startRowIndex: 0, endRowIndex: 1 },
              cell: { userEnteredFormat: { textFormat: { bold: true } } },
              fields: "userEnteredFormat.textFormat.bold",
            },
          })),
          color({ red: 0.8, green: 0.88, blue: 0.98 }, "Free"),
          color({ red: 0.96, green: 0.91, blue: 0.84 }, "Busy"),
        ],
      });
    } catch (_) { /* formatting is a nicety */ }
    return s;
  }

  /** Bring the sheet up to date. interactive: from a tap, so it may ask Google for permission. */
  async function syncSheet(interactive) {
    if (sheetBusy) { sheetAgain = true; return; }
    if (!interactive && !canSync()) { renderSheet(); return; }
    clearTimeout(sheetTimer);
    sheetBusy = true;
    sheetErr = "";
    renderSheet();
    try {
      if (interactive) {
        await ensureToken([DRIVE_SCOPE]);
        $("drive-offer").hidden = true;
        state.drive = { on: true, asked: true };
        store();
      }
      let s = state.sheet && state.sheet.planId === state.plan.id ? state.sheet : null;
      let meta = null;
      if (s) {
        try {
          meta = await sheetsApi(`/${encodeURIComponent(s.id)}?fields=properties.title,sheets.properties.title`);
        } catch (e) {
          if (e.status !== 404) throw e;
          s = null; // deleted from Drive: start a new one
        }
      }
      const created = !s;
      if (!s) s = await createSheet();
      const id = encodeURIComponent(s.id);
      const reqs = [];
      if (meta) {
        if (meta.properties?.title !== sheetName()) reqs.push({ updateSpreadsheetProperties: { properties: { title: sheetName() }, fields: "title" } });
        const have = (meta.sheets || []).map((x) => x.properties.title);
        for (const title of TABS) if (!have.includes(title)) reqs.push({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } });
      }
      if (reqs.length) await sheetsApi(`/${id}:batchUpdate`, "POST", { requests: reqs });
      const data = sheetData();
      await sheetsApi(`/${id}/values:batchClear`, "POST", { ranges: TABS.map(quoteTab) });
      // RAW: names come from friends' reply links, so nothing is ever read as a formula.
      await sheetsApi(`/${id}/values:batchUpdate`, "POST", {
        valueInputOption: "RAW",
        data: TABS.map((t) => ({ range: `${quoteTab(t)}!A1`, values: data[t] })),
      });
      s.at = Date.now();
      state.sheet = s;
      sheetDirty = false;
      store();
      if (interactive || created) showBanner(created ? "Made a Google Sheet in your Drive. Mentat updates it whenever answers come in or the plan changes." : "The sheet is up to date.");
    } catch (e) {
      if (!quietErr(e)) {
        sheetErr = e.message;
        if (interactive) showBanner(e.message, "error");
      }
    } finally {
      sheetBusy = false;
      renderSheet();
      if (sheetAgain) { sheetAgain = false; scheduleSheetSync(300); }
    }
  }

  /** Every tab's rows, from what's in this browser. */
  function sheetData() {
    const plan = state.plan, tz = plan.tz;
    const people = counted();
    const names = (list) => list.map((p) => p.label).join(", ");
    const stamp = (t) => (t ? fmt(t, tz, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
    const movie = plan.startMode === "movie";
    const where = (c) => (movie ? [`${theaterName(plan, c.theater)}${c.type && c.type !== "Standard" ? ` (${c.type})` : ""}`] : []);
    const slots = candidates(plan).map((x) => ({ ...x, a: zonedToUtc(x.d, x.m, tz), b: zonedToUtc(x.d, x.m + plan.duration, tz) }));
    const freeCount = (a) => (a ? slots.filter((x) => freeIn(a, x.a, x.b) === true).length : "");

    const best = [["Rank", "When", ...(movie ? ["Where"] : []), "Free", "Of", "Who's free", "Busy", "Unknown"]];
    bestTimes(people).forEach((c, i) => best.push([i + 1, fmtRange(c.a, c.b, tz), ...where(c), c.free.length, c.total, names(c.free), names(c.busy), names(c.unknown)]));
    if (best.length === 1) best.push(["", people.length ? "No common hour yet" : "No answers yet"]);

    const responses = [["Name", "Status", "Answered", "Invited", "Mobile", "Calendar email", "Blocks free", "Counted"]];
    const mine = picksToBusy(plan, state.myPicks);
    responses.push([`${state.me.name || "You"} (you)`, mine.n ? "Marked" : "Not marked yet", "", "", state.me.phone || "", state.me.email || "", mine.n ? freeCount(mine) : "", mine.n ? "Yes" : "No"]);
    for (const p of state.people) {
      const a = availability(p);
      let status = p.invitedAt ? "Waiting" : "Not invited yet";
      if (p.resp) status = p.resp.sig && p.resp.sig !== planSig(plan) ? "Answered (earlier plan)" : "Answered";
      else if (p.calEmail) status = p.cal?.status === "ok" ? "Calendar shared" : p.cal?.status === "error" ? p.cal.error : "Calendar not read yet";
      responses.push([p.name, status, stamp(a?.at), stamp(p.invitedAt), p.phone || "", p.calEmail || "", freeCount(a), p.enabled !== false && a ? "Yes" : "No"]);
    }

    const grid = [["Day", "Date", "Start", "End", ...(movie ? ["Where"] : []), "Free", "Of", ...people.map((p) => p.label)]];
    for (const x of slots) {
      const r = evaluate(x.a, x.b, people);
      const marks = people.map((p) => { const f = freeIn(p, x.a, x.b); return f === null ? "?" : f ? "Free" : "Busy"; });
      grid.push([DAY_NAMES[dayOfWeek(x.d)], x.d, fmtMin(x.m), fmtMin(x.m + plan.duration), ...where(x), r.free.length, r.total, ...marks]);
    }

    const info = [
      ["Plan", planTitle(plan)],
      ["When", describePlan(plan)],
      ["Start times", movie ? `Showtimes for ${plan.movie?.film || "the film"} at ${(plan.movie?.sel || []).map((i) => theaterName(plan, i)).join(", ")}` : plan.startMode === "any" ? `Any time from ${fmtMin(hhmmToMin(plan.workStart))} to ${fmtMin(hhmmToMin(plan.workEnd))}` : plan.blocks.map(fmtMin).join(", ")],
      ["Time zone", tz.replace(/_/g, " ")],
      ["Organizer", state.me.name || ""],
      ["Answered", `${state.people.filter(answered).length} of ${state.people.length}`],
      ["Updated", fmt(Date.now(), tz, { dateStyle: "medium", timeStyle: "short" })],
      ["", ""],
      ["About", "Mentat rewrites these four tabs each time it updates. Add your own tabs for notes. In the grid, ? means outside the dates someone answered for."],
      ["Made with", baseUrl()],
    ];
    return { "Best times": best, Responses: responses, Grid: grid, Plan: info };
  }

  function renderSheet() {
    const on = state.drive.on, s = state.sheet && state.sheet.planId === state.plan.id ? state.sheet : null;
    $("sheet-connect").hidden = on;
    $("sheet-open").hidden = !on || !s;
    $("sheet-sync").hidden = !on;
    $("sheet-stop").hidden = !on;
    if (s) $("sheet-open").href = s.url;
    $("sheet-sync").disabled = sheetBusy;
    $("sheet-sync").textContent = sheetBusy ? "Updating…" : !hasToken() ? "Sign in to update" : "Update now";
    const st = $("sheet-status");
    st.classList.toggle("err", !!sheetErr && on);
    if (!on) {
      st.textContent = s
        ? "Off. Your sheet is still in your Google Drive; turn this back on to keep updating it."
        : "Optional. Keep the answers and projections in a Google Sheet in your own Drive, updated as answers arrive. Mentat can open only the sheets it makes, nothing else in your Drive. Everything works without it.";
    } else if (sheetBusy) st.textContent = s ? "Updating your sheet…" : "Making your sheet…";
    else if (sheetErr) st.textContent = sheetErr;
    else if (!canSync()) {
      st.textContent = hasToken()
        ? "Tap Update now to let Mentat reach your sheet again."
        : `Sign in to Google to update your sheet${sheetDirty ? " with the latest changes" : ""}. Until then, everything is still saved in this browser.`;
    }
    else if (!s) st.textContent = "Your sheet will be made in a moment.";
    else st.textContent = sheetDirty ? "Changes waiting to be saved to your sheet…" : `Your sheet is up to date (updated ${ago(s.at)}).`;
  }

  /* ---------------- Block picker (shared by organizer and attendee) ---------------- */

  /**
   * Tap-to-pick blocks, with an optional "Check my Google Calendar" that grays out clashes.
   * o: { box, btn, status, plan(), picks(), setPicks(arr), idle }
   */
  function makePicker(o) {
    let busy = null, timer = null, lastOpen = [];
    const clash = (a, b) => !!busy && a >= busy.cover[0] && b <= busy.cover[1] && busy.busy.some(([x, y]) => x < b && y > a);

    function render() {
      const plan = o.plan();
      const box = $(o.box);
      box.replaceChildren();
      if (!plan) return;
      const sel = new Set(o.picks());
      const tz = plan.tz, blocks = plan.startMode === "blocks", movie = plan.startMode === "movie", now = Date.now();
      let clashes = 0;
      const open = lastOpen = []; // every block that can be picked (upcoming, not clashing)
      const all = el("button", "btn mini select-all");
      all.type = "button";
      const syncAll = () => {
        const cur = new Set(o.picks());
        const every = open.length && open.every((k) => cur.has(k));
        all.textContent = every ? "Deselect all" : `Select all (${open.length})`;
        all.setAttribute("aria-label", every ? "Deselect all blocks" : `Select all ${open.length} blocks`);
      };
      all.addEventListener("click", () => {
        const cur = new Set(o.picks());
        const every = open.every((k) => cur.has(k));
        if (every) open.forEach((k) => cur.delete(k)); else open.forEach((k) => cur.add(k));
        o.setPicks([...cur]);
        render();
      });
      const byDay = new Map();
      for (const x of planSlots(plan)) {
        if (zonedToUtc(x.d, x.a, tz) <= now) continue;
        if (!byDay.has(x.d)) byDay.set(x.d, []);
        byDay.get(x.d).push(x);
      }
      for (const [d, daySlots] of byDay) {
        const row = el("div", "manual-day");
        const label = el("div", "manual-label");
        label.textContent = fmt(zonedToUtc(d, 720, tz), tz, { weekday: "long", month: "short", day: "numeric" });
        row.append(label);
        // Movie mode: one line of showings per theater; otherwise one line for the day.
        const groups = new Map();
        for (const x of daySlots) {
          const g = movie ? x.theater : 0;
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g).push(x);
        }
        for (const [g, slots] of [...groups].sort((p, q) => p[0] - q[0])) {
          if (movie) {
            const t = el("div", "theater-label");
            t.textContent = theaterName(plan, g);
            row.append(t);
          }
          const chips = el("div", "chips");
          for (const x of slots) {
            const { key, a, b } = x;
            const chip = el("button", "chip" + (sel.has(key) ? " on" : ""));
            chip.type = "button";
            chip.textContent = movie ? showLabel(x) : blocks && !plan.quick ? `${fmtMin(a)}–${fmtMin(b)}` : fmtMin(a);
            if (plan.quick && tz !== browserTz) chip.textContent += ` (${localStart(d, a, tz)} your time)`;
            if (movie) chip.title = `${theaterName(plan, g)}, ${fmtMin(a)}–${fmtMin(b)}`;
            if (clash(zonedToUtc(d, a, tz), zonedToUtc(d, b, tz))) {
              chip.disabled = true;
              chip.classList.add("conflict");
              chip.title = "Clashes with your Google Calendar";
              chip.setAttribute("aria-label", `${chip.textContent}, clashes with your calendar`);
              clashes++;
              chips.append(chip);
              continue;
            }
            open.push(key);
            chip.setAttribute("aria-pressed", String(sel.has(key)));
            chip.addEventListener("click", () => {
              const set = new Set(o.picks());
              if (set.has(key)) set.delete(key); else set.add(key);
              o.setPicks([...set]);
              chip.classList.toggle("on", set.has(key));
              chip.setAttribute("aria-pressed", String(set.has(key)));
              syncAll();
            });
            chips.append(chip);
          }
          row.append(chips);
        }
        box.append(row);
      }
      if (!box.children.length) {
        const p = el("p", "hint");
        p.textContent = movie ? (plan.movie ? "No upcoming showings at the chosen theaters on these days." : "Find showtimes above, then tap the showings you could make.") : "No upcoming days in this plan.";
        box.append(p);
      } else if (open.length && !o.noAll) {
        const bar = el("div", "pick-bar");
        bar.append(all);
        box.prepend(bar);
        syncAll();
      }
      $(o.btn).textContent = busy ? "Re-check calendar" : "Check my Google Calendar";
      $(o.status).textContent = !busy ? o.idle
        : clashes ? `${clashes} block${clashes === 1 ? "" : "s"} clash with your Google Calendar and ${clashes === 1 ? "is" : "are"} grayed out.`
          : "Checked: nothing in your Google Calendar clashes with these blocks.";
    }

    async function check(quiet) {
      const plan = o.plan();
      if (!plan) return;
      const btn = $(o.btn);
      btn.disabled = true;
      if (quiet !== true) $(o.status).textContent = "Checking your calendar…";
      try {
        await ensureToken();
        await profileReady; // sign-in fills in blank names and emails
        const { start, end } = planWindow(plan);
        const c = (await freeBusy(["primary"], start, end)).primary;
        if (!c || (c.errors && c.errors.length)) throw new Error("Google didn't return your calendar's free/busy. Try again, or just tap your blocks.");
        busy = { cover: [start, end], busy: mergeIntervals(c.busy.map((x) => [Date.parse(x.start), Date.parse(x.end)])) };
        // Drop any picks that turn out to clash.
        const slots = new Map(planSlots(plan).map((x) => [x.key, x]));
        o.setPicks(o.picks().filter((k) => {
          const x = slots.get(k);
          return !x || !clash(zonedToUtc(x.d, x.a, plan.tz), zonedToUtc(x.d, x.b, plan.tz));
        }));
      } catch (e) {
        if (quiet !== true && !quietErr(e)) showBanner(e.message, "error");
      } finally {
        btn.disabled = false;
        render();
      }
    }

    return {
      render, check,
      /** The plan changed: re-check quietly if we'd checked before. */
      replan() { if (busy && hasToken()) { clearTimeout(timer); timer = setTimeout(() => check(true), 600); } },
      forget() { busy = null; },
      /** The blocks last drawn that can be picked: upcoming and not clashing. */
      open: () => [...lastOpen],
    };
  }
  /** A start in this browser's time zone: "1pm", or "Thu 1am" when it lands on another day. */
  function localStart(d, m, tz) {
    const t = zonedToUtc(d, m, tz), here = partsIn(browserTz, t);
    const other = here.day !== Number(d.slice(8));
    return `${other ? fmt(t, browserTz, { weekday: "short" }) + " " : ""}${fmtMin((here.hour % 24) * 60 + here.minute)}`;
  }

  const orgPicker = makePicker({
    box: "org-days", btn: "org-cal-check", status: "org-cal-status",
    idle: "Optional: grays out blocks that clash with your calendar.",
    plan: () => state.plan,
    picks: () => state.myPicks || [],
    setPicks: (v) => { state.myPicks = v; save(); renderBadges(); renderOfferNote(); },
  });

  let preview = null; // { invite, answer } while the organizer previews the attendee view (never saved)
  const att = () => preview || { invite: state.invite, answer: state.answer };
  const attPicker = makePicker({
    box: "att-days", btn: "att-cal-check", status: "att-cal-status",
    idle: "Optional: grays out blocks that clash with your calendar. Mentat sees only when you're busy, never event details.",
    plan: () => att().invite,
    picks: () => att().answer.picks || [],
    setPicks: (v) => { att().answer.picks = v; if (!preview) save(); warmReplyLink(); },
  });

  /* ---------------- People ---------------- */

  /** What we know about someone's time: their reply wins over a shared calendar. */
  function availability(p) {
    if (p.resp) return p.resp;
    if (p.calEmail && p.cal?.status === "ok") return p.cal;
    return null;
  }
  const answered = (p) => !!availability(p);
  const waitingPeople = () => state.people.filter((p) => !answered(p));

  function addPerson(name, phone) {
    name = String(name || "").trim();
    if (!name) { showBanner("Give them a name.", "error"); return null; }
    if (state.people.some((p) => normName(p.name) === normName(name))) { showBanner(`${name} is already on the list.`, "error"); return null; }
    const p = { id: newId("p"), name: name.slice(0, 80), phone: normalizePhone(phone), calEmail: "", enabled: true, invitedAt: 0, resp: null, cal: null };
    state.people.push(p);
    save();
    return p;
  }

  function addCalendarEmail(raw) {
    const emails = raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    let added = 0;
    for (const email of emails) {
      if (!EMAIL_RE.test(email)) { showBanner(`“${email}” doesn't look like an email address.`, "error"); continue; }
      if (state.people.some((p) => (p.calEmail || "").toLowerCase() === email.toLowerCase())) continue;
      state.people.push({ id: newId("p"), name: email, phone: "", calEmail: email, enabled: true, invitedAt: 0, resp: null, cal: null });
      added++;
    }
    save();
    renderAll();
    if (added && hasToken()) refreshCalendars();
  }

  let calFetchedAt = 0;
  async function refreshCalendars(interactive) {
    const targets = state.people.filter((p) => p.calEmail);
    if (!targets.length) return;
    if (!hasToken() && !interactive) return;
    const btn = $("refresh-btn");
    btn.disabled = true;
    try {
      await ensureToken();
      const { start, end } = planWindow(state.plan);
      targets.forEach((p) => { p.cal = { ...(p.cal || {}), status: "loading" }; });
      renderSummoned();
      const cals = await freeBusy(targets.map((p) => p.calEmail), start, end);
      for (const p of targets) {
        const c = cals[p.calEmail];
        if (!c || (c.errors && c.errors.length)) {
          const reason = c?.errors?.[0]?.reason;
          p.cal = { status: "error", error: reason === "notFound" ? "Not shared with you yet" : (reason || "No data") };
        } else {
          p.cal = { status: "ok", busy: mergeIntervals(c.busy.map((b) => [Date.parse(b.start), Date.parse(b.end)])), cover: [start, end], at: Date.now() };
        }
      }
      calFetchedAt = Date.now();
    } catch (e) {
      targets.forEach((p) => { if (p.cal?.status === "loading") p.cal = null; });
      if (!quietErr(e)) showBanner(e.message, "error");
    } finally {
      btn.disabled = false;
      save();
      renderAll();
    }
  }

  /* ---------------- Links ---------------- */

  function baseUrl() { return location.origin + location.pathname; }

  function planPayload(person) {
    const p = state.plan;
    const x = {
      t: p.title, s: p.startDate, n: p.days, a: p.workStart, b: p.workEnd, d: p.duration, g: p.step, z: p.tz,
      k: p.daysOfWeek.reduce((m, d) => m | (1 << d), 0), m: p.startMode === "any" ? "a" : p.startMode === "movie" ? "v" : "b", x: p.blocks,
      i: `${p.id}.${planSig(p)}`, f: state.me.name || "",
    };
    const offered = offeredKeys();
    if (p.startMode === "movie" && p.movie) x.v = moviePayload(p.movie, offered);
    else if (offered) x.o = [...offered].map((k) => { const [d, m] = k.split("|"); return `${d.replace(/-/g, "")}.${Number(m).toString(36)}`; }).join(",");
    if (state.me.email) x.oe = state.me.email;
    if (state.me.phone) x.op = state.me.phone;
    if (person) { x.w = person.id; x.wn = person.name; }
    return x;
  }
  /** The chosen theaters and their showings, packed small: "yyyymmdd:time36.theater[.type],…;…".
   *  With `only` (the organizer's picks), just those showings and their theaters. */
  function moviePayload(mv, only) {
    const keyOf = (x) => `${x.date}|${x.time}|${x.theater}|${x.type}`;
    const shows = mv.shows.filter((x) => (mv.sel || []).includes(x.theater) && (!only || only.has(keyOf(x))));
    const sel = (mv.sel || []).filter((ti) => shows.some((x) => x.theater === ti));
    const idx = new Map(sel.map((ti, i) => [ti, i]));
    const types = ["Standard"], byDate = new Map();
    for (const x of shows) {
      let ty = types.indexOf(x.type);
      if (ty < 0) ty = types.push(x.type) - 1;
      const k = x.date.replace(/-/g, "");
      if (!byDate.has(k)) byDate.set(k, []);
      byDate.get(k).push(`${x.time.toString(36)}.${idx.get(x.theater)}${ty ? "." + ty : ""}`);
    }
    return {
      f: mv.film, y: types,
      t: sel.map((ti) => [mv.theaters[ti].name, mv.theaters[ti].address || ""]),
      s: [...byDate].map(([d, l]) => `${d}:${l.join(",")}`).join(";"),
    };
  }
  function movieFromPayload(v) {
    if (!v || typeof v !== "object") return null;
    const theaters = (Array.isArray(v.t) ? v.t : []).slice(0, 20).map((t) => ({ name: String((t && t[0]) || "Theater").slice(0, 100), address: String((t && t[1]) || "").slice(0, 200), distance: "" }));
    const types = (Array.isArray(v.y) ? v.y : []).slice(0, 20).map((t) => String(t).slice(0, 40));
    const shows = [];
    for (const part of String(v.s || "").split(";")) {
      const [ds, list] = part.split(":");
      if (!/^\d{8}$/.test(ds || "") || !list) continue;
      const date = `${ds.slice(0, 4)}-${ds.slice(4, 6)}-${ds.slice(6)}`;
      for (const item of list.split(",")) {
        const [m36, ti, ty] = item.split(".");
        const time = parseInt(m36, 36), t = Number(ti);
        if (!(time >= 0 && time < 1440) || !theaters[t] || shows.length >= 1000) continue;
        shows.push({ date, time, theater: t, type: types[Number(ty) || 0] || "Standard" });
      }
    }
    return { film: String(v.f || "").slice(0, 100), near: "", at: 0, theaters, shows, sel: theaters.map((_, i) => i) };
  }
  const inviteLink = (person) => `${baseUrl()}#p=${b64e(planPayload(person))}`;

  function planFromPayload(x) {
    return {
      ...defaultPlan(),
      title: String(x.t || ""), startDate: /^\d{4}-\d{2}-\d{2}$/.test(x.s) ? x.s : todayIn(browserTz),
      days: clamp(Number(x.n) || 28, 1, 90), workStart: x.a || "12:00", workEnd: x.b || "23:00",
      duration: Number(x.d) || 240, step: Number(x.g) || 30, tz: isValidTz(x.z) ? x.z : browserTz,
      daysOfWeek: Number.isInteger(x.k) && x.k > 0 ? [0, 1, 2, 3, 4, 5, 6].filter((d) => x.k & (1 << d))
        : x.w === true || x.w === false ? (x.w ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6]) : [6, 0],
      startMode: x.m === "a" ? "any" : x.m === "v" ? "movie" : "blocks",
      movie: x.m === "v" ? movieFromPayload(x.v) : null,
      only: typeof x.o === "string" && x.o ? x.o.split(",").slice(0, 500).map((t) => {
        const [d, m] = t.split(".");
        return /^\d{8}$/.test(d) ? slotKey(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`, parseInt(m, 36)) : "";
      }).filter(Boolean) : null,
      blocks: Array.isArray(x.x) && x.x.length ? x.x.map(Number).filter((n) => n >= 0 && n < 1440).slice(0, 24) : defaultPlan().blocks,
      id: String(x.i || "").split(".")[0], ref: String(x.i || "").slice(0, 40),
      from: String(x.f || "").slice(0, 80), fromEmail: String(x.oe || "").slice(0, 200), fromPhone: normalizePhone(x.op),
      quick: x.q === 1, // a quick reply: "which of these works?" rather than a summons
      w: typeof x.w === "string" ? x.w.slice(0, 20) : "", wn: String(x.wn || "").slice(0, 80),
    };
  }

  function responseLink(invite, answer) {
    const { busy, cover } = picksToBusy(invite, answer.picks);
    const s = Math.floor(cover[0] / MIN);
    const enc = busy.map(([a, b]) => `${(Math.floor(a / MIN) - s).toString(36)}.${(Math.ceil(b / MIN) - Math.floor(a / MIN)).toString(36)}`).join(",");
    const payload = { v: 1, n: answer.name, s, d: Math.floor(cover[1] / MIN), b: enc, h: 1 };
    if (invite.w) payload.w = invite.w;
    if (invite.quick) payload.q = 1;
    if (invite.ref) payload.i = invite.ref;
    return `${baseUrl()}#r=${b64e(payload)}`;
  }

  function parseResponse(text) {
    const m = String(text).match(/#r[=/]([A-Za-z0-9_-]+)/) || String(text).match(/^([A-Za-z0-9_-]{20,})$/);
    if (!m) throw new Error("That doesn't look like a Mentat reply link.");
    const x = b64d(m[1]);
    if (x.v !== 1 || !Number.isFinite(x.s) || !Number.isFinite(x.d) || x.d <= x.s) throw new Error("That reply link is damaged.");
    const busy = [];
    for (const pair of String(x.b || "").split(",").filter(Boolean).slice(0, 5000)) {
      const [o, l] = pair.split(".").map((v) => parseInt(v, 36));
      if (Number.isFinite(o) && Number.isFinite(l)) busy.push([(x.s + o) * MIN, (x.s + o + l) * MIN]);
    }
    const ref = String(x.i || "");
    return {
      name: String(x.n || "Someone").trim().slice(0, 80) || "Someone",
      email: String(x.e || "").slice(0, 200), phone: normalizePhone(x.p), // older links carried these
      w: typeof x.w === "string" ? x.w : "", planId: ref.split(".")[0], sig: ref.split(".")[1] || "",
      busy: mergeIntervals(busy), cover: [x.s * MIN, x.d * MIN], manual: x.h === 1, quick: x.q === 1,
    };
  }

  function addResponse(text) {
    try {
      const r = parseResponse(text);
      if (r.quick) {
        if (addQuickAnswer(r)) return { ok: true, quick: true, msg: "" };
        throw new Error(`${r.name} answered a quick reply that isn't on this device. Open the link on the phone or computer you sent it from.`);
      }
      let p = (r.w && state.people.find((q) => q.id === r.w))
        || state.people.find((q) => normName(q.name) === normName(r.name))
        || (r.email && state.people.find((q) => (q.calEmail || "").toLowerCase() === r.email.toLowerCase()));
      const isNew = !p, wasAnswered = !!p?.resp;
      if (!p) {
        p = { id: newId("p"), name: r.name, phone: r.phone, calEmail: "", enabled: true, invitedAt: 0, resp: null, cal: null };
        state.people.push(p);
      } else if (!p.phone && r.phone) p.phone = r.phone;
      p.resp = { busy: r.busy, cover: r.cover, at: Date.now(), manual: r.manual, sig: r.planId === state.plan.id ? r.sig : "other" };
      p.enabled = true;
      save();
      let msg = `${isNew ? "Added" : wasAnswered ? "Updated" : "Got"} ${p.name}'s answer ✓`;
      if (r.planId && r.planId !== state.plan.id) msg += " It was for a different plan, so only days that overlap with this one count.";
      else if (p.resp.sig && p.resp.sig !== planSig(state.plan)) msg += " They answered before you changed the plan, so some blocks may be missing.";
      if (isNew && state.people.length > 1) msg += " (New name on the list? If it's someone already there, remove the duplicate.)";
      return { ok: true, msg };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  }

  /* ---------------- Scoring ---------------- */

  /** Everyone whose time we know, shaped for scoring. Includes you, from your own picks. */
  function counted() {
    const out = [];
    const mine = picksToBusy(state.plan, state.myPicks);
    if (mine.n) out.push({ label: `${state.me.name || "You"} (you)`, busy: mine.busy, cover: mine.cover, me: true });
    for (const p of state.people) {
      const a = p.enabled !== false && availability(p);
      if (a) out.push({ label: p.name, busy: a.busy, cover: a.cover, ref: p });
    }
    return out;
  }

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

  function candidateStarts() {
    const { startMode, blocks, step, duration, workStart, workEnd } = state.plan;
    if (startMode !== "any") return blocks;
    const out = [];
    for (let m = hhmmToMin(workStart); m + duration <= hhmmToMin(workEnd); m += step) out.push(m);
    return out;
  }
  /** Every start the mentat weighs: { d, m } plus theater and type for showings. */
  function candidates(plan) {
    if (plan.startMode === "movie") return planSlots(plan).map((x) => ({ d: x.d, m: x.a, theater: x.theater, type: x.type }));
    const out = [];
    for (const d of visibleDays(plan)) for (const m of candidateStarts()) out.push({ d, m });
    return out;
  }
  /** Rows the grid shows: the block span, the showings' span, or the chosen range. */
  function hourRange() {
    const p = state.plan;
    if (p.startMode === "movie") {
      const slots = planSlots(p);
      if (!slots.length) return [hhmmToMin(p.workStart), hhmmToMin(p.workEnd)];
      const lo = Math.min(...slots.map((x) => x.a)), hi = Math.max(...slots.map((x) => x.b));
      return [Math.floor(lo / 60) * 60, Math.ceil(hi / p.step) * p.step];
    }
    if (p.startMode !== "any" && p.blocks.length) return [Math.min(...p.blocks), Math.max(...p.blocks) + p.duration];
    return [hhmmToMin(p.workStart), hhmmToMin(p.workEnd)];
  }

  function bestTimes(people) {
    const { duration, tz } = state.plan;
    const now = Date.now();
    const cands = [];
    for (const { d, m, theater, type } of candidates(state.plan)) {
      const a = zonedToUtc(d, m, tz), b = zonedToUtc(d, m + duration, tz);
      if (a < now) continue;
      const r = evaluate(a, b, people);
      if (r.total === 0 || r.free.length === 0) continue;
      cands.push({ a, b, theater, type, ...r });
    }
    cands.sort((x, y) => (y.free.length / y.total) - (x.free.length / x.total) || y.free.length - x.free.length || x.a - y.a || (x.theater || 0) - (y.theater || 0));
    const picked = [];
    for (const c of cands) {
      if (picked.length >= 12) break;
      // Overlapping times are alternatives, so list one; showings at different theaters are kept apart.
      if (picked.some((p) => c.a < p.b && c.b > p.a && p.theater === c.theater)) continue;
      picked.push(c);
    }
    return picked;
  }

  /* ---------------- Views & tabs ---------------- */

  let tab = "gathering";
  function stageTab() {
    if (!state.people.length) return "gathering";
    return waitingPeople().length ? "summoned" : "projections";
  }
  function setTab(t) {
    tab = t;
    for (const b of $("tabs").querySelectorAll("button")) {
      const on = b.dataset.tab === t;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", String(on));
    }
    for (const name of ["gathering", "summoned", "projections"]) $(`tab-${name}`).hidden = name !== t;
    if (t === "summoned") warmInviteLinks();
    if (t === "projections") renderProjections();
    if (t === "summoned") renderSummoned();
    if ((t === "summoned" || t === "projections") && hasToken() && Date.now() - calFetchedAt > 120000) refreshCalendars();
    window.scrollTo({ top: 0 });
  }

  function showView(v) {
    const attend = v === "attend", isQuick = v === "quick";
    if (!isQuick) quick = null;
    $("quick").hidden = !isQuick;
    $("organize").hidden = attend || isQuick;
    $("tabs").hidden = attend || isQuick;
    $("attend").hidden = !attend;
    if (attend || isQuick) $("drive-offer").hidden = true;
    $("auth").hidden = attend || isQuick; // attendees get their own "Check my Google Calendar" button
    document.body.classList.toggle("attending", attend || isQuick);
    $("preview-bar").hidden = !preview;
    if (isQuick) { renderQuick(); return; }
    renderSwitchBars(v);
    if (attend) renderAttend();
    else { renderPlanInputs(); renderAll(); setTab(tab); }
  }
  /** True when this browser is organizing a plan of its own (not just answering someone's invite). */
  const hasOwnPlan = () => state.people.length > 0 || (state.myPicks || []).length > 0 || !!state.plan.movie;
  /** "Your invites": every summons opened here, on the plan screen and (the others) on an invite. */
  function renderSwitchBars(v) {
    const own = hasOwnPlan(), active = v === "attend" && !preview && state.invite ? state.invite.id : null;
    $("own-plan-bar").hidden = !(v === "attend" && !preview && own);
    if (v === "attend" && own) $("own-plan-text").textContent = `Your own plan, ${planTitle(state.plan)}, is saved.`;
    syncActiveInvite();
    const list = preview ? [] : state.invites.filter((e) => e.invite.id !== active && e.invite.id !== state.plan.id);
    const box = $(v === "attend" ? "att-invites" : "org-invites");
    $(v === "attend" ? "org-invites" : "att-invites").hidden = true;
    box.hidden = !list.length;
    if (!list.length) return;
    const head = el("div", "invites-head");
    head.textContent = v === "attend" ? "Your other invites" : "Your invites";
    const ul = el("ul", "invite-list");
    for (const e of list.sort((a, b) => (b.seenAt || 0) - (a.seenAt || 0))) {
      checkPlanStatus(e.invite);
      const st = planStatus.get(e.invite.id);
      const off = st && st !== "loading" && st.status === "cancelled";
      const li = el("li", "invite-row" + (off ? " off" : ""));
      const text = el("div", "invite-text");
      const t = el("strong");
      t.textContent = planTitle(e.invite);
      const sub = el("small");
      sub.textContent = [e.invite.from ? `from ${e.invite.from}` : "", off ? "Cancelled" : e.answer.sentAt ? `Answered ${ago(e.answer.sentAt)}` : "Not answered yet"].filter(Boolean).join(" · ");
      text.append(t, sub);
      const open = el("button", "btn" + (!off && !e.answer.sentAt ? " primary" : ""));
      open.type = "button";
      open.textContent = off ? "View" : e.answer.sentAt ? "Change" : "Answer";
      open.addEventListener("click", () => showInvite(e.invite.id));
      const x = el("button", "x");
      x.type = "button";
      x.textContent = "×";
      x.title = "Remove from this list (opening its link again brings it back)";
      x.setAttribute("aria-label", `Remove ${planTitle(e.invite)} from your invites`);
      x.addEventListener("click", () => dismissInvite(e.invite.id));
      li.append(text, open, x);
      ul.append(li);
    }
    box.replaceChildren(head, ul);
  }
  const currentView = () => (quick ? "quick" : preview || (state.view === "attend" && state.invite) ? "attend" : "organize");

  /* ---------------- Rendering: organizer ---------------- */

  function renderAuth() {
    const signedIn = hasToken();
    $("signin-btn").hidden = signedIn;
    $("signout-btn").hidden = !signedIn;
    $("auth-status").textContent = signedIn ? "Signed in to Google" : "Not signed in";
    renderSheet();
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
    $("title").placeholder = p.startMode === "movie" && p.movie?.film ? p.movie.film : DEFAULT_TITLE;
    $("movie-film").value = p.movie?.film || $("movie-film").value;
    $("movie-near").value = p.movie?.near || $("movie-near").value;
    renderDow();
    $("org-name").value = state.me.name || "";
    $("org-phone").value = state.me.phone || "";
    $("org-email").value = state.me.email || "";
    $("client-id").value = localStorage.getItem(CLIENT_ID_KEY) || "";
  }

  function renderAll() {
    if (currentView() === "attend") { renderAttend(); return; }
    if (currentView() === "quick") { quickPicker.render(); return; }
    orgPicker.render();
    renderOfferNote();
    warmInviteLinks();
    renderCancelled();
    renderPlanWarning();
    renderSummoned();
    renderProjections();
    renderBadges();
    renderSheet();
  }

  function renderBadges() {
    const total = state.people.length, done = state.people.filter(answered).length;
    const bs = $("badge-summoned");
    bs.textContent = total ? `${done}/${total}` : "";
    bs.className = "badge" + (total && done === total ? " done" : "");
    const bp = $("badge-projections");
    bp.textContent = total && done === total ? "✓" : "";
    bp.className = "badge" + (total && done === total ? " done" : "");
  }

  function renderPlanWarning() {
    const sig = planSig(state.plan);
    const stale = state.people.filter((p) => p.resp && p.resp.sig && p.resp.sig !== sig);
    const w = $("plan-warning");
    w.hidden = !stale.length;
    if (stale.length) {
      w.textContent = `${stale.map((p) => p.name).join(", ")} answered an earlier version of this plan. Their answers still count where the blocks match; nudge them from The Summoned if you changed the days or blocks.`;
    }
  }

  function statusOf(p) {
    if (p.resp) {
      const stale = p.resp.sig && p.resp.sig !== planSig(state.plan);
      return { cls: stale ? "warn" : "ok", text: stale ? "Answered · earlier plan" : "Answered" };
    }
    if (p.calEmail) {
      const c = p.cal || {};
      if (c.status === "ok") return { cls: "ok", text: "Calendar ✓" };
      if (c.status === "error") return { cls: "err", text: c.error };
      if (c.status === "loading") return { cls: "", text: "Reading calendar…" };
      return { cls: "wait", text: hasToken() ? "Calendar · not read yet" : "Calendar · sign in to read" };
    }
    if (p.invitedAt) return { cls: "wait", text: `Waiting · invited ${ago(p.invitedAt)}` };
    return { cls: "none", text: "Not invited yet" };
  }

  let editing = null;
  function renderSummoned() {
    const total = state.people.length, done = state.people.filter(answered).length;
    $("answered-count").textContent = total ? `${done} of ${total} answered` : "Add everyone you're expecting";
    $("progress-bar").style.width = total ? `${(done / total) * 100}%` : "0";
    const waiting = waitingPeople();
    const withPhone = waiting.filter((p) => p.phone);
    $("text-waiting").textContent = !total ? "Text the summons"
      : waiting.length ? `Summon ${waiting.length} waiting`
        : "Everyone has answered ✓";
    $("text-waiting").title = withPhone.length < waiting.length
      ? `${waiting.length - withPhone.length} of them have no mobile number yet, so add them in Messages`
      : "";
    $("refresh-btn").hidden = !state.people.some((p) => p.calEmail);
    $("refresh-btn").textContent = hasToken() ? "Refresh shared calendars" : "Sign in to read shared calendars";

    const ul = $("people");
    ul.replaceChildren();
    if (!total) {
      const li = el("li", "empty");
      li.textContent = "No one yet. Add the people you're expecting below, or just text the summons and answers will add themselves.";
      ul.append(li);
      return;
    }
    for (const p of state.people) ul.append(p.id === editing ? editRow(p) : personRow(p));
  }

  function personRow(p) {
    const li = el("li");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = p.enabled !== false;
    cb.title = "Include in the projections";
    cb.setAttribute("aria-label", `Include ${p.name} in the projections`);
    cb.addEventListener("change", () => { p.enabled = cb.checked; save(); renderProjections(); });
    const who = el("span", "who");
    who.textContent = p.name;
    const st = statusOf(p);
    const meta = el("span", "meta");
    const pill = el("span", `pill ${st.cls}`);
    pill.textContent = st.text;
    const sub = el("small");
    sub.textContent = [p.phone || "no mobile", p.calEmail && p.calEmail !== p.name ? p.calEmail : ""].filter(Boolean).join(" · ");
    meta.append(pill, sub);
    who.append(meta);
    const acts = el("span", "row-actions");
    const inv = el("button", "btn mini");
    inv.type = "button";
    inv.textContent = answered(p) ? "Text" : p.invitedAt ? "Nudge" : "Invite";
    inv.title = answered(p) ? `Text ${p.name} their invite again (to change their answer)` : `Text ${p.name} a personal invite`;
    inv.addEventListener("click", () => sendPersonalInvite(p));
    const ed = el("button", "icon");
    ed.type = "button";
    ed.textContent = "✎";
    ed.title = `Edit ${p.name}`;
    ed.addEventListener("click", () => { editing = p.id; renderSummoned(); });
    const x = el("button", "icon");
    x.type = "button";
    x.textContent = "×";
    x.title = `Remove ${p.name}`;
    x.addEventListener("click", () => {
      if (p.resp && !confirm(`Remove ${p.name} and their answer?`)) return;
      state.people = state.people.filter((q) => q !== p);
      save();
      renderAll();
    });
    acts.append(inv, ed, x);
    li.append(cb, who, acts);
    return li;
  }

  function editRow(p) {
    const li = el("li", "editing");
    const form = el("form", "edit-form");
    const field = (label, type, value, ph) => {
      const l = el("label");
      l.textContent = label;
      const i = document.createElement("input");
      i.type = type;
      i.value = value || "";
      i.placeholder = ph;
      l.append(i);
      form.append(l);
      return i;
    };
    const n = field("Name", "text", p.name, "Name");
    const ph = field("Mobile", "tel", p.phone, "+1 555 555 0100");
    const em = field("Calendar email (if they shared their calendar with you)", "email", p.calEmail, "optional");
    const row = el("div", "btn-row");
    const ok = el("button", "btn primary");
    ok.type = "submit";
    ok.textContent = "Save";
    const cancel = el("button", "btn");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => { editing = null; renderSummoned(); });
    row.append(ok, cancel);
    form.append(row);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = n.value.trim();
      if (!name) { n.focus(); return; }
      const email = em.value.trim();
      if (email && !EMAIL_RE.test(email)) { showBanner(`“${email}” doesn't look like an email address.`, "error"); em.focus(); return; }
      const emailChanged = (p.calEmail || "") !== email;
      p.name = name.slice(0, 80);
      p.phone = normalizePhone(ph.value);
      p.calEmail = email;
      if (emailChanged) p.cal = null;
      editing = null;
      save();
      renderAll();
      if (emailChanged && email && hasToken()) refreshCalendars();
    });
    li.append(form);
    setTimeout(() => n.focus(), 0);
    return li;
  }

  /** Make sure friends' answers can come straight back by text. */
  function orgPhoneOk() {
    if (state.me.phone) return true;
    if (confirm("Your mobile number isn't filled in (The Gathering → You), so friends will have to pick you as the recipient when they send their answer.\n\nSend anyway?")) return true;
    setTab("gathering");
    $("org-phone").focus();
    return false;
  }
  const summonsFrom = () => state.me.name ? `${state.me.name} summons you` : "You're summoned";
  const tapWhat = (p) => (p.startMode === "movie" ? "Tap the showings you could make" : "Tap the blocks you could play");
  const planTitle = (p) => p.title || (p.startMode === "movie" && p.movie?.film) || DEFAULT_TITLE;

  function sendPersonalInvite(p) {
    if (!orgPhoneOk()) return;
    registerPlan();
    const nudge = p.invitedAt && !answered(p);
    const text = nudge
      ? `${p.name}, still need your times for ${planTitle(state.plan)}. ${tapWhat(state.plan)} and hit Send:`
      : `${p.name}, ${summonsFrom().replace(/^You're/, "you're")} to ${planTitle(state.plan)}! ${tapWhat(state.plan)} and hit Send:`;
    const long = inviteLink(p);
    p.invitedAt = Date.now();
    save();
    renderAll();
    withShort(long, (link) => openSms(smsHref(p.phone ? [p.phone] : [], `${text}\n\n${link}`)));
  }

  function textWaiting() {
    if (!orgPhoneOk()) return;
    registerPlan();
    const waiting = waitingPeople();
    const phones = [...new Set(waiting.map((p) => p.phone).filter(Boolean))];
    const text = `${summonsFrom()} to ${planTitle(state.plan)}! ${tapWhat(state.plan)} and hit Send:`;
    const long = inviteLink();
    const now = Date.now();
    waiting.forEach((p) => { if (p.phone || !phones.length) p.invitedAt = now; });
    save();
    renderAll();
    withShort(long, (link) => openSms(smsHref(phones, `${text}\n\n${link}`)));
  }

  function shade(free, total) {
    if (!total) return "s0";
    if (free === total) return "s4";
    const f = free / total;
    return f >= 0.75 ? "s3" : f >= 0.5 ? "s2" : f > 0 ? "s1" : "s0";
  }

  function renderProjections() {
    const people = counted();
    const waiting = waitingPeople().filter((p) => p.enabled !== false);
    const notes = [];
    if (waiting.length) notes.push(`Waiting on ${waiting.map((p) => p.name).join(", ")}, so these may change.`);
    if (!picksToBusy(state.plan, state.myPicks).n) notes.push("You haven't marked your own blocks yet (The Gathering).");
    $("waiting-note").hidden = !notes.length;
    $("waiting-note").textContent = notes.join(" ");
    renderGrid(people);
    renderBest(people);
  }

  function renderGrid(people) {
    const grid = $("grid");
    grid.replaceChildren();
    const { step, tz } = state.plan;
    const [ws, we] = hourRange();
    const days = visibleDays(state.plan);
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
      if (m % 60 === 0 || step >= 60) t.textContent = fmtMin(m);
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
    const empty = (text) => { const li = el("li", "empty"); li.textContent = text; ol.append(li); };
    if (!people.length) {
      empty("The mentat needs data. Mark your own blocks in The Gathering and send the summons; answers appear here as they arrive. (Or load demo data under Settings.)");
      return;
    }
    const list = bestTimes(people);
    if (!list.length) { empty("Even a mentat finds no common hour. Widen the days or the blocks."); return; }
    const tz = state.plan.tz;
    for (const c of list) {
      const li = el("li");
      const when = el("div", "when");
      when.textContent = fmtRange(c.a, c.b, tz);
      if (c.theater !== undefined) {
        const w = el("div", "where");
        w.textContent = `${theaterName(state.plan, c.theater)}${c.type && c.type !== "Standard" ? ` · ${c.type}` : ""}`;
        when.append(w);
      }
      const score = el("div", "score");
      score.textContent = c.free.length === c.total
        ? `All ${c.total} can gather`
        : `${c.free.length} of ${c.total} free · busy: ${c.busy.map((p) => p.label).join(", ")}`;
      if (c.unknown.length) score.textContent += ` · unknown: ${c.unknown.map((p) => p.label).join(", ")}`;
      const actions = el("div", "actions");
      const msg = slotMessage(c);
      const phones = groupPhones();
      const txt = el("a", "btn primary");
      txt.textContent = phones.length ? `Text group (${phones.length})` : "Text";
      txt.title = phones.length ? "Open Messages with everyone's number and a draft" : "Open Messages with a draft (add mobile numbers in The Summoned to fill in recipients)";
      txt.href = smsHref(phones, msg);
      const add = el("a", "btn");
      add.textContent = "Add to Google Calendar";
      add.href = gcalLink(c);
      add.target = "_blank";
      add.rel = "noopener";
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
    const guests = state.people.filter((p) => p.enabled !== false && p.calEmail).map((p) => p.calEmail);
    const q = new URLSearchParams({
      action: "TEMPLATE", text: planTitle(state.plan), dates: `${z(c.a)}/${z(c.b)}`,
      details: "Computed by Mentat", ctz: state.plan.tz,
    });
    if (c.theater !== undefined) {
      const t = state.plan.movie?.theaters[c.theater];
      if (t) q.set("location", t.address ? `${t.name}, ${t.address}` : t.name);
      q.set("details", `${state.plan.movie.film}${c.type && c.type !== "Standard" ? ` (${c.type})` : ""} at ${t?.name || "the theater"}. Computed by Mentat`);
    }
    if (guests.length) q.set("add", guests.join(","));
    return `https://calendar.google.com/calendar/render?${q}`;
  }

  /* ---------------- Rendering: attendee ---------------- */

  function describePlan(p) {
    const dows = [...p.daysOfWeek].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    const days = dows.length === 7 ? "Any day"
      : dows.length === 2 && dows.includes(0) && dows.includes(6) ? "Weekends"
        : dows.length === 5 && !dows.includes(0) && !dows.includes(6) ? "Weekdays"
          : dows.map((d) => DAY_LONG[d]).join(", ");
    const vis = visibleDays(p);
    const range = vis.length
      ? `${fmt(zonedToUtc(vis[0], 720, p.tz), p.tz, { month: "short", day: "numeric" })} – ${fmt(zonedToUtc(vis[vis.length - 1], 720, p.tz), p.tz, { month: "short", day: "numeric" })}`
      : "";
    const hrs = p.duration % 60 ? `${p.duration} min` : `${p.duration / 60}-hour`;
    if (p.startMode === "movie") {
      const where = (p.movie?.sel || []).map((i) => theaterName(p, i)).filter(Boolean);
      const at = where.length > 2 ? `${where.length} theaters` : where.join(" or ");
      return `${dows.length === 7 ? "Showtimes" : days}${range ? `, ${range}` : ""}${at ? ` at ${at}` : ""}${p.tz !== browserTz ? ` · times in ${p.tz.replace(/_/g, " ")}` : ""}`;
    }
    if (p.quick) return `${hrs.replace("1-hour", "1 hour").replace("-hour", " hours")}${p.tz !== browserTz ? ` · times in ${p.tz.replace(/_/g, " ")}` : ""}`;
    return `${days}${range ? `, ${range}` : ""} · ${hrs} sessions${p.tz !== browserTz ? ` · times in ${p.tz.replace(/_/g, " ")}` : ""}`;
  }

  function renderAttend() {
    const { invite: inv, answer } = att();
    if (!inv) return;
    const from = inv.from || "the organizer";
    $("att-eyebrow").textContent = inv.quick ? "Times from" : "A summons from";
    $("att-from").textContent = inv.from || "a friend";
    $("att-title").textContent = planTitle(inv);
    $("att-when").textContent = describePlan(inv);
    // In a preview the organizer's own state is the truth; a friend asks the plan service.
    const st = preview ? (state.plan.cancelledAt ? { status: "cancelled", at: new Date(state.plan.cancelledAt).toISOString() } : null) : planStatus.get(inv.id);
    if (!preview) checkPlanStatus(inv);
    const off = !!st && st !== "loading" && st.status === "cancelled";
    $("att-cancelled").hidden = !off;
    $("att-answer").hidden = off;
    if (off) {
      const when = st.at ? ` on ${fmt(Date.parse(st.at), inv.tz, { weekday: "long", month: "short", day: "numeric" })}` : "";
      $("att-cancelled").textContent = `${inv.from || "The organizer"} cancelled this plan${when}. There's nothing to answer.`;
    }
    $("sharecal-way").hidden = !!inv.quick; // a tap answers a quick reply; no calendar sharing needed
    $("att-pick-hint").textContent = inv.quick ? "Tap every time that works:" : inv.startMode === "movie" ? "Tap every showing you could make:" : "Tap every block you could play:";
    $("att-name").value = answer.name || "";
    $("att-email").value = answer.email || "";
    $("att-send").textContent = inv.from ? `Send to ${inv.from}` : "Send";
    $("sharecal-summary").textContent = `Or share my calendar with ${from} instead`;
    $("tell-organizer").textContent = inv.from ? `Text ${inv.from} my Google email` : "Text my Google email";
    const sent = $("att-sent");
    sent.hidden = !answer.sentAt;
    if (answer.sentAt) sent.textContent = `Sent ${ago(answer.sentAt)} ✓ Changed your mind? Tap different blocks and send again; your newest answer replaces the old one.`;
    if (!$("att-link").value) $("att-link").value = "";
    attPicker.render();
    renderShareCal(inv);
  }

  function sendAnswer() {
    const { invite: inv, answer } = att();
    const name = $("att-name").value.trim();
    if (!name) { showBanner(`Add your name so ${inv.from || "the organizer"} knows who's answering.`, "error"); $("att-name").focus(); return; }
    answer.name = name;
    const n = picksToBusy(inv, answer.picks).n;
    if (!n) { showBanner(inv.startMode === "movie" ? "Tap at least one showing you could make." : inv.quick ? "Tap at least one time that works." : "Tap at least one block you could play.", "error"); return; }
    const long = responseLink(inv, answer);
    $("att-link").value = shortNow(long) || long;
    if (preview) { showBanner(`Preview: this would open Messages to ${inv.from || "you"} with ${n} block${n === 1 ? "" : "s"} and the reply link. Nothing was sent.`); return; }
    answer.sentAt = Date.now();
    save();
    renderAttend();
    if (!inv.fromPhone) $("att-copy-way").open = true;
    const chosen = new Set(answer.picks);
    const can = inv.quick ? `${sayTimes(planSlots(inv).filter((x) => chosen.has(x.key)), inv.tz)} works` : inv.startMode === "movie" ? `I can make ${n} of the showings for ${planTitle(inv)}` : `I can play ${planTitle(inv)} in ${n} of the blocks`;
    withShort(long, (link) => {
      $("att-link").value = link;
      openSms(smsHref(inv.fromPhone ? [inv.fromPhone] : [], `${inv.quick ? "" : `${name} here: `}${can}. Tap to add my answer to Mentat:\n\n${link}`));
    });
  }

  /* Share my calendar instead */
  function renderShareCal(inv) {
    const ol = $("sharecal-steps");
    ol.replaceChildren();
    const who = inv.from || "the organizer";
    const step = (...parts) => { const li = el("li"); li.append(...parts); ol.append(li); };
    const link = el("a");
    link.href = "https://calendar.google.com/calendar/r/settings";
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Google Calendar settings";
    step("Open ", link, " on a computer. (On a phone, open it in your browser and switch to the desktop site: the Calendar app can't share.)");
    step("Under “Settings for my calendars”, pick your calendar, then “Share with specific people or groups” → “Add people and groups”.");
    const target = el("b");
    target.textContent = inv.fromEmail || `${who}'s Google email`;
    step("Add ", target, ", set the permission to “See only free/busy (hide details)”, and send.");
    step(`Fill in your Google email below and tap the button so ${who} can add you.`);
  }

  function tellOrganizer() {
    const { invite: inv, answer } = att();
    const email = $("att-email").value.trim();
    if (!EMAIL_RE.test(email)) {
      showBanner("Fill in your Google email first: it's the address you shared your calendar from.", "error");
      $("att-email").focus();
      return;
    }
    const name = $("att-name").value.trim();
    answer.email = email;
    if (name) answer.name = name;
    if (preview) { showBanner("Preview: this would text your Google email to you. Nothing was sent."); return; }
    save();
    const body = `I shared my calendar's free/busy with you for ${planTitle(inv)}. Add me in Mentat (The Summoned → Add a shared calendar, or ✎ on my name) with: ${email}${name ? ` (${name})` : ""}`;
    openSms(smsHref(inv.fromPhone ? [inv.fromPhone] : [], body));
  }

  /* ---------------- Tooltip, banner, misc UI ---------------- */

  function el(tag, cls) { const e = document.createElement(tag); if (cls) e.className = cls; return e; }
  function showTip(ev, a, b, r) {
    const tip = $("tooltip");
    tip.replaceChildren();
    const h = el("b");
    h.textContent = fmtRange(a, b, state.plan.tz);
    tip.append(h);
    const line = (label, list) => {
      if (!list.length) return;
      const d = el("div");
      d.textContent = `${label}: ${list.map((p) => p.label).join(", ")}`;
      tip.append(d);
    };
    if (!r.total && !r.unknown.length) tip.append("No answers yet");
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

  /** Copy text that's still on its way (a short link being made) without losing the tap's permission. */
  async function copyWhenReady(promise) {
    if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": promise.then((t) => new Blob([t], { type: "text/plain" })) })]);
        return promise;
      } catch (_) { /* fall back below */ }
    }
    const text = await promise;
    await copy(text);
    return text;
  }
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
    const plan = state.plan;
    const { start, end } = planWindow(plan);
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    state.people = state.people.filter((p) => !p.demo);
    const names = ["Jessica", "Thufir", "Gurney", "Stilgar", "Chani"];
    names.forEach((name, i) => {
      const p = { id: newId("p"), name, phone: `+1555555010${i + 1}`, calEmail: "", enabled: true, invitedAt: Date.now() - (i + 1) * 3600000, resp: null, cal: null, demo: true };
      if (i < 3) { // three have answered by hand; two are still waiting
        const picks = [];
        for (const x of planSlots(plan)) if (rand() < 0.45) picks.push(x.key);
        const { busy } = picksToBusy(plan, picks);
        p.resp = { busy, cover: [start, end], at: Date.now() - i * 1800000, manual: true, sig: planSig(plan) };
      }
      state.people.push(p);
    });
    save();
    renderAll();
    setTab("summoned");
    showBanner("Five demo friends were summoned: three have answered with invented blocks, two are still waiting. Remove them anytime.");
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
    p.workStart = $("work-start").value || "12:00";
    p.workEnd = $("work-end").value || "23:00";
    p.duration = Number($("duration").value);
    p.step = Number($("step").value);
    const wasMovie = p.startMode === "movie";
    p.startMode = $("start-mode").value;
    if (p.startMode === "movie" && !wasMovie && p.duration > 180) { p.duration = 150; $("duration").value = "150"; } // a film, not a game night
    if (p.startMode === "movie") syncMovieDates(p);
    const parsed = parseBlocks($("blocks").value);
    if (parsed.length) p.blocks = parsed;
    $("blocks").value = p.blocks.map(fmtMin).join(", ");
    renderBlocksUi();
    p.tz = $("timezone").value;
    save();
    renderAll();
    if (hasToken() && state.people.some((x) => x.calEmail)) {
      clearTimeout(refetchTimer);
      refetchTimer = setTimeout(() => refreshCalendars(), 600);
    }
    orgPicker.replan();
  }

  function saveMe() {
    state.me = { name: $("org-name").value.trim(), email: $("org-email").value.trim(), phone: normalizePhone($("org-phone").value) };
    save();
  }

  /** Open an invite (#p=… or #p/…). An organizer opening their own invite gets a preview instead. */
  function openInvite(x) {
    const inv = planFromPayload(x);
    if (inv.id && inv.id === state.plan.id) { startPreview(); return; }
    if (inv.id && state.quicks.some((q) => q.id === inv.id)) { // our own quick reply, tapped in the text we sent
      openQuick();
      showBanner("This is a reply you sent. It's in the list below; their answer will show up there.");
      return;
    }
    syncActiveInvite();
    const prev = state.invites.find((e) => e.invite.id === inv.id);
    // The same plan opened again keeps its answer, unless the link is for someone else or the plan changed.
    const sameInvite = prev && prev.invite.ref === inv.ref && prev.invite.w === inv.w;
    const lastName = state.answer.name || state.invites.map((e) => e.answer.name).find(Boolean) || "";
    const lastEmail = state.answer.email || "";
    state.invite = inv;
    state.view = "attend";
    state.answer = sameInvite ? prev.answer : { name: lastName, email: lastEmail, picks: [], sentAt: 0, forRef: inv.ref };
    if (inv.wn && (!sameInvite || !state.answer.name)) state.answer.name = inv.wn;
    save();
    attPicker.forget();
    $("att-link").value = "";
    hideBanner();
    showView("attend");
  }

  /** Put one of the saved invites on screen. */
  function showInvite(id) {
    syncActiveInvite();
    const e = state.invites.find((x) => x.invite.id === id);
    if (!e) return;
    preview = null;
    state.invite = e.invite;
    state.answer = e.answer;
    state.view = "attend";
    store();
    attPicker.forget();
    $("att-link").value = "";
    hideBanner();
    showView("attend");
    scrollTo(0, 0);
  }
  /** Take an invite off the list (opening its link again brings it back). */
  function dismissInvite(id) {
    syncActiveInvite();
    state.invites = state.invites.filter((x) => x.invite.id !== id);
    if (state.invite && state.invite.id === id) {
      state.invite = null;
      state.answer = { ...freshState().answer, name: state.answer.name, email: state.answer.email };
      state.view = "organize";
    }
    store();
    showView(currentView());
  }

  function startPreview() {
    preview = { invite: planFromPayload(planPayload()), answer: { name: "", email: "", picks: [], sentAt: 0 } };
    attPicker.forget();
    $("att-link").value = "";
    hideBanner();
    showView("attend");
  }
  function endPreview() {
    preview = null;
    attPicker.forget();
    hideBanner();
    showView("organize");
  }

  /**
   * A reply link to the invite this browser answered (not to a plan it organizes) is the friend's
   * own answer, tapped in their sent message. Reopen it so they can change it and send again.
   */
  function reopenOwnAnswer(h) {
    let r;
    try { r = parseResponse(h); } catch (_) { return false; }
    const entry = state.invites.find((e) => e.invite.id === r.planId) || (state.invite && state.invite.id === r.planId ? { invite: state.invite, answer: state.answer } : null);
    if (!entry || !r.planId || r.planId === state.plan.id) return false;
    const inv = entry.invite;
    if (r.w && inv.w && r.w !== inv.w) return false;
    preview = null;
    syncActiveInvite();
    state.invite = inv;
    state.answer = entry.answer;
    state.view = "attend";
    if (!state.answer.name) state.answer.name = r.name;
    save();
    attPicker.forget();
    $("att-link").value = "";
    showView("attend");
    showBanner(`This is your answer to ${planTitle(inv)}. To change it, tap different blocks and send again; your newest answer replaces the old one.`);
    return true;
  }

  function handleHash() {
    const q = new URLSearchParams(location.search).get("s");
    if (q && /^[A-Za-z0-9]{8,16}$/.test(q)) { // a short link: ?s=<id>
      history.replaceState(null, "", baseUrl());
      openShort(q);
      return;
    }
    const h = location.hash;
    if (h === "#settings") { // hidden when the deploy provides a client ID; this reaches it anyway
      preview = null;
      state.view = "organize";
      tab = "gathering";
      showView("organize");
      showSettings(true);
    } else if (/^#s[=/][A-Za-z0-9]{8,16}$/.test(h)) {
      history.replaceState(null, "", baseUrl());
      openShort(h.slice(3));
      return;
    } else if (/^#p[=/]/.test(h)) {
      try { openInvite(b64d(h.slice(3))); } catch (_) { showBanner("That invite link is damaged.", "error"); }
    } else if (/^#r[=/]/.test(h) && reopenOwnAnswer(h)) {
      // A friend tapped the reply link they sent: back to their answer, not the organizer's tabs.
    } else if (/^#r[=/]/.test(h)) {
      preview = null;
      state.view = "organize";
      save();
      const r = addResponse(h);
      if (!r.quick) {
        tab = "summoned";
        showView("organize");
        showBanner(r.msg, r.ok ? "" : "error");
      }
    }
    if (h) history.replaceState(null, "", baseUrl());
  }

  /* ---------------- Self-update after a deploy (cache busting) ---------------- */

  const BUILD = document.querySelector('meta[name="mentat-version"]')?.content || "dev";
  const initialHash = location.hash; // so an invite/reply link survives an update reload
  const initialSearch = location.search; // and a short link (?s=…)
  const loadedAt = Date.now();

  function renderBuild() {
    const b = $("build");
    if (BUILD === "dev") { b.textContent = "Build: local copy"; return; }
    const a = el("a");
    a.href = `https://github.com/aswartzell/mentat/commit/${encodeURIComponent(BUILD)}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = BUILD;
    b.append("Build ", a);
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
        // without covering a message that's already showing.
        if ($("banner").hidden) showBanner("A newer version of Mentat is out. Close and reopen this page to get it.");
        return;
      }
      sessionStorage.setItem("mentat:updatedTo", version);
      // A new query string sidesteps the cached page. Carry the original link along
      // if we're still starting up, so an invite opened on a stale page isn't lost.
      const hash = Date.now() - loadedAt < 15000 ? initialHash : "";
      const s = Date.now() - loadedAt < 15000 ? new URLSearchParams(initialSearch).get("s") : null;
      location.replace(`${baseUrl()}?v=${encodeURIComponent(version)}${s ? `&s=${encodeURIComponent(s)}` : ""}${hash}`);
    } catch (_) { /* offline: try again next time */ }
  }

  function init() {
    // Drop the ?v= that a self-update adds, but keep a short link's ?s=.
    const sParam = new URLSearchParams(location.search).get("s");
    if (location.search) history.replaceState(null, "", baseUrl() + (sParam ? `?s=${encodeURIComponent(sParam)}` : "") + location.hash);
    initTimezones();
    renderAuth();
    renderBuild();
    tab = stageTab();

    // Organizer: plan
    for (const id of ["title", "start-date", "num-days", "work-start", "work-end", "duration", "step", "timezone", "start-mode", "blocks"]) {
      $(id).addEventListener("change", onPlanChange);
    }
    $("title").addEventListener("input", () => { state.plan.title = $("title").value; save(); });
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
    // Organizer: you
    for (const id of ["org-name", "org-email", "org-phone"]) $(id).addEventListener("input", saveMe);
    $("org-phone").addEventListener("change", () => { $("org-phone").value = normalizePhone($("org-phone").value); saveMe(); });
    $("phone-from-google").addEventListener("click", fillPhoneFromGoogle);
    $("org-cal-check").addEventListener("click", () => orgPicker.check());
    $("movie-find").addEventListener("click", findShowtimes);
    for (const id of ["movie-film", "movie-near"]) {
      $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); findShowtimes(); } });
    }
    $("to-summoned").addEventListener("click", () => setTab("summoned"));

    // Organizer: tabs
    for (const b of $("tabs").querySelectorAll("button")) b.addEventListener("click", () => setTab(b.dataset.tab));

    // Organizer: the summoned
    $("add-person-form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (addPerson($("person-name").value, $("person-phone").value)) {
        $("person-name").value = "";
        $("person-phone").value = "";
        renderAll();
        $("person-name").focus();
      }
    });
    $("text-waiting").addEventListener("click", () => {
      if (state.people.length && !waitingPeople().length) { setTab("projections"); return; }
      textWaiting();
    });
    $("copy-invite").addEventListener("click", async () => {
      registerPlan();
      await copyWhenReady(shorten(inviteLink()));
      showBanner(state.me.name
        ? "Invite link copied. Anyone who opens it can answer; their answer matches up by name."
        : "Invite link copied. Tip: fill in your name under The Gathering → You so friends know who it's from.");
    });
    $("add-link-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      let text = $("link-input").value.trim();
      try { text = await expandPasted(text); } catch (err) { showBanner(err.message, "error"); return; }
      const r = addResponse(text);
      if (!r.quick) showBanner(r.msg, r.ok ? "" : "error");
      if (r.quick) { $("link-input").value = ""; return; }
      if (r.ok) { $("link-input").value = ""; renderAll(); }
    });
    $("add-email-form").addEventListener("submit", (e) => {
      e.preventDefault();
      addCalendarEmail($("email-input").value);
      $("email-input").value = "";
    });
    $("refresh-btn").addEventListener("click", () => refreshCalendars(true));
    $("preview-btn").addEventListener("click", startPreview);
    $("to-projections").addEventListener("click", () => setTab("projections"));

    // Auth
    $("signin-btn").addEventListener("click", async () => {
      try { await ensureToken(state.drive.on ? [DRIVE_SCOPE] : []); await profileReady; renderAll(); refreshCalendars(); } catch (e) { if (!quietErr(e)) showBanner(e.message, "error"); }
    });
    $("signout-btn").addEventListener("click", signOut);

    // Google Sheets (opt-in)
    for (const id of ["offer-yes", "sheet-connect", "sheet-sync"]) $(id).addEventListener("click", () => syncSheet(true));
    $("offer-no").addEventListener("click", () => {
      state.drive.asked = true;
      store();
      $("drive-offer").hidden = true;
    });
    $("sheet-stop").addEventListener("click", () => {
      state.drive.on = false;
      sheetDirty = false;
      clearTimeout(sheetTimer);
      store();
      renderSheet();
      showBanner("Mentat stopped updating the sheet. It stays in your Google Drive; turn this back on anytime to pick up where it left off.");
    });

    // Settings
    $("save-client-id").addEventListener("click", () => {
      const v = $("client-id").value.trim();
      if (v) localStorage.setItem(CLIENT_ID_KEY, v); else localStorage.removeItem(CLIENT_ID_KEY);
      showBanner(v ? "Client ID saved in this browser." : "Using the deployed Client ID.");
    });
    $("load-demo").addEventListener("click", loadDemo);
    const startOver = () => {
      if (!confirm("Remove everyone, their answers and your picks, and start a new plan?")) return;
      const keep = { me: state.me, drive: state.drive, invites: state.invites, invite: null, quicks: state.quicks, ours: state.ours }; // a new plan gets a new sheet; invites stay
      state = { ...freshState(), ...keep };
      sheetDirty = false;
      store();
      orgPicker.forget();
      tab = "gathering";
      hideBanner();
      showView("organize");
    };
    $("clear-all").addEventListener("click", startOver);
    $("new-plan").addEventListener("click", startOver);
    $("cancel-plan").addEventListener("click", cancelPlan);
    $("uncancel-plan").addEventListener("click", uncancelPlan);
    $("text-cancelled").addEventListener("click", textCancelled);
    showSettings(false);

    // Attendee
    $("att-name").addEventListener("input", () => { att().answer.name = $("att-name").value.trim(); if (!preview) save(); warmReplyLink(); });
    $("att-email").addEventListener("input", () => { att().answer.email = $("att-email").value.trim(); if (!preview) save(); });
    $("att-cal-check").addEventListener("click", () => attPicker.check());
    $("att-send").addEventListener("click", sendAnswer);
    $("att-copy").addEventListener("click", async () => {
      if (!$("att-link").value) {
        const { invite: inv, answer } = att();
        answer.name = $("att-name").value.trim();
        if (!answer.name || !picksToBusy(inv, answer.picks).n) { showBanner("Add your name and tap at least one block first.", "error"); return; }
        $("att-link").value = responseLink(inv, answer);
      }
      const long = $("att-link").value;
      await copyWhenReady(/[?#]s[=/]/.test(long) ? Promise.resolve(long) : shorten(long).then((l) => ($("att-link").value = l)));
      $("att-copy").textContent = "Copied";
    });
    $("tell-organizer").addEventListener("click", tellOrganizer);
    $("exit-preview").addEventListener("click", endPreview);
    const toOwnPlan = () => {
      if (preview) { endPreview(); return; }
      state.view = "organize"; // the friend's invite stays, so "Answer it" can bring it back
      save();
      hideBanner();
      tab = stageTab();
      showView("organize");
    };
    $("organize-own").addEventListener("click", toOwnPlan);
    $("back-to-plan").addEventListener("click", toOwnPlan);


    initQuick();
    window.addEventListener("hashchange", handleHash);
    // Opened without a link (from the home screen, say): an organizer lands on their own plan,
    // not on a friend's invite they answered earlier.
    if (!location.hash && state.view === "attend" && hasOwnPlan()) { state.view = "organize"; store(); }
    showView(currentView());
    handleHash();
    if (state.drive.on && currentView() === "organize") syncSheet(); // catch up when already signed in
    checkForUpdate();
    // Phones keep tabs alive for days: check again whenever the page comes back into view.
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkForUpdate(); });
  }

  /* ---------------- Phones & texting ---------------- */

  function normalizePhone(v) {
    const t = String(v || "").trim().replace(/[^\d+]/g, "");
    return t.replace(/(?!^)\+/g, "").slice(0, 20);
  }
  function groupPhones() {
    return [...new Set(state.people.filter((p) => p.enabled !== false && p.phone).map((p) => p.phone))];
  }
  function slotMessage(c) {
    let range = fmtRange(c.a, c.b, state.plan.tz);
    if (c.theater !== undefined) range += ` at ${theaterName(state.plan, c.theater)}${c.type && c.type !== "Standard" ? ` (${c.type})` : ""}`;
    const who = c.free.length === c.total ? "Everyone's free." : `Free: ${c.free.map((p) => p.label.replace(/ \(you\)$/, "")).join(", ")}.`;
    return `The mentat has computed: ${planTitle(state.plan)}, ${range}. ${who} Who's in?`;
  }
  /* ---------------- Short links ---------------- */

  /* Invite and reply links carry everything after the #, which makes them hundreds of characters
   * long, and Messages often won't link them whole. A small service at aswartzell.net stores that
   * part under a short random ID, so texts carry mentat.lentil.red/?s=<id>. The code is in the query, not after #, so the server
   * sees it and can show a preview card in Messages (index.php). If it can't be reached, the long
   * link is used: it works everywhere, just less neatly. Links already made are remembered here so a
   * tap can open Messages straight away. */
  const linkApi = () => (window.MENTAT_CONFIG || {}).linkApi || "https://aswartzell.net/api/mentat-link.php";
  const SHORT_KEY = "mentat:short";
  const shortMemo = (() => { try { return JSON.parse(localStorage.getItem(SHORT_KEY)) || {}; } catch (_) { return {}; } })();
  const pending = new Map(); // fragment → Promise
  /** A cheap fingerprint of a link's data, to remember its short ID by. */
  function fingerprint(str) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822507); }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + str.length.toString(36);
  }
  const fragOf = (long) => long.slice(long.indexOf("#") + 1).replace(/^([pr])=/, "$1/"); // stored as "p/…" or "r/…"
  /** The short link if it's already made, else null. */
  function shortNow(long) {
    const id = shortMemo[fingerprint(fragOf(long))];
    return id ? `${baseUrl()}?s=${id}` : null;
  }
  /** The short link (made now if needed), or the long one if the service can't help within 5 seconds. */
  function shorten(long) {
    const known = shortNow(long);
    if (known) return Promise.resolve(known);
    const frag = fragOf(long);
    if (pending.has(frag)) return pending.get(frag);
    const job = (async () => {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 5000);
        const res = await fetch(linkApi(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: frag }), signal: ctl.signal });
        clearTimeout(timer);
        const d = await res.json().catch(() => ({}));
        if (!res.ok || !d.id) return long;
        shortMemo[fingerprint(frag)] = d.id;
        const keys = Object.keys(shortMemo);
        if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete shortMemo[k];
        try { localStorage.setItem(SHORT_KEY, JSON.stringify(shortMemo)); } catch (_) { /* full: fine */ }
        return `${baseUrl()}?s=${d.id}`;
      } catch (_) {
        return long;
      } finally {
        pending.delete(frag);
      }
    })();
    pending.set(frag, job);
    return job;
  }
  /** Use a link straight away when it's ready (so Messages opens within the tap), else once it is. */
  function withShort(long, use) {
    const now = shortNow(long);
    if (now) { use(now); return; }
    shorten(long).then(use);
  }
  /** Get the organizer's links ready while they're on The Summoned, so Invite opens Messages at once. */
  let warmTimer = 0;
  function warmInviteLinks() {
    clearTimeout(warmTimer);
    warmTimer = setTimeout(() => {
      if (preview || currentView() !== "organize" || tab !== "summoned") return;
      shorten(inviteLink());
      for (const p of state.people) if (p.enabled !== false && !p.demo) shorten(inviteLink(p));
    }, 600);
  }
  /** And a friend's reply, once they've named themselves and picked something. */
  let warmReplyTimer = 0;
  function warmReplyLink() {
    clearTimeout(warmReplyTimer);
    warmReplyTimer = setTimeout(() => {
      if (preview || currentView() !== "attend") return;
      const { invite: inv, answer } = att();
      const name = $("att-name").value.trim();
      if (!inv || !name || !picksToBusy(inv, answer.picks).n) return;
      shorten(responseLink(inv, { ...answer, name }));
    }, 1200);
  }
  /** Open a short link: fetch what it stands for, then carry on as if the long link was tapped. */
  async function openShort(id) {
    showBanner("Opening the summons…");
    try {
      const res = await fetch(`${linkApi()}?id=${encodeURIComponent(id)}`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !/^[pr]\/[A-Za-z0-9_-]+$/.test(d.data || "")) throw new Error(d.error || "");
      hideBanner();
      history.replaceState(null, "", `${baseUrl()}#${d.data.replace(/^([pr])\//, "$1=")}`);
      handleHash();
    } catch (e) {
      showBanner(`${e.message || "That link couldn't be opened."} Ask whoever sent it for a fresh one.`, "error");
    }
  }
  /** A pasted reply may be short: expand it first. */
  async function expandPasted(text) {
    const m = String(text).match(/[?#&]s[=/]([A-Za-z0-9]{8,16})/);
    if (!m) return text;
    const res = await fetch(`${linkApi()}?id=${m[1]}`);
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.data) throw new Error(d.error || "That reply link couldn't be opened.");
    return `#${d.data.replace(/^([pr])\//, "$1=")}`;
  }

  // Links go on a line of their own: Messages links a long address in full only when no words
  // run up against it.
  /** sms: link that opens Messages with recipients and a draft. Apple and Android differ. */
  function smsHref(numbers, body) {
    const apple = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
    const b = encodeURIComponent(body);
    if (!numbers.length) return `sms:${apple ? "&" : "?"}body=${b}`;
    if (apple) return numbers.length > 1 ? `sms://open?addresses=${numbers.join(",")}&body=${b}` : `sms:${numbers[0]}&body=${b}`;
    return `sms:${numbers.join(",")}?body=${b}`;
  }
  /** Open Messages. (Tests can watch these through window.__mentatSms.) */
  function openSms(href) {
    if (typeof window.__mentatSms === "function") window.__mentatSms(href);
    else location.href = href;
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

  /** After sign-in: fill blank name/email (and the organizer's phone, if allowed). Never overwrites. */
  let profileReady = Promise.resolve();
  async function fillFromGoogleProfile() {
    try {
      const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { Authorization: `Bearer ${token.value}` },
      });
      if (!res.ok) return;
      const u = await res.json();
      const first = u.given_name || u.name || "";
      if (currentView() === "attend") {
        const a = att().answer;
        if (!$("att-name").value.trim() && first) { $("att-name").value = first; a.name = first; }
        if (!$("att-email").value.trim() && u.email) { $("att-email").value = u.email; a.email = u.email; }
        if (!preview) save();
        return;
      }
      if (!$("org-name").value.trim() && first) $("org-name").value = first;
      if (!$("org-email").value.trim() && u.email) $("org-email").value = u.email;
      if (!$("org-phone").value.trim() && tokenHas([PHONE_SCOPE])) {
        try { const phone = await fetchGooglePhone(); if (phone) $("org-phone").value = phone; } catch (_) { /* button still works */ }
      }
      saveMe();
    } catch (_) { /* profile is a convenience: ignore failures */ }
  }

  async function fillPhoneFromGoogle() {
    try {
      await ensureToken([PHONE_SCOPE]);
      const phone = await fetchGooglePhone();
      if (!phone) { showBanner("There's no phone number on your Google profile. Type it in instead.", "error"); return; }
      $("org-phone").value = phone;
      saveMe();
      showBanner("Filled in your number from your Google profile.");
    } catch (e) {
      if (!quietErr(e)) showBanner(e.message, "error");
    }
  }

  /* ---------------- Start times: fixed blocks or any time in a range ---------------- */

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
  /* ---------------- Quick reply ---------------- */

  /* Someone texts "Is there a time that might work?" Paste it, and Mentat works out who, what and
   * when, offers times (minus calendar clashes), and drafts an answer with a link they can tap.
   * The message is read here in the browser by the plain rules below: it's never sent or saved.
   * Quick replies are kept apart from the organizer's plan (state.quicks), so neither disturbs the other. */

  const QUICK_KINDS = [ // [what to look for, title, minutes]; the first match wins
    [/\bvideo ?(?:chat|call)|\bface ?time\b|\bzoom\b|\bskype\b/i, "Video chat", 30],
    [/\bphone call\b|\bcall\b/i, "Phone call", 30],
    [/\bplay ?-?date\b/i, "Playdate", 120],
    [/\bminecraft\b/i, "Minecraft", 60],
    [/\broblox\b/i, "Roblox", 60],
    [/\bmovies?\b/i, "Movie", 150],
    [/\bbreakfast\b/i, "Breakfast", 60],
    [/\blunch\b/i, "Lunch", 60],
    [/\bdinner\b/i, "Dinner", 90],
    [/\bcoffee\b/i, "Coffee", 60],
    [/\b(?:playground|park)\b/i, "Park", 120],
    [/\bswim(?:ming)?\b|\bpool\b/i, "Swimming", 120],
    [/\bsledding\b/i, "Sledding", 120],
    [/\bhomework\b|\bstudy\b/i, "Homework", 60],
    [/\bpractice\b/i, "Practice", 60],
    [/\bplay\b|\bhang ?out\b|\bcome over\b/i, "Playdate", 120],
    [/\bchat\b|\btalk\b|\bcatch up\b/i, "Chat", 30],
  ];
  const NOT_NAMES = new Set(("a about after all also am an and any anytime are as at be but by can christmas chanukah could day did do does easter eid eve "
    + "facetime for free friday from good google had hanukkah happy has have he hello her hey hi him his hope how i i'd i'll i'm i've if in is it it's "
    + "just kwanzaa let let's lol look love maybe me minecraft monday morning mr mrs ms my new no not oh ok okay on or our please ps roblox saturday she "
    + "skype so some sorry sunday switch thank thanks thanksgiving that that's the their then there these they this those thursday time to today tomorrow "
    + "tonight tuesday was we wednesday week weekend well were what what's when where which who why will wii would xbox year yes you your zoom dear "
    + "january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec "
    + "mon tue tues wed thu thur thurs fri sat sun afternoon evening dad mom mum grandma grandpa quick wondering looking hoping sounds great").split(" "));
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const minToHhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const listOr = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} or ${a[a.length - 1]}`);

  /** Who's asking (them) and who they're asking for (us). `ours`: names on our side of earlier replies. */
  function readNames(text, ours) {
    const mine = normName(state.me.name).split(" ")[0];
    const greeted = new Set([...text.matchAll(/\b(?:hi|hey|hello|dear)[ ,]+(\p{Lu}[\p{L}'’-]+)/giu)].map((m) => normName(m[1])));
    const found = new Map(); // name → { them, us }
    for (const m of text.matchAll(/(?<![\p{L}'’])\p{Lu}[\p{L}-]+(?:['’]\p{Lu}\p{L}+)?/gu)) {
      const name = m[0], key = name.toLowerCase();
      const before = text.slice(0, m.index), after = text.slice(m.index + name.length);
      if (NOT_NAMES.has(key) || key === mine || greeted.has(key) || (name.length > 1 && name === name.toUpperCase())) continue;
      if (/^\s*[!.]*\s*$/.test(after) && /[.!?\n]\s*[-–—]?\s*$/.test(before)) continue; // a signature
      const f = found.get(name) || { them: 0, us: 0 };
      if (/^(?:['’]d|\s+(?:would|wants?|wanted|is (?:asking|hoping|dying|begging|excited)|has been|keeps|misses|asked|was|really|and I))\b/i.test(after)) f.them += 2;
      if (/\b(?:can|could|would|does|is|will|might)\s+$/i.test(before)) f.us += 2;
      if (/\b(?:with|see|to|for)\s+$/i.test(before)) f.us += 1;
      found.set(name, f);
    }
    const names = [...found.keys()].slice(0, 6);
    if (!names.length) return { us: "", them: "" };
    const known = names.find((n) => ours.includes(normName(n)));
    const us = known || [...names].sort((a, b) => (found.get(b).us - found.get(b).them) - (found.get(a).us - found.get(a).them))[0];
    const them = names.filter((n) => n !== us).sort((a, b) => (found.get(b).them - found.get(b).us) - (found.get(a).them - found.get(a).us))[0] || "";
    // A lone name that's clearly the one asking belongs on their side.
    if (!them && !known && found.get(us).them > found.get(us).us) return { us: "", them: us };
    return { us, them };
  }

  /** Which days: { startDate, days, dows }. */
  function readDays(text, today) {
    const t = text.toLowerCase(), dow = dayOfWeek(today), every = [0, 1, 2, 3, 4, 5, 6];
    const toSunday = (7 - dow) % 7;
    const md = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?\b/) || null;
    const sl = md ? null : t.match(/\b(1[0-2]|0?[1-9])\/(3[01]|[12]\d|0?[1-9])\b/);
    if (md || sl) {
      const mo = md ? MONTHS.indexOf(md[1]) + 1 : Number(sl[1]), d = Number(md ? md[2] : sl[2]);
      const y = Number(today.slice(0, 4));
      const iso = (yr) => new Date(Date.UTC(yr, mo - 1, d)).toISOString().slice(0, 10);
      if (d >= 1 && Number(iso(y).slice(8)) === d) return { startDate: iso(y) >= today ? iso(y) : iso(y + 1), days: 1, dows: every };
    }
    const next = /\bnext week(?!end)/.test(t);
    let startDate = next ? addDays(today, toSunday + 1) : today;
    let days = 7, dows = every;
    if (!next && /\bthis week(?!end)/.test(t)) days = Math.max(toSunday + 1, 2);
    const named = every.filter((d) => new RegExp(`\\b${["sun(?:day)?", "mon(?:day)?", "tue(?:s|sday)?", "wed(?:nesday)?", "thu(?:r|rs|rsday)?", "fri(?:day)?", "sat(?:urday)?"][d]}s?\\b`).test(t));
    if (/\bnext weekend\b/.test(t)) { startDate = addDays(today, toSunday + 1); days = 7; dows = [6, 0]; }
    else if (/\bweekend\b/.test(t)) { days = toSunday + 1; dows = [6, 0]; }
    else if (named.length) { days = 7; dows = named; }
    else if (/\b(?:tomorrow|tmrw)\b/.test(t)) { startDate = addDays(today, 1); days = 1; }
    else if (/\b(?:today|tonight)\b/.test(t)) days = 1;
    return { startDate, days, dows };
  }

  /** Between which hours, in minutes: [from, to]. */
  function readHours(text, duration) {
    const t = text.toLowerCase().replace(/\bnoon\b/g, "12pm");
    const at = (word) => {
      const m = t.match(new RegExp(`\\b(?:${word}) (\\d{1,2})(?::(\\d{2}))?\\s*([ap])?\\.?(?:m\\b)?(?!\\s*(?:/|min|hour|hr|year))`));
      if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) return null;
      const h = Number(m[1]) % 12;
      return (m[3] === "p" || (!m[3] && (h === 0 || h <= 7)) ? h + 12 : h) * 60 + Number(m[2] || 0);
    };
    let from = 540, to = 1140;
    if (/\bafter school\b/.test(t)) [from, to] = [900, 1140];
    else if (/\bmornings?\b/.test(t) && !/\bgood morning\b/.test(t)) [from, to] = [480, 720];
    else if (/\bafternoons?\b/.test(t) && !/\bgood afternoon\b/.test(t)) [from, to] = [720, 1080];
    else if (/\b(?:evenings?|tonight)\b/.test(t) && !/\bgood evening\b/.test(t)) [from, to] = [1020, 1260];
    const after = at("after|from"), before = at("before|by|until"), exact = at("at|around|about");
    if (exact !== null) [from, to] = [exact - 60, exact + 60 + duration];
    if (after !== null) { from = after; if (to <= after) to = after + 180; }
    if (before !== null) { to = before; if (from >= before) from = before - 240; }
    from = clamp(from, 0, 1380);
    return [from, clamp(Math.max(to, from + duration), 60, 1439)];
  }

  function readMessage(text) {
    const kind = QUICK_KINDS.find(([re]) => re.test(text));
    let duration = kind ? kind[2] : 60;
    const len = text.toLowerCase().match(/\b(\d{1,2}(?:\.5)?|an|one|two|three)[ -]?(hours?|hrs?|minutes?|mins?)\b/);
    if (/\bhalf (?:an )?hour\b/i.test(text)) duration = 30;
    else if (len) {
      const n = { an: 1, one: 1, two: 2, three: 3 }[len[1]] || Number(len[1]);
      const want = n * (/^h/.test(len[2]) ? 60 : 1);
      duration = QUICK_LENGTHS.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
    }
    const [from, to] = readHours(text, duration);
    return { ...readNames(text, state.ours || []), what: kind ? kind[1] : "Get together", duration, from, to, ...readDays(text, todayIn(browserTz)) };
  }
  const QUICK_LENGTHS = [15, 30, 45, 60, 90, 120, 150, 180, 240];

  const freshQuick = () => ({
    id: newId("q"), us: "", them: "", what: "", duration: 60, startDate: todayIn(browserTz), days: 7, dows: [0, 1, 2, 3, 4, 5, 6],
    from: 540, to: 1140, tz: browserTz, picks: [], at: 0, resp: null, confirmed: "",
  });
  let quick = null; // the quick reply on screen (null: another screen is showing)
  let quickText = null; // the drafted words if they've been edited by hand, else null

  /** A quick reply as a plan, so invites, the picker and answers all work as they do for game nights. */
  function quickPlan(q, offered) {
    const blocks = [];
    for (let m = q.from; m + q.duration <= q.to; m += 60) blocks.push(m);
    const kids = [q.them, q.us].filter(Boolean).join(" & ");
    return {
      ...defaultPlan(), id: q.id, title: `${q.what || "Get together"}${kids ? `: ${kids}` : ""}`, startDate: q.startDate, days: q.days,
      daysOfWeek: q.dows, duration: q.duration, tz: q.tz, startMode: "blocks", blocks, only: offered ? q.picks : null, quick: true,
    };
  }
  /** The picks that still exist and are still ahead, in order. */
  const quickSlots = (q) => planSlots(quickPlan(q, true)).filter((x) => zonedToUtc(x.d, x.a, q.tz) > Date.now());
  function quickLink(q) {
    const p = quickPlan(q), slots = quickSlots(q);
    const x = {
      q: 1, t: p.title, s: p.startDate, n: p.days, d: p.duration, z: p.tz, k: p.daysOfWeek.reduce((m, d) => m | (1 << d), 0), m: "b",
      x: [...new Set(slots.map((s) => s.a))], o: slots.map((s) => `${s.d.replace(/-/g, "")}.${s.a.toString(36)}`).join(","),
      i: `${p.id}.${planSig(p)}`, f: state.me.name || "",
    };
    if (state.me.phone) x.op = state.me.phone;
    if (q.them) x.wn = q.them;
    return `${baseUrl()}#p=${b64e(x)}`;
  }

  /** "Wed at 4pm or 5pm, or Sat at 10am"; days more than six ahead get their date. */
  function sayTimes(slots, tz) {
    const byDay = new Map();
    for (const x of slots) byDay.set(x.d, [...(byDay.get(x.d) || []), x]);
    const far = addDays(todayIn(tz), 6);
    const parts = [...byDay].map(([d, l]) => `${fmt(zonedToUtc(d, 720, tz), tz, d > far ? { weekday: "short", month: "short", day: "numeric" } : { weekday: "short" })} at ${listOr(l.map((x) => fmtMin(x.a)))}`);
    if (parts.length > 1 && [...byDay.values()].some((l) => l.length > 1)) return `${parts.slice(0, -1).join(", ")}, or ${parts[parts.length - 1]}`;
    return listOr(parts);
  }
  function quickDraft(q) {
    const slots = quickSlots(q);
    if (!slots.length) return "";
    return `${q.us || "We"} could do ${sayTimes(slots, q.tz)}. Tap whatever works${q.them ? ` for ${q.them}` : ""}:`;
  }

  const quickPicker = makePicker({
    box: "quick-days", btn: "quick-cal-check", status: "quick-cal-status", noAll: true,
    idle: "Optional: grays out times that clash with your calendar.",
    plan: () => quick && quickPlan(quick),
    picks: () => (quick ? quick.picks : []),
    setPicks: (v) => { if (quick) { quick.picks = v; renderQuickDraft(); } },
  });

  /** Up to three times on different days, near when kids tend to be free: 4pm on weekdays, 10am on weekends. */
  function suggestQuick() {
    const best = new Map();
    for (const key of quickPicker.open()) {
      const [d, m] = key.split("|");
      const off = Math.abs(Number(m) - ([0, 6].includes(dayOfWeek(d)) ? 600 : 960));
      if (!best.has(d) || off < best.get(d).off) best.set(d, { key, off });
    }
    const days = [...best.values()], n = Math.min(3, days.length);
    quick.picks = n < 3 ? days.map((x) => x.key) : [0, Math.floor((days.length - 1) / 2), days.length - 1].map((i) => days[i].key);
    quickPicker.render();
    renderQuickDraft();
    if (!n) showBanner("There's no open time in those hours. Try more days or longer hours.", "error");
  }

  function openQuick(q) {
    quick = q || freshQuick();
    quickText = null;
    $("quick-msg").value = "";
    showView("quick");
    window.scrollTo({ top: 0 });
  }
  function closeQuick() {
    quick = null;
    hideBanner();
    showView("organize");
  }
  function onQuickMessage() {
    const text = $("quick-msg").value.trim();
    if (!text) return;
    quick = { ...freshQuick(), ...readMessage(text) };
    quickText = null;
    renderQuick();
  }
  function onQuickField() {
    const time = (id, was) => ($(id).value ? hhmmToMin($(id).value) : was);
    quick.us = $("quick-us").value.trim();
    quick.them = $("quick-them").value.trim();
    quick.what = $("quick-what").value.trim();
    quick.duration = Number($("quick-duration").value);
    quick.startDate = $("quick-start").value || quick.startDate;
    quick.days = clamp(Number($("quick-num-days").value) || 1, 1, 30);
    quick.from = time("quick-from", quick.from);
    quick.to = time("quick-to", quick.to);
    renderQuickSlots();
  }
  function renderQuickSlots() {
    const valid = new Set(planSlots(quickPlan(quick)).map((x) => x.key));
    quick.picks = quick.picks.filter((k) => valid.has(k));
    quickPicker.render();
    quickPicker.replan();
    renderQuickDraft();
  }
  function renderQuickDraft() {
    const text = quickText !== null ? quickText : quickDraft(quick);
    $("quick-draft").value = text;
    $("quick-draft").placeholder = "Pick a time or two above and Mentat writes this for you.";
    const none = !quickSlots(quick).length;
    $("quick-copy").disabled = none;
    $("quick-share").disabled = none;
    $("quick-share").hidden = !navigator.share;
    $("quick-copy").textContent = "Copy reply";
    $("quick-redraft").hidden = quickText === null;
  }
  function renderQuick() {
    const q = quick;
    $("quick-us").value = q.us;
    $("quick-them").value = q.them;
    $("quick-what").value = q.what;
    $("quick-duration").value = String(q.duration);
    $("quick-start").value = q.startDate;
    $("quick-num-days").value = q.days;
    $("quick-from").value = minToHhmm(q.from);
    $("quick-to").value = minToHhmm(q.to);
    for (const b of $("quick-dow").querySelectorAll("button")) {
      const on = q.dows.includes(Number(b.dataset.d));
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
    $("quick-name").value = state.me.name || "";
    $("quick-phone").value = state.me.phone || "";
    renderQuickSlots();
    renderQuickList();
  }

  /** The reply is going out: remember it, so the answer has somewhere to land. */
  function rememberQuick() {
    quick.at = Date.now();
    state.quicks = [quick, ...state.quicks.filter((x) => x.id !== quick.id)].slice(0, 30);
    const mine = normName(quick.us);
    if (mine) state.ours = [mine, ...(state.ours || []).filter((n) => n !== mine)].slice(0, 10);
    store();
    renderQuickList();
  }
  const quickMessage = () => shorten(quickLink(quick)).then((link) => `${$("quick-draft").value.trim()}\n\n${link}`);
  async function copyQuick() {
    rememberQuick();
    await copyWhenReady(quickMessage());
    $("quick-copy").textContent = "Copied ✓";
    showBanner("Copied. Paste it into your conversation; when they tap a time, their answer comes back to you as a text.");
  }
  async function shareQuick() {
    rememberQuick();
    const text = await quickMessage();
    try { await navigator.share({ text }); } catch (e) {
      if (e.name !== "AbortError") showBanner("Couldn't open sharing here. Use Copy reply instead.", "error");
    }
  }

  /** The offered times that an answer says yes to. */
  const quickYes = (q) => (q.resp ? planSlots(quickPlan(q, true)).filter((x) => freeIn(q.resp, zonedToUtc(x.d, x.a, q.tz), zonedToUtc(x.d, x.b, q.tz)) === true) : []);
  function addQuickAnswer(r) {
    const q = state.quicks.find((x) => x.id === r.planId);
    if (!q) return false;
    q.resp = { name: r.name, busy: r.busy, cover: r.cover, at: Date.now() };
    q.confirmed = "";
    store();
    openQuick();
    const n = quickYes(q).length;
    showBanner(n ? `${r.name} answered ✓ Pick the time below to settle it.` : `${r.name} answered, but for times you've since changed.`);
    return true;
  }
  function quickCalLink(q, x) {
    const z = (t) => new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    return `https://calendar.google.com/calendar/render?${new URLSearchParams({
      action: "TEMPLATE", text: quickPlan(q).title, dates: `${z(zonedToUtc(x.d, x.a, q.tz))}/${z(zonedToUtc(x.d, x.b, q.tz))}`, ctz: q.tz,
    })}`;
  }
  function renderQuickList() {
    const list = state.quicks, box = $("quick-list");
    box.hidden = !list.length;
    if (!list.length) return;
    const head = el("div", "invites-head");
    head.textContent = "Your quick replies";
    const ul = el("ul", "invite-list");
    for (const q of list) {
      const li = el("li", "quick-row"), top = el("div", "invite-row"), text = el("div", "invite-text");
      const t = el("strong"), sub = el("small");
      t.textContent = quickPlan(q).title;
      const yes = quickYes(q);
      const done = yes.find((x) => x.key === q.confirmed);
      sub.textContent = done ? `Set for ${sayTimes([done], q.tz)}` : yes.length ? `${q.resp.name} can do:` : q.resp ? `${q.resp.name} answered for other times` : `Waiting for an answer · offered ${sayTimes(planSlots(quickPlan(q, true)), q.tz)}`;
      text.append(t, sub);
      const x = el("button", "x");
      x.type = "button";
      x.textContent = "×";
      x.setAttribute("aria-label", `Remove ${quickPlan(q).title}`);
      x.addEventListener("click", () => { state.quicks = state.quicks.filter((y) => y !== q); store(); renderQuickList(); });
      top.append(text, x);
      li.append(top);
      const acts = el("div", "btn-row quick-answers");
      if (done) {
        const cal = el("a", "btn primary");
        cal.href = quickCalLink(q, done);
        cal.target = "_blank";
        cal.rel = "noopener";
        cal.textContent = "Add to Google Calendar";
        const undo = el("button", "btn ghost");
        undo.type = "button";
        undo.textContent = "Change";
        undo.addEventListener("click", () => { q.confirmed = ""; store(); renderQuickList(); });
        acts.append(cal, undo);
      } else {
        for (const y of yes) {
          const b = el("button", "btn");
          b.type = "button";
          b.textContent = sayTimes([y], q.tz);
          b.addEventListener("click", async () => {
            q.confirmed = y.key;
            store();
            renderQuickList();
            await copy(`${sayTimes([y], q.tz)} it is!${q.us ? ` ${q.us} is looking forward to it.` : ""}`);
            showBanner(`Set for ${sayTimes([y], q.tz)}. A note confirming it is copied, ready to paste into your conversation.`);
          });
          acts.append(b);
        }
      }
      if (acts.children.length) li.append(acts);
      ul.append(li);
    }
    box.replaceChildren(head, ul);
  }
  function initQuick() {
    const dur = $("quick-duration");
    for (const m of QUICK_LENGTHS) {
      const o = el("option");
      o.value = String(m);
      o.textContent = m < 60 ? `${m} min` : `${m / 60} hour${m === 60 ? "" : "s"}`;
      dur.append(o);
    }
    $("open-quick").addEventListener("click", () => openQuick());
    $("quick-back").addEventListener("click", closeQuick);
    $("quick-msg").addEventListener("input", onQuickMessage);
    for (const id of ["quick-us", "quick-them", "quick-what"]) $(id).addEventListener("input", onQuickField);
    for (const id of ["quick-duration", "quick-start", "quick-num-days", "quick-from", "quick-to"]) $(id).addEventListener("change", onQuickField);
    $("quick-swap").addEventListener("click", () => {
      [quick.us, quick.them] = [quick.them, quick.us];
      renderQuick();
    });
    for (const b of $("quick-dow").querySelectorAll("button")) {
      b.addEventListener("click", () => {
        const d = Number(b.dataset.d), set = new Set(quick.dows);
        if (set.has(d)) { if (set.size > 1) set.delete(d); } else set.add(d);
        quick.dows = [...set];
        renderQuick();
      });
    }
    $("quick-suggest").addEventListener("click", suggestQuick);
    $("quick-cal-check").addEventListener("click", async () => {
      await quickPicker.check();
      if (quick) { $("quick-name").value = state.me.name || ""; renderQuickDraft(); }
    });
    $("quick-draft").addEventListener("input", () => { quickText = $("quick-draft").value; $("quick-redraft").hidden = false; });
    $("quick-redraft").addEventListener("click", () => { quickText = null; renderQuickDraft(); });
    const me = () => { state.me = { ...state.me, name: $("quick-name").value.trim(), phone: normalizePhone($("quick-phone").value) }; store(); };
    for (const id of ["quick-name", "quick-phone"]) $(id).addEventListener("input", me);
    $("quick-copy").addEventListener("click", copyQuick);
    $("quick-share").addEventListener("click", shareQuick);
  }

  /* ---------------- Cancelling a plan ---------------- */

  /* A small service at aswartzell.net records which plans were cancelled. Each plan has a secret key
   * that only this browser holds; the first invite registers it, so only the organizer can cancel. */
  const statusApi = () => (window.MENTAT_CONFIG || {}).statusApi || "https://aswartzell.net/api/mentat-status.php";
  function planKey() {
    const p = state.plan;
    if (!p.key) {
      const a = new Uint8Array(18);
      crypto.getRandomValues(a);
      p.key = [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
      store();
    }
    return p.key;
  }
  async function setPlanStatus(status) {
    let res;
    try {
      res = await fetch(statusApi(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: state.plan.id, key: planKey(), status }) });
    } catch (_) { throw new Error("Couldn't reach Mentat's plan service. Check your connection and try again."); }
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `The plan service answered ${res.status}. Try again.`);
    state.plan.registered = true;
    return d;
  }
  /** Claim the plan's key before invites go out (quietly; cancelling claims it too if this fails). */
  function registerPlan() {
    if (state.plan.registered || state.plan.cancelledAt) return;
    setPlanStatus("active").then(() => store()).catch(() => { /* offline: try again with the next invite */ });
  }
  async function cancelPlan() {
    if (!confirm(`Cancel ${planTitle(state.plan)}?\n\nFriends who open their invite will see that it's off and can't answer. You can un-cancel it.`)) return;
    try { await setPlanStatus("cancelled"); } catch (e) { showBanner(e.message, "error"); return; }
    state.plan.cancelledAt = Date.now();
    hideBanner();
    save();
    renderAll();
  }
  async function uncancelPlan() {
    try { await setPlanStatus("active"); } catch (e) { showBanner(e.message, "error"); return; }
    state.plan.cancelledAt = 0;
    save();
    renderAll();
    showBanner(`${planTitle(state.plan)} is back on. Invites work again; let everyone know.`);
  }
  function textCancelled() {
    const sign = state.me.name ? ` (${state.me.name})` : "";
    openSms(smsHref(groupPhones(), `Change of plans: ${planTitle(state.plan)} is cancelled.${sign}`));
  }
  function renderCancelled() {
    const p = state.plan, bar = $("cancelled-bar");
    bar.hidden = !p.cancelledAt;
    $("cancel-plan-wrap").hidden = !!p.cancelledAt;
    if (p.cancelledAt) {
      $("cancelled-text").textContent = `You cancelled ${planTitle(p)} ${ago(p.cancelledAt)}. Friends who open their invite see that it's off.`;
      const n = groupPhones().length;
      $("text-cancelled").textContent = n ? `Text everyone it's off (${n})` : "Text everyone it's off";
    }
  }

  /** Friends' side: ask whether the plan they were invited to was cancelled. Remembered per plan. */
  const planStatus = new Map(); // plan id → { status, at } | "loading"
  function checkPlanStatus(inv) {
    if (!inv || !inv.id || planStatus.has(inv.id)) return;
    planStatus.set(inv.id, "loading");
    fetch(`${statusApi()}?plan=${encodeURIComponent(inv.id)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        planStatus.set(inv.id, d && d.status ? d : null);
        if (d && d.status === "cancelled") { if (currentView() === "attend") renderAttend(); if (!quick) renderSwitchBars(currentView()); }
      })
      .catch(() => planStatus.set(inv.id, null)); // can't tell: let them answer
  }

  /** Under "Your availability": what invites will offer. */
  function renderOfferNote() {
    const offered = offeredKeys(), movie = state.plan.startMode === "movie";
    const what = movie ? "showing" : "block";
    $("org-offer-note").textContent = offered
      ? `Invites offer only the ${offered.size} ${what}${offered.size === 1 ? "" : "s"} you've picked.`
      : `Pick the ${what}s you could make: invites offer only those. Until you pick any, they offer them all.`;
  }

  function renderBlocksUi() {
    const p = state.plan;
    const mode = p.startMode;
    $("blocks-row").hidden = mode !== "blocks";
    $("hours-row").hidden = mode !== "any";
    $("movie-row").hidden = mode !== "movie";
    $("dates-row").hidden = mode === "movie";
    $("duration-label").textContent = mode === "movie" ? "Film + trailers" : "How long you'll play";
    renderMovie();
    $("org-pick-hint").textContent = tapWhat(p);
    $("blocks-preview").textContent = p.blocks.map((m) => `${fmtMin(m)}–${fmtMin(m + p.duration)}`).join(" · ");
  }

  /* ---------------- Movie showtimes ---------------- */

  const showtimesApi = () => (window.MENTAT_CONFIG || {}).showtimesApi || "https://aswartzell.net/api/mentat.php";
  /** Keep the plan's dates in step with its showings, so links and sheets describe the same days. */
  function syncMovieDates(p) {
    const dates = movieShows(p, true).map((x) => x.date).sort();
    if (!dates.length) return;
    p.startDate = dates[0];
    const span = Math.round((Date.parse(dates[dates.length - 1]) - Date.parse(dates[0])) / 86400000) + 1;
    p.days = clamp(span, 1, 90);
  }

  async function findShowtimes() {
    const film = $("movie-film").value.trim(), near = $("movie-near").value.trim();
    if (!film) { showBanner("Type the film you want to see.", "error"); $("movie-film").focus(); return; }
    if (!near) { showBanner("Add a ZIP code or town to look near.", "error"); $("movie-near").focus(); return; }
    const btn = $("movie-find"), status = $("movie-status");
    btn.disabled = true;
    status.textContent = `Looking up showtimes for ${film} near ${near}…`;
    try {
      let res;
      try { res = await fetch(`${showtimesApi()}?${new URLSearchParams({ film, near })}`); } catch (_) {
        throw new Error("Couldn't reach the showtimes service. Check your connection and try again.");
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `The showtimes lookup failed (${res.status}).`);
      const theaters = (data.theaters || []).slice(0, 20);
      const shows = (data.shows || []).filter((x) => x.theater < theaters.length && /^\d{4}-\d{2}-\d{2}$/.test(x.date) && x.time >= 0 && x.time < 1440);
      if (!shows.length) throw new Error(`Google lists no showtimes for "${film}" near ${near}. Check the title, or try a nearby town.`);
      // Keep the theaters chosen last time when they're still showing it; otherwise start with the three nearest.
      const prev = state.plan.movie, prevNames = new Set((prev?.sel || []).map((i) => prev.theaters[i]?.name));
      let sel = theaters.map((_, i) => i).filter((i) => prevNames.has(theaters[i].name));
      if (!sel.length) sel = theaters.map((_, i) => i).slice(0, 3);
      state.plan.movie = { film: String(data.film || film).slice(0, 100), near, at: Date.parse(data.fetchedAt) || Date.now(), theaters, shows, sel };
      syncMovieDates(state.plan);
      state.myPicks = (state.myPicks || []).filter((k) => planSlots(state.plan).some((x) => x.key === k));
      save();
      renderPlanInputs();
      renderAll();
      orgPicker.replan();
    } catch (e) {
      status.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  }

  function renderMovie() {
    const p = state.plan, mv = p.movie, list = $("movie-theaters"), status = $("movie-status");
    list.replaceChildren();
    if (p.startMode !== "movie") return;
    if (!mv) { status.textContent = "Showtimes come from Google and cover about the coming week."; return; }
    const counts = mv.theaters.map((_, i) => mv.shows.filter((x) => x.theater === i).length);
    const dates = mv.shows.map((x) => x.date).sort();
    const d = (s) => fmt(zonedToUtc(s, 720, p.tz), p.tz, { month: "short", day: "numeric" });
    const old = mv.at && Date.now() - mv.at > 86400000;
    status.textContent = `${mv.film}: ${mv.shows.length} showings at ${mv.theaters.length} theater${mv.theaters.length === 1 ? "" : "s"}, ${d(dates[0])} – ${d(dates[dates.length - 1])}.`
      + (mv.at ? ` Looked up ${ago(mv.at)}${old ? "; Find showtimes again for changes" : ""}.` : "")
      + " Pick the theaters you'd go to:";
    mv.theaters.forEach((t, i) => {
      const label = el("label", "check theater");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = mv.sel.includes(i);
      box.addEventListener("change", () => {
        const set = new Set(mv.sel);
        if (box.checked) set.add(i); else set.delete(i);
        mv.sel = [...set].sort((a, b) => a - b);
        syncMovieDates(p);
        save();
        renderAll();
        orgPicker.replan();
      });
      const text = el("span");
      text.textContent = t.name;
      const meta = el("small");
      meta.textContent = [t.distance, `${counts[i]} showing${counts[i] === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
      text.append(meta);
      label.append(box, text);
      list.append(label);
    });
  }

  function renderDow() {
    for (const b of $("dow").querySelectorAll("button")) {
      const on = state.plan.daysOfWeek.includes(Number(b.dataset.d));
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }

  /* ---------------- Moving house ---------------- */

  /* Browsers keep saved data per website, so when Mentat moved from aswartzell.github.io/mentat to
   * mentat.lentil.red, everyone's plans, invites and answers stayed behind. The old address now hands
   * them over once, inside the link to the new one (#moved=…), and forwards every link after that. */
  function forwardToNewHome(to) {
    let url = to.replace(/\/?$/, "/") + location.search;
    let carry = null;
    try {
      if (!localStorage.getItem("mentat:moved")) {
        const v1 = localStorage.getItem(STORE_KEY), short = localStorage.getItem("mentat:short"), cid = localStorage.getItem(CLIENT_ID_KEY);
        if (v1 || short) carry = { v1, short, cid };
        localStorage.setItem("mentat:moved", String(Date.now())); // the data stays here too, as a backup
      }
    } catch (_) { /* storage blocked: just forward */ }
    url += carry ? `#moved=${b64e({ ...carry, then: location.hash })}` : location.hash;
    document.body.textContent = "Mentat has moved to mentat.lentil.red. Taking you there…";
    location.replace(url);
  }
  /** On the new site: take in what the old address handed over, then carry on to the link that was tapped. */
  function receiveHandoff(h) {
    let d;
    try { d = b64d(h.slice("#moved=".length)); } catch (_) { return ""; }
    try {
      const old = d.v1 ? JSON.parse(d.v1) : null;
      const mine = localStorage.getItem(STORE_KEY);
      if (old && !mine) {
        localStorage.setItem(STORE_KEY, d.v1); // nothing here yet: take everything
      } else if (old && Array.isArray(old.invites)) {
        const cur = JSON.parse(mine);
        cur.invites = cur.invites || [];
        for (const e of old.invites) if (e && e.invite && !cur.invites.some((x) => x.invite.id === e.invite.id)) cur.invites.push(e);
        localStorage.setItem(STORE_KEY, JSON.stringify(cur));
      }
      if (d.short) {
        const memo = { ...JSON.parse(d.short), ...(JSON.parse(localStorage.getItem("mentat:short") || "{}")) };
        localStorage.setItem("mentat:short", JSON.stringify(memo));
      }
      if (d.cid && !localStorage.getItem(CLIENT_ID_KEY)) localStorage.setItem(CLIENT_ID_KEY, d.cid);
    } catch (_) { /* a damaged handoff: start fresh */ }
    return typeof d.then === "string" ? d.then : "";
  }

  const moveTo = (window.MENTAT_CONFIG || {}).moveTo;
  if (moveTo && location.origin !== new URL(moveTo).origin) { forwardToNewHome(moveTo); return; }
  if (location.hash.startsWith("#moved=")) {
    const then = receiveHandoff(location.hash);
    history.replaceState(null, "", baseUrl() + location.search + then);
    state = load();
  }
  init();
})();
