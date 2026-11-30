import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const uiDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/ui');

/**
 * The HTML entry points are served by `vite` in development as well as packaged
 * into the extension. Without an explicit icon, Chromium requests `/favicon.ico`
 * from the page's origin on its own, which 404s in the dev preview and logs a
 * console error. An empty `data:` icon stops the guessing in both places.
 */
describe.each(['popup.html', 'vault.html'])('%s', (page) => {
  it('declares its own icon so Chromium does not request /favicon.ico', () => {
    const html = readFileSync(resolve(uiDir, page), 'utf8');
    expect(html).toMatch(/<link[^>]*\brel="icon"[^>]*>/);
  });
});
