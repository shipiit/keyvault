# Security review — KeyVault 0.3.0

- **Status:** complete for the areas listed under Scope; gaps are listed under
  Not checked.
- **Commit reviewed:** `26286d0` (`main`), clean worktree.
- **Issue:** ISS-0097.
- **Method:**
  - Source review of the JavaScript, HTML and manifest under `src/`, plus
    `scripts/`, `.github/` and the lockfile, split into six areas.
  - Each finding was re-read against the source by someone other than the
    person who first reported it.
  - Where a claim could be settled without a browser, it was reproduced
    locally with Node, against the real modules and the repository's own
    `tests/helpers/fake-chrome.js`.
  - No deployed system, store listing or network endpoint was contacted.

---

## Summary

**Verdict:** the cryptography is sound. Key derivation, AES-GCM, randomness,
session-key custody and the privileged message handlers hold up. The weak
point is **autofill**: when the extension decides a page may receive a
password, it compares hostnames only. It ignores scheme and port, accepts
any subdomain, and trusts a URL the content script supplies rather than the
one Chrome attests. With autofill on load enabled by default, a network
attacker on plain `http://` can collect saved HTTPS passwords with no user
action.

| Severity | Count |
| -------- | ----- |
| Critical | 0     |
| High     | 1     |
| Medium   | 6     |
| Low      | 14    |
| Info     | 9     |

Confirmed means traced end to end in source, and reproduced locally where
marked. Unconfirmed means the source path is real but a browser behaviour the
repository cannot show decides the outcome.

---

## Scope

| Area                    | Files                                                                                                                                   | What was checked                                                                                                                                                                                                                                               | Result                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Key derivation          | `src/core/kdf.js`                                                                                                                       | PBKDF2-SHA256 at 600,000 iterations, 16-byte CSPRNG salt per vault, base key and derived key non-extractable by default                                                                                                                                        | Clean                                                                                                  |
| Encryption              | `src/core/cipher.js`, `src/core/seal.js`                                                                                                | AES-GCM-256, a fresh 12-byte random IV per call that callers cannot supply, no plaintext fallback, a GCM-authenticated verifier instead of a stored hash                                                                                                       | Clean; KDF parameters read from a document are not bounded (L7)                                        |
| Randomness              | `src/core/random.js`, `src/core/generator.js`                                                                                           | `crypto.getRandomValues` everywhere, rejection sampling in `randomInt`, Fisher–Yates shuffle; no `Math.random` anywhere in the repo                                                                                                                            | Clean; weak default passphrase length (I4)                                                             |
| Unlock and session key  | `src/background/vault-service.js`, `src/background/session-key.js`, `src/background/service-worker.js`, `src/background/browser-api.js` | Key parked as raw bytes in `chrome.storage.session`; `TRUSTED_CONTEXTS` set on every worker wake and fail-closed when unsupported; lock wipes it; 12-character minimum password                                                                                | Clean for custody; findings M5, L1, L2, L10, L11                                                       |
| Auto-lock               | `src/background/auto-lock.js`                                                                                                           | Uses `chrome.alarms`, which survives worker termination; lock clears the session key                                                                                                                                                                           | Clean timer; pages can keep it alive (L5); UI keeps plaintext after it fires (M5)                      |
| At-rest storage         | `src/background/storage.js`, `chrome.storage.local` keys                                                                                | The vault document holds only KDF parameters, the verifier and ciphertext: no titles, URLs or counts. The device-unlock record is wrapped. The sync base is sealed.                                                                                            | Clean; stale old-password copies (L2)                                                                  |
| Device unlock           | `src/core/device-key.js`, `src/ui/lib/webauthn.js`, `src/ui/vault/DeviceUnlock.jsx`                                                     | Platform authenticator, `userVerification: 'required'` on create and get, PRF output ≥ 32 bytes, AES-GCM wrap, unwrapped key checked against the vault before use                                                                                              | Finding M4 (relying-party domains)                                                                     |
| Backup and recovery kit | `src/core/backup.js`, `src/core/recovery-kit.js`, `src/ui/lib/printable-kit.js`                                                         | Passphrase-sealed with the default KDF; only `createdAt` and `entryCount` in the clear; the kit holds 32 bits of SHA-256(salt) only; the printable HTML escapes every value                                                                                    | Clean; version guard is loose (I5)                                                                     |
| Sync                    | `src/core/sync-merge.js`, `src/ui/lib/sync-file.js`, `vault-service.js#syncWith`                                                        | The file must open under the local key and match the vault's salt; the merge never drops an entry because it is missing from one side                                                                                                                          | Finding M3 (rollback)                                                                                  |
| Message boundary        | `src/background/messages.js` (all 42 handlers)                                                                                          | Every handler that reads or changes the vault, settings, backups or devices is `contentScript: false`, gated by an extension-origin `sender.url` check. No `onMessageExternal`/`onConnectExternal`; no `externally_connectable`; no `web_accessible_resources` | Privileged handlers clean; the nine content-script handlers trust `payload.url` (M1)                   |
| URL matching            | `src/core/url-match.js`                                                                                                                 | Label-boundary suffix match defeats `bank.com.evil.co`; `javascript:`, `data:`, `blob:`, `file:` rejected; only live, unarchived `login` entries offered                                                                                                       | Scheme, port and subdomain not enforced (H1, M2)                                                       |
| Content scripts         | `src/content/*.js`                                                                                                                      | Cross-origin and sandboxed frames exit early; closed shadow roots for menu and prompt; no `innerHTML`; no `postMessage` listeners; only metadata reaches the menu                                                                                              | Findings H1, M2, M6, L3, L5, L8, L9, L12                                                               |
| Extension-page UI       | `src/ui/**`                                                                                                                             | CSP `script-src 'self'`; no `dangerouslySetInnerHTML`, `eval`, `new Function`, string timers; the single `document.write` is fully escaped                                                                                                                     | No script-injection path found; findings M5, L6, L13, L14, I8, I9                                      |
| Network                 | `src/background/breach-service.js`, `src/core/breach-check.js`, `src/background/update-service.js`                                      | Breach check: 5-character SHA-1 prefix, `Add-Padding`, `credentials: 'omit'`, `no-referrer`, off by default, "unavailable" never reported as "safe". Update check: fixed HTTPS URL, no version or ID sent, nothing downloaded                                  | Behaviour clean; documentation contradicts it (L4)                                                     |
| Manifest                | `src/manifest.json`                                                                                                                     | `storage`, `alarms`, `activeTab`; empty `host_permissions`; `key` is a public key                                                                                                                                                                              | Content script on all frames (accepted, guarded client-side only, M1); unused optional permission (I1) |
| Build and release       | `scripts/*.js`, `vite*.config.js`                                                                                                       | No remote content, no sourcemaps, `package.js` uses fixed arguments                                                                                                                                                                                            | Dev mock ships but cannot activate (I2); `npx` may fetch (I3)                                          |
| CI                      | `.github/workflows/ci.yml`                                                                                                              | `push`/`pull_request` (not `pull_request_target`), `contents: read`, no secrets, `npm audit` job                                                                                                                                                               | Clean; actions pinned by tag, not SHA (hardening)                                                      |
| Dependencies            | `package.json`, `package-lock.json`                                                                                                     | All 442 `resolved` URLs on `registry.npmjs.org`; no git or `file:` deps; install scripts only in dev-only macOS `fsevents`. Runtime: `preact` 10.29.8, `jsqr` 1.4.0                                                                                            | No known-bad version recognised offline (see Not checked)                                              |
| Secrets in repo         | whole tree and git history                                                                                                              | No keys, tokens or `.env`/`.pem` files; history matches are detector prefixes and test fixtures                                                                                                                                                                | Clean; `.gitignore` lacks `.env*` (hardening)                                                          |

---

## Findings

Severity follows the attacker's real starting point. "Matching page" means a
page whose host the extension considers a match for a saved entry. Today that
includes `http://`, any port and any subdomain (H1, M2).

### H1 — HTTPS credentials are autofilled into plain-`http://` pages, and pages on any port, with no user action

- **Severity:** High. **Status:** confirmed, reproduced locally. **Tracked:**
  ISS-0090 (open, not on `main` at `26286d0`).
- **Where:** `src/core/url-match.js:49-67` (`toHostname` drops scheme and
  port), `src/core/url-match.js:88-96` and `:126` (hostname-only comparison),
  `src/background/messages.js:839-878` (`credentials/autofill`),
  `src/background/messages.js:891-913` (`credentials/otp`),
  `src/content/index.js:289-323`, `src/core/vault-data.js:8`
  (`autofillOnLoad: true`).
- **Attacker:** anyone on the network path (public Wi-Fi, a hostile router),
  for any saved site that is not HSTS-preloaded. They answer one plain-`http`
  request for `http://bank.example/` with a login form. They can also inject
  that page into any other `http` page the user loads.
- **What they get:** the content script runs on `http://*/*`
  (`manifest.json:41`) and sends `credentials/autofill` with
  `http://bank.example/…`. The background matches it against the entry saved
  as `https://bank.example`, returns username and password, and the content
  script types them into the attacker's DOM. The attacker reads `.value`. No
  click is needed. `credentials/otp` hands over the live TOTP code the same
  way. The same match ignores the port, so another service on
  `localhost:3000` receives the `localhost:5173` credential. The comment at
  `url-match.js:13-15` says ports keep these apart, but that holds only for
  storage.
- **Evidence:** a local run of `createMessageRouter` with an entry saved as
  `https://bank.example`:
  ```
  2 autofill on http:// page:          {"ok":true,"data":{"fill":{…,"username":"alice","password":"BankP@ss1",…}}}
  3 autofill on http subdomain:8080:   {"ok":true,"data":{"fill":{…,"password":"BankP@ss1",…}}}
  ```
  The file's own header says this check "stands between a user's credentials
  and a phishing site" (`url-match.js:4-6`).
- **Fix:** match on the stored origin, not the hostname. In `entryMatchesUrl`,
  refuse an `http:` page for an entry stored as `https:`, and compare ports
  when the stored URL has one. Saves already store the full origin
  (`messages.js:1035`), so the data is there. Add regression cases for
  `http://`, `:port` and `https://` to `tests/core/url-match.test.js`.

### M1 — The background checks the origin against a URL the content script supplies, not the sender Chrome attests

- **Severity:** Medium (complete defeat of the documented control; needs a
  compromised renderer). **Status:** confirmed, reproduced locally.
- **Where:** `src/background/messages.js:1065` passes only `message.payload`
  to handlers, so no handler can see `sender`. All nine content-script
  handlers take the site from `payload.url`: `:720`, `:736-747`, `:781-788`,
  `:803-819`, `:839-850`, `:891-897`, `:946-956`, `:994-1007`.
  `src/content/index.js:26-36` is the only cross-origin-frame check, and it
  runs client-side.
- **Attacker:** script with content-script privileges in any tab. Chrome's
  extension security guidance treats this as untrusted: a renderer exploit on
  any web page is enough. `SECURITY.md` does not exclude it.
- **What they get:**
  - `credentials/autofill {url:"https://bank.example"}` returns that site's
    password.
  - `credentials/forUrl` enumerates every login's title, username and URL
    site by site.
  - `credentials/otp` returns any site's current TOTP code.
  - `credentials/pending` returns a password the user typed on another site
    in the last 60 s.
  - `credentials/save` overwrites any entry's password and TOTP secret.
- **Evidence:** the comments at `messages.js:731-734`, `:799-801` and
  `content/index.js:7-8` say "the origin check is re-run here, on the trusted
  side, rather than trusted from the caller". It is re-run, but against the
  caller's value. Local run, with `sender` set to an `evil.com` tab:
  ```
  1 autofill, sender=evil.com, payload url=bank: {"ok":true,"data":{"fill":{…,"password":"BankP@ss1",…}}}
  ```
- **Fix:**
  - Pass `sender` to `handler.handle` (`messages.js:1065`).
  - In every `contentScript: true` handler, derive the page from
    `sender.origin` (Chrome ≥ 80; the minimum here is 116), falling back to
    `sender.url`. Reject when the payload disagrees.
  - Require `sender.id === chrome.runtime.id` and a `sender.tab`. For
    password-releasing handlers, require `sender.frameId === 0` or a frame
    origin equal to the tab's origin.
  - Add router tests that send a mismatched payload URL.

### M2 — Silent autofill reaches every subdomain and fields the user cannot see

- **Severity:** Medium. **Status:** confirmed in source; the subdomain match
  was reproduced locally. **Tracked:** ISS-0090 for passwords, ISS-0092 for
  one-time codes.
- **Where:**
  - `src/core/url-match.js:95`: `pageHost.endsWith('.' + entryHost)`.
  - `src/content/index.js:289-323` and `:387-411`: fills on load, and keeps
    retrying for 20 s on DOM mutations.
  - `src/content/field-detector.js:74-94`: `isFillable` checks only the
    field's own `display`, `visibility` and `opacity === '0'`.
- **Attacker:** script on any subdomain of a saved site, such as a
  user-content host, a marketing CMS or a forgotten staging box. Also any XSS
  on the site itself.
- **What they get:** the attacker adds a login form that the user does not
  notice and that the detector still treats as fillable. Examples: inside a
  `display:none` parent (display is not inherited), `opacity:0.01`,
  off-screen, or 1×1. Autofill types the parent-domain credential into it and
  the script reads it. Nothing is shown to the user.
- **Fix:**
  - Fill on load only on an exact host (and origin, per H1). Offer
    subdomain matches through the inline menu, which needs a click.
  - Make `isFillable` require a real rendered box. Use
    `checkVisibility({opacityProperty: true, visibilityProperty: true})`,
    a non-zero `getBoundingClientRect()` inside the viewport, and an
    `elementFromPoint` hit test.

### M3 — A sync file can be rolled back to an older copy, silently restoring old passwords

- **Severity:** Medium. **Status:** confirmed, reproduced locally.
- **Where:**
  - `src/core/sync-merge.js:67-75`: `changed()` treats any `rev` different
    from base as a change, including a lower one.
  - `src/core/sync-merge.js:146-149`: an entry unchanged locally then takes
    the remote copy.
  - `src/background/vault-service.js:342-350`: the only checks are a salt
    match and successful decryption.
  - `src/core/cipher.js:26,51`: no AAD, and no document counter.
- **Attacker:** whoever can write the sync file. This is the cloud-folder
  provider, a shared drive or anyone with the USB stick: exactly the party
  `docs/design/2026-08-25-encrypted-sync.md` says must see only ciphertext.
  They cannot forge content, but every earlier copy of this vault's file
  decrypts and passes the salt check.
- **What they get:** the user rotates a leaked password, and the rotation
  syncs. The attacker puts back last month's file. On the next sync the
  rotated entry reverts to the leaked password. The report says "1 received",
  with no warning. Entries trashed or archived since that copy come back the
  same way. The downgraded state then becomes the new base (`:371-372`) and
  is written back to the file, so it spreads to every device.
- **Evidence:**
  ```
  mergeVaults({base:[rev 2 'rotated-new'], local:[rev 2], remote:[rev 1 'old-leaked']})
  → [{"id":"a","password":"old-leaked","rev":1}]  {"fromRemote":1,"conflicts":[]}
  ```
- **Fix:**
  - In `changed()`, count a side as changed only when `side.rev > base.rev`.
    A lower `rev` is stale and should be reported.
  - Store a monotonically increasing document generation inside the sealed
    data, and refuse a remote document older than the base.
  - Add the rollback case to `tests/core/sync-merge.test.js`.

### M4 — Device unlock is bound to the developer's personal domains, with a fixed public PRF salt

- **Severity:** Medium. **Status:** confirmed in source; the browser behaviour
  (a web page on the same RP ID receiving the same PRF output) follows from
  the WebAuthn PRF definition but was not tested.
- **Where:**
  - `src/ui/lib/webauthn.js:30`: `RP_DOMAINS = ['iamrraj.com', 'aftrdrk.dev']`.
  - `:53-57`: `residentKey: 'required'`.
  - `:161`: `rp: { id: rpId }`.
  - `:217`: `prf: { eval: { first: PRF_SALT } }`.
  - `src/core/device-key.js:52`:
    `PRF_SALT = utf8Encode('keyvault.device-unlock.v1')`.
  - `src/background/vault-service.js:232`: the wrapped record is stored in
    `chrome.storage.local`.
  - `src/manifest.json:36-37`: both domains are listed as optional host
    permissions.
- **Attacker:** whoever controls script on `iamrraj.com`, `aftrdrk.dev` or
  any subdomain. That is the owner, an XSS on either site, or whoever
  re-registers a lapsed domain.
- **What they get:** the passkey is discoverable and the PRF input is a public
  constant. A page on that domain calls
  `navigator.credentials.get({publicKey: {rpId: 'iamrraj.com', extensions: {prf: {eval: {first: 'keyvault.device-unlock.v1'}}}}})`.
  The user sees a Touch ID prompt naming the same domain KeyVault's own
  prompt names. If they approve, the page holds the exact secret that unwraps
  the vault key. That is half the vault key. The other half is the wrapped
  record in the profile (a stolen unencrypted disk, a profile backup, or M1's
  attacker). With both, the vault opens without the master password.
  `DeviceUnlock.jsx:137-139` tells users "it needs a domain you own", which
  is not what happens.
- **Fix:**
  - Mix a random per-enrolment value into the PRF input and store it in the
    record, so the secret cannot be harvested by a page that lacks the
    record.
  - Use a project-controlled domain that serves no content and monitor its
    registration. Document it in `SECURITY.md` as part of the trust base.
  - Correct the UI copy.

### M5 — After auto-lock, an open vault page still shows and copies the selected item's secrets

- **Severity:** Medium. **Status:** confirmed in source.
- **Where:**
  - `src/background/auto-lock.js:64-68`: the alarm only clears the session
    key.
  - `src/ui/VaultApp.jsx:90-116`: status is read on mount and after explicit
    actions only. There is no `chrome.storage.session.onChanged` listener,
    poll or lock broadcast.
  - `src/ui/vault/ItemDetail.jsx:318-323`: reveal and copy read the full
    entry already held in component state.
- **Attacker:** someone at an unattended browser after auto-lock has fired.
  The README (`README.md:179-181`) lists "a stranger at your unattended
  unlocked browser" as a threat KeyVault addresses, which is what auto-lock is
  for.
- **What they get:** the password, TOTP secret and notes of the item that
  was open, plus every list row's title, username, URL and visible
  custom-field text.
- **Fix:** in `VaultApp`, subscribe to `chrome.storage.session.onChanged`.
  When `keyvault.sessionKey` is removed, drop `entries`, `selectedId` and the
  selected entry and show the unlock screen. Do the same in `popup.jsx`.

### M6 — A matching page can stage an "Update saved password?" prompt that one keypress accepts, replacing the stored password and TOTP secret

- **Severity:** Medium. **Status:** the flow is confirmed in source. Making
  the prompt invisible with page CSS is reasoned, not tested.
- **Where:**
  - `src/content/index.js:434-443`: the click listener has no `isTrusted`
    check, so page script's `button.click()` triggers `captureSubmission`.
  - `src/content/index.js:452-458`: `history.pushState` triggers
    `offerToSave`.
  - `src/content/index.js:132` and `src/content/qr-scan.js:33-58`: the TOTP
    URI comes from page text.
  - `src/content/save-prompt.js:295`: "Also save the two-factor code" is
    ticked by default.
  - `src/content/save-prompt.js:341-342`: Enter anywhere in the panel saves.
  - `src/content/save-prompt.js:363`: the prompt steals focus.
  - `src/background/messages.js:1005-1022`: the update applies to any entry
    whose URL matches (subdomains included) and whose username matches.
  - `src/core/entry.js:150-178`: the old password goes to history; the old
    TOTP secret is not kept anywhere.
- **Attacker:** script on a matching page, including any subdomain (M2) or
  `http://` copy (H1).
- **What they get:** the page fills a hidden form with the victim's username
  and a password of its choosing, plus an `otpauth://` URI. It clicks submit
  programmatically and pushes a new URL. The update prompt appears and takes
  focus, so the next Enter the user types saves it. The stored 2FA secret is
  replaced with one the attacker knows, and the user's real one is gone.
- **Fix:**
  - Capture only on `event.isTrusted` submits and clicks.
  - Do not move focus into the prompt, and drop panel-wide Enter-to-save.
  - Leave the TOTP box unticked and never replace an existing TOTP secret
    from a page.
  - Apply updates only when the page origin equals the entry's stored
    origin.

### L1 — Concurrent writes lose updates

- **Severity:** Low. **Status:** confirmed, reproduced locally.
- **Where:** `src/background/vault-service.js:167-175`. `mutate` reads,
  transforms and saves with no serialisation. `changeMasterPassword`
  (`:187-206`) and `syncWith` (`:315-374`) share the same race.
- **Effect:**
  - An autofill's `lastUsedAt` write landing alongside an edit in the vault
    page silently discards one of them. Local run:
    `Promise.all([mutate(+A), mutate(+B)])` leaves only `A`.
  - A write that straddles `changeMasterPassword` would put back the old
    KDF header and old-key ciphertext. This case is reasoned, not run.
- **Fix:** serialise `mutate`, `changeMasterPassword`, `syncWith` and
  `create` through one promise-chain lock in the service.

### L2 — Copies sealed under the old master password survive a password change

- **Severity:** Low. No UI sends `vault/changePassword` today, so it is
  reachable only by a trusted message. **Status:** confirmed in source.
- **Where:** `src/background/vault-service.js:199` with
  `src/background/storage.js:54-57`. The old document moves to
  `keyvault.vaultBackup` until the next write. `keyvault.syncBase`
  (`vault-service.js:24`, `:372`) is never re-sealed and then can no longer
  open (`:355`), so sync breaks.
- **Who benefits:** someone who learned the old password, which is usually
  why it is being changed, and later reads the profile.
- **Fix:** in `changeMasterPassword`, re-seal or delete `BACKUP_KEY` and
  `SYNC_BASE_KEY`, and tell the user to re-seed the sync file.

### L3 — The TOTP code autofills even when the user has turned autofill off

- **Severity:** Low. **Status:** confirmed in source.
- **Where:** `src/background/messages.js:891-913`. `credentials/otp` never
  reads `settings.autofillOnLoad`, which `credentials/autofill` honours at
  `:845`. The fill runs from `src/content/index.js:341-377`.
- **Effect:** a matching page with an `autocomplete="one-time-code"` field
  receives the live code with no gesture, against the user's setting.
- **Fix:** apply the same setting check, and fill codes only on a gesture
  when the setting is off.

### L4 — "No network requests by default" is false: the update check is on by default

- **Severity:** Low (privacy, and a false security claim). **Status:**
  confirmed in source.
- **Where:**
  - `src/core/vault-data.js:19` sets `updateCheckEnabled: true`.
  - `src/background/update-service.js:25,56` fetches
    `https://api.github.com/repos/shipiit/keyvault/releases/latest`.
  - `src/ui/vault/UpdateBanner.jsx:28` triggers it on every vault-page load,
    cached for 24 h.
- **Contradicted by:** `SECURITY.md:17-21` ("no network requests by
  default… a default install has no network reach");
  `src/ui/vault/Settings.jsx:140` ("The only feature in KeyVault that uses
  the network. Off by default.", placed directly above the update toggle);
  `src/background/breach-service.js:4`; `README.md:165`. `README.md:43`
  describes it correctly, so the documents also disagree with each other.
- **Effect:** GitHub, and anyone watching the connection, learns an IP runs
  KeyVault and roughly when it is unlocked. No vault data is sent.
- **Fix:** either default it off, or correct `SECURITY.md`, the Settings copy
  and the breach-service comment.

### L5 — A matching page can keep the vault unlocked indefinitely

- **Severity:** Low. **Status:** confirmed in source.
- **Where:** `src/background/messages.js:753`, `:863` and `:1023`/`:1041`
  call `autoLock.touch()` for fills and saves the page triggers.
  `src/background/auto-lock.js:48-55` re-arms the alarm.
- **Effect:** a page that reloads, or re-mounts its form, every few minutes
  resets the idle timer, so the vault never auto-locks.
- **Fix:** count only actions in extension pages as user activity.

### L6 — The clipboard is not reliably cleared, and the setting is ignored

- **Severity:** Low. **Status:** confirmed in source.
- **Where:**
  - `src/ui/lib/messaging.js:236-243`: clearing is a `setTimeout` in the
    page that copied. The code's own comment at `:240` says the popup usually
    closes first, so the clear never runs from the popup
    (`src/ui/components/EntryRow.jsx:25`).
  - `clipboardClearSeconds` (`src/core/vault-data.js:10`, editable at
    `src/ui/vault/Settings.jsx:116-130`) is never read. Every caller uses the
    30 s default.
- **Fix:**
  - Clear from the background or an offscreen document, which survives the
    popup.
  - Pass `settings.clipboardClearSeconds` through.
  - Only clear if the clipboard still holds the copied value.

### L7 — KDF parameters in an imported document are not bounded

- **Severity:** Low (denial of service only). **Status:** confirmed in
  source.
- **Where:** `src/core/seal.js:155-162` checks only that `salt`, `hash` and
  `iterations` exist. `src/core/backup.js:79` passes an imported backup's
  header straight to PBKDF2.
- **Effect:** a crafted backup with `iterations: 4e9` pins the service worker
  when the user tries to restore it. `0` or an unknown hash throws an
  unexpected error type. It is not a downgrade: a low count cannot pass the
  verifier without the passphrase.
- **Fix:** in `assertValidDocument`, require `name === 'PBKDF2'`,
  `hash === 'SHA-256'`, an integer `iterations` within
  [100,000, 10,000,000], and a salt of at least 16 bytes.

### L8 — The save prompt reveals whether a guessed password matches the stored one

- **Severity:** Low. **Status:** confirmed in source.
- **Where:** `src/background/messages.js:963-971` returns
  `worthSaving: false` when the submitted password equals the stored one.
  `src/content/index.js:151-153` then shows no prompt.
  `#keyvault-save-prompt` is a light-DOM host that page script can observe.
- **Effect:** with M6's programmatic submit, a matching page can test
  password guesses for a saved username without limit. This matters when the
  user has turned autofill off.
- **Fix:** capture only trusted submits (M6), and rate-limit prompts per
  origin.

### L9 — The pending-credential stash is one global slot that any frame can clear

- **Severity:** Low. **Status:** confirmed in source.
- **Where:**
  - `src/background/messages.js:786-788` writes one
    `keyvault.pendingCredential`.
  - `:813` deletes it on any `credentials/pending` call, including an
    origin mismatch.
  - Neither handler requires an unlocked vault, so a typed password is held
    in session storage while the vault is locked.
- **Effect:** every same-origin frame and every tab that loads within the
  60 s window calls `collectStashed` (`src/content/index.js:417`). The first
  one from another site wipes the user's pending save, so the prompt never
  appears.
- **Fix:** key the stash by `sender.tab.id` and the sender's origin (M1).
  Delete only on a matching claim or expiry.

### L10 — Unlock attempts are not limited

- **Severity:** Low (hardening). **Status:** confirmed absent.
- **Where:** `src/background/vault-service.js:122-140`,
  `src/background/messages.js:203-210`.
- **Effect:** someone at a locked browser can script guesses from an
  extension page's DevTools. Each costs one 600k-iteration PBKDF2. An
  attacker who can copy `chrome.storage.local` can guess offline anyway, so
  this mostly limits casual guessing.
- **Fix:** exponential back-off counted in `chrome.storage.session`.

### L11 — "Lock when the browser closes" is not guaranteed, and nothing locks on OS screen lock

- **Severity:** Low (hardening). **Status:** the missing handlers are
  confirmed. The macOS behaviour comes from Chrome's documented semantics and
  was not tested.
- **Where:** `src/ui/vault/Settings.jsx:94-98` presents it as always on.
  `lockOnBrowserClose` (`src/core/vault-data.js:9`) is never read. There is
  no `windows.onRemoved` or `idle.onStateChanged` handler, and no `idle`
  permission (`manifest.json:22`). With "Never" chosen for auto-lock
  (`Settings.jsx:14`), the key lives until Chrome fully quits. On macOS that
  is not when the last window closes.
- **Fix:** lock when the last window closes and on `idle` state `locked`.
  Remove the "always" wording, or wire the setting.

### L12 — The inline menu and save prompt can be clickjacked

- **Severity:** Low. **Status:** unconfirmed; reasoned from the CSS cascade,
  not run in a browser.
- **Where:** `src/content/inline-menu.js:126-140` and
  `src/content/save-prompt.js:217-220`, `:349`. Both hosts are light-DOM
  `div`s with fixed ids, appended to the page.
- **Effect:** the closed shadow roots stop the page from reading or clicking
  the contents. The page can still style the host (opacity, transform,
  clip-path) or stack top-layer elements over it, so a user's click lands on
  an invisible "Save" or menu item. The inline menu fills even with
  autofill-on-load off (`src/content/index.js:258-260`).
- **Fix:**
  - Render in the top layer (`popover`) or an extension-origin iframe.
  - Before acting, check the host's computed opacity and visibility and run
    an `elementFromPoint` hit test.
  - Ignore clicks within a few hundred ms of the UI appearing.

### L13 — The 2FA "Scan" trusts whichever open tab answers first

- **Severity:** Low. **Status:** confirmed in source.
- **Where:** `src/ui/lib/messaging.js:172-193` messages every tab
  (`tabs.query({})`). `src/content/index.js:469-475` answers from any page.
- **Effect:** a page in another window that prints an `otpauth://` URI can
  supply the secret that gets stored for a different item. The likely result
  is a broken 2FA setup.
- **Fix:** scan only the active tab of the window the user started from, and
  show the issuer/account before storing.

### L14 — "Open website" gives the opened site a handle on the vault tab

- **Severity:** Low. **Status:** confirmed in source. Whether Chrome lets a
  cross-origin opener navigate an extension tab was not tested.
- **Where:** `src/ui/vault/ItemDetail.jsx:347` calls
  `window.open(entry.urls[0], '_blank')` without `noopener`. The anchor next
  to it (`:354-357`) and `src/ui/vault/ChangePasswordCard.jsx:92` both set it.
- **Attacker:** the operator of any site saved in the vault, or anyone who
  compromises one.
- **What they get:** a `window.opener` reference. They can set
  `opener.location` to a look-alike "enter your master password" page in the
  tab the user believes is KeyVault.
- **Fix:** `window.open(url, '_blank', 'noopener,noreferrer')`.

### Info

- **I1 — The breach-check host permission is never requested.**
  `src/manifest.json:35` declares `https://api.pwnedpasswords.com/*`
  optional. No `permissions.request` or `permissions.contains` exists for it:
  the only request is `src/ui/lib/webauthn.js:46`. So the setting alone gates
  the fetch, and `README.md:165-166` ("Chrome only grants it when you switch
  the feature on, and you can revoke it") is not what happens. Request it on
  enable, or drop the claim.
- **I2 — The dev-only mock ships in the production bundle.**
  `src/ui/lib/messaging.js:10` imports `src/ui/lib/dev-mock.js`
  unconditionally. It activates only when `chrome.runtime.sendMessage` is
  missing (`dev-mock.js:82-85`), which never happens on an extension page, and
  it holds only demo data. Gate it with `import.meta.env.DEV`.
- **I3 — The build may fetch Vite.** `scripts/build.js:56` runs
  `npx vite build`, which fetches from the registry if `node_modules` is
  incomplete. Use `npx --no-install`.
- **I4 — The default passphrase is about 24 bits.**
  `src/core/generator.js:120-185` uses a 64-word list, and
  `src/ui/vault/GeneratorPage.jsx:32` defaults to 4 words. The entropy is
  displayed honestly (`GeneratorPage.jsx:59`), but it is too weak for a
  backup passphrase.
- **I5 — The backup version guard is loose.** `src/core/backup.js:68`
  (`parsed.formatVersion > BACKUP_VERSION`) accepts a missing or
  non-numeric version.
- **I6 — `isTrustedSender` relies on a `sender.url` prefix.**
  `src/background/messages.js:136-142` is correct today, because there are
  no `web_accessible_resources` and content scripts match only http(s).
  Also comparing `sender.id` and `sender.origin` would not depend on those
  facts staying true.
- **I7 — Extension pages have no `connect-src`.**
  `src/manifest.json:25`. Adding
  `connect-src https://api.pwnedpasswords.com https://api.github.com` would
  make the two-endpoint claim true by construction.
- **I8 — Rendered URLs are not checked for scheme.**
  `src/ui/vault/ItemDetail.jsx:347,355` and
  `src/ui/vault/CustomFieldsPanel.jsx:112` use stored URLs as `href`s or
  `window.open` targets. Imports set those URLs unchecked
  (`src/core/importers.js:135`). Page saves are safe, because they store only
  an http(s) origin (`messages.js:1035`). A `javascript:` URL should be
  blocked by `script-src 'self'`; that was not tested. Allow only
  `http:`/`https:`, as `src/core/change-password-url.js:57-62` already does.
  Related: a bare host such as `github.com` becomes a relative extension link.
- **I9 — Untrusted import inputs are not bounded.**
  `src/core/totp.js:185-187` accepts any positive `period`, so `period=1` or
  `1e15` is stored. Imports and sync files are read whole, with no size cap
  (`src/core/csv.js:19-85`, `src/ui/lib/sync-file.js:118-127`). Bitwarden
  fields pass through without type checks (`src/core/importers.js:131-140`).
  `messages.js:503-511` appends restored backup entries without running
  `createEntry` on them. No prototype pollution was found: a `__proto__` CSV
  header assigns a string to the prototype setter and is dropped.

---

## Not checked

- **Real-browser behaviour.** Nothing was run in Chrome. That leaves several
  behaviours unconfirmed:
  - the PRF result a web origin receives (M4);
  - whether page CSS overrides the shadow host for clickjacking (L12, part
    of M6);
  - macOS session-storage lifetime (L11);
  - whether content scripts can read `chrome.storage.local`, which would hand
    M1's attacker the ciphertext and the device-unlock record while locked.

  These are listed as unconfirmed above rather than assumed.

- **Dependency advisories.** No advisory database was queried, to keep the
  review offline. The CI `npm audit` job (`ci.yml:37`) covers this on every
  push. Its current failures on dev-dependency advisories (vite, undici,
  cross-spawn and others) are tracked in ISS-0082, ISS-0083 and ISS-0084.
  The package list in ISS-0082 names only build- and test-time packages, not
  `preact` or `jsqr`. The vite `server.fs` advisories matter on a developer
  machine running `npm run dev`, not in the shipped extension. `jsqr` 1.4.0 appears unmaintained and decodes images taken from web
  pages, in an extension page (`src/ui/lib/qr-decode.js:27`). It was not
  fuzzed.
- **Chrome Web Store packaging and signing.** There is no release workflow
  in the repository, and `scripts/package.js` only zips `dist/`. How
  published builds are produced and signed is outside the source.
- **Third-party importers' formats.** `src/core/importers.js` and
  `src/core/csv.js` were reviewed for code-execution sinks and object-key
  pollution. Correct parsing of every manager's export format was not
  checked.
- **The project site.** `docs/index.html` was not reviewed. It is not
  shipped in the extension.
