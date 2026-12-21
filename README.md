# Mentat

*A human computer weighs every calendar and names the hour when all may gather.*

Live at [aswartzell.github.io/mentat](https://aswartzell.github.io/mentat/) · [About](https://aswartzell.github.io/mentat/about)

Find a meeting time that works for everyone, from their Google Calendar free/busy.
Lives at [mentat.lentil.red](https://mentat.lentil.red): static pages plus a few small PHP files (short links with link previews, cancelling, showtimes) on Hostinger. The old GitHub Pages address forwards there. It's themed after the
mentats of Frank Herbert's *Dune*: sand-and-spice colors, dunes at dusk, and a blue
"everyone free" color for the best hours.

> A fan-made tool, not affiliated with or endorsed by the *Dune* rights holders.

## How it works

Mentat has two sides: the **organizer** gets three tabs, and **friends** who open an invite
get a single screen.

### Organizer

1. **The Gathering.** Set the plan: title, start date, how far ahead to look, which days of
   the week (Saturday and Sunday by default), how long you'll play (4 hours by default) and the
   start times, either **fixed blocks** (9am, 10am, 11am and 12pm by default, which
   makes 9–1, 10–2, 11–3 and 12–4), **any time in a range**, or **movie showtimes** (see below). Fill in your name, mobile number and
   Google email under **You**: invites carry them so answers come straight back to you. Then tap
   the blocks *you* could play (optionally **Check my Google Calendar** grays out clashes).
   Invites offer friends only the blocks or showings you picked; until you pick any, they offer all of them.
2. **The Summoned.** A response tracker. Add everyone you're expecting with their mobile from
   your contacts. Each row shows *Not invited yet*, *Waiting · invited 2 hr ago*, *Answered* or,
   for shared calendars, *Calendar ✓* / *Not shared yet*.
   - **Invite** / **Nudge** texts that person a personal link, so their answer lands on their row.
   - **Summon N waiting** texts everyone who hasn't answered in one group message.
   - When a friend's answer arrives in Messages, tap the link: Mentat opens and shows
     "Got Chani's answer ✓". Answers from the generic link match by name; a new name is added.
   - ✎ edits a row, including the Google email of a friend who shared their calendar with you.
   - **Preview what friends see** shows the attendee screen without sending anything.
3. **Projections.** The best blocks for everyone counted, ranked, plus a heatmap of how many are
   free in each slot. It says who you're still waiting on. **Text group** opens Messages with
   everyone's numbers and a draft; **Add to Google Calendar** opens a pre-filled event.

The app opens on the tab that fits: The Gathering for a new plan, The Summoned while answers are
coming in, Projections once everyone has answered. If you change the plan after people have
answered, they're flagged *answered an earlier plan* so you can nudge them.

### Friends

Opening an invite shows one screen: who's summoning them, the plan, their name (filled in for
a personal invite), the blocks to tap, and **Send to Andrew**, which opens Messages to you with
their reply link. No account, phone number or email needed. Optionally:

- **Check my Google Calendar** signs them in (free/busy only) and grays out blocks that clash.
- **Share my calendar instead**: they share their calendar's free/busy with your Google email
  and text you their address; you add it to their row and Mentat reads it directly.

Anything they don't tap counts as busy. Plans, people and answers are saved in your browser's
`localStorage`; nothing is sent to a server.

### Movie showtimes

Pick **Movie showtimes** under Start times, type the film and a ZIP code or town, and tap
**Find showtimes**. Mentat lists the theaters showing it (the three nearest are ticked) and
the real showings become the blocks to tap, one row per theater, with IMAX and other formats
marked. The days-of-the-week buttons still filter them, and **Film + trailers** (2.5 hours by
default) sets how long each showing counts as busy. Friends see the same theaters and times in
their invite, Projections ranks showings with the theater under each, and **Add to Google
Calendar** fills in the theater's address.

Showtimes come from Google's movie results through [SerpApi](https://serpapi.com), by way of a
small proxy (`api/showtimes.php`) that holds the SerpApi key, answers
only Mentat's own pages, caches each lookup for 6 hours and caps live searches at 20 a day and
230 a month (the free SerpApi plan has 250). Google usually lists about a week ahead, so this
suits "this weekend" outings. `showtimesApi` in `config.js` points at the proxy.

### Hosting at mentat.lentil.red

Hostinger deploys this repo's `main` branch into `lentil.red/public_html/apps/mentat` on every push,
like the other lentil.red apps; GitHub Pages still builds it too. On Hostinger:

- `index.php` serves `index.html` with what the Pages build step adds (the version, `?v=` on assets) and
  fills in the link preview for a short link (`?s=<id>`): "Chani, Andrew summons you to Game night".
  `config.php` and `version.php` stand in for `config.js` and `version.json` (see `.htaccess`).
- `api/` holds the helpers. Their key and data live outside the web folder, in
  `~/domains/lentil.red/mentat-private/`: `config.php` (`serpapi_key`, `google_client_id`) and `cache/`.
- `config.js` on GitHub Pages sets `moveTo`, so the old address hands each visitor's saved plans and
  invites to the new one once (`#moved=…`) and forwards every link after that.

### Quick reply

For a text like "Ossian would love a video chat with Elliott this week. Is there a time that might work?"
Tap **Quick reply**, paste the message, and Mentat fills in who, what, how long, which days and which hours.
Check your calendar if you like, tap a few times (or **Pick three for me**), and **Copy reply** gives you a
drafted answer with a link. They tap what works; their answer comes back as a text, and tapping it lets you
settle on one, copy a confirmation and add it to Google Calendar.

The message is read by plain rules in the browser (`readMessage` in `app.js`): it's never sent or stored, and
no AI service is involved. Quick replies live in `state.quicks`, apart from the organizer's plan. Their links
are ordinary invites and replies marked `q: 1`, without the organizer's email. Someone in another time zone
sees each time in theirs too.

### Your invites

Every summons opened on a device is kept in a list, each with its own answer, so someone invited
to several plans (and organizing their own) can move between them. "Your invites" sits at the top of
your plan; an invite shows "Your other invites" under it. Each row says who it's from and whether you
answered, or that it was cancelled; **Answer** / **Change** opens it and **×** removes it (opening its
link again brings it back, answer and all). Invites drop off a week after their dates end. Everything
stays in the browser: no account, nothing stored on a server.

### Short links

Invites and replies used to carry everything in the link after `#`, which made them hundreds of
characters long, and Messages often stopped linking them partway. Now Mentat stores that part with
`api/link.php` and texts a short link, `mentat.lentil.red/?s=<12 characters>`,
which it expands when tapped. Stored links are deleted after 90 days. Links are made in the background
while you're on The Summoned (and while a friend fills in their answer), so a tap opens Messages at once;
if the service can't be reached within 5 seconds, the long link is sent instead. Long links still open as
before. `linkApi` in `config.js` points at it.

### Cancelling a plan

**Cancel this plan…** (bottom of The Gathering) calls it off. Friends who open their invite
afterwards see "Andrew cancelled this plan" instead of the blocks, and **Text everyone it's off**
opens a group message. **Un-cancel** brings it back. The status lives in
`api/status.php`: one small file per plan ID, holding only a
hash of the plan's secret key (kept in the organizer's browser and registered when the first
invite goes out), the status and when it changed. So a plan can only be cancelled from the
browser that organizes it. `statusApi` in `config.js` points at it.

### Optional: a copy in Google Sheets

Organizers who sign in with Google are offered, once, to **Save to Google Sheets**. It's opt-in
and Mentat works the same without it. When it's on, Mentat makes a spreadsheet in your own Drive
for each plan and rewrites it whenever an answer arrives or the plan changes. It has these tabs:

- **Best times**: the ranked blocks, who's free, busy or unknown.
- **Responses**: everyone on The Summoned, with status, when they were invited and answered,
  mobile, calendar email and how many blocks they're free for.
- **Grid**: every candidate block with the free count and Free/Busy per person.
- **Plan**: the plan's settings and when the sheet was last updated.

Mentat asks only for `drive.file`, so it can open the sheets it makes and nothing else in your
Drive. The sheet is private to you. Mentat has no backend, so it updates the sheet only while
you have it open and are signed in. Google sign-ins last about an hour, and **Update now** on
Projections catches up after that. Your browser stays the source of truth: edits made in the
sheet's own tabs are overwritten, so add your own tabs for notes. **Stop updating** leaves the
sheet in your Drive. A new plan gets a new sheet, and if you delete a plan's sheet, Mentat
makes a new one on the next update.

## Setup

### 1. Create a Google OAuth Client ID

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create (or pick) a project.
2. **APIs & Services → Library**: enable the **Google Calendar API**.
3. **APIs & Services → OAuth consent screen**: configure it. Choose **External**, or
   **Internal** for a Workspace-only tool. Add the scope
   `https://www.googleapis.com/auth/calendar.freebusy`, plus the non-sensitive `openid`,
   `.../auth/userinfo.email` and `.../auth/userinfo.profile`, which fill in names and emails
   when people sign in. While the app is in *Testing*,
   add each user under **Test users**.
   *(Optional, for **Save to Google Sheets**.)* Also enable the **Google Sheets API** in the
   Library and add the non-sensitive scope `https://www.googleapis.com/auth/drive.file`. It's
   only requested when an organizer turns the feature on.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized JavaScript origins: `https://<your-user>.github.io` (and
     `http://localhost:8000` for local testing)
   - No redirect URIs are needed.
5. *(Optional, for the **From Google** phone button.)* Enable the **People API** and add the
   scope `https://www.googleapis.com/auth/user.phonenumbers.read` to the consent screen. It's
   only requested when someone clicks that button. Google only returns a number that's on the
   person's Google profile (myaccount.google.com → Personal info), not the account's
   recovery number, so typing it in always works too.
6. Copy the client ID (`….apps.googleusercontent.com`). It isn't a secret: it's meant to be
   embedded in browser apps.

### 2. Deploy to GitHub Pages

1. In the repo, go to **Settings → Secrets and variables → Actions → Variables** and add a
   repository variable `GOOGLE_CLIENT_ID` with the client ID.
2. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Push to `main` (or run the *Deploy to GitHub Pages* workflow by hand). The site will be
   at `https://<your-user>.github.io/mentat/`.

### Run locally

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

Paste your client ID in **Settings** in the app, or put it in `config.js`. To look around
without Google, use **Settings → Load demo data**.

The **Settings** panel (client ID override, demo data, clear everything) only shows when
`config.js` has no client ID, as in a local copy. On the deployed site it's hidden; open
`…/mentat/#settings` to reach it anyway. **Start a new plan…** on The Gathering clears
everything either way.

## Notes and limits

- Google's free/busy API returns "notFound" for calendars you don't have access to. Use invite
  links for those people.
- Response links cover the plan's date range at the time they were made. Slots outside a
  person's range count as *unknown*, not free.
- Publishing the OAuth app to more than test users requires Google's verification, because
  calendar scopes are classed as sensitive.

## License

[MIT](LICENSE) © 2026 aswartzell. The license covers Mentat's code and original artwork
only. *Dune* and its names, characters and marks belong to their respective rights holders;
this is a fan-made tool, not affiliated with or endorsed by them, and the license grants no
rights to them.
