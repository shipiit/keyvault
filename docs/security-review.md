# KeyVault security review

| Item     | Value                                                                   |
| -------- | ----------------------------------------------------------------------- |
| Scope    | Whole repository: `src/`, `scripts/`, build configs, CI, manifest, docs |
| Revision | `26286d0` (`main` at the time of review), extension version `0.3.0`     |
| Method   | Source review, organised by trust boundary and attack class             |
| Profile  | Standard, single pass, documentation only — no code was changed         |
| Date     | 2026-12-01                                                              |
| Tracking | ISS-0086                                                                |

## 1. Summary

KeyVault's cryptography is sound. Every write gets a fresh 96-bit IV under
AES-GCM-256. The key comes from PBKDF2-SHA256 at 600,000 iterations with a
16-byte per-vault salt. A verifier record replaces any stored password hash.
The unlocked key is held only in `chrome.storage.session`, restricted to trusted
contexts. The extension-page message boundary rests on an unforgeable sender
origin. No web-accessible resources exist. Content scripts receive passwords
only from a narrow set of handlers.

The real weaknesses are in **autofill target matching**, the boundary
`SECURITY.md` names as in scope. A credential saved for `https://bank.example`
is filled without any user action into:

- `http://bank.example` (plain HTTP)
- `http://bank.example:8080` (any port)
- `https://anything.bank.example` (any subdomain)

On-load autofill is on by default, so either an active network attacker or
anyone who controls script on a subdomain can collect saved passwords without a
click. Separately, the background takes the page URL from the message body
rather than from the browser-supplied `sender`. That lets a compromised renderer
claim to be any site and collect every saved login.

Confirmed findings by severity:

| Severity      | Count | IDs                                             |
| ------------- | ----- | ----------------------------------------------- |
| Critical      | 0     | —                                               |
| High          | 0     | —                                               |
| Medium        | 4     | KV-01, KV-02, KV-03, KV-04                      |
| Low           | 7     | KV-05, KV-06, KV-07, KV-08, KV-09, KV-10, KV-11 |
| Informational | 3     | KV-12, KV-13, KV-14                             |

Section 5 lists eight further items that need validation outside the source.
They are not findings and carry no severity.

**Fix first:** KV-01 and KV-02. A small change to `src/core/url-match.js` and to
the `credentials/autofill` handler (exact scheme, host and port for unprompted
filling) closes both, and also removes the cross-site part of KV-05.

## 2. How the security model works

### 2.1 Components and trust levels

| Component                           | Runs in                               | Trust                                                                                 |
| ----------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------- |
| Service worker (`src/background/`)  | Extension origin                      | Trusted. Holds the key, decrypts, enforces policy.                                    |
| Popup and vault page (`src/ui/`)    | `chrome-extension://<id>/`            | Trusted. Receives full entries over messaging, never the key.                         |
| Content script (`src/content/`)     | Isolated world in every http(s) frame | Least trusted extension code. Shares a renderer process with the page.                |
| Web page                            | The page's own world                  | Untrusted. Cannot call `chrome.runtime` (there is no `externally_connectable`).       |
| Sync file, backup file, import file | User's disk or cloud folder           | Untrusted bytes. Sync and backup are authenticated by AES-GCM. Imports are plaintext. |
| GitHub releases API, HIBP range API | Network                               | Untrusted responses.                                                                  |
| WebAuthn platform authenticator     | OS                                    | Trusted to release PRF output only after user verification.                           |

### 2.2 Secrets and the master password

- **Master password.** Typed into the popup or vault page and sent to the
  worker in a `vault/create`, `vault/unlock` or `vault/changePassword` message.
  Those handlers accept extension pages only (`src/background/messages.js:194-227`).
  It must be at least 12 characters (`src/background/vault-service.js:39, 69-75`).
  It is never stored. Unlock is proved by decrypting a known verifier string
  (`src/core/seal.js:18, 61-72`).
- **Vault key.** Derived by `deriveKey` (`src/core/kdf.js:54-77`). An MV3 worker
  dies after about 30 s idle, so the key is exported and parked as base64 raw
  bytes in `chrome.storage.session` (`src/background/session-key.js:60-74`).
  It is re-imported as non-extractable on each read
  (`src/background/session-key.js:90-106`). Session storage is restricted to
  `TRUSTED_CONTEXTS`:
  - on every worker wake (`src/background/service-worker.js:32-37`);
  - before every unlock (`src/background/session-key.js:47-55`).

  Unlock fails closed on browsers that cannot apply that restriction
  (`src/background/browser-api.js:37-39`).

- **Locking.** `vault/lock` and the idle alarm both clear the session key
  (`src/background/auto-lock.js:63-68`). The default idle timeout is 15 minutes
  (`src/core/vault-data.js:5`). Session storage does not survive a browser restart.
- **Device unlock** (opt-in). A WebAuthn platform credential with the `prf`
  extension produces 32 bytes. These are stretched by PBKDF2 at 100k iterations
  with a per-record salt (`src/core/device-key.js:55, 69-77`). The result wraps
  the raw vault key, and the wrapped record is stored persistently in
  `chrome.storage.local` (`src/background/vault-service.js:218-234`).
  Changing the master password deletes the record
  (`src/background/vault-service.js:205`).
- **Pending credential.** A password submitted just before navigation is
  stashed for 60 s in session storage (`src/background/messages.js:68-77, 781-791`).
  It is cleared on first read (`src/background/messages.js:813`).

### 2.3 Encryption and storage

- `encrypt` always generates its own IV. Callers cannot supply one
  (`src/core/cipher.js:23-29`).
- All decryption failures collapse to a single `DecryptionError`
  (`src/core/cipher.js:43-55`).
- The vault document is `{version, kdf, verifier, data}`. It is stored under
  `keyvault.vault` in `chrome.storage.local`, never `storage.sync`. Each save
  first copies the previous document into `keyvault.vaultBackup`
  (`src/background/storage.js:1-3, 50-59`).
- Backups use a separate passphrase of at least 12 characters and a fresh
  KDF salt (`src/core/backup.js:24, 34-50`).
- Sync writes the same sealed document to a user-chosen file. It refuses to
  merge a file whose salt differs (`src/background/vault-service.js:339-350`).
  It keeps the last agreed state, still sealed, in `keyvault.syncBase`
  (`src/background/vault-service.js:24, 352-372`).

### 2.4 Message boundary

There is one `runtime.onMessage` router (`src/background/messages.js:1078-1083`).
Every handler declares `contentScript: true|false`. For `false` handlers,
`isTrustedSender` requires `sender.url` to start with
`chrome-extension://<own id>/` (`src/background/messages.js:136-142, 1062-1064`).

Content scripts can reach only these handlers:

- `credentials/forUrl` (metadata only, via `toSummary`)
- `credentials/fill`
- `credentials/autofill`
- `credentials/otp` (returns the code, never the secret)
- `credentials/stash`
- `credentials/pending`
- `credentials/shouldSave`
- `credentials/save`
- `ui/openVault`

All of them make their origin decision from `payload.url` (see KV-03).

### 2.5 Autofill and page interaction

- The content script runs in every http(s) frame (`src/manifest.json:40-48`).
- It stops in cross-origin child frames (`src/content/index.js:26-36, 427-429`).
- For the first 20 s it watches the DOM and fills the most recently used
  matching login into an empty form with no user action
  (`src/content/index.js:289-323, 386-410`).
- The inline menu and the save prompt are built with DOM APIs inside closed
  shadow roots (`src/content/inline-menu.js:128`, `src/content/save-prompt.js:220`).
- Auto-submit is per entry and off by default (`src/core/entry.js:123-125`).

### 2.6 Network

There are two requests, both HTTPS GETs with `credentials: 'omit'`:

- **Update check:** a daily GET to `api.github.com/repos/shipiit/keyvault/releases/latest`.
  Enabled by default (`src/core/vault-data.js:19`, `src/background/update-service.js:25, 56-63`).
- **Breach check:** a k-anonymity range query to `api.pwnedpasswords.com`.
  Off by default, and only on an explicit action
  (`src/background/breach-service.js:41-61`, `src/core/breach-check.js`).

`iamrraj.com` and `aftrdrk.dev` in `optional_host_permissions` are WebAuthn
relying-party IDs, not network endpoints (`src/ui/lib/webauthn.js:30-31`).

## 3. Confirmed findings

Each finding was traced in source at `26286d0`. Line numbers refer to that commit.

### KV-01 — Medium — HTTPS credentials are autofilled into HTTP pages and other ports, with no user action

**Where:**

- `src/core/url-match.js:49-67` (`toHostname` keeps only the hostname)
- `src/core/url-match.js:88-96` (`hostMatches`)
- `src/background/messages.js:839-877` (`credentials/autofill`)
- `src/content/index.js:289-323, 386-410` (on-load fill)
- `src/core/vault-data.js:8` (`autofillOnLoad: true`)

**What happens.** Matching compares only hostnames. Scheme and port are thrown
away. A check against the module (run with `node`, no network) gave:

```
entry urls ['https://bank.example']
https://bank.example/login   true
http://bank.example/login    true
http://bank.example:8080/    true
```

`credentials/save` deliberately stores the full origin, scheme and port included
(`src/background/messages.js:1032-1035`). Matching discards it.

**Why it matters.** Picture an attacker on the same Wi-Fi who can rewrite any
plain-HTTP response:

1. They redirect the victim's top-level tab to `http://bank.example/`.
2. They serve a login form there, along with script that reads it.
3. The content script fills the saved HTTPS password with no click.

The frame is top-level, so `isSafeFrame` does not help. This works for every
saved site that is not HSTS-preloaded or already HSTS-cached in that browser.
The README threat model lists "phishing sites trying to harvest autofilled
credentials" as protected against (`README.md:179-181`).

**Smallest fix.** In `entryMatchesUrl`, compare the page's origin with the
stored origin:

- Never match an `http:` page to an `https:` entry.
- Require equal ports when the entry stored one.

Add a regression test to `tests/core/url-match.test.js` with the three URLs
above.

### KV-02 — Medium — Any subdomain receives the parent site's password and TOTP code on page load

**Where:**

- `src/core/url-match.js:95` (`pageHost.endsWith('.' + entryHost)`)
- `src/background/messages.js:850-876` (autofill)
- `src/background/messages.js:897-912` (OTP)
- `src/content/index.js:289-323`

**What happens.** An entry saved for `example.com` matches every
`*.example.com` page. On-load autofill sends the password to the page with no
gesture, and `credentials/otp` sends the current TOTP code. The README says
"Autofill matches on the registrable domain" (`README.md:105`). The code
actually matches the saved host plus every name beneath it.

**Why it matters.** Several kinds of page can get script running on a subdomain:

- a stored XSS on `blog.example.com`;
- a dangling-DNS takeover of `promo.example.com`;
- a user-content host under the same parent.

Any of these collects the `example.com` password, plus a valid second factor,
as soon as the page renders a login form. The MutationObserver keeps trying for
20 s (`src/content/index.js:404-410`). The same rule lets the subdomain
overwrite the parent entry (KV-05).

**Smallest fix.** For unprompted fills (`credentials/autofill`,
`credentials/otp`), require an exact host match, plus scheme and port per KV-01.
Keep subdomain matches for fills the user starts from the inline menu or popup
(`credentials/fill`). Correct the README sentence.

### KV-03 — Medium — The background decides "which site is asking" from the message body, not from `sender`

**Where:** `src/background/messages.js:1065`

```js
return { ok: true, data: await handler.handle(message.payload ?? {}) };
```

`sender` is never passed to handlers. These handlers all read `payload.url`:

| Handler                  | Lines                                 |
| ------------------------ | ------------------------------------- |
| `credentials/forUrl`     | `src/background/messages.js:720-723`  |
| `credentials/fill`       | `src/background/messages.js:736-761`  |
| `credentials/stash`      | `src/background/messages.js:781-790`  |
| `credentials/pending`    | `src/background/messages.js:803-818`  |
| `credentials/autofill`   | `src/background/messages.js:839-877`  |
| `credentials/otp`        | `src/background/messages.js:891-913`  |
| `credentials/shouldSave` | `src/background/messages.js:946-975`  |
| `credentials/save`       | `src/background/messages.js:994-1043` |

The content script fills `payload.url` from `window.location.href`
(`src/content/index.js:71, 109, 252, 307, 354, 417`).

**What happens.** Several comments say the background re-checks the origin
"rather than trusted from the caller":

- `src/content/index.js:7-8`
- `src/content/index.js:69-70`
- `src/background/messages.js:731-734`
- `src/background/messages.js:799-801`

The check does run, but on a URL the caller chose. Chrome's extension security
guidance treats content-script messages as potentially attacker-crafted,
because a content script shares a renderer process with the page.

**Why it matters.** Normally a page's own script cannot reach
`chrome.runtime.sendMessage`, so this cannot be exploited from page JavaScript
alone. A compromised renderer, however, can send
`credentials/autofill {url: "https://<any site>"}` in a loop and receive every
saved login password. It can also get TOTP codes and write entries under any
origin. That defeats the per-site isolation Chrome's Site Isolation is meant to
provide. The precondition (a renderer exploit) is uncommon; the impact is the
whole login vault.

**Smallest fix.**

1. Pass `sender` into `handle(payload, sender)`.
2. In each content-script handler, derive the page URL from `sender.url`, or
   from `sender.origin` (Chrome ≥ 80, so available at the manifest minimum of 116).
3. Either ignore `payload.url` or reject when it disagrees.
4. Also reject `sender.frameId !== 0` unless the frame's origin equals
   `sender.tab.url`'s origin. `isSafeFrame` is then no longer the only frame
   check.
5. Update the tests in `tests/background/messages.test.js` that pass `PAGE`
   senders to assert the mismatch case.

### KV-04 — Medium — Device unlock is bound to hard-coded third-party domains, so whoever controls them can obtain the unwrap secret

**Where:**

- `src/ui/lib/webauthn.js:17-31` (`RP_DOMAINS = ['iamrraj.com', 'aftrdrk.dev']`)
- `src/ui/lib/webauthn.js:53-57` (`residentKey: 'required'`)
- `src/ui/lib/webauthn.js:203-217` (PRF evaluation)
- `src/core/device-key.js:52` (`PRF_SALT` is a public constant)
- `src/manifest.json:34-38`

**What happens.** A WebAuthn credential is scoped to its RP ID. Any web page
served from `https://iamrraj.com` can therefore call `navigator.credentials.get`
with:

- `rpId: 'iamrraj.com'`;
- no `allowCredentials` (the credential is discoverable);
- the public salt `keyvault.device-unlock.v1`.

After one biometric or device-PIN prompt, that page receives the same PRF
output KeyVault uses. The code comment says the RP ID must be "a domain the user
controls" (`src/ui/lib/webauthn.js:21-22`). The two shipped domains belong to
the project author, not to the user.

**Why it matters.** `device-key.js:32-35` promises that "a copied vault file
cannot use" the wrapped key. Suppose an attacker controls either domain, by
compromise or by an expired registration. If they also obtain the browser
profile's `chrome.storage.local` data (stolen disk, profile backup, malware with
file read), they need only one approved passkey prompt on their site. That gives
them the PRF output, and so the vault key, without the master password. Without
device unlock, the same profile copy is useless to them.

**Smallest fix.** Pick one:

- Have the user supply an RP domain they actually control.
- Require a high-entropy, per-device PRF salt stored with the wrapped record
  (`device-key.js` and `webauthn.js`). Someone with only the domain then cannot
  reproduce the evaluation. They would also need the local record, but in that
  case they need the record **and** the authenticator, not the domain **and**
  the record.

The second option is the smaller change. Also document in the opt-in text that
the credential is registered under the named domain.

### KV-05 — Low — A subdomain or HTTP page can overwrite the parent entry's password and TOTP secret through the save prompt

**Where:**

- `src/background/messages.js:1005-1024`: matching existing entries with
  `entryMatchesUrl`
- `src/background/messages.js:1011-1013`: `totpUri` applied even when the entry
  already has a secret
- `src/content/qr-scan.js:46-55`: attribute scan over every `[value]` and
  `[href]`, hidden inputs included
- `src/content/save-prompt.js:295`: TOTP checkbox pre-checked
- `src/content/save-prompt.js:341`: Enter saves
- `src/content/save-prompt.js:363`: Save button auto-focused
- `src/content/index.js:132, 172-178`

**What happens.** A page on `evil.example.com` (or on `http://example.com`)
submits a form with the victim's username and an attacker-chosen password. It
also includes a hidden `<input value="otpauth://…">`. `credentials/save` finds
the `example.com` entry through subdomain matching and offers **Update**, with
"Also save the two-factor code" already ticked. Save has focus and Enter
confirms, so the user can approve with a stray keypress.

**Why it matters.** The parent entry's password is replaced. The old one stays
in `passwordHistory` (`src/core/entry.js:167-175`). The TOTP secret, however, is
replaced with no history, so the user loses their real second factor in the
vault.

**Smallest fix.**

- Update an existing entry only on exact origin equality. Never overwrite a
  non-null `totp` from a content script.
- Leave the TOTP checkbox unchecked.
- Don't auto-focus Save.
- Search only `innerText` for `otpauth://`, which matches the function's own
  comment at `src/content/qr-scan.js:34-36`.

### KV-06 — Low — The "fillable" check accepts effectively invisible fields

**Where:** `src/content/field-detector.js:74-94`

**What happens.** A field is rejected only for `display:none`,
`visibility:hidden`, `opacity === '0'` exactly, or `aria-hidden="true"`. Fields
with any of the following are filled:

- `opacity:0.01`;
- off-screen positioning;
- 1×1 px size or `clip-path`;
- coverage by another element;
- a transparent ancestor (computed opacity does not inherit).

**Why it matters.** It makes KV-01 and KV-02 silent: the user sees no filled
form. It also allows HTML-only injection on the real origin, with no script, to
place an invisible form whose `action` points elsewhere. The impact is limited,
because auto-submit is off by default.

**Smallest fix.** For on-load fills, require all of:

- a non-zero `getBoundingClientRect()` inside the viewport;
- no ancestor with opacity below a threshold;
- `elementFromPoint` at the field centre returning the field itself.

### KV-07 — Low — Whoever holds the sync file can roll entries back to an older state

**Where:**

- `src/core/sync-merge.js:67-75` (`changed` uses `!==` on `rev`)
- `src/core/sync-merge.js:146-150`
- `src/background/vault-service.js:342-355`

**What happens.** A side counts as "changed" when its `rev` merely differs from
the base, including when it is lower. Take a party with write access to the
sync folder (a cloud provider or a shared drive) but not the key:

1. They keep an old copy of the file.
2. After the user rotates a password, or trashes an entry, they put the old
   copy back.
3. On the next sync, the old entries count as "remote changed" and replace the
   newer local ones.
4. A trashed entry comes back, because the older copy has no `deletedAt`.

AES-GCM blocks forgery but not replay.

**Why it matters.** It is an integrity violation by a party the design says
"sees ciphertext". The practical damage is limited: reverted passwords, and
resurrected entries the user deleted.

**Smallest fix.**

- Treat a side as changed only when `rev` is greater than the base's `rev`.
  Report a side whose `rev` is lower as a rollback.
- Also store a monotonically increasing document counter inside the sealed
  data, and refuse a remote document older than the base.

### KV-08 — Low — Changing the master password leaves copies of the vault sealed under the old one

**Where:**

- `src/background/vault-service.js:187-206`
- `src/background/storage.js:50-59`
- `src/background/vault-service.js:326, 372`

**What happens.**

- `storage.save` rotates the old-password document into `keyvault.vaultBackup`,
  where it stays until the next write.
- `keyvault.syncBase`, which is sealed under the old key, is never replaced.
  Every later sync fails the salt check
  (`src/background/vault-service.js:342-346`), so nothing ever rewrites it.

**Why it matters.** A user who changes the master password because it leaked
still has a full copy of the vault on disk that opens with the leaked password.

**Smallest fix.** In `changeMasterPassword`:

- remove `keyvault.syncBase`;
- write the new document into the backup slot as well, or clear it.

Tell the user that existing sync files and backups still open with the old
password.

### KV-09 — Low — Clipboard auto-clear ignores the user's setting, and does not run from the popup

**Where:**

- `src/ui/lib/messaging.js:236-244`
- `src/ui/vault/Settings.jsx:114-131`
- `src/ui/components/EntryRow.jsx:25`

**What happens.**

- `copyWithAutoClear` always uses its 30 s default. No caller reads
  `settings.clipboardClearSeconds`, so the "Clear the clipboard after" select
  has no effect.
- The clear runs on a `setTimeout` inside the copying page. The popup's copy
  buttons (`EntryRow`) lose that timer when the popup closes, which it usually
  does at once. The code comment admits this (`messaging.js:240-241`).

**Why it matters.** A copied password from the popup can stay on the clipboard
indefinitely, while the settings screen promises otherwise.

**Smallest fix.** Pass the setting through, and run the clear from a context
that outlives the popup. For example, ask the worker to schedule it with
`chrome.alarms` and use an offscreen document with the `CLIPBOARD` reason.
Alternatively, change the settings text so it does not promise a clear from the
popup.

### KV-10 — Low — Page activity keeps the vault unlocked

**Where:**

- `src/background/messages.js:753, 863, 1023, 1041` (`autoLock.touch()`)
- `src/background/auto-lock.js:48-55`

**What happens.** Each fill, on-load autofill or save from a content script
restarts the idle timer. A page that reloads itself, or a login page left open
that re-renders, resets the timer every time it is filled.

**Why it matters.** The idle lock exists to protect "a stranger at your
unattended unlocked browser" (`README.md:179-181`). Page-initiated events are not
user activity, yet they keep the vault unlocked indefinitely.

**Smallest fix.** Call `autoLock.touch()` only from trusted-sender handlers, or
only for fills the user explicitly requested.

### KV-11 — Low — The security documentation misstates the network behaviour and the permission gate

**Where:**

- `SECURITY.md:16-21`
- `INSTALL.md:231-233`
- `README.md:129-130, 164-166`
- `src/ui/vault/Settings.jsx:140`
- `src/background/breach-service.js:4`
- `src/manifest.json:34-38`

**What happens.**

- `SECURITY.md` and `INSTALL.md` say the extension "makes no network requests
  by default". In fact the update check is on by default
  (`src/core/vault-data.js:19`) and contacts `api.github.com` daily. The README
  table (`README.md:97`) is correct.
- `SECURITY.md:21` and `README.md:164-166` say breach checking is gated by an
  optional host permission that "Chrome only grants when you switch the feature
  on". Nothing in `src/` ever calls `chrome.permissions.request` for
  `api.pwnedpasswords.com`. The only call is for RP domains
  (`src/ui/lib/webauthn.js:46`). `api.github.com` is not declared at all. Both
  fetches therefore depend on the server's CORS response, not on a permission
  the user can grant or revoke.
- `SECURITY.md:16` says the derived key is never persisted. Device unlock
  persists a wrapped copy, by design and as an opt-in.
- The settings hint says autofill runs "when exactly one matches"
  (`Settings.jsx:104`). The handler fills the most recently used of several
  (`messages.js:849-855`).

**Why it matters.** Users and reviewers make trust decisions from `SECURITY.md`.
A stated control that does not exist (the permission gate) is itself a security
defect.

**Smallest fix.** Correct the four documents and the two UI strings. If the
permission gate is wanted:

- request `https://api.pwnedpasswords.com/*` from the breach toggle's `onChange`
  (a user gesture);
- check `chrome.permissions.contains` before fetching;
- declare `https://api.github.com/*` as optional and gate it the same way.

### KV-12 — Informational — The update banner renders an unvalidated URL from the GitHub response

**Where:**

- `src/background/update-service.js:93`
- `src/ui/vault/UpdateBanner.jsx:69-72`

`html_url` is used as an `href` if it is any string. The MV3 extension-page CSP
(`script-src 'self'`, `src/manifest.json:24-26`) blocks `javascript:` URLs, and
an attacker would need to control GitHub's API response. The worst realistic
outcome is a convincing "new version" link pointing anywhere. **Fix:** accept it
only if it starts with `https://github.com/shipiit/keyvault/releases/`.

### KV-13 — Informational — The development mock ships in the production bundle

**Where:**

- `src/ui/lib/messaging.js:10` (static import)
- `src/ui/lib/dev-mock.js:82-84` (runtime gate)

The mock vault is inert inside the extension, because `chrome.runtime.sendMessage`
exists there. Its demo data and fake unlock handler are nonetheless in `dist/ui`.
**Fix:** guard it with `import.meta.env.DEV` and load it with a dynamic import,
so Vite drops it from the build.

### KV-14 — Informational — KDF parameters are taken from the stored document with no floor

**Where:**

- `src/core/seal.js:54-59, 148-167`
- `src/background/vault-service.js:134-139`
- `src/core/kdf.js:29-31`

`unlockVault` accepts any `hash` and any `iterations ≥ 1` from the document. No
path was found that lets an attacker substitute a document the user will unlock:

- the local vault is written only by the worker;
- sync keeps the local `kdf`;
- backups only contribute entries.

So this is not exploitable today. **Fix:** reject `iterations < 600000` and any
hash other than `SHA-256` in `assertValidDocument`, so that a future import path
cannot downgrade the work factor.

## 4. Smallest-fix checklist

| ID    | Change                                                                                                   |
| ----- | -------------------------------------------------------------------------------------------------------- |
| KV-01 | `url-match.js`: match scheme and port, never `http` for an `https` entry                                 |
| KV-02 | `messages.js` autofill/otp: exact-host only; subdomains only for user-initiated `credentials/fill`       |
| KV-03 | `messages.js` router: pass `sender`, derive URL from `sender.url`/`sender.origin`, check `frameId`       |
| KV-04 | `device-key.js`/`webauthn.js`: per-device random PRF salt stored with the record, or user-owned RP ID    |
| KV-05 | `messages.js` save: exact origin for updates, never replace existing `totp`; un-tick and un-focus prompt |
| KV-06 | `field-detector.js`: geometry, ancestor-opacity and hit-test checks before on-load fill                  |
| KV-07 | `sync-merge.js`: `rev >` not `!==`; sealed document counter                                              |
| KV-08 | `vault-service.js` `changeMasterPassword`: clear `syncBase` and the backup slot                          |
| KV-09 | Use `clipboardClearSeconds`; clear from a context that outlives the popup                                |
| KV-10 | Only trusted or user-initiated actions call `autoLock.touch()`                                           |
| KV-11 | Correct `SECURITY.md`, `INSTALL.md`, `README.md`, Settings text; or implement the permission gate        |
| KV-12 | Allow-list the release URL prefix                                                                        |
| KV-13 | Dev-only dynamic import of `dev-mock.js`                                                                 |
| KV-14 | KDF parameter floor in `assertValidDocument`                                                             |

## 5. Needs validation

These depend on facts outside the repository or on browser behaviour that was
not executed. They have no severity.

1. **Whether passkeys sync off the device.** `residentKey: 'required'` plus
   `authenticatorAttachment: 'platform'` (`src/ui/lib/webauthn.js:53-57`) may
   put the credential in Google Password Manager or iCloud Keychain, depending
   on OS and Chrome version. Both sync passkeys across devices. If so, the PRF
   secret is available on every synced device, and "bound to this device"
   (`src/core/device-key.js:28-35`) does not hold.
   - _Check:_ enrol on a test profile, then look for the passkey in
     `chrome://password-manager/passwords` and in the OS keychain.
2. **Reverse tab-nabbing from "Open website".**
   `window.open(entry.urls[0], '_blank')` (`src/ui/vault/ItemDetail.jsx:347`)
   omits `noopener`, unlike the anchor next to it. The opened site may be able
   to navigate the vault tab through `window.opener`.
   - _Check:_ in a local test, open a page from the vault that runs
     `opener.location = 'https://example.org'`, and see whether Chrome navigates
     the extension tab.
   - _Fix either way:_ pass `'noopener,noreferrer'`, as `ChangePasswordCard.jsx:92`
     already does.
3. **Entry and custom-field URLs with non-web schemes.** `createEntry` stores
   `urls` unvalidated (`src/core/entry.js:116`), and these become `href`
   values (`ItemDetail.jsx:355`, `CustomFieldsPanel.jsx:112`). The MV3 CSP
   should block `javascript:` navigation from extension pages.
   - _Check:_ import a CSV row with `javascript:alert(1)` as the URL, then click
     it in a local build.
4. **CORS from the worker without host permissions.** Confirm whether
   `api.github.com` and `api.pwnedpasswords.com` (with the `Add-Padding`
   preflight) answer a `chrome-extension://` origin. This decides whether
   KV-11's permission gate is only undocumented or entirely absent.
5. **Ownership and renewal of `iamrraj.com` and `aftrdrk.dev`.** This decides
   how exposed KV-04 is in practice.
6. **Release integrity.** `.github/workflows/ci.yml` has no release, signing or
   provenance job. Things to confirm on GitHub:
   - branch protection on `main`;
   - who can publish Releases;
   - how release zips are built (`scripts/package.js` uses system `zip`, which
     is not reproducible);
   - who holds the private key behind the manifest `key` (`src/manifest.json:5`).
7. **Current dependency advisories.** `npm audit` needs the network and was not
   run. CI runs it at `--audit-level=moderate` (`.github/workflows/ci.yml:37`).
   Runtime dependencies are `preact` and `jsqr`, both bundled into `dist/ui`.
8. **Field classification controlled by the page.** `classifyPasswordField`
   trusts the page's `autocomplete` and `name` (`src/content/field-detector.js:151-158`).
   A page could label a "new password" field as current, so that a saved
   password is filled into a change-password or sign-up flow. Whether that gives
   anything beyond KV-02 needs a runtime test.

## 6. What is done well

- **No caller can supply an IV:** GCM nonce reuse is ruled out by construction
  (`src/core/cipher.js:23-29`).
- **Uniform decryption errors:** every failure is one generic error with the
  cause attached (`src/core/cipher.js:43-55`).
- **Verifier instead of a password hash:** the two stages also tell "wrong
  password" apart from "damaged data" (`src/core/seal.js:61-80`).
- **Fresh salt on master-password change** (`src/background/vault-service.js:197`).
- **The device-unlock record is dropped on re-key**
  (`src/background/vault-service.js:205`).
- **Unbiased randomness:** rejection sampling
  (`src/core/random.js:30-47`) and `crypto.getRandomValues` everywhere.
- **Session key restricted to trusted contexts:** applied on every wake, and
  unlock refuses to proceed on browsers that cannot apply it
  (`src/background/session-key.js:47-55`, `src/background/service-worker.js:32-47`).
- **Trusted-sender check on an unforgeable origin**, with tests for other
  extensions and for tabbed extension pages
  (`src/background/messages.js:136-142`, `tests/background/messages.test.js:64-95`).
- **Separate data shapes for each boundary:** content scripts get `toSummary`
  (no password, notes or TOTP secret); extension pages get `toListItem`
  (`src/background/messages.js:91-108, 154-162`). OTP fills return the code,
  never the secret (`src/background/messages.js:905-912`).
- **Only live login entries reach a page:** trashed, archived and non-login
  items are never offered (`src/core/url-match.js:105-121`).
- **Label-boundary matching:** this defeats `bank.com.evil.co` and
  `evilbank.com`, and non-web schemes are rejected (`src/core/url-match.js:62-66, 95`).
- **Cross-origin child frames never autofill** (`src/content/index.js:26-36`).
- **No HTML injection in content UI:** closed shadow roots built with
  `textContent` only (`src/content/save-prompt.js:220`,
  `src/content/inline-menu.js:128`). No `innerHTML` anywhere in `src/`.
- **The printable kit escapes all interpolated values** and contains no secret
  unless the user types it in (`src/ui/lib/printable-kit.js:32-37`,
  `src/core/recovery-kit.js`).
- **Auto-submit is opt-in per entry and strictly `=== true`**, and is never set
  on page-created entries (`src/core/entry.js:121-125`,
  `src/background/messages.js:1027-1039`).
- **Search excludes secrets**, which avoids a guessing oracle
  (`src/core/vault-data.js:137-175`).
- **Breach check:** SHA-1 is computed locally; only a 5-hex prefix is sent,
  with `Add-Padding`, no cookies, no cache and no referrer; a failure reads as
  "unknown", never "safe" (`src/core/breach-check.js`,
  `src/background/breach-service.js:41-75`).
- **Minimal manifest:** `storage`, `alarms`, `activeTab` only; no install-time
  host permissions; no `web_accessible_resources` or `externally_connectable`;
  a strict extension-page CSP. A test enforces all of this
  (`tests/background/manifest.test.js`).
- **Supply chain:** two runtime dependencies. All 442 lockfile entries resolve
  to `registry.npmjs.org` with integrity hashes. The only install scripts are
  `fsevents` (an optional macOS dev dependency). CI runs with
  `permissions: contents: read`, `npm ci` and `npm audit`.

## 7. What was not covered

- **No dynamic testing.** The extension was not loaded in a browser.
  - The only code executed was one call into the pure `src/core/url-match.js`
    module, which produced the KV-01 output.
  - None of the Section 5 behaviours were exercised.
- **Not reviewed line by line:**
  - most presentational components in `src/ui/vault/`;
  - `src/core/password-strength.js`, `generator.js`, `security-score.js`,
    `ssh-key.js`, `api-credential.js` and `two-factor-sites.js`, beyond their
    use of `random.js` and the message boundary;
  - `src/ui/lib/qr-decode.js` and the bundled `jsqr` decoder applied to page
    images.
- **Not reviewed at all:**
  - `docs/index.html` (the project web page);
  - the design notes in `docs/design/`, which describe features not yet built
    (travel mode, encrypted sync phase two);
  - the end-to-end tests.
- **Outside the threat model:** the OS, other extensions, physical access, and
  Firefox (unsupported, per `src/background/browser-api.js:4-10`).
- **Method gaps:**
  - `npm audit` and other dependency CVE lookups were not run.
  - The audit workflow's helper scripts (`validate-findings.cjs`,
    `validate-coverage-ledger.cjs`) are not installed here and were not run.
  - The request was for one document, so no separate `findings.json` or
    coverage ledger was produced.
  - Findings were confirmed by a second read of the cited source, not by a
    separate verifier pass.
  - No earlier audit exists to compare against. This is one pass, and it does
    not claim to have exhausted the codebase.
