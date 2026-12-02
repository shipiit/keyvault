import {
  createVaultDocument,
  unlockVault,
  sealVaultData,
  openVaultData,
  buildVaultDocument,
} from '../core/seal.js';
import { createVaultData } from '../core/vault-data.js';
import { deriveKey, createKdfParams } from '../core/kdf.js';
import { fromBase64 } from '../core/encoding.js';
import { KeyVaultError } from '../core/errors.js';
import { createVaultStorage } from './storage.js';
import { createSessionKeyStore } from './session-key.js';
import { wrapVaultKey, unwrapVaultKey } from '../core/device-key.js';
import { mergeVaults } from '../core/sync-merge.js';

/**
 * Where the device-wrapped vault key lives.
 *
 * Persistent, unlike the session key: the point is that it survives a
 * browser restart. It is useless without this device's authenticator.
 */
/** The last state this device agreed with, kept sealed. */
const SYNC_BASE_KEY = 'keyvault.syncBase';

const DEVICE_UNLOCK_KEY = 'keyvault.deviceUnlock';

/** Raised when an operation needs an unlocked vault and the vault is locked. */
export class VaultLockedError extends KeyVaultError {}

/**
 * Minimum master password length.
 *
 * Local-only storage means there is no server-side rate limit and no account
 * recovery: an attacker with the vault file can attempt passwords entirely
 * offline, as fast as their hardware allows. The 600k-iteration KDF raises the
 * cost per guess, but only a password with real entropy makes that matter.
 */
export const MIN_MASTER_PASSWORD_LENGTH = 12;

/**
 * Orchestrates the vault: key custody, persistence, lock state, and the
 * encrypt/decrypt cycle around every read and write.
 *
 * Holds no state of its own. Everything lives in `chrome.storage`, because a
 * Manifest V3 service worker can be terminated between any two calls — an
 * instance field would be gone by the next message.
 *
 * @param {object} options
 * @param {object} options.chrome extension API namespace
 * @param {{iterations?: number}} [options.kdfOverrides] test hook for a cheap KDF
 * @param {Function} [options.onDerive] test hook, called on each key derivation
 */
export function createVaultService({ chrome, kdfOverrides = {}, onDerive = null }) {
  const storage = createVaultStorage(chrome);
  const sessionKey = createSessionKeyStore(chrome);

  /**
   * Derive a key, always extractable: it must be parked in session storage as
   * raw bytes to survive a worker restart. See `session-key.js`.
   */
  async function derive(password, params) {
    if (onDerive !== null) {
      onDerive();
    }
    return deriveKey(password, params, { extractable: true });
  }

  function assertPasswordStrength(password) {
    if (typeof password !== 'string' || password.length < MIN_MASTER_PASSWORD_LENGTH) {
      throw new RangeError(
        `master password must be at least ${MIN_MASTER_PASSWORD_LENGTH} characters`,
      );
    }
  }

  async function requireKey() {
    const key = await sessionKey.load();
    if (key === null) {
      throw new VaultLockedError('vault is locked');
    }
    return key;
  }

  return {
    /**
     * @returns {Promise<{initialized: boolean, locked: boolean}>}
     */
    async getStatus() {
      return {
        initialized: await storage.exists(),
        locked: !(await sessionKey.isUnlocked()),
      };
    },

    /**
     * Create a new vault and leave it unlocked.
     *
     * @param {string} password
     */
    async create(password) {
      if (await storage.exists()) {
        throw new Error('a vault already exists; refusing to overwrite it');
      }
      assertPasswordStrength(password);

      await sessionKey.initialize();
      const doc = await createVaultDocument(password, createVaultData(), kdfOverrides);
      await storage.save(doc);

      const kdf = {
        hash: doc.kdf.hash,
        iterations: doc.kdf.iterations,
        salt: fromBase64(doc.kdf.salt),
      };
      await sessionKey.store(await derive(password, kdf));
    },

    /**
     * @param {string} password
     */
    async unlock(password) {
      const doc = await storage.load();
      if (doc === null) {
        throw new Error('no vault to unlock');
      }
      await sessionKey.initialize();

      // unlockVault raises InvalidPasswordError for a wrong password and
      // ParseError for a damaged payload, which the caller needs to tell
      // apart: one means "try again", the other means "restore a backup".
      await unlockVault(doc, password);

      const kdf = {
        hash: doc.kdf.hash,
        iterations: doc.kdf.iterations,
        salt: fromBase64(doc.kdf.salt),
      };
      await sessionKey.store(await derive(password, kdf));
    },

    async lock() {
      await sessionKey.clear();
    },

    /**
     * @returns {Promise<object>} decrypted VaultData
     */
    async getData() {
      const key = await requireKey();
      const doc = await storage.load();
      if (doc === null) {
        throw new Error('no vault to read');
      }
      return openVaultData(key, doc.data);
    },

    /**
     * Read, transform, and persist the vault in one step.
     *
     * The key is reused rather than re-derived: at 600k iterations, deriving
     * per write would add a fifth of a second to every keystroke-level save.
     *
     * @param {(data: object) => object} transform
     * @returns {Promise<object>} the updated VaultData
     */
    async mutate(transform) {
      const key = await requireKey();
      const doc = await storage.load();
      if (doc === null) {
        throw new Error('no vault to update');
      }
      const updated = transform(await openVaultData(key, doc.data));
      await storage.save({ ...doc, data: await sealVaultData(key, updated) });
      return updated;
    },

    /**
     * Re-encrypt the whole vault under a new master password.
     *
     * A fresh salt is generated rather than reused, so the new document shares
     * no derivation parameters with the old one.
     *
     * @param {string} currentPassword
     * @param {string} newPassword
     */
    async changeMasterPassword(currentPassword, newPassword) {
      const doc = await storage.load();
      if (doc === null) {
        throw new Error('no vault to update');
      }
      assertPasswordStrength(newPassword);

      // Verifies the current password and gives us the plaintext to re-seal.
      const { data } = await unlockVault(doc, currentPassword);

      const kdf = createKdfParams(kdfOverrides);
      const newKey = await derive(newPassword, kdf);
      // Replaces the backup too: a rotated-in copy of the old document would
      // still open with the old password, which is what the user is retiring.
      await storage.replace(await buildVaultDocument(newKey, kdf, data));
      await sessionKey.store(newKey);

      // The wrapped copy is of the *old* key, so it would no longer open
      // this vault. Leaving it would mean a device unlock that silently
      // fails; removing it makes the user re-enable deliberately.
      //
      // The sync base is a whole vault sealed under the old key. The next
      // sync refuses the old file on its salt and never reaches the line
      // that refreshes the base, so it would sit there indefinitely.
      await chrome.storage.local.remove([DEVICE_UNLOCK_KEY, SYNC_BASE_KEY]);
    },

    /**
     * Wrap the currently unlocked key for device unlock.
     *
     * Requires the vault to be unlocked already: there is nothing to wrap
     * otherwise, and requiring the master password first is what keeps
     * device unlock a second door rather than a replacement.
     *
     * @param {Uint8Array} prfOutput
     * @param {string} credentialId
     */
    async enableDeviceUnlock(prfOutput, credentialId, rpId) {
      // Extractable, unlike everywhere else: wrapping means encrypting the
      // key's own bytes, so they have to be readable. The service worker is
      // almost always a fresh one by the time this runs — the key it reloads
      // from session storage is non-extractable, which is what made enrolling
      // fail with "vault key must be extractable".
      const key = await sessionKey.load({ extractable: true });
      if (key === null) {
        throw new VaultLockedError('vault is locked');
      }
      const record = await wrapVaultKey(key, prfOutput, credentialId);
      // The RP ID is stored with the record: unlocking must use the same one
      // the credential was registered under, or the authenticator will not
      // release the key material.
      await chrome.storage.local.set({ [DEVICE_UNLOCK_KEY]: { ...record, rpId } });
      return { enabled: true };
    },

    async disableDeviceUnlock() {
      await chrome.storage.local.remove(DEVICE_UNLOCK_KEY);
      return { enabled: false };
    },

    /**
     * @returns {Promise<{enabled: boolean, credentialId: string|null}>}
     */
    async getDeviceUnlock() {
      const stored = await chrome.storage.local.get(DEVICE_UNLOCK_KEY);
      const record = stored[DEVICE_UNLOCK_KEY];
      return {
        enabled: record !== undefined,
        credentialId: record?.credentialId ?? null,
        rpId: record?.rpId ?? null,
      };
    },

    /**
     * Unlock using a PRF output from the platform authenticator.
     *
     * @param {Uint8Array} prfOutput
     */
    async unlockWithDevice(prfOutput) {
      const stored = await chrome.storage.local.get(DEVICE_UNLOCK_KEY);
      const record = stored[DEVICE_UNLOCK_KEY];
      if (record === undefined) {
        throw new Error('device unlock is not set up on this device');
      }

      await sessionKey.initialize();
      const key = await unwrapVaultKey(record, prfOutput);

      // Prove the key actually opens this vault before reporting success.
      // A stale wrapped key from a vault that has since been re-keyed would
      // otherwise leave the UI unlocked against data it cannot read.
      const doc = await storage.load();
      await openVaultData(key, doc.data);

      await sessionKey.store(key);
    },

    /**
     * @returns {Promise<boolean>} whether a recoverable backup exists
     */
    async hasBackup() {
      return (await storage.loadBackup()) !== null;
    },

    /**
     * Promote the backup to being the live vault, after a corrupt payload.
     */
    async restoreFromBackup() {
      await storage.restoreFromBackup();
      await sessionKey.clear();
    },

    /**
     * The raw encrypted document, for backup export. Still encrypted — this
     * exposes no secrets.
     *
     * @returns {Promise<object|null>}
     */
    /**
     * Merge a vault document from another device into this one.
     *
     * The remote document is the same sealed format this vault already
     * writes, so it opens with the same key — which is only true if both
     * devices share a master password, and that is the point: whatever holds
     * the file in between sees ciphertext.
     *
     * The base — the state this device last agreed with — is kept sealed in
     * local storage rather than in the clear. Without it the merge would be
     * two-way and could not tell "I added this" from "they deleted this".
     *
     * @param {object|null} remoteDocument
     * @param {string} remoteName
     * @returns {Promise<{document: object, report: object}>}
     */
    async syncWith(remoteDocument, remoteName = 'another device') {
      const key = await requireKey();
      const doc = await storage.load();
      if (doc === null) {
        throw new Error('no vault to sync');
      }
      const local = await openVaultData(key, doc.data);

      // Nothing there yet: this device seeds the file.
      if (remoteDocument === null || remoteDocument === undefined) {
        const document = await storage.load();
        await chrome.storage.local.set({ [SYNC_BASE_KEY]: document });
        return {
          document,
          report: {
            unchanged: 0,
            fromLocal: local.entries.length,
            fromRemote: 0,
            conflicts: [],
            resurrected: [],
          },
        };
      }

      // Refuse two unrelated vaults outright. The salt is per-vault, so a
      // mismatch means somebody pointed this at the wrong file — and merging
      // would produce a vault belonging to neither.
      if (remoteDocument?.kdf?.salt !== doc.kdf.salt) {
        throw new Error(
          'that file belongs to a different vault — check the sync file, or its vault ID in the recovery kit',
        );
      }

      // Fails closed: a truncated or tampered file will not decrypt, and a
      // good local vault must never be overwritten by one that did not.
      const remote = await openVaultData(key, remoteDocument.data);

      const stored = await chrome.storage.local.get(SYNC_BASE_KEY);
      const baseDocument = stored[SYNC_BASE_KEY] ?? null;
      const base =
        baseDocument === null ? { entries: [] } : await openVaultData(key, baseDocument.data);

      const { entries, report } = mergeVaults({
        base: base.entries,
        local: local.entries,
        remote: remote.entries,
        remoteName,
        now: Date.now(),
      });

      // Settings stay local in this phase. They are per-device preferences
      // — an auto-lock timer that suits a laptop need not suit a desktop —
      // and merging them would be the least valuable place to spend the
      // risk.
      await this.replaceEntries(entries);

      const document = await storage.load();
      await chrome.storage.local.set({ [SYNC_BASE_KEY]: document });
      return { document, report };
    },

    /**
     * Replace the entry list wholesale. Used only by the merge, which has
     * already decided what the vault should contain.
     *
     * @param {object[]} entries
     */
    async replaceEntries(entries) {
      await this.mutate((data) => ({ ...data, entries }));
    },

    async exportDocument() {
      return storage.load();
    },
  };
}
