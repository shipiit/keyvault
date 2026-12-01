import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'vite';
import { chromium } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * The dev preview must load the vault and popup without a 404. Chromium requests
 * /favicon.ico from the origin on its own when a page declares no icon, and in
 * the dev preview that file does not exist, so every vault load logged a 404.
 *
 * This runs the real Vite dev server and a real Chrome, and records every
 * 4xx/5xx the server returns, so it fails on the favicon request itself and on
 * any icon the page declares that 404s. It uses the installed Chrome with a
 * persistent profile: Playwright's ephemeral Chromium never issues the favicon
 * request, so it cannot show the report.
 *
 * Each page gets its own fresh profile. Chrome remembers that an origin has no
 * icon, so a shared profile lets whichever page loads first hide the request
 * from the rest, and the popup then passes even with its icon removed.
 */
describe('dev preview', () => {
  let server;
  let baseUrl;
  const failures = [];

  beforeAll(async () => {
    server = await createServer({
      configFile: resolve(repoDir, 'vite.config.js'),
      logLevel: 'silent',
      server: { port: 0 },
      plugins: [
        {
          name: 'record-failed-responses',
          configureServer(devServer) {
            devServer.middlewares.use((req, res, next) => {
              res.on('finish', () => {
                if (res.statusCode >= 400) failures.push(`${req.url} -> ${res.statusCode}`);
              });
              next();
            });
          },
        },
      ],
    });
    await server.listen();
    baseUrl = server.resolvedUrls.local[0].replace(/\/$/, '');
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it.each(['/vault.html?state=open', '/popup.html'])(
    '%s loads with no failed responses or console errors',
    async (path) => {
      failures.length = 0;
      const profileDir = await mkdtemp(join(tmpdir(), 'keyvault-dev-preview-'));
      const context = await chromium.launchPersistentContext(profileDir, {
        channel: 'chrome',
        headless: true,
      });
      try {
        const page = await context.newPage();
        const consoleErrors = [];
        page.on('console', (message) => {
          if (message.type() === 'error') consoleErrors.push(message.text());
        });

        await page.goto(`${baseUrl}${path}`, { waitUntil: 'load' });
        await page.waitForTimeout(1500);

        expect(failures, `dev server returned errors for ${path}`).toEqual([]);
        expect(consoleErrors, `console errors on ${path}`).toEqual([]);
      } finally {
        await context.close();
        await rm(profileDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
