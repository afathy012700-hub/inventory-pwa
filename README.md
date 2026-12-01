# Inventory & Finance PWA — setup (about 15 minutes)

Your original app, now installable on Windows, Mac, Android and iPhone, working offline,
with automatic cloud sync between all devices.

## 1. Create the free cloud database (Supabase)
1. Sign up at supabase.com and create a new project.
2. Open **SQL Editor → New query**, paste the contents of `supabase-setup.sql`, click **Run**.
3. Open **Project Settings → API**, copy the **Project URL** and the **anon public key**
   into `config.js` (replace the two placeholders).
4. (Optional, simpler sign-up) **Authentication → Providers → Email**: turn off
   "Confirm email" if you don't want a confirmation email on sign-up.

## 2. Put the app online (HTTPS is required for install + offline)
Upload this whole folder to any static host. Easiest free options:
- **Cloudflare Pages / Netlify**: drag and drop the folder (Netlify Drop: app.netlify.com/drop).
- **GitHub Pages** or **Firebase Hosting**.

Then in Supabase: **Authentication → URL Configuration** → set **Site URL** to your app address
(needed for password-reset emails).

## 3. Install on each device
Open the app address, then:
- **Android / Windows / Mac (Chrome or Edge):** click the install icon in the address bar (or menu → Install app).
- **iPhone / iPad (Safari):** Share → **Add to Home Screen**.
- **Mac (Safari):** File → **Add to Dock**.

Open the app once while online so it can store everything for offline use.

## 4. Turn on sync
Tap the status badge (bottom-left) → create an account → sign in with the same account on every device.
On first sign-in, if the cloud already has data you'll be asked which copy to keep.

## How sync behaves
- Works offline; changes upload automatically about 1.5 seconds after each edit once online.
- Edits from another device arrive live, and on reconnect/focus.
- If two devices changed data without syncing, you choose which copy to keep; the replaced copy
  is stored on the device ("Restore previous copy").
- The background wallpaper image and notification sounds stay on each device (not synced).
- Manual JSON backup/restore is still available in the same window. Keep making occasional backups.

## Updating the app later
Re-upload the changed files. Bump `VERSION` in `sw.js` (e.g. `ledger-v2`) so devices refresh their stored copy.
