import type { KeyObject } from 'node:crypto';
import { NOOP_METRICS, signEnvelope, type Keyring, type MetricsSink } from '@kiorly/provider-sites-signing';
import { STALE_WINDOW_MS, revocationCoversVersion, type RevocationEvent } from '@kiorly/provider-sites-revocation';
import { validateSnapshot, verifySealed, type SealedSnapshot } from '@kiorly/provider-sites-site-model';
import { PreconditionFailedError, type ObjectStoreAdapter } from './adapter.js';
import {
  HOST_RE, MANIFEST_PREFIX, POINTER_PREFIX, encode, hostKey, logKey, manifestKey, readManifest, readPointer, toHostEntry,
  type ManifestDoc, type PointerDoc,
} from './format.js';
import { NO_CDN_PURGE, type CdnPurgeHook, type PurgeOutcome, type PurgeReason } from './purge-hook.js';
import type { HostEntry } from './types.js';

/**
 * Snapshot storage engine: the WRITE side (publisher, registry, operations). The serving data plane never imports it and holds no private key.
 *
 * Guarantees (each pinned by a test):
 *  - Snapshot objects and manifests are immutable. Re-publishing identical bytes is a no-op; different bytes under the same key are refused.
 *  - Activation is atomic: one signed pointer object per host. Objects are written first, the pointer last, so a failed publish never exposes partial content.
 *  - Concurrent publishers are arbitrated by a create-only log (`hosts-log/<host>/<generation>`): exactly one writer owns each generation, the loser gets ActivationConflictError.
 *  - Binding epochs only grow. A pointer never moves to a version whose manifest is missing, invalid or for another hash.
 *  - Last-known-good recovery never restores revoked content and never steps over a tombstone (suspension, unpublish, lapse).
 */
export class ImmutableConflictError extends Error { constructor(readonly key: string) { super('immutable object already exists with different content'); this.name = 'ImmutableConflictError'; } }
export class ActivationConflictError extends Error { constructor() { super('another writer activated this host first; re-read and retry'); this.name = 'ActivationConflictError'; } }
export class EngineIntegrityError extends Error { constructor(readonly code: string) { super(`storage integrity: ${code}`); this.name = 'EngineIntegrityError'; } }

export interface EngineSigner { keyId: string; privateKey: KeyObject }
export interface EngineOptions { now?: () => number; metrics?: MetricsSink; purge?: CdnPurgeHook }

export interface ActivateInput { host: string; siteRef: string; publicationVersion: number; locale: string; bindingEpoch: number; snapshotHash: string; state?: HostEntry['state'] }
export type ActivateResult = { generation: number; changed: boolean; purge: PurgeOutcome | null };

/** What last-known-good recovery needs to know about revocations; `UNAVAILABLE` means it cannot be established and recovery refuses (fail closed). */
export interface RevocationView { activeFor(siteRef: string): Promise<readonly RevocationEvent[] | 'UNAVAILABLE'> }
export type RecoverResult =
  | { restored: true; fromVersion: number; generation: number }
  | { restored: false; refused: 'CURRENT_NOT_ACTIVE' | 'REVOCATION_UNAVAILABLE' | 'SITE_REVOKED' | 'NO_CANDIDATE' | 'NO_POINTER' | 'STORE_UNAVAILABLE' };

const utf8 = (b: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(b)) as unknown;
const SITE_LEVEL = new Set(['site.suspended', 'site.unpublished', 'site.deleted', 'site.emergency_takedown']);

export class SnapshotStorageEngine {
  private readonly now: () => number;
  private readonly metrics: MetricsSink;
  private readonly purgeHook: CdnPurgeHook;
  constructor(private readonly adapter: ObjectStoreAdapter, private readonly ring: Keyring, private readonly signer: EngineSigner, opts: EngineOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.metrics = opts.metrics ?? NOOP_METRICS;
    this.purgeHook = opts.purge ?? NO_CDN_PURGE;
  }

  private sign<T extends { keyId: string }>(prefix: string, doc: T): Uint8Array { return encode(signEnvelope(prefix, doc, this.signer.privateKey)); }

  /** Writes the immutable object and its signed manifest. Safe to repeat. Does NOT make anything visible: only `activate` does. */
  async publish(sealed: SealedSnapshot, bindingEpoch: number): Promise<{ created: boolean }> {
    const s = sealed.snapshot;
    if (!verifySealed(sealed.hash, s)) throw new EngineIntegrityError('SEAL_MISMATCH');
    const key = sealed.objectKey;
    const bytes = encode(s);
    let created = true;
    try { await this.adapter.put(key, bytes, { ifNoneMatch: true }); }
    catch (e) {
      if (!(e instanceof PreconditionFailedError)) throw e;
      const cur = await this.adapter.get(key);
      if (!cur || !verifySealed(sealed.hash, utf8(cur.bytes))) throw new ImmutableConflictError(key);
      created = false;
    }
    const doc: ManifestDoc = { v: 1, keyId: this.signer.keyId, signedAt: this.now(), siteRef: s.publicRef, publicationVersion: s.publicationVersion, locale: s.locale, bindingEpoch, snapshotHash: sealed.hash };
    try { await this.adapter.put(manifestKey(s.publicRef, s.publicationVersion, s.locale), this.sign(MANIFEST_PREFIX, doc), { ifNoneMatch: true }); }
    catch (e) {
      if (!(e instanceof PreconditionFailedError)) throw e;
      const cur = await readManifest(this.adapter, this.ring, s.publicRef, s.publicationVersion, s.locale);
      if (cur.kind !== 'ok' || cur.doc.snapshotHash !== sealed.hash || cur.doc.bindingEpoch !== bindingEpoch) throw new ImmutableConflictError(manifestKey(s.publicRef, s.publicationVersion, s.locale));
    }
    this.metrics.inc('snapshot_store_publish_total', { result: created ? 'created' : 'unchanged' });
    return { created };
  }

  async readPointer(host: string): Promise<PointerDoc | null> {
    if (!HOST_RE.test(host)) return null;
    const r = await readPointer(this.adapter, this.ring, hostKey(host));
    if (r.kind === 'ok') { if (r.doc.host !== host) throw new EngineIntegrityError('POINTER_PATH_MISMATCH'); return r.doc; }
    if (r.kind === 'missing') return null;
    throw new EngineIntegrityError(r.kind === 'invalid' ? `POINTER_${r.reason}` : 'STORE_UNAVAILABLE');
  }

  /** Highest generation present in the create-only log (contiguous from 1): exponential probe, then binary search. 0 when the host has no log. */
  private async logHead(host: string): Promise<number> {
    const has = async (g: number): Promise<boolean> => (await this.adapter.get(logKey(host, g))) !== null;
    let lo = 0, hi = 1;
    while (await has(hi)) { lo = hi; hi *= 2; if (hi > 1 << 24) throw new EngineIntegrityError('LOG_TOO_LONG'); }
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (await has(mid)) lo = mid; else hi = mid; }
    return lo;
  }

  /** The log is the record of truth: a missing, corrupt or foreign pointer is rebuilt from its newest verified entry (never from another host's pointer). */
  private async rebuildFromLog(host: string): Promise<PointerDoc | null> {
    const head = await this.logHead(host);
    if (head === 0) return null;
    const r = await readPointer(this.adapter, this.ring, logKey(host, head));
    if (r.kind !== 'ok' || r.doc.host !== host || r.doc.generation !== head) throw new EngineIntegrityError('LOG_HEAD_INVALID');
    await this.adapter.put(hostKey(host), r.bytes);
    this.metrics.inc('snapshot_store_pointer_rebuilt_total');
    return r.doc;
  }

  /**
   * A crash between the log write and the pointer write leaves the log one generation ahead. Any writer completes it first: the log is signed, so copying it is safe.
   * A pointer that is missing, corrupt, signed by a refused key or copied from another host is rebuilt from the log. Returns the settled pointer (null: the host has none).
   */
  async settle(host: string): Promise<PointerDoc | null> {
    let cur: PointerDoc | null;
    try { cur = await this.readPointer(host); }
    catch (e) { if (e instanceof EngineIntegrityError && e.code.startsWith('POINTER_')) cur = await this.rebuildFromLog(host); else throw e; }
    if (cur === null && (await this.adapter.get(hostKey(host))) === null) cur = await this.rebuildFromLog(host);
    for (let guard = 0; guard < 16; guard++) {
      const next = await readPointer(this.adapter, this.ring, logKey(host, (cur?.generation ?? 0) + 1));
      if (next.kind === 'missing') return cur;
      if (next.kind !== 'ok') throw new EngineIntegrityError(next.kind === 'invalid' ? `LOG_${next.reason}` : 'STORE_UNAVAILABLE');
      await this.adapter.put(hostKey(host), next.bytes);
      this.metrics.inc('snapshot_store_pointer_repaired_total');
      cur = next.doc;
    }
    return cur;
  }

  /** Atomically points the host at a published snapshot, or tombstones it (`state` other than ACTIVE). Idempotent: an identical request returns the current generation. */
  async activate(i: ActivateInput): Promise<ActivateResult> {
    const state = i.state ?? 'ACTIVE';
    const m = await readManifest(this.adapter, this.ring, i.siteRef, i.publicationVersion, i.locale);
    if (m.kind !== 'ok' || m.doc.snapshotHash !== i.snapshotHash || m.doc.bindingEpoch !== i.bindingEpoch) throw new EngineIntegrityError('MANIFEST_MISSING_OR_DIFFERENT');
    const obj = await this.adapter.get(`sites/${i.siteRef}/v${i.publicationVersion}/${i.locale}.json`);
    if (!obj || !verifySealed(i.snapshotHash, utf8(obj.bytes))) throw new EngineIntegrityError('OBJECT_MISSING_OR_DIFFERENT');
    const snap = validateSnapshot(utf8(obj.bytes));
    if (!snap.ok || snap.value.canonicalHost !== i.host || snap.value.publicRef !== i.siteRef) throw new EngineIntegrityError('SNAPSHOT_FOR_ANOTHER_HOST');
    return this.commit(i.host, { siteRef: i.siteRef, publicationVersion: i.publicationVersion, locale: i.locale, bindingEpoch: i.bindingEpoch, snapshotHash: i.snapshotHash, state }, state === 'ACTIVE' ? 'ACTIVATION' : 'STATE_CHANGE');
  }

  /** Suspend, unpublish or lapse a host without changing what it points at. New generation; the previous ones stay in the log. */
  async setState(host: string, state: HostEntry['state']): Promise<ActivateResult> {
    const cur = await this.settle(host);
    if (!cur) throw new EngineIntegrityError('NO_POINTER');
    return this.commit(host, { siteRef: cur.siteRef, publicationVersion: cur.publicationVersion, locale: cur.locale, bindingEpoch: cur.bindingEpoch, snapshotHash: cur.snapshotHash, state }, state === 'ACTIVE' ? 'ACTIVATION' : 'STATE_CHANGE');
  }

  private async commit(host: string, f: Omit<HostEntry, 'host'>, reason: PurgeReason): Promise<ActivateResult> {
    const cur = await this.settle(host);
    if (cur && cur.siteRef === f.siteRef && cur.publicationVersion === f.publicationVersion && cur.locale === f.locale && cur.bindingEpoch === f.bindingEpoch && cur.snapshotHash === f.snapshotHash && cur.state === f.state) {
      return { generation: cur.generation, changed: false, purge: null };
    }
    if (cur && (f.bindingEpoch < cur.bindingEpoch || (f.siteRef !== cur.siteRef && f.bindingEpoch <= cur.bindingEpoch))) throw new EngineIntegrityError('BINDING_EPOCH_REGRESSION');
    const at = this.now();
    const doc: PointerDoc = { v: 1, keyId: this.signer.keyId, signedAt: at, generation: (cur?.generation ?? 0) + 1, host, ...f };
    const bytes = this.sign(POINTER_PREFIX, doc);
    try { await this.adapter.put(logKey(host, doc.generation), bytes, { ifNoneMatch: true }); }
    catch (e) { if (e instanceof PreconditionFailedError) { this.metrics.inc('snapshot_store_activation_conflict_total'); throw new ActivationConflictError(); } throw e; }
    await this.writePointer(host, bytes, doc.generation);
    this.metrics.inc('snapshot_store_activation_total', { state: f.state });
    const purge = await this.purgeHook.purge({ reason, siteRef: f.siteRef, hosts: [host], commitAtMs: at }).catch((): PurgeOutcome => ({ accepted: false, retryable: true, error: 'purge hook threw' }));
    this.metrics.inc(purge.accepted ? 'purge_requested_total' : 'purge_unconfirmed_total');
    return { generation: doc.generation, changed: true, purge };
  }

  /**
   * Pointer write. With compare-and-swap support the stale-writer overwrite is impossible. Without it the settle step re-reads the log after writing and
   * re-applies a newer generation if one appeared, and readers refuse a pointer older than one they already saw (see reader high-water mark).
   */
  private async writePointer(host: string, bytes: Uint8Array, generation: number): Promise<void> {
    if (this.adapter.capabilities.compareAndSwap) {
      for (let i = 0; i < 4; i++) {
        const cur = await this.adapter.get(hostKey(host));
        const curDoc = cur ? await readPointer(this.adapter, this.ring, hostKey(host)) : null;
        if (curDoc && curDoc.kind === 'ok' && curDoc.doc.generation >= generation) return;
        try { await this.adapter.put(hostKey(host), bytes, cur ? { ifMatch: cur.etag } : { ifNoneMatch: true }); return; }
        catch (e) { if (!(e instanceof PreconditionFailedError)) throw e; }
      }
      throw new EngineIntegrityError('POINTER_CAS_EXHAUSTED');
    }
    await this.adapter.put(hostKey(host), bytes);
    await this.settle(host);
  }

  /**
   * Re-activates the newest earlier version that is still safe. Refuses (fails closed) when revocation state cannot be read or the site is revoked, stops at any tombstone,
   * and skips candidates that carry a media item whose consent was withdrawn, were published for another binding epoch, or are beyond the stale window.
   */
  async recoverLastKnownGood(host: string, view: RevocationView, opts: { maxBack?: number } = {}): Promise<RecoverResult> {
    let cur: PointerDoc | null;
    try { cur = await this.settle(host); } catch { return { restored: false, refused: 'STORE_UNAVAILABLE' }; }
    if (!cur) return { restored: false, refused: 'NO_POINTER' };
    if (cur.state !== 'ACTIVE') return { restored: false, refused: 'CURRENT_NOT_ACTIVE' };
    const events = await view.activeFor(cur.siteRef);
    if (events === 'UNAVAILABLE') return { restored: false, refused: 'REVOCATION_UNAVAILABLE' };
    for (const e of events) {
      if (e.siteRef !== cur.siteRef) continue;
      if ((SITE_LEVEL.has(e.type) && revocationCoversVersion(e, cur.publicationVersion)) || (e.type === 'entitlement.changed' && e.state !== 'ACTIVE') || (e.type === 'domain.reassigned' && e.host === host)) return { restored: false, refused: 'SITE_REVOKED' };
    }
    // A scoped suspension or unpublish that does not cover the current version still covers the older candidates up to its `upToVersion`: never restore one of those.
    const siteEvents = events.filter((e) => e.siteRef === cur.siteRef && SITE_LEVEL.has(e.type));
    const withdrawn = new Set(events.flatMap((e) => (e.type === 'media.consent.withdrawn' && e.siteRef === cur.siteRef ? [e.mediaHandle] : [])));
    for (let g = cur.generation - 1; g >= Math.max(1, cur.generation - (opts.maxBack ?? 25)); g--) {
      const r = await readPointer(this.adapter, this.ring, logKey(host, g));
      if (r.kind === 'unavailable') return { restored: false, refused: 'STORE_UNAVAILABLE' };
      if (r.kind !== 'ok') continue;
      const c = r.doc;
      if (c.state !== 'ACTIVE' || c.siteRef !== cur.siteRef || c.bindingEpoch !== cur.bindingEpoch) break; // never step over a tombstone or a reassignment
      if (siteEvents.some((e) => revocationCoversVersion(e, c.publicationVersion))) continue;
      if (c.publicationVersion === cur.publicationVersion && c.locale === cur.locale && c.snapshotHash === cur.snapshotHash) continue;
      const m = await readManifest(this.adapter, this.ring, c.siteRef, c.publicationVersion, c.locale);
      if (m.kind === 'unavailable') return { restored: false, refused: 'STORE_UNAVAILABLE' };
      if (m.kind !== 'ok' || m.doc.snapshotHash !== c.snapshotHash) continue;
      const obj = await this.adapter.get(`sites/${c.siteRef}/v${c.publicationVersion}/${c.locale}.json`).catch(() => null);
      if (!obj || !verifySealed(c.snapshotHash, utf8(obj.bytes))) continue;
      const v = validateSnapshot(utf8(obj.bytes));
      if (!v.ok || v.value.entitlement.state !== 'ACTIVE' || this.now() - Date.parse(v.value.validUntil) > STALE_WINDOW_MS) continue;
      if (v.value.pages.some((p) => p.blocks.some((b) => b.type === 'image' && withdrawn.has(b.mediaHandle)))) continue;
      const res = await this.commit(host, { siteRef: c.siteRef, publicationVersion: c.publicationVersion, locale: c.locale, bindingEpoch: c.bindingEpoch, snapshotHash: c.snapshotHash, state: 'ACTIVE' }, 'ACTIVATION');
      this.metrics.inc('snapshot_store_lkg_restored_total');
      return { restored: true, fromVersion: c.publicationVersion, generation: res.generation };
    }
    return { restored: false, refused: 'NO_CANDIDATE' };
  }

  /** Every pointer in the log verifies and the chain has no gap. Used by the rollback and disaster-recovery drills. */
  async verifyLog(host: string): Promise<{ ok: true; generations: number } | { ok: false; at: number; reason: string }> {
    const head = await this.readPointer(host);
    if (!head) return { ok: true, generations: 0 };
    for (let g = 1; g <= head.generation; g++) {
      const r = await readPointer(this.adapter, this.ring, logKey(host, g));
      if (r.kind !== 'ok') return { ok: false, at: g, reason: r.kind === 'invalid' ? r.reason : r.kind };
      if (r.doc.generation !== g || r.doc.host !== host) return { ok: false, at: g, reason: 'LOG_MISMATCH' };
    }
    return { ok: true, generations: head.generation };
  }

  hostEntryOf(d: PointerDoc): HostEntry { return toHostEntry(d); }
}
