/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../../src/ui/lib/messaging.js', () => ({
  send: vi.fn(async () => ({ enabled: false, credentialId: null, rpId: null })),
  unlockVault: vi.fn(),
}));

const { Unlock } = await import('../../src/ui/screens/Unlock.jsx');

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8'));

afterEach(cleanup);

describe('Unlock screen', () => {
  it('shows the app version in small muted text at the bottom of the screen', () => {
    // The version is how a person reports a bug or confirms which build they
    // are running, so it belongs on the one screen they land on first.
    const { container } = render(<Unlock onUnlocked={vi.fn()} />);

    const version = screen.getByText(`KeyVault v${pkg.version}`);
    expect(version.className).toContain('text-[var(--color-fg-muted)]');
    expect(version.className).toContain('text-xs');
    // Last element in the form, so it sits at the bottom of the screen.
    expect(container.querySelector('form').lastElementChild).toBe(version);
  });
});
