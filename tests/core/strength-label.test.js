import { describe, it, expect } from 'vitest';
const load = async () => (await import('../../src/core/strength-label.js')).strengthLabel;

describe('strengthLabel', () => {
  it('labels 0 and 1 as Weak', async () => {
    const strengthLabel = await load();
    expect(strengthLabel(0)).toBe('Weak');
    expect(strengthLabel(1)).toBe('Weak');
  });
  it('labels 2 as Fair', async () => expect((await load())(2)).toBe('Fair'));
  it('labels 3 as Good', async () => expect((await load())(3)).toBe('Good'));
  it('labels 4 as Strong', async () => expect((await load())(4)).toBe('Strong'));
  it('clamps below 0 to Weak', async () => {
    const strengthLabel = await load();
    expect(strengthLabel(-1)).toBe('Weak');
    expect(strengthLabel(-Infinity)).toBe('Weak');
  });
  it('clamps above 4 to Strong', async () => {
    const strengthLabel = await load();
    expect(strengthLabel(5)).toBe('Strong');
    expect(strengthLabel(Infinity)).toBe('Strong');
  });
  it('treats non-numbers as 0', async () => {
    const strengthLabel = await load();
    expect(strengthLabel('3')).toBe('Weak');
    expect(strengthLabel(undefined)).toBe('Weak');
    expect(strengthLabel(null)).toBe('Weak');
    expect(strengthLabel(NaN)).toBe('Weak');
  });
});
