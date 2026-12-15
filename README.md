# Progress — Task & Reminder Board

A live task, Pomodoro, and schedule progress board with **Supabase cloud sync** and **Realtime updates** so your tasks stay in sync across desktop and phone.

## Features

- **Cloud Sync + Realtime (`Supabase`)**: Changes on your computer immediately appear on your phone (and vice versa).
- **Offline Cache & Auto-Resync**: Tasks are cached locally in `localStorage` so mobile loads feel instant, and the app automatically resyncs when you return from the background or reconnect.
- **Quick Timers & Pomodoro**: 1-click Focus Sprint, Short Break, Deep Work, Long Break, or custom live timers.
- **Interactive Calendar**: Filter tasks by day with active, overdue, and completed indicators.
- **Mobile / Home Screen Ready**: Responsive layout with web app manifest (`manifest.json`) for "Add to Home Screen" on iOS and Android.

## 1. Supabase Backend Setup

1. Open your Supabase project dashboard and go to **SQL Editor**.
2. Paste and run the contents of [`supabase/schema.sql`](supabase/schema.sql).
   - Creates the `public.tasks` table with the expected columns (`id`, `title`, `emoji`, `created_at`, `start_time`, `end_time`, `completed`, `progress_mode`, `manual_percent`).
   - Enables Row Level Security (RLS) with a policy for the publishable key.
   - Adds `public.tasks` to the `supabase_realtime` publication for live cross-device sync.
3. Verify `SUPABASE_URL` and `SUPABASE_KEY` in `index.html` match your project's **Settings → API** values.

## 2. Using the Website on Your Phone

Because this is a static site (`index.html` + `manifest.json`), you have two easy ways to use it on your phone:

### Option A: Host on GitHub Pages (recommended — works anywhere)
1. Merge this branch into `main` and push to GitHub.
2. In your GitHub repo, go to **Settings → Pages**.
3. Under **Build and deployment**, select **Deploy from a branch**, pick `main` and `/ (root)`, then click **Save**.
4. Open the published `https://<username>.github.io/<repo>/` URL on your phone.
5. Tap **Share → Add to Home Screen** (iOS Safari) or **⋮ → Add to Home screen** (Android Chrome) to use it like a native app.

### Option B: Local Network Preview (same Wi-Fi)
Run a quick local static server from this folder:
```bash
python -m http.server 8080 --bind 0.0.0.0
```
Then open `http://<your-computer-local-ip>:8080` on your phone while connected to the same Wi-Fi network.
