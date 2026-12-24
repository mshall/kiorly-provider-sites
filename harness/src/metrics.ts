/** Nearest-rank percentile. Empty input gives NaN, which callers treat as "no data" (never as a pass). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1] as number;
}
export const maxOf = (values: readonly number[]): number => (values.length === 0 ? Number.NaN : values.reduce((m, v) => (v > m ? v : m), -Infinity));
