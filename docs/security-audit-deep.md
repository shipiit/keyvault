# KeyVault — deep security audit

|                   |                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------- |
| Source ref        | `26286d0` (`main`, clean worktree)                                                            |
| Extension version | 0.3.0 (`src/manifest.json:4`, `package.json:3`)                                               |
| Profile           | Deep: full repository, every trust boundary, every attack class                               |
| Method            | Source review only. No target code was executed (see [Method and limits](#method-and-limits)) |
| Prior audits      | None in the repository, so this run has no prior ledger to carry over                         |

## Executive summary

The cryptographic core is sound. PBKDF2-SHA256 at 600,000 iterations derives an AES-GCM-256 key. Every encryption gets a fresh random 96-bit IV. Decryption fails closed. The unlocked key lives only in `chrome.storage.session`, which is restricted to trusted contexts, and the extension refuses to unlock on a browser that cannot apply that restriction. Every privileged message handler is limited to the extension's own pages. Nothing is exposed to the web: there is no `externally_connectable` and no `web_accessible_resources`.

The weaknesses are at the edges of that core: where a password is handed to a web page, and what the extension does with files and domains it does not control.

- **Autofill is wider than documented, and it needs no click (KV-01, high).** A saved password is filled on page load into:
  - any subdomain of the saved host;
  - the plain `http://` version of an `https://` site;
  - any port on the saved host.

  No user action is needed, and the "is this field visible" check misses common ways of hiding a field. The README says autofill "matches on the registrable domain". It does not.

- **Two-factor codes ignore the autofill setting (KV-02).** Turning off "autofill on load" does not stop codes being filled.
- **Content-script handlers trust a URL the caller supplies (KV-05).** They do not use the URL the browser reports for the sender. So a compromised renderer for any site can ask for any site's password.
- **Sync accepts an older copy of its own file (KV-03).** Old passwords come back silently, which the sync design explicitly says must not happen.
- **Device unlock is tied to two websites the project names (KV-04).** It uses `iamrraj.com` / `aftrdrk.dev` with a fixed PRF salt, so a web page on those domains can obtain the same key material from the authenticator.

The low-severity findings are lifecycle gaps:

- a page can keep the vault from auto-locking;
- an open vault tab keeps showing, and can still copy, decrypted data after auto-lock;
- the clipboard-clear setting is ignored;
- a hostile subdomain can trick the user into overwriting a stored password and 2FA secret;
- the master password cannot be changed from the UI, and the backend path for it leaves old-password copies behind.

| ID    | Severity      | Title                                                                                                                                                       |
| ----- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KV-01 | High          | Autofill on page load releases a password to subdomains, plain HTTP and other ports of the saved site, with no user action, into fields the user cannot see |
| KV-02 | Medium        | Two-factor codes are filled on page load even when "autofill on load" is turned off                                                                         |
| KV-03 | Medium        | Sync accepts a replayed older sync file and silently rolls entries back                                                                                     |
| KV-04 | Medium        | Device unlock is bound to fixed third-party web domains with a constant PRF salt                                                                            |
| KV-05 | Medium        | Content-script handlers choose credentials by a URL in the message, not by the sender the browser reports                                                   |
| KV-06 | Low           | A page with a saved login can keep the vault from ever auto-locking                                                                                         |
| KV-07 | Low           | An open vault tab keeps decrypted data, and can still copy it, after auto-lock                                                                              |
| KV-08 | Low           | A matching subdomain or HTTP page can get the user to overwrite a stored password and replace its 2FA secret                                                |
| KV-09 | Low           | The "clear the clipboard after" setting is ignored, and from the popup the clipboard is never cleared                                                       |
| KV-10 | Low           | The master password cannot be changed from the UI, and the backend change path leaves old-password copies                                                   |
| KV-11 | Informational | `SECURITY.md` and `README.md` make security claims the code does not meet                                                                                   |

Fixing KV-01 and KV-05 removes most of the exposure: compare scheme, port and exact host before releasing a password, and take the page URL from `sender` rather than from the message. Both fixes are a few lines.

---

## Security model and trust boundaries

### What is protected

- The decrypted vault: logins, passwords, TOTP secrets, notes, cards, identities, SSH and API keys, and custom fields.
- The vault key: `PBKDF2(master password, per-vault salt)`.
- The integrity of stored entries, especially which site a password is released to.

### Principals

| Principal                                                                                          | Trust                                                                                                    | Reaches the extension through                                                                                    |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| The user, through the popup and `ui/vault.html`                                                    | Trusted                                                                                                  | `chrome.runtime.sendMessage` from a `chrome-extension://<id>/` page                                              |
| Background service worker                                                                          | Trusted. Holds the key                                                                                   | —                                                                                                                |
| Content script (`src/content/index.js`)                                                            | Untrusted. Runs in every `http(s)` frame (`src/manifest.json:39-47`), inside the page's renderer process | The `contentScript: true` handlers in `src/background/messages.js`                                               |
| A web page's own script                                                                            | Hostile                                                                                                  | The DOM the content script reads and writes. No direct messaging (no `externally_connectable`)                   |
| Someone who can read the browser profile on disk (malware, a stolen disk, a backup of the profile) | Hostile                                                                                                  | `chrome.storage.local`: the sealed vault, its one-generation backup, the sync base, and the device-unlock record |
| Whoever holds the sync file (a cloud drive, a shared folder)                                       | Hostile, but cannot decrypt                                                                              | `ui/lib/sync-file.js`, then `sync/merge`                                                                         |
| Someone who supplies an import or backup file                                                      | Hostile                                                                                                  | `BackupSection.jsx`, then `backup/import` and `backup/restore`                                                   |
| GitHub API, HIBP range API                                                                         | Network peers                                                                                            | `update-service.js`, `breach-service.js`                                                                         |
| The owners of `iamrraj.com` and `aftrdrk.dev`                                                      | Third parties                                                                                            | The WebAuthn RP ID for device unlock (`src/ui/lib/webauthn.js:30`)                                               |
| npm registry, CI runner, whoever builds the release                                                | Supply chain                                                                                             | `package-lock.json`, `.github/workflows/ci.yml`, `scripts/*.js`                                                  |

### Trust boundaries and the strongest control on each

1. **Web page ↔ content script.** Controls:
   - the isolated world;
   - closed shadow roots for the badge and the save prompt (`inline-menu.js:128`, `save-prompt.js:220`);
   - `textContent`-only rendering;
   - cross-origin frames are refused (`content/index.js:26-36`, `:427`).
2. **Content script ↔ background.** Controls:
   - default-deny handler table, with `isTrustedSender` checking `sender.url` against the extension origin (`messages.js:136-142`, `:1062`);
   - nine handlers deliberately open to content scripts (`:713-1044`);
   - content scripts receive summaries without passwords or secrets (`toSummary`, `:91-108`).
3. **Background ↔ storage.**
   - At rest: AES-GCM under the PBKDF2 key (`core/seal.js`, `core/cipher.js`).
   - Key in use: raw bytes in `chrome.storage.session` with `TRUSTED_CONTEXTS` (`session-key.js:47-74`, `service-worker.js:32-37`).
4. **Profile disk ↔ attacker.** The 600k-iteration KDF and the 12-character minimum (`vault-service.js:39`). The device-unlock record is wrapped by an authenticator-derived key (`core/device-key.js`).
5. **Sync file ↔ vault.** The salt must match and the payload must pass AES-GCM authentication (`vault-service.js:342`, `:350`). There is no freshness check (KV-03).
6. **Import/backup file ↔ vault.**
   - Imports go through `createEntry`, and `autoSubmit` must be strictly `true` (`core/entry.js:123`).
   - Backups need their own passphrase and are merged, never replace the vault (`messages.js:486-516`).
7. **Extension ↔ network.**
   - Breach check is opt-in, sends a 5-hex-character SHA-1 prefix, uses `Add-Padding`, and sends no credentials (`breach-service.js`).
   - Update check is a GET to a fixed URL with no credentials (`update-service.js:25`, `:56-63`).
8. **WebAuthn RP domain ↔ device unlock.** The platform authenticator requires user verification (`webauthn.js:53-57`, `:215`). The RP ID belongs to a third party (KV-04).
9. **Source ↔ shipped bundle.**
   - The lockfile pins every package to `registry.npmjs.org` with integrity hashes.
   - Background and core code is copied unminified (`scripts/build.js:42-45`).
   - CI is read-only and does not publish (`.github/workflows/ci.yml:8-9`).

---

## Confirmed findings

**Severity** follows the anchors in the security-audit skill. The overall rating never exceeds the impact shown in the trace.

**"Confirmed"** means the complete path was read and checked line by line at the cited locations. Where the result also depends on browser or platform behaviour, the finding says so and points at the validation item that settles it.

### KV-01 — Autofill on page load releases a password to subdomains, plain HTTP and other ports, with no user action, into fields the user cannot see

- **Severity:** High. Likelihood is medium: it needs a hostile page on a matching host. Impact is high: the password is disclosed to page script with no interaction.
- **Boundary:** web page ↔ content script ↔ background (boundaries 1 and 2).
- **Where:**
  - `src/core/url-match.js:49-67` (`toHostname` keeps only the hostname), `:88-96` (any subdomain matches), `:122-126`;
  - `src/core/vault-data.js:8` (`autofillOnLoad: true` by default);
  - `src/background/messages.js:839-877` (`credentials/autofill`);
  - `src/content/index.js:289-323` and `:387-412` (fills on load, and again on DOM changes for 20 s);
  - `src/content/field-detector.js:74-94` (`isFillable`).

**Trace.**

1. On every page load in a top-level or same-origin frame, `watchForLoginForms` → `autofillOnLoad` (`index.js:396-399`) finds an empty login form. It sends `credentials/autofill` with `window.location.href` (`:307`).
2. The handler (`messages.js:839-877`) calls `entriesForUrl(data.entries, url)`. That uses `entryMatchesUrl`, which compares only `toHostname(pageUrl)` with `toHostname(storedUrl)` and accepts `pageHost.endsWith('.' + entryHost)` (`url-match.js:95`).
3. Scheme and port are discarded at `url-match.js:66`. That is true even for entries the save prompt stored as a full origin "so that localhost:5173 and localhost:3000 stay distinct" (`messages.js:1032-1035`). The two still match each other.
4. The handler returns `password: entry.password` (`messages.js:869`).
5. `fillCredential` writes it into the field with the native setter and dispatches `input`/`change` (`filler.js:36-57`). Page script can read it from `input.value` or the `input` event.
6. `isFillable` rejects only `display:none`, `visibility:hidden`, `opacity` exactly `'0'` on the input itself, `aria-hidden`, disabled and read-only (`field-detector.js:74-94`). It has no geometry check. So these all count as fillable:
   - a field positioned off-screen (`left:-9999px`);
   - zero-size or clipped fields;
   - `opacity:0.01`;
   - fields inside a transparent parent (computed `opacity` is not inherited).

   That contradicts its own comment ("Sites routinely keep decoy or off-screen inputs … filling one puts a credential somewhere the user cannot see", `:66-69`).

**Attack scenario.**

- **Subdomain or user-content host.** The user has `https://example.com` saved. An attacker who can run script on any `*.example.com` host serves a page with an off-screen login form. Ways to get that: a stored-XSS on `support.example.com`, a dangling-CNAME subdomain takeover, or a user-content subdomain. The page reads the field on `input`. When the user simply visits the page, the content script fills the most recently used `example.com` password and the page exfiltrates it. Nothing is shown to the user.
- **Network attacker.** On a network the attacker controls, a navigation to `http://example.com/` is answered with that same page. This works where the host is not on the HSTS preload list and has no HSTS state. The entry saved as `https://example.com` matches the `http:` page.

**Why it matters.**

- README.md:105 promises that "Autofill matches on the registrable domain". The threat model (README.md:179-181) claims protection against "phishing sites trying to harvest autofilled credentials".
- Fill-on-load with no gesture, combined with subdomain and scheme-blind matching, is the password-manager weakness described in Silver et al., _Password Managers: Attacks and Defenses_ (USENIX Security 2014).
- The comparable managers the README cites (1Password, Bitwarden) do not fill on load by default.

**Smallest fix.**

1. In `entryMatchesUrl` (`url-match.js:105-127`):
   - never match an `http:` page to an entry whose stored URL is `https:`;
   - when the stored URL carries an explicit port, require the same port.

   Both can be read with `toOrigin`, which already exists.

2. In `credentials/autofill` (`messages.js:850`), release a password on load only for an exact host match in the top frame. Keep subdomain matches for the user-initiated paths: the inline menu, which goes through `credentials/fill`, and the popup.
3. Make `isFillable` require a non-empty `getBoundingClientRect()` that intersects the viewport. A content script can measure this in a real browser even though jsdom cannot. Alternatively, drop silent fill-on-load in favour of filling on the first user interaction with the field.

**Regression tests.**

- `entryMatchesUrl({urls:['https://a.com']}, 'http://a.com/')` is `false`.
- `entriesForUrl` with `https://localhost:5173` does not match `http://localhost:3000`.
- `credentials/autofill` for `https://x.a.com` returns `fill: null` for an entry saved as `https://a.com`.

### KV-02 — Two-factor codes are filled on page load even when "autofill on load" is turned off

- **Severity:** Medium. The page needs a matching host (KV-01's rules). The code is valid for about 30 s.
- **Where:**
  - `src/background/messages.js:881-914` (`credentials/otp`), compared with `:845`;
  - `src/content/index.js:341-377` and `:399`.

**Trace.**

- `watchForLoginForms` calls `autofillOtp()` on every detection pass (`index.js:399`).
- If `detectOtpFields` finds an OTP-looking input (`field-detector.js:269-310`), it sends `credentials/otp` (`index.js:354`) and fills the code (`:369`).
- `credentials/autofill` honours `settings.autofillOnLoad === false` (`messages.js:845-847`). `credentials/otp` has no settings check at all (`:891-913`). It returns `generateTotp(...)` for the first matching entry with a secret.

**Attack scenario.** A user who turned off "autofill on load" to stop exactly KV-01 still has live TOTP codes released, with no interaction, to any page that matches under KV-01's rules and shows an `autocomplete="one-time-code"` input. A real-time phishing relay that already has the password, from KV-01 or elsewhere, gets the second factor for free.

**Why it matters.** The user-visible control does not cover the second factor, which is the one that guards the account once a password leaks.

**Smallest fix.**

- Apply the same gate as `messages.js:845` inside `credentials/otp`.
- Better, apply KV-01's exact-host, top-frame rule to OTP on load as well.

**Regression test.** With `settings.autofillOnLoad = false`, `credentials/otp` returns `{code: null}`.

### KV-03 — Sync accepts a replayed older sync file and silently rolls entries back

- **Severity:** Medium. It needs write access to the sync file and an older copy of it, which cloud drives keep as version history. The impact is silent loss of current passwords.
- **Boundary:** sync file ↔ vault (boundary 5).
- **Where:**
  - `src/core/sync-merge.js:67-75` (`changed` compares `rev` with `!==`), `:146-150`;
  - `src/background/vault-service.js:315-374`;
  - `src/core/cipher.js:23-29` (no associated data);
  - design requirement at `docs/design/2026-08-25-encrypted-sync.md:60-63`.

**Trace.**

1. `sync/merge` (`messages.js:451-465`) → `syncWith(remoteDocument)`.
2. The only binding between the file and this vault is `remoteDocument.kdf.salt === doc.kdf.salt` (`vault-service.js:342`).
3. `openVaultData(key, remoteDocument.data)` (`:350`) accepts any blob ever sealed under this key. AES-GCM authenticates the bytes, but nothing records how recent they are: there is no generation counter and no `additionalData`.
4. `mergeVaults` treats a side as changed when `side.rev !== base.rev` (`sync-merge.js:74`). A remote entry with a lower `rev` than the base therefore counts as a remote change.
5. If the local side is unchanged since the base, the remote copy wins outright (`:146-150`). The local version, and its password history, is dropped.
6. The result is written (`vault-service.js:369`) and becomes the new base and the new file (`:371-372`).

**Attack scenario.** The user syncs, rotates the bank password using the generator (new value stored only in KeyVault), and syncs again. Someone with access to the shared folder restores the earlier version of `keyvault.sync.json`; Dropbox and iCloud keep version history. On the next sync on any device, the bank entry reverts to the old password. The merge report counts it as "received", not as a conflict. The new password exists nowhere else, so the account is effectively locked out. A trashed entry reverts to its live version the same way, and it is not reported in `report.resurrected`, which only covers the "both sides changed" case (`sync-merge.js:162-167`).

**Why it matters.** The design document requires that "the merge below must not assume the file arrived intact or in order" (`encrypted-sync.md:60-63`). The code comment says "whatever holds the file in between sees ciphertext" (`vault-service.js:303-305`). Confidentiality holds; integrity across time does not.

**Smallest fix.**

- In `changed()` for the remote side, treat `r.rev < b.rev` as stale: keep local, and report it.
- Longer term, put a monotonically increasing document generation inside the sealed payload, or pass it as AES-GCM `additionalData`, and refuse a remote generation lower than the stored base's.

**Regression test.** `mergeVaults({ base:[{id, rev:3, password:'new'}], local:[same], remote:[{id, rev:2, password:'old'}] })` keeps `'new'`.

### KV-04 — Device unlock is bound to fixed third-party web domains with a constant PRF salt

- **Severity:** Medium. Precondition: control of, or script execution on, `iamrraj.com` or `aftrdrk.dev`, **and** a copy of the browser profile, **and** one user-approved biometric prompt.
- **Boundary:** WebAuthn RP domain ↔ device unlock (boundary 8), together with profile disk (boundary 4).
- **Where:**
  - `src/ui/lib/webauthn.js:17-31` (`RP_DOMAINS = ['iamrraj.com', 'aftrdrk.dev']`), `:53-57` (`residentKey: 'required'`), `:203-219` (assertion with `prf.eval.first = PRF_SALT`);
  - `src/core/device-key.js:45-52` (`PRF_SALT` is the constant `'keyvault.device-unlock.v1'`);
  - `src/background/vault-service.js:218-233`, `:259-276`;
  - UI claim at `src/ui/vault/DeviceUnlock.jsx:110-111`.

**Trace.**

- Enrolling registers a discoverable platform credential under an RP ID chosen from two hard-coded domains (`webauthn.js:30`, `DeviceUnlock.jsx:123-131`). The comment says the RP ID must be "a domain the user controls" (`webauthn.js:22`), but these are fixed domains the user does not control.
- The PRF output for the constant salt is stretched into a wrapping key (`device-key.js:69-77`). The wrapped vault key is stored in `chrome.storage.local` as `keyvault.deviceUnlock` (`vault-service.js:232`).
- Under WebAuthn Level 3, the PRF input is derived from the salt alone: `SHA-256("WebAuthn PRF" ‖ 0x00 ‖ salt)`. The caller's origin is not part of it.

**Attack scenario.**

1. An attacker obtains a copy of the user's Chrome profile (malware with read access, a stolen backup). That copy holds the sealed vault and the `keyvault.deviceUnlock` record (credential ID, salt, wrapped key).
2. A page on `https://iamrraj.com` then calls `navigator.credentials.get` with that `rpId`, the credential ID and the public PRF salt. That page could be the domain owner's, an XSS on that site, or the holder of the domain if it lapses.
3. The user sees an ordinary Touch ID prompt naming the same domain KeyVault's own prompt names, and approves it.
4. The page receives the identical PRF output, which together with the profile copy unwraps the vault key.

**Why it matters.** The opt-in screen tells the user that the stored key copy is "useless on any other machine" (`DeviceUnlock.jsx:110-111`). In fact it is only as safe as two third-party web origins, their DNS, and every subdomain under them.

**Smallest fix.**

- Generate a random 32-byte PRF salt per enrolment.
- Store it in the device-unlock record, next to the existing PBKDF2 `salt` (`device-key.js:95-104`).
- Pass it to `evaluatePrf` instead of the constant.

A web page then cannot reproduce the PRF input without the profile, and the profile alone cannot produce the PRF output. Separately, document who controls these domains, or let the user supply their own.

**Platform step:** see V-2 to observe it directly.

### KV-05 — Content-script handlers choose credentials by a URL in the message, not by the sender the browser reports

- **Severity:** Medium. Precondition: code running as the content script, i.e. a compromised renderer process for any site. Chrome's extension guidance treats content-script messages as untrusted for exactly this reason. Impact: every saved login password, current TOTP codes, and write access to stored credentials.
- **Boundary:** content script ↔ background (boundary 2).
- **Where:**
  - `src/background/messages.js:1065` (`handler.handle(message.payload ?? {})`; `sender` is never passed);
  - `:720-722`, `:736-757`, `:803-818`, `:839-877`, `:891-913`, `:946-975`, `:994-1042`.

**Trace.**

- The router checks `sender` only to decide between "extension page" and "content script" (`:1062`).
- Every content-script handler then takes `url` from the payload:
  - `credentials/fill` re-checks `entryMatchesUrl(entry, url)` (`:745`), against the caller's own URL;
  - `credentials/autofill` and `credentials/otp` pick entries by it;
  - `credentials/pending` releases a stashed typed password when `toOrigin(url)` equals the stash's origin;
  - `credentials/save` updates the entry matching it.
- The comment at `:731-734` says the check is "re-run here, on the trusted side, rather than trusted from the caller". The comparison happens on the trusted side, but its input still comes from the caller.

**Attack scenario.** A renderer exploit on any low-value site gives the attacker the content script's messaging channel. It loops `credentials/autofill {url:'https://<bank>/'}` over a list of popular sites and collects each password. It does the same with `credentials/otp` for live codes. It can also overwrite stored passwords via `credentials/save`. Site isolation would otherwise have confined the attacker to that one site's data.

**Why it matters.** The design comments, the README threat model, and the browser's own process isolation all assume the background enforces "this page only". In practice it enforces "whatever page the message names".

**Smallest fix.**

- Pass `sender` into `handle`.
- For `contentScript: true` handlers, derive the page URL from `sender.url`, require `sender.tab`, and cross-check `sender.origin` where present. Ignore `payload.url`.
- For frames, `sender.frameId`/`sender.url` identify the requesting frame, which also enforces the content script's cross-origin-frame rule on the trusted side.

**Regression test.** `router.handle({type:'credentials/fill', payload:{id, url:'https://bank.com'}}, {url:'https://evil.com/', tab:{}})` returns `NotAuthorizedError`.

### KV-06 — A page with a saved login can keep the vault from ever auto-locking

- **Severity:** Low. The page must match a saved entry. The damage needs a second person at the machine.
- **Where:**
  - `src/background/auto-lock.js:48-55`;
  - `src/background/messages.js:753`, `:863`, `:1023`, `:1041`;
  - `src/content/index.js:289-323`, `:404-410`.

**Trace.**

- `credentials/autofill`, which content scripts may call, ends with `autoLock.touch()` when it fills (`messages.js:860-863`). `touch()` re-arms the alarm for the full interval (`auto-lock.js:48-55`).
- The content script's observer stops after 20 s (`index.js:410`). But every new page load, or new same-origin frame, runs a fresh content script that autofills an empty form and touches the timer again.

**Attack scenario.** A background tab on a matching site reloads itself, or inserts a same-origin `<iframe>` with a login form, every 10 minutes. The 15-minute default auto-lock (`vault-data.js:5`) never fires. The vault stays unlocked overnight on an unattended machine.

**Why it matters.** `auto-lock.js:20-22` promises the vault "locks after genuine inactivity". Page-driven traffic is not user activity, and there is no `chrome.idle` signal anywhere in `src/`.

**Smallest fix.** Do not call `autoLock.touch()` from `contentScript: true` handlers. Only extension-page actions are user activity. Optionally, also lock on `chrome.idle.onStateChanged === 'locked'`.

### KV-07 — An open vault tab keeps decrypted data, and can still copy it, after auto-lock

- **Severity:** Low. It needs physical access after the vault auto-locked, while a vault tab was left open.
- **Where:**
  - `src/ui/VaultApp.jsx:90-94`, `:107-115`;
  - `src/ui/vault/ItemDetail.jsx:141-165`, `:318`;
  - `src/background/auto-lock.js:64-68`.

**Trace.**

- When the alarm fires, the background clears the session key (`auto-lock.js:64-68`, `session-key.js:108-110`), and nothing tells open extension pages.
- `VaultApp` asks for status only on mount, after unlock or onboarding, and on the Lock button (`VaultApp.jsx:107`, `:244-251`, `:267-271`). It never polls or listens for a lock.
- The entry list, and the selected entry including its `password`, stay in component state (`ItemDetail.jsx:142`, `:158-160`). "Copy password" copies `entry.password` straight from that state (`:318`), so it works with the vault locked.

**Why it matters.** Auto-lock is the control for "a stranger at your unattended unlocked browser" (README.md:181). In the full-page vault it hides nothing that is already on screen.

**Smallest fix.** In `VaultApp`, subscribe to `chrome.storage.session.onChanged` (extension pages are a trusted context) or to a `vault/locked` broadcast sent from the alarm handler. Set `status.locked`, which already clears `entries` and `selectedId` (`VaultApp.jsx:112-114`).

### KV-08 — A matching subdomain or HTTP page can get the user to overwrite a stored password and replace its 2FA secret

- **Severity:** Low. Integrity and availability only: the attacker learns nothing new.
- **Where:**
  - `src/background/messages.js:1005-1024`;
  - `src/content/index.js:434-443`, `:451-460`;
  - `src/content/save-prompt.js:295`, `:337-344`, `:363`.

**Trace.**

- The existing entry is found with `entryMatchesUrl(entry, url) && username equal` (`messages.js:1005-1007`), so KV-01's scheme- and subdomain-blind match applies.
- The update sets `changes.totpUri` whenever the page offered one (`:1011-1012`), even if the entry already has a TOTP secret. `updateEntry` keeps password history (`entry.js:168-176`) but no TOTP history.
- On the page side:
  - capture runs on any `click` on a button, including synthetic `element.click()` from page script (no `isTrusted` check, `index.js:434-443`);
  - an SPA URL change shows the prompt immediately (`:451-460`);
  - the prompt focuses its Update button (`save-prompt.js:363`) and saves on Enter (`:341-342`);
  - "Also save the two-factor code" is pre-ticked (`:295`), with a secret the page chose (`index.js:191-201`).

**Attack scenario.** A hostile `x.example.com` page:

1. fills its own form with the user's known username and an attacker password;
2. clicks its own submit button from script;
3. calls `history.pushState` while the user is typing in another field.

The focused "Update saved password?" banner catches the user's next Enter. The `example.com` entry now holds the attacker's password, and its real TOTP secret is replaced with the page's.

**Smallest fix.**

- Update an existing entry only when its stored origin equals the page origin. Otherwise offer a new entry.
- Only set `totpUri` when `existing.totp` is empty.
- Ignore `!event.isTrusted` in the capture listeners.
- Do not auto-focus Save.

### KV-09 — The "clear the clipboard after" setting is ignored, and from the popup the clipboard is never cleared

- **Severity:** Low.
- **Where:**
  - `src/ui/lib/messaging.js:236-244`;
  - `src/ui/vault/Settings.jsx:115-133`;
  - `src/core/vault-data.js:10`;
  - callers such as `src/ui/vault/ItemDetail.jsx:318`, `src/ui/components/EntryRow.jsx:25`.

**Trace.**

- `copyWithAutoClear(text, clearAfterMs = 30000)` relies on a `setTimeout` in the page that copied.
- No caller passes the stored `clipboardClearSeconds`. Grep finds it only in `vault-data.js` and `Settings.jsx`.
- The popup (`popup.jsx:13`, the same `VaultApp`) is destroyed when it loses focus, and the timer with it. The code says so (`messaging.js:240-241`).

**Why it matters.** Settings tells the user "Anything you copy is wiped after this long, so a password does not sit there" (`Settings.jsx:117`). A password copied from the popup stays on the clipboard indefinitely, and the chosen interval is never applied anywhere.

**Smallest fix.**

- Pass `settings.clipboardClearSeconds * 1000` through.
- Do the clear from a context that outlives the popup, e.g. an alarm in the background plus an offscreen document with the `clipboardWrite` reason.
- Or change the hint to say what actually happens.

### KV-10 — The master password cannot be changed from the UI, and the backend change path leaves old-password copies

- **Severity:** Low. The old-copy problem is latent today, because only a trusted extension page can call the path and no UI does.
- **Where:**
  - `src/background/messages.js:221-227`;
  - `src/background/vault-service.js:187-206`, `:326`, `:372`;
  - `src/background/storage.js:50-59`.

**Trace.**

- `vault/changePassword` exists, but nothing under `src/ui/` sends it. `ChangePasswordCard.jsx` is about website passwords.
- The vault key is the password-derived key itself, so it cannot be rotated without a password change. A leaked password, or a snapshot of the raw session key (`session-key.js:72-73`), stays valid for the life of the vault.
- If the path is invoked:
  - `storage.save` rotates the old-password document into `keyvault.vaultBackup` (`storage.js:54-57`), where it stays until the next write;
  - `keyvault.syncBase` (`vault-service.js:326`, `:372`) stays sealed under the old key with no expiry;
  - only `keyvault.deviceUnlock` is removed (`:205`).

  An attacker who knew the old password and later reads the profile can still open those copies.

**Smallest fix.**

- Add the UI.
- In `changeMasterPassword`, overwrite `keyvault.vaultBackup` with the new document, delete `keyvault.syncBase`, and tell the user to re-seed the sync file.
- Longer term: a random data key wrapped by the password key, so rotation does not depend on re-deriving.

### KV-11 — `SECURITY.md` and `README.md` make security claims the code does not meet

- **Severity:** Informational.
- **Where:**
  - `SECURITY.md:17-21`: "The extension makes no network requests by default. The sole exception is optional breach checking". The update check is on by default (`src/core/vault-data.js:19`) and contacts `api.github.com` (`update-service.js:25`). `README.md:97` states this correctly.
  - `README.md:105`: "Autofill matches on the registrable domain". The code matches any subdomain of the saved host, ignores scheme and port, and has no Public Suffix List (KV-01; `url-match.js:77-82` admits the last point).
  - `README.md:181` lists "a stranger at your unattended unlocked browser" as in scope. `SECURITY.md:29-31` lists "physical access to an unlocked browser" as out of scope.

**Smallest fix.** Correct the three statements so that reporters and users can rely on the documented scope.

---

## Needs validation

These are source-grounded leads whose outcome depends on a fact the source cannot show. None has a severity.

| ID  | Lead and trace                                                                                                                                                                                                                                                                                         | What is unknown                                                                                                                                                                                                                                         | What would settle it                                                                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V-1 | **Reverse tabnabbing from the vault page.** "Open website" calls `window.open(entry.urls[0], '_blank')` with no `noopener` (`src/ui/vault/ItemDetail.jsx:347`). Its siblings pass `noopener` (`ChangePasswordCard.jsx:92`, and the anchor at `ItemDetail.jsx:355-357`).                                | Whether Chrome lets the opened web page navigate its `chrome-extension://` opener (`window.opener.location = 'https://fake-unlock'`), turning the vault tab into a master-password phishing page                                                        | Locally: load the unpacked build, save an entry pointing at a local test page that runs `opener.location = 'http://localhost:…/fake'`, click "Open website", and see whether the vault tab navigates. Fix either way: add `'noopener,noreferrer'`                                                                         |
| V-2 | **KV-04 platform step.** Constant PRF salt plus a third-party RP ID (`webauthn.js:30`, `:217`; `device-key.js:52`)                                                                                                                                                                                     | Whether a normal page on the RP domain gets the same `prf.results.first` as the extension for the same credential and salt (the WebAuthn L3 spec says yes)                                                                                              | On a test machine, enrol device unlock with a domain you control as RP ID, then call `navigator.credentials.get` with the same `rpId`, credential ID and salt from a page on that domain, and compare the two outputs. Also have the owner confirm who controls `iamrraj.com` and `aftrdrk.dev`, and their renewal status |
| V-3 | **Clickjacking the save prompt.** The host elements have fixed ids (`save-prompt.js:23`, `inline-menu.js:19`) and are appended to the page's `documentElement` (`save-prompt.js:349`, `inline-menu.js:140`). The module claims page CSS "cannot … hide, or restyle the banner" (`save-prompt.js:7-8`). | Whether page CSS such as `#keyvault-save-prompt{opacity:0}` or `transform`/`filter` on the host overrides `:host { all: initial }`. Outer styles normally win in the cascade, which would make the prompt invisible but still clickable (feeding KV-08) | A Playwright test (the repo already has `tests/e2e/fixtures.js`) that injects that style and checks the computed opacity of the host. Fix: a random host tag name plus inline `!important` styles on the host                                                                                                             |
| V-4 | **Hostile backup's KDF cost.** `readBackup` passes the file's `kdf.iterations`/`hash` straight to `unlockVault` (`core/backup.js:79`, `core/seal.js:54-59`). `assertValidDocument` checks only that they are present (`seal.js:158-162`).                                                              | Whether a crafted backup with `iterations: 2**31` hangs the service worker for minutes. If so it is self-inflicted DoS: the user chose the file                                                                                                         | A unit test calling `readBackup` with a large `iterations` under a timeout. Fix: bound `iterations` to `[100000, 10000000]` and `hash` to `SHA-256` in `assertValidDocument`                                                                                                                                              |
| V-5 | **Release provenance.** No workflow builds or publishes releases. `scripts/package.js` zips a local `dist/`, and the update banner links users to whatever GitHub release is latest (`update-service.js:93`).                                                                                          | Who builds the zips attached to releases, on what machine, from which commit, and whether branch protection and release permissions are restricted                                                                                                      | An owner-observed check of the repository settings (branch protection on `main`, who may publish releases), plus a statement of how release assets are produced. A release workflow that builds from a tag and attaches checksums would make this verifiable                                                              |
| V-6 | **Dev mock in the shipped UI.** `dev-mock.js` is bundled into the UI and chosen at run time when `chrome.runtime.sendMessage` is undefined (`src/ui/lib/dev-mock.js:82-85`, `messaging.js:20`).                                                                                                        | Whether any shipped extension page can run with `chrome.runtime.sendMessage` undefined (it should not)                                                                                                                                                  | Load `dist/` and confirm `isDevEnvironment()` is `false` on `popup.html` and `vault.html`. Hardening: gate on `import.meta.env.DEV` so the mock is tree-shaken out of production                                                                                                                                          |

---

## Hardening notes (not findings)

- **CI actions are pinned by tag (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/upload-artifact@v4`), not by commit SHA** (`.github/workflows/ci.yml:18-19`, `:57`). The workflow has `contents: read` and no secrets, so a moved tag can only affect CI results, not a release.
- **The CI audit job would currently fail.** `npm audit` today reports 9 advisories, all in development tooling: `vite` 8.2.1 (high, dev server and `launch-editor`), `vitest`/`@vitest/mocker` (moderate), `undici` via `jsdom` (high), `cross-spawn` (critical, Windows batch spawning), `brace-expansion`, `js-yaml`, `source-map-js`. `npm audit --omit=dev` reports 0. The shipped runtime dependencies are only `preact` 10.29.8 and `jsqr` 1.4.0. The job (`ci.yml:37`, `--audit-level=moderate`) would fail until dev dependencies are bumped.
- **The pending-save stash is one global slot** (`messages.js:786-788`), and any page load clears it even on a mismatch (`:813`). A page in another tab can make a save prompt silently not appear. Key it by `sender.tab.id` plus origin.
- **"Scan for a 2FA code" asks every tab in every window and takes the first hit** (`src/ui/lib/messaging.js:172-196`). Without the `tabs` permission it cannot name the source tab. A hostile background tab can supply the secret that gets stored. Prefer the active tab only, or show the source origin.
- **`backup/restore` appends restored entries verbatim** (`messages.js:501-512`) instead of running them through `createEntry`. So a restored entry keeps fields such as `autoSubmit: true` from the file. This only matters for a backup the user did not make, which also needs that backup's passphrase.
- **The background accepts any byte array as a PRF output** (`messages.js:424-429`, `:442-443`). Someone with devtools on an unlocked extension page could enrol a known "PRF output" as a lasting password-free unlock. That person already has the vault, so this is persistence rather than new access.
- **The printable recovery kit can print the master password** on request (`src/ui/lib/printable-kit.js:154-162`), against the rule stated in `src/core/recovery-kit.js`. It also tells users to enter the master password to import a backup (`printable-kit.js:172`), but backups use a separate passphrase (`core/backup.js:12-16`). That pushes users toward reusing the master password as the backup passphrase.
- **Item links render stored URLs with no scheme allowlist** (`ItemDetail.jsx:355`, `CustomFieldsPanel.jsx:112`). Preact does not sanitise `javascript:` URLs, but the extension CSP `script-src 'self'` (`manifest.json:24-26`) blocks them, and Chrome blocks top-level `data:` navigation. Allowlisting `http(s):` at render time would remove the dependency on CSP.
- **Two settings are dead.** `lockOnBrowserClose` is never read (`vault-data.js:9`); session storage is cleared on browser close anyway, and the UI shows it as a fixed, disabled toggle (`Settings.jsx:93-99`).

---

## What is done well

- **Crypto primitives.**
  - PBKDF2-SHA256 with 600k iterations is a frozen default (`core/kdf.js:15-19`). Production passes no override (`service-worker.js:24`).
  - Salt is 16 random bytes per vault and per re-key (`kdf.js:21`, `:37`).
  - IV is 96-bit random on every call and cannot be supplied by a caller (`cipher.js:23-29`).
  - All failures collapse to one generic `DecryptionError` (`cipher.js:43-55`), with no plaintext fallback.
- **Wrong password vs. damaged vault.** A verifier separates the two without storing a hash of the password (`seal.js:51-81`).
- **Key custody.**
  - The session key is refused unless `setAccessLevel('TRUSTED_CONTEXTS')` is available (`session-key.js:47-71`). It is re-applied on every worker wake (`service-worker.js:32-47`).
  - Keys reloaded from the session are non-extractable unless a caller opts in (`session-key.js:90-106`).
- **Randomness.** All of it comes from `crypto.getRandomValues` with rejection sampling (`core/random.js`). There is no `Math.random` anywhere in `src/`.
- **Message boundary.**
  - Handlers are default-deny (`messages.js:1062`).
  - Content scripts receive summaries only (`:91-108`). The richer search projection never reaches them (`:154-162`).
  - Only `login` entries that are neither trashed nor archived are ever offered to a page (`url-match.js:105-121`).
  - Matching on label boundaries defeats `bank.com.evil.co` (`url-match.js:88-96`).
  - `javascript:`/`data:` URLs never match (`url-match.js:62-65`).
- **Content-script DOM hygiene.**
  - Closed shadow roots, and only `textContent` and DOM construction; no HTML-string sinks.
  - Cross-origin frames are refused (`content/index.js:26-36`).
  - Auto-submit is per entry, off by default, and needs strict `=== true` (`entry.js:121-123`; `messages.js:990-992`).
- **No web exposure.** No `externally_connectable` and no `web_accessible_resources`. Permissions are minimal (`storage`, `alarms`, `activeTab`) with no required host permissions (`manifest.json:22-23`). The CSP is `script-src 'self'; object-src 'self'` (`:24-26`).
- **Breach check.**
  - It is opt-in (`breach-service.js`) and sends only a 5-hex-character SHA-1 prefix.
  - It uses `Add-Padding`, `credentials: 'omit'`, `no-store` and `no-referrer`.
  - "Unknown" is never reported as "safe".
- **Update check.** It never downloads or runs anything. It sends no credentials. Draft and pre-release releases are ignored. The release URL is rendered as a `rel="noreferrer noopener"` link (`update-service.js:48-109`, `UpdateBanner.jsx:68-72`).
- **Backups.** They use their own passphrase (minimum 12 characters) and a freshly derived key (`core/backup.js:34-50`). Restore merges and never replaces (`messages.js:486-516`). Purge is only possible from the trash (`messages.js:321-333`).
- **Sync.** It refuses a file from a different vault (salt check) and fails closed on a file that will not decrypt (`vault-service.js:339-350`). A conflict keeps both versions (`sync-merge.js:169-180`).
- **Search.** It never indexes passwords, notes, TOTP secrets or hidden custom-field values (`vault-data.js:136-175`).
- **Supply chain.**
  - All 442 lockfile packages resolve from `registry.npmjs.org` with `integrity` hashes. There are no git, tarball or link sources.
  - The only install scripts are the optional dev-only `fsevents`.
  - CI uses `pull_request` (not `pull_request_target`) and `contents: read`, with no secrets.
  - Background and core code ships unminified and byte-identical to `src/` (`scripts/build.js:42-45`), and the UI and content bundles are unminified (`vite.config.js:32`, `vite.content.config.js:25`).
  - `*.pem` is git-ignored (`.gitignore:16-17`). A grep of the full git history found no committed private keys or tokens; the only matches are the SSH-key parser and its tests.

---

## Coverage

| Area                                              | Status                                           | What was read                                                                                                                                                  | Result                                                                                                                                              |
| ------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master password and key derivation                | Audited                                          | `core/kdf.js`, `core/seal.js`, `background/vault-service.js`, `screens/Onboarding.jsx`, `screens/Unlock.jsx`                                                   | KV-10. A KDF downgrade via stored params was rejected: a changed `iterations` or `hash` changes the key, so the verifier fails                      |
| Vault encryption and storage                      | Audited                                          | `core/cipher.js`, `core/encoding.js`, `core/random.js`, `background/storage.js`                                                                                | No finding. Old-key copies are covered in KV-10                                                                                                     |
| Memory handling of secrets                        | Audited                                          | `background/session-key.js`, `auto-lock.js`, `service-worker.js`, `VaultApp.jsx`, `ItemDetail.jsx`, `messaging.js` (clipboard), pending stash in `messages.js` | KV-06, KV-07, KV-09. JS strings cannot be zeroed; this is inherent and not reported                                                                 |
| Extension permissions and manifest                | Audited                                          | `src/manifest.json`, `tests/background/manifest.test.js`                                                                                                       | No finding. The optional RP host permissions feed KV-04                                                                                             |
| Messaging: background ↔ content ↔ extension pages | Audited                                          | `background/messages.js` (all handlers), `browser-api.js`, `content/index.js`, `ui/lib/messaging.js`                                                           | KV-05; hardening notes on the stash and the tab scan                                                                                                |
| Autofill and what a hostile page can trigger      | Audited                                          | `content/*.js`, `core/url-match.js`, `core/vault-data.js`                                                                                                      | KV-01, KV-02, KV-08; V-3                                                                                                                            |
| Import, export and backup                         | Audited                                          | `core/backup.js`, `core/importers.js`, `core/csv.js`, `core/entry.js`, `vault/BackupSection.jsx`, `ui/lib/printable-kit.js`, `core/recovery-kit.js`            | V-4; hardening notes. There is no plaintext CSV export, so CSV formula injection does not apply                                                     |
| Sync                                              | Audited                                          | `core/sync-merge.js`, `ui/lib/sync-file.js`, `vault-service.js#syncWith`, `docs/design/2026-08-25-encrypted-sync.md`                                           | KV-03                                                                                                                                               |
| Device unlock (WebAuthn PRF)                      | Audited                                          | `ui/lib/webauthn.js`, `core/device-key.js`, `vault/DeviceUnlock.jsx`                                                                                           | KV-04; V-2                                                                                                                                          |
| Update check                                      | Audited                                          | `background/update-service.js`, `core/version.js`, `vault/UpdateBanner.jsx`                                                                                    | KV-11 (documentation); V-5                                                                                                                          |
| Breach check                                      | Audited                                          | `background/breach-service.js`, `core/breach-check.js`, `vault/SecurityTab.jsx`                                                                                | No finding                                                                                                                                          |
| UI rendering of untrusted data                    | Audited                                          | grep of every HTML, URL and `window.open` sink in `src/ui`; `ItemDetail.jsx`, `CustomFieldsPanel.jsx`, `ChangePasswordCard.jsx`, `printable-kit.js`            | V-1; hardening note on URL schemes                                                                                                                  |
| TOTP and QR scanning                              | Partially audited                                | `content/qr-scan.js` entry points, `messaging.js#scanOpenTabsForTotp`, `core/totp.js` call sites                                                               | Hardening note. The `jsqr` decoder internals and `ui/lib/qr-decode.js` image handling were not reviewed line by line                                |
| Dependencies and lockfile                         | Audited                                          | `package.json`, `package-lock.json` (every `resolved`/`integrity`/`hasInstallScript`), `npm audit`                                                             | Hardening note (dev-only advisories)                                                                                                                |
| Build and release                                 | Audited (source); release process not observable | `scripts/build.js`, `scripts/package.js`, `scripts/make-icons.js` (not security-relevant), `vite*.js`, `.github/workflows/ci.yml`, `.gitignore`                | V-5; hardening note on action pinning                                                                                                               |
| Secrets in source and history                     | Audited                                          | Grep of the tree and of `git log --all -p` for key and token patterns                                                                                          | Clean                                                                                                                                               |
| Travel mode                                       | Not audited                                      | —                                                                                                                                                              | Design document only (`docs/design/2026-08-25-travel-mode.md`); no implementation in `src/`                                                         |
| Runtime and browser behaviour                     | Not audited                                      | —                                                                                                                                                              | No target code, unit harness, browser or e2e test was run for this audit (see below). V-1 to V-6 list the checks that need it                       |
| Test suite adequacy                               | Not audited                                      | —                                                                                                                                                              | Tests were read only as evidence. `tests/core/url-match.test.js` and `tests/core/sync-merge.test.js` have no case for the KV-01 or KV-03 conditions |

---

## Method and limits

- **Workflow.** This followed the security-audit skill's deep profile:
  - map the principals and trust boundaries first;
  - take every attack class in `ATTACK-CLASSES.md` plus the `CLIENT-SIDE.md`, `DATA-ISOLATION-AND-LIFECYCLE.md` and `SUPPLY-CHAIN-AND-RELEASE.md` companions to each boundary;
  - re-check every candidate against the cited source before reporting it.
- **Delegated hunters.** Five read-only hunters were run in parallel, one per boundary group. Their candidates were treated as leads, not findings. Each one kept here was re-read line by line, and several were corrected:
  - KV-06: the content script's observer stops after 20 s, so keeping the vault unlocked needs page reloads or new frames, not just DOM churn;
  - KV-10: the change-password path has no UI caller.
- **Hunters that did not finish.** Three hunters (supply chain, import/backup/sync, UI rendering) stopped before returning results. Those areas were reviewed directly.
- **Differences from the skill.** The task allowed exactly one new file, and no sandbox was available to run target code safely:
  - no `run-metadata.json`, `coverage-ledger.json`, `findings.json` or separate report files were written;
  - the skill's validator scripts were not run (they are not installed);
  - no target code, unit harness or browser was executed. Every "confirmed" finding rests on a complete source trace, plus a stated platform fact where one is needed. Run the regression tests listed under each finding first when fixing.
- **What was executed.** The only commands were `npm ci`, `npm audit`, a read-only parse of `package-lock.json`, `grep`, and `git log`.
- **Repeat audits.** One pass does not exhaust a target. A later run should start from the coverage table above, the V-items, and the two partially audited areas.
