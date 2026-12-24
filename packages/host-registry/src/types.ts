import type { BindingState } from './contract.js';

export type Env = 'local' | 'test' | 'pilot' | 'prod';
export type ChallengeOperation = 'CONNECT' | 'REACTIVATE' | 'TRANSFER' | 'RECHECK';

export interface ChallengeRecord { operation: ChallengeOperation; env: Env; nonce: string; issuedAt: string; expiresAt: string }

export interface CertRecord {
  state: 'NONE' | 'PENDING' | 'ISSUED' | 'FAILED';
  /** Opaque reference at the certificate provider. Never key material. */
  certRef: string | null;
  notAfter: string | null;
  failure: string | null;
  /** Last day-threshold an expiry alarm was raised for (30, 14, 7), so each fires once. */
  alarmedAtDays: number | null;
}

export interface BindingRecord {
  bindingId: string;
  siteRef: string;
  /** Opaque tenant handle; the registry never sees tenant names or patient data. */
  tenantRef: string;
  host: string;
  origin: 'INCLUDED' | 'CUSTOM';
  isPrimary: boolean;
  /** After a rename the old included host keeps answering as an alias until `redirectUntil`, then it is released. */
  aliasUntil: string | null;
  state: BindingState;
  /** Raised on every claim of this host by anyone, never reused: an old proof or snapshot cannot be replayed onto a new holder. */
  epoch: number;
  challenge: ChallengeRecord | null;
  proofVerifiedAt: string | null;
  cert: CertRecord;
  /** DNS records WE created for this binding (deleted at release). Never a provider's own zone. */
  managedRecords: { name: string; type: 'A' | 'AAAA' | 'CNAME' | 'TXT' }[];
  lastCheckAt: string | null;
  nextRetryAt: string | null;
  retryCount: number;
  lastError: string | null;
  degradedSince: string | null;
  /** Set when release was requested: the host stays held (and unserved) until every residue is gone. */
  releaseRequestedAt: string | null;
  activatedAt: string | null;
  detachedAt: string | null;
  /** Optimistic concurrency token. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type ReservationState = 'ACTIVE' | 'COMMITTED' | 'RELEASED' | 'EXPIRED';
export interface Reservation {
  reservationId: string;
  siteRef: string;
  slug: string;
  purpose: 'INITIAL' | 'RENAME';
  state: ReservationState;
  idempotencyKey: string;
  createdAt: string;
  expiresAt: string;
  extensions: number;
  version: number;
}

export interface SlugQuarantine { slug: string; previousSiteRef: string; until: string }

export type AvailabilityState = 'AVAILABLE' | 'INVALID' | 'RESERVED_NAME' | 'TAKEN' | 'TEMPORARILY_HELD' | 'YOURS' | 'HELD_BY_YOU' | 'REVIEW_REQUIRED';
export interface Availability { state: AvailabilityState; slug: string; suggestions: string[] }

/** Persistence port. Every method is atomic; `claimBinding` is the uniqueness guarantee (one holder per host, across tenants). */
export interface HostRepository {
  claimBinding(b: BindingRecord): Promise<'OK' | 'HOST_TAKEN'>;
  updateBinding(b: BindingRecord, expectedVersion: number): Promise<'OK' | 'CONFLICT'>;
  getBinding(id: string): Promise<BindingRecord | null>;
  holdingByHost(host: string): Promise<BindingRecord | null>;
  listBySite(siteRef: string): Promise<BindingRecord[]>;
  listHolding(): Promise<BindingRecord[]>;
  listDetached(): Promise<BindingRecord[]>;
  nextEpoch(host: string): Promise<number>;
  createReservation(r: Reservation, now: number): Promise<'OK' | 'SLUG_RESERVED' | 'SITE_HAS_RESERVATION'>;
  getReservation(id: string): Promise<Reservation | null>;
  updateReservation(r: Reservation, expectedVersion: number): Promise<'OK' | 'CONFLICT'>;
  activeReservationForSlug(slug: string, now: number): Promise<Reservation | null>;
  activeReservationForSite(siteRef: string, purpose: 'INITIAL' | 'RENAME', now: number): Promise<Reservation | null>;
  getQuarantine(slug: string): Promise<SlugQuarantine | null>;
  putQuarantine(q: SlugQuarantine): Promise<void>;
}
