import { describe, expect, it } from 'vitest';
import { NORMAL_PROPAGATION_MS, REVOCATION_PROPAGATION_MS, STALE_WINDOW_MS, withinDeadline } from './index.js';

describe('propagation targets', () => {
  it('revocation is strictly faster than normal content, which is faster than the stale window', () => {
    expect(REVOCATION_PROPAGATION_MS).toBeLessThan(NORMAL_PROPAGATION_MS);
    expect(NORMAL_PROPAGATION_MS).toBeLessThan(STALE_WINDOW_MS);
  });
  it('withinDeadline fails closed on bad input', () => {
    expect(withinDeadline(9_999, REVOCATION_PROPAGATION_MS)).toBe(true);
    expect(withinDeadline(10_001, REVOCATION_PROPAGATION_MS)).toBe(false);
    expect(withinDeadline(Number.NaN, REVOCATION_PROPAGATION_MS)).toBe(false);
    expect(withinDeadline(-1, REVOCATION_PROPAGATION_MS)).toBe(false);
  });
});
