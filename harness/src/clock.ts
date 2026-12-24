/** Deterministic discrete-event clock. Nothing in the harness reads wall-clock time or sleeps. */
export const EPOCH0 = Date.parse('2026-12-24T12:00:00Z');

interface Task { at: number; seq: number; fn: () => void; cancelled: boolean }
export interface Cancel { cancel(): void }

export class FakeClock {
  private heap: Task[] = [];
  private counter = 0;
  private t: number;
  constructor(start: number = EPOCH0) { this.t = start; }

  now(): number { return this.t; }

  after(delayMs: number, fn: () => void): Cancel {
    const task: Task = { at: this.t + Math.max(0, Math.round(delayMs)), seq: this.counter++, fn, cancelled: false };
    this.push(task);
    return { cancel: () => { task.cancelled = true; } };
  }

  every(intervalMs: number, fn: () => void, firstDelayMs: number = intervalMs): Cancel {
    let stopped = false;
    const tick = (): void => { if (stopped) return; fn(); if (!stopped) this.after(intervalMs, tick); };
    this.after(firstDelayMs, tick);
    return { cancel: () => { stopped = true; } };
  }

  /** Runs every task due at or before `endMs`, then leaves the clock at `endMs`. */
  runUntil(endMs: number): void {
    for (;;) {
      const top = this.heap[0];
      if (!top || top.at > endMs) break;
      this.pop();
      if (top.cancelled) continue;
      this.t = top.at;
      top.fn();
    }
    if (endMs > this.t) this.t = endMs;
  }

  runFor(ms: number): void { this.runUntil(this.t + ms); }
  pending(): number { return this.heap.filter((x) => !x.cancelled).length; }

  private less(a: Task, b: Task): boolean { return a.at < b.at || (a.at === b.at && a.seq < b.seq); }
  private push(x: Task): void {
    const h = this.heap;
    h.push(x);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const hp = h[p] as Task;
      if (!this.less(x, hp)) break;
      h[i] = hp;
      i = p;
    }
    h[i] = x;
  }
  private pop(): void {
    const h = this.heap;
    const last = h.pop() as Task;
    if (h.length === 0) return;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      if (l >= h.length) break;
      const r = l + 1;
      const c = r < h.length && this.less(h[r] as Task, h[l] as Task) ? r : l;
      if (!this.less(h[c] as Task, last)) break;
      h[i] = h[c] as Task;
      i = c;
    }
    h[i] = last;
  }
}
