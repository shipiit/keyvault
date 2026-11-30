import { describe, it, expect } from 'vitest';
import { strengthLabel } from '../../src/core/strength-label.js';

describe('strengthLabel', () => {
  it('labels 0 and 1 as Weak', () => {
    expect(strengthLabel(0)).toBe('Weak');
    expect(strengthLabel(1)).toBe('Weak');
  });
  it('labels 2 as Fair', () => expect(strengthLabel(2)).toBe('Fair'));
  it('labels 3 as Good', () => expect(strengthLabel(3)).toBe('Good'));
  it('labels 4 as Strong', () => expect(strengthLabel(4)).toBe('Strong'));
  it('clamps below 0 to Weak', () => {
    expect(strengthLabel(-1)).toBe('Weak');
    expect(strengthLabel(-Infinity)).toBe('Weak');
  });
  it('clamps above 4 to Strong', () => {
    expect(strengthLabel(5)).toBe('Strong');
    expect(strengthLabel(Infinity)).toBe('Strong');
  });
  it('treats non-numbers as 0', () => {
    expect(strengthLabel('3')).toBe('Weak');
    expect(strengthLabel(undefined)).toBe('Weak');
    expect(strengthLabel(null)).toBe('Weak');
    expect(strengthLabel(NaN)).toBe('Weak');
  });
});
