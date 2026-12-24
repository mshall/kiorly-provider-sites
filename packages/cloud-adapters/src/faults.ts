import { AdapterError, type AdapterErrorKind } from './errors.js';

/**
 * Failure injection for the in-memory doubles. A double calls `check(op)` at the start of every operation; a test plans failures
 * (`failNext`) or a hook that runs mid-operation (`onCall`) to interleave another actor at an exact point (race tests).
 */
export class Faults {
  private readonly plan = new Map<string, { remaining: number; kind: AdapterErrorKind }>();
  private readonly hooks = new Map<string, () => Promise<void> | void>();
  readonly calls = new Map<string, number>();

  failNext(op: string, times = 1, kind: AdapterErrorKind = 'TRANSIENT'): this {
    this.plan.set(op, { remaining: times, kind });
    return this;
  }

  /** Fail every call to `op` until `clear`. */
  failAlways(op: string, kind: AdapterErrorKind = 'TRANSIENT'): this {
    this.plan.set(op, { remaining: Number.POSITIVE_INFINITY, kind });
    return this;
  }

  /** Run `fn` once, at the start of the next call to `op` (before any effect of that call). */
  onNext(op: string, fn: () => Promise<void> | void): this {
    this.hooks.set(op, fn);
    return this;
  }

  clear(op?: string): void {
    if (op === undefined) { this.plan.clear(); this.hooks.clear(); } else { this.plan.delete(op); this.hooks.delete(op); }
  }

  count(op: string): number { return this.calls.get(op) ?? 0; }

  async check(op: string): Promise<void> {
    this.calls.set(op, this.count(op) + 1);
    const hook = this.hooks.get(op);
    if (hook) { this.hooks.delete(op); await hook(); }
    const p = this.plan.get(op);
    if (p && p.remaining > 0) {
      p.remaining -= 1;
      if (p.remaining === 0) this.plan.delete(op);
      throw new AdapterError(p.kind, `injected ${p.kind} failure in ${op}`);
    }
  }
}
