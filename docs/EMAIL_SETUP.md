# Sign-up emails: offline demo or real Gmail delivery

TrustTrace sends one email when someone signs up: a confirmation link that is valid for one hour and
works only together with the password chosen at sign-up. How that email is delivered depends on the
server:

| Mode | What happens | When to use |
| --- | --- | --- |
| **Offline** (demo default) | Nothing is sent. The email is saved on this computer in `~/TrustTrace_Demo_Data/Stage9C/data/outbox/`. The sign-up page says *"Offline demo: no email was sent"*. | FYP demo without internet or accounts |
| **Gmail** (optional) | The email is sent from **your Gmail account** to the real inbox of any address. The page says *"We sent an email…"*. | when testers should get real emails |

Gmail delivery uses Google's free SMTP service with an **App Password**. There is nothing to buy
and you don't need a domain. Gmail limits how many emails an account can send per day, which is
far more than a demo needs.

## Offline mode (no set-up)

Start the demo as usual (`node scripts/demo.mjs start`). After a sign-up, run:

```bash
node scripts/demo.mjs emails
```

It prints the latest saved emails with their links. Open the link and enter the same password.

## Gmail mode: one-time set-up (about 5 minutes)

### 1. Turn on 2-Step Verification

App Passwords exist only for accounts with 2-Step Verification:

1. Go to https://myaccount.google.com/security.
2. Open **2-Step Verification** and turn it on (phone or authenticator app).

### 2. Create an App Password

1. Go to https://myaccount.google.com/apppasswords. If the page says the setting isn't available,
   2-Step Verification is still off, or the account is a work/school account whose administrator
   disabled App Passwords.
2. Enter a name, e.g. `TrustTrace demo`, and press **Create**.
3. Google shows a **16-letter password** (four groups of four). It is shown only once and is not
   your normal Gmail password. Keep the window open for the next step.

### 3. Save it for the TrustTrace demo

```bash
cd ~/Downloads/TrustTrace
node scripts/demo.mjs gmail-setup
```

It asks for your Gmail address, then the App Password. Spaces are fine, and the password is not
shown as you type. It saves two files outside the project, readable only by you:

- `~/.trusttrace/gmail.json`, which holds your Gmail address;
- `~/.trusttrace/gmail-app-password`, which holds the App Password.

Nothing is written to `.env` or to the project. The password is never printed, logged or sent
anywhere except to Google's mail server (smtp.gmail.com, encrypted with TLS).

### 4. Send a test email

```bash
node scripts/demo.mjs gmail-test --to your.address@gmail.com
```

Check the inbox, and the **Spam** folder the first time.

### 5. Start the demo with real email

```bash
node scripts/demo.mjs stop
node scripts/demo.mjs start --background --email gmail
```

The start-up line and `node scripts/demo.mjs check` both say **email: REAL (Gmail)**. Without
`--email gmail` the demo stays offline.

## Changing or removing it

- **New App Password:** run `node scripts/demo.mjs gmail-setup --replace`.
- **Stop sending from the app:** revoke the App Password at
  https://myaccount.google.com/apppasswords and delete the two files in `~/.trusttrace/`
  (`gmail.json`, `gmail-app-password`). The offline demo keeps working.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `Sending failed: Email delivery failed.` | Wrong address or App Password, or the App Password was revoked. Run `gmail-setup --replace`. Your normal Gmail password never works here. |
| Sign-up says "We could not send the email" | Same as above, or no internet connection. The sign-up is cancelled cleanly; try again. |
| The email went to Spam | Mark it "Not spam". Messages come from your own Gmail address. |
| "can be read by other users" | Run `chmod 600 ~/.trusttrace/gmail-app-password`. |

## For a normal (non-demo) server

The server reads these settings, for example from a secret store on a host:

- `EMAIL_TRANSPORT=gmail`
- `GMAIL_USER=you@gmail.com`
- `GMAIL_APP_PASSWORD_FILE=/path/to/a/mode-600/file`
- `EMAIL_FROM` (optional)

Resend (`EMAIL_TRANSPORT=resend`) is still supported. Your existing `.env` was not changed; add
these only if you decide to.

## Limits

- Gmail's daily sending limit applies.
- Mail arrives from your personal Gmail address, which is fine for a demo but not for a public
  service. A public service needs a proper sending domain (for example through Resend), and
  buying a domain costs money.
