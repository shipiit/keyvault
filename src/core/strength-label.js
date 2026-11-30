/**
 * Map a 0–4 strength score to a short human label. Out-of-range scores are
 * clamped; anything that is not a number counts as 0.
 */
const LABELS = ['Weak', 'Weak', 'Fair', 'Good', 'Strong'];

export function strengthLabel(score) {
  const n = typeof score === 'number' && !Number.isNaN(score) ? score : 0;
  return LABELS[Math.min(4, Math.max(0, Math.floor(n)))];
}
