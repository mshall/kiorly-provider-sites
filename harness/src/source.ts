import type { KeyObject } from 'node:crypto';
import {
  GENESIS_PREV_HASH, MAX_VALIDITY_MS, HEARTBEAT_INTERVAL_MS, docHash, stateRootOf,
  type ShardState, type SignedRevocationDoc,
} from '../../packages/revocation/contract/revocation-doc.v1.js';
import { signDoc } from '../../packages/revocation/contract/vectors.js';
import type { FakeClock } from './clock.js';
import type { Prng } from './prng.js';
import type { Renderer } from './renderer.js';

export interface SourceConfig {
  shard: number;
  keyId: string;
  /** Delay between the authoritative commit and the signer issuing a doc that covers it (design budget: <= 1 s). */
  commitToSignerMs: [number, number];
  /** Push delivery delay per renderer (design budget: p99 <= 2 s) and drop probability. */
  pushDelayMs: [number, number];
  pushDropP: number;
  pollIntervalMs: number;
  /** One-way latency of a poll or state fetch. */
  fetchLatencyMs: number;
}

export const DEFAULT_SOURCE: SourceConfig = {
  shard: 7, keyId: 'key_synth1', commitToSignerMs: [50, 1000], pushDelayMs: [20, 2000], pushDropP: 0, pollIntervalMs: 2000, fetchLatencyMs: 50,
};

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** Authoritative store + signer + distribution (design 2.2 and 2.3). The signer key is held here only; renderers get public keys. */
export class Source {
  state: ShardState = { siteEpoch: {}, domainEpoch: {}, consent: {}, takedown: {}, globalEpoch: 0, suspension: {}, entitlement: {} };
  signerUp = true;
  /** True = the full-state endpoint is unreachable for every renderer (docs may still arrive by push or poll). */
  stateFetchDown = false;
  /** While set, the signer issues nothing until that time (models paused signer, delayed events). */
  pausedUntilMs = 0;
  readonly docs: SignedRevocationDoc[] = [];
  private seq = 0;
  private lastHash = GENESIS_PREV_HASH;
  private readonly stateByRoot = new Map<string, ShardState>();
  private readonly renderers: Renderer[] = [];
  private pendingIssue = false;

  constructor(readonly clock: FakeClock, private readonly prng: Prng, private readonly key: KeyObject, readonly cfg: SourceConfig = DEFAULT_SOURCE) {
    this.clock.every(HEARTBEAT_INTERVAL_MS, () => this.issue(), 0);
  }

  attach(r: Renderer): void {
    this.renderers.push(r);
    this.clock.every(this.cfg.pollIntervalMs, () => this.poll(r), this.prng.range(0, this.cfg.pollIntervalMs));
  }

  /** One authoritative transaction. Returns the commit time `t0` (single reference clock). */
  commit(mutate: (s: ShardState) => void): number {
    mutate(this.state);
    const t0 = this.clock.now();
    if (!this.pendingIssue) {
      this.pendingIssue = true;
      this.clock.after(this.prng.range(...this.cfg.commitToSignerMs), () => { this.pendingIssue = false; this.issue(); });
    }
    return t0;
  }

  /** Signs the current state as the next doc in the chain and distributes it (push plus the renderers' own poll). */
  issue(): void {
    const now = this.clock.now();
    if (!this.signerUp) return;
    if (now < this.pausedUntilMs) { this.clock.after(this.pausedUntilMs - now, () => this.issue()); return; }
    const snap = clone(this.state);
    const root = stateRootOf(snap);
    this.stateByRoot.set(root, snap);
    this.seq += 1;
    const signed = signDoc({ v: 1, seq: this.seq, prevHash: this.lastHash, issuedAt: now, validUntil: now + MAX_VALIDITY_MS, stateRoot: root, shard: this.cfg.shard, keyId: this.cfg.keyId }, this.key);
    this.lastHash = docHash(signed.doc);
    this.docs.push(signed);
    for (const r of this.renderers) {
      if (this.prng.chance(this.cfg.pushDropP)) continue;
      this.clock.after(this.prng.range(...this.cfg.pushDelayMs), () => { if (r.reachable) r.onDoc(clone(signed)); });
    }
  }

  private poll(r: Renderer): void {
    if (!r.reachable) return;
    this.clock.after(this.cfg.fetchLatencyMs, () => {
      const latest = this.docs[this.docs.length - 1];
      if (r.reachable && latest) r.onDoc(clone(latest));
    });
    r.syncStateIfNeeded();
  }

  /** Full state for a root (the "full fetch" of design 2.2). Unreachable nodes get nothing. */
  fetchState(r: Renderer, root: string, cb: (s: ShardState | null) => void): void {
    this.clock.after(this.cfg.fetchLatencyMs * 2, () => cb(r.reachable && !this.stateFetchDown ? clone(this.stateByRoot.get(root) ?? null) : null));
  }
}
