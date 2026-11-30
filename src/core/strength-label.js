const LABELS = ['Weak', 'Weak', 'Fair', 'Good', 'Strong'];

/**
 * Map a 0–4 strength score to a short human label. Out-of-range scores are
 * clamped; anything that is not a number counts as 0.
 *
 * @param {number} score Strength score, nominally an integer from 0 to 4.
 * @returns {'Weak' | 'Fair' | 'Good' | 'Strong'} 'Weak' for 0–1, 'Fair' for 2,
 *   'Good' for 3 and 'Strong' for 4.
 */
export function strengthLabel(score) {
  const n = typeof score === 'number' && !Number.isNaN(score) ? score : 0;
  return LABELS[Math.min(4, Math.max(0, Math.floor(n)))];
}
