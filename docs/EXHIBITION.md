# TrustTrace at the exhibition (booth mode)

Everything runs on your Mac: the website, the server, the local blockchain and the
synthetic demo data. **No internet is needed** except for real Gmail emails.

## Every morning

1. In Finder, open the TrustTrace folder and double-click **Start TrustTrace.command**.
   (Or in Terminal: `cd ~/Downloads/TrustTrace && npm run booth`.)
2. Wait about a minute. Chrome opens TrustTrace on the Mac by itself.
3. Leave the Terminal window open (you can minimise it). It shows:
   - **On this Mac:** `http://localhost:3101`. This always works, even with no Wi-Fi.
   - **iPad / iPhone / guests' phones:** `http://192.168.x.x:3101`, plus a QR code they can scan.
   - **Apple devices, any network:** `http://<your-mac>.local:3101`.
4. In the evening, double-click **Stop TrustTrace.command** (or run `npm run booth:stop`).

The first time macOS asks to open a `.command` file, right-click it, choose **Open**,
then click **Open**.

## Guests on ANY internet (public link)

Double-click **Start TrustTrace (public link).command** (or `npm run booth:public`). TrustTrace then
also gets a temporary public address, e.g. `https://some-random-words.trycloudflare.com`. It comes
from a free Cloudflare Quick Tunnel, with no account, domain or payment. Any phone can open it on
mobile data or any Wi-Fi, and the QR codes, the QR page and emailed links use it automatically.

- **No time limit:** it works as long as TrustTrace runs. Stop TrustTrace and the link stops.
- **The address changes on every start.** The QR page updates by itself, so just show it again.
- **The Mac needs internet.** If the link drops, the Terminal window starts a new one by itself.
  Same-Wi-Fi access and `localhost` keep working regardless.
- **Anyone who has the link can open the demo** while it runs. They see synthetic data only, still
  need an account to sign in, and Developer Mode still needs your key. Wrong-password lock-outs are
  counted per guest, not shared.
- Live updates are not carried over the tunnel, so pages opened through the public link refresh
  every 30 seconds (or when the guest switches back to the tab) instead of instantly.
- Google sign-in does not work on the public link (Google needs a fixed, registered address), so
  guests use email sign-up there.
- Without the public-link launcher, no public link runs: the normal Start command closes any old one.

## Showing guests the QR code

Open **http://localhost:3101/booth** on the Mac (or run `npm run booth:qr`). It shows a big QR code
that updates by itself when the Wi-Fi changes. Turn the screen brightness up. Any phone camera can
scan it (iPhone or Android), and the phone must be on the same Wi-Fi as the Mac.

## Google sign-in at the booth

1. Run `node scripts/demo.mjs google-setup` once. It copies the two public Google client IDs from
   `.env`, reading only, and never changes it.
2. In <https://console.cloud.google.com/> → APIs & Services → Credentials → your **Web application**
   client → *Authorised JavaScript origins*, add `http://localhost:3101` → **Save**. Google can take
   from 5 minutes to a few hours to apply it.
3. Start with `npm run booth`. It shows "Google sign-in: on". It needs internet; with no internet it turns
   itself off.

Google allows web sign-in only on `localhost`. So **Continue with Google** works in Chrome on the Mac
and in the iPhone/iPad app. It does **not** work in a phone's browser opened through the Wi-Fi address,
so guests use email sign-up there.

## Switching Wi-Fi (home → campus → hotspot)

Just switch. Nothing needs restarting.

- The Mac's own browser uses `localhost`, which never changes.
- The Terminal window prints the new address within a few seconds.
- QR codes are always made with the Mac's *current* address, so guests' phones can open them.
- The iPhone/iPad app finds the Mac through its `.local` name, and if that fails, through the last addresses it learned.
- The blockchain runs only inside the Mac (127.0.0.1), so network changes don't affect it.

**Rule:** the iPad, and a guest's phone that scans a QR code, must be on the **same Wi-Fi or hotspot as the Mac**.

### If the iPad or phones can't connect on campus Wi-Fi

Many campus networks block devices from talking to each other. This is called "client isolation".
Test it by opening the address from the Terminal window in Safari on the iPad.

- If it doesn't load, put **the Mac and the iPad on your phone's hotspot**.
- If you use the hotspot, run the app on the iPad, not on the phone that makes the hotspot.
- Guests then scan the QR code with their own camera. Their phones also need to join the
  hotspot to open it, so for most guests, just show the result on the iPad or Mac.

## The iPhone/iPad app

Install or refresh it with the device connected by cable and unlocked:

```bash
cd ~/Downloads/TrustTrace && npm run booth:app
```

This builds the app pointed at `http://<your-mac>.local:3101/api` and installs it.

- **First launch after installing:** on the device, open Settings → General →
  VPN & Device Management → your Apple ID → **Trust**.
- **7-day limit:** with a free Apple developer account the app stops opening 7 days after
  installing. **Run `npm run booth:app` again the day before the exhibition.**
- If the app ever shows "Not connected", open Profile → Server and type the address from
  the Terminal window, adding `/api` (e.g. `http://192.168.1.5:3101/api`).

## Email at the booth

- Without Gmail set up, sign-up emails are **offline**. To see the link, run `node scripts/demo.mjs emails`
  in a second Terminal window.
- With Gmail set up (docs/EMAIL_SETUP.md), the launcher uses it automatically when the Mac has internet.
  Without internet, it falls back to offline and says so.
- The link in the email uses the Mac's Wi-Fi address. It opens on a guest's phone only while
  that phone is on the same network as the Mac.

## Safety notes

- Booth mode uses the isolated demo only: synthetic data, never the project `.env` or the real database.
- Other people on the same Wi-Fi can open the demo site. They see only synthetic data and need
  a normal account. Developer Mode still needs the key, and wrong guesses lock it.
- Never show `~/.trusttrace/demo-developer.key` on the screen.
