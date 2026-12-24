import { AdapterError } from './errors.js';
import { Faults } from './faults.js';

/** Current value first, then previous values still accepted during a rotation window. Values are never logged or put in an error message. */
export interface SecretVersions { versions: readonly { id: string; value: string }[] }

/**
 * Read-only secret access for the control plane (challenge HMAC key, ingress secrets). Secrets are created and rotated by humans or a vault, not here.
 * AWS: Secrets Manager (GetSecretValue by version stage AWSCURRENT/AWSPREVIOUS). Huawei Cloud: DEW CSMS (ShowSecretVersion). Local/CI: environment file.
 * Callers cache for a short TTL and must treat a failure as "cannot verify" (fail closed), never as an empty secret.
 */
export interface SecretsAdapter { get(name: string): Promise<SecretVersions> }

export class MemorySecrets implements SecretsAdapter {
  readonly faults = new Faults();
  private readonly store = new Map<string, { id: string; value: string }[]>();
  set(name: string, ...values: string[]): void { this.store.set(name, values.map((value, i) => ({ id: `v${values.length - i}`, value }))); }
  async get(name: string): Promise<SecretVersions> {
    await this.faults.check('secrets.get');
    const v = this.store.get(name);
    if (!v || v.length === 0) throw new AdapterError('NOT_FOUND', `secret not found: ${name}`);
    return { versions: v.map((x) => ({ ...x })) };
  }
}
