import { AdapterError } from './errors.js';
import { Faults } from './faults.js';

export type CertState = 'PENDING' | 'ISSUED' | 'FAILED' | 'DELETED';
export interface CertStatus {
  /** Opaque reference at the certificate provider. Never key material. */
  certRef: string;
  host: string;
  state: CertState;
  notAfter?: string | undefined;
  /** Short machine code, e.g. `VALIDATION_FAILED`. */
  failure?: string | undefined;
}

/**
 * Certificate lifecycle for custom domains (provider-owned names) behind one replaceable port. No key material crosses it.
 * AWS: ACM (RequestCertificate with an idempotency token, DescribeCertificate, RenewCertificate, DeleteCertificate) or CloudFront-managed certificates.
 * Huawei Cloud: SSL Certificate Manager (SCM) for issuance, or the CDN's own certificate hosting; or an ACME client behind the same port (the portable path).
 * `request` and `renew` are idempotent per `idempotencyKey`: retrying after a timeout never creates a second certificate.
 */
export interface CertificateAdapter {
  request(host: string, idempotencyKey: string): Promise<CertStatus>;
  status(certRef: string): Promise<CertStatus>;
  renew(certRef: string, idempotencyKey: string): Promise<CertStatus>;
  /** Idempotent; an absent certificate returns `ABSENT`. Must also stop the edge from presenting it. */
  delete(certRef: string): Promise<'DELETED' | 'ABSENT'>;
}

export class MemoryCertificates implements CertificateAdapter {
  readonly faults = new Faults();
  private readonly certs = new Map<string, CertStatus>();
  private readonly byKey = new Map<string, string>();
  private seq = 0;

  async request(host: string, idempotencyKey: string): Promise<CertStatus> {
    await this.faults.check('cert.request');
    const existing = this.byKey.get(idempotencyKey);
    if (existing) return { ...(this.certs.get(existing) as CertStatus) };
    const certRef = `cert-${++this.seq}`;
    const c: CertStatus = { certRef, host, state: 'PENDING' };
    this.certs.set(certRef, c);
    this.byKey.set(idempotencyKey, certRef);
    return { ...c };
  }
  async status(certRef: string): Promise<CertStatus> {
    await this.faults.check('cert.status');
    const c = this.certs.get(certRef);
    if (!c) throw new AdapterError('NOT_FOUND', 'certificate not found');
    return { ...c };
  }
  async renew(certRef: string, idempotencyKey: string): Promise<CertStatus> {
    await this.faults.check('cert.renew');
    const c = this.certs.get(certRef);
    if (!c || c.state === 'DELETED') throw new AdapterError('NOT_FOUND', 'certificate not found');
    if (!this.byKey.has(idempotencyKey)) { this.byKey.set(idempotencyKey, certRef); c.state = 'PENDING'; }
    return { ...c };
  }
  async delete(certRef: string): Promise<'DELETED' | 'ABSENT'> {
    await this.faults.check('cert.delete');
    const c = this.certs.get(certRef);
    if (!c || c.state === 'DELETED') return 'ABSENT';
    c.state = 'DELETED';
    return 'DELETED';
  }

  /** Test control: the provider finished validation. */
  issue(certRef: string, notAfter: string): void { const c = this.certs.get(certRef); if (c) { c.state = 'ISSUED'; c.notAfter = notAfter; delete c.failure; } }
  fail(certRef: string, failure: string): void { const c = this.certs.get(certRef); if (c) { c.state = 'FAILED'; c.failure = failure; } }
  all(): CertStatus[] { return [...this.certs.values()].map((c) => ({ ...c })); }
}
