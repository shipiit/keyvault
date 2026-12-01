import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Offline guard for the `audit` CI job (`npm ci && npm audit
 * --audit-level=moderate`). `npm audit` needs the network, so this pins the
 * lowest version of each package that cleared an advisory and fails if the
 * lockfile resolves anything older. Raise a floor when a newer advisory lands.
 */
const FLOORS = {
  'cross-spawn': '7.0.7', // GHSA-ghv9-86vm-4v8m
  vite: '8.2.3',
  undici: '7.30.1',
  'brace-expansion': '1.1.21',
  'js-yaml': '4.3.2',
  'source-map-js': '1.2.2',
  '@vitest/mocker': '4.1.12',
  vitest: '4.1.12',
  '@vitest/coverage-v8': '4.1.12',
};

const parse = (v) => v.split('-')[0].split('.').map(Number);
const atLeast = (version, floor) => {
  const a = parse(version);
  const b = parse(floor);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
};

const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));

describe('package-lock.json stays above the audit advisory floors', () => {
  for (const [name, floor] of Object.entries(FLOORS)) {
    it(`${name} >= ${floor} everywhere it is installed`, () => {
      const found = Object.entries(lock.packages)
        .filter(
          ([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`),
        )
        .map(([path, pkg]) => ({ path, version: pkg.version }));
      expect(found.length).toBeGreaterThan(0);
      for (const { path, version } of found) {
        expect(atLeast(version, floor), `${path}@${version} is below ${floor}`).toBe(true);
      }
    });
  }
});
