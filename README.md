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
- **Invite people whose calendars you can't see.** Click **Copy invite link** and send it.
  They open it, sign in, and click **Create my response link**. That link holds only their
  busy blocks for the plan's dates. They send it back and you paste it under **People**.
- **Pick a time.** The heatmap shows how many people are free in each slot. **Best times**
  ranks slots for your meeting length. **Add to Google Calendar** opens a pre-filled event
  with the attendees' emails.

Plans, people and response links are saved in your browser's `localStorage`.

## Setup

### 1. Create a Google OAuth Client ID

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create (or pick) a project.
2. **APIs & Services → Library**: enable the **Google Calendar API**.
3. **APIs & Services → OAuth consent screen**: configure it. Choose **External**, or
   **Internal** for a Workspace-only tool. Add the scope
   `https://www.googleapis.com/auth/calendar.freebusy`. While the app is in *Testing*,
   add each user under **Test users**.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized JavaScript origins: `https://<your-user>.github.io` (and
     `http://localhost:8000` for local testing)
   - No redirect URIs are needed.
5. Copy the client ID (`….apps.googleusercontent.com`). It isn't a secret: it's meant to be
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
