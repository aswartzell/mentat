# Mentat

*A human computer weighs every calendar and names the hour when all may gather.*

Find a meeting time that works for everyone, from their Google Calendar free/busy.
A static site with no backend that's ready for GitHub Pages. It's themed after the
mentats of Frank Herbert's *Dune*: sand-and-spice colors, dunes at dusk, and a blue
"everyone free" color for the best hours.

> A fan-made tool, not affiliated with or endorsed by the *Dune* rights holders.

## How it works

- **Sign in with Google.** Mentat asks only for the `calendar.freebusy` scope,
  so it sees when you're busy, never event titles or details. Sign-in happens in your
  browser with Google Identity Services, and the access token is never sent anywhere
  except Google.
- **Add people by email.** This works when their free/busy is visible to you, for example
  coworkers in the same Google Workspace, or calendars shared with you.
- **Invite people whose calendars you can't see.** Click **Copy invite link** or **Text invite**.
  Fill in your name, email and number under *Answer a Summons* first: the invite carries them.
  Invitees answer one of three ways:
  1. **Mark their free blocks (the default):** tap the blocks they could play and create a response
     link. No Google needed. Anything they don't mark counts as busy, and they show up tagged "by hand".
  2. **Fill in from Google Calendar:** sign in, then click **Create my response link**. The link holds
     only their busy blocks for the plan's dates.
     Either way, they send the link back and you paste it under *The Summoned*.
  3. **Share their calendar:** in Google Calendar settings, share their calendar's free/busy with
     your email ("See only free/busy"), then text you their Google email. You add that email under
     *The Summoned* and Mentat reads their free/busy directly. They never sign in to Mentat.
     Until they've shared, they show "Not shared with you yet".
- **Pick a time.** Choose which days of the week count (Saturday and Sunday by default, for
  game day) and how long the session runs (4 hours by default). Start times are either
  **fixed blocks** (by default 8am, 10am, 12pm, 2pm, 4pm and 6pm, which makes 8–12, 10–2, 12–4,
  2–6, 4–8 and 6–10) or **any time in a range**.
  The heatmap shows how many people are free in each slot, and **Mentat Projections** ranks
  the best windows.
- **Text the group.** Each person can add a mobile number when they answer a summons. It
  travels in their response link, or you can type numbers in with ☎ in the attendee list.
  **Text group** opens your phone's Messages app with everyone's numbers and a draft
  message, and **Text invite** does the same for the invite link. On a computer, use **Copy**.
  **From Google** fills in your number from your Google profile, if one is set there and the
  People API is turned on (see below).
- **Add to Google Calendar** opens a pre-filled event with the attendees' emails.

Plans, people and response links are saved in your browser's `localStorage`.

## Setup

### 1. Create a Google OAuth Client ID

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create (or pick) a project.
2. **APIs & Services → Library**: enable the **Google Calendar API**.
3. **APIs & Services → OAuth consent screen**: configure it. Choose **External**, or
   **Internal** for a Workspace-only tool. Add the scope
   `https://www.googleapis.com/auth/calendar.freebusy`, plus the non-sensitive `openid`,
   `.../auth/userinfo.email` and `.../auth/userinfo.profile`, which fill in each person's name and email
   when they sign in. While the app is in *Testing*,
   add each user under **Test users**.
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

## Notes and limits

- Google's free/busy API returns "notFound" for calendars you don't have access to. Use invite
  links for those people.
- Response links cover the plan's date range at the time they were made. Slots outside a
  person's range count as *unknown*, not free.
- Publishing the OAuth app to more than test users requires Google's verification, because
  calendar scopes are classed as sensitive.
