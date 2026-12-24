import { describe, expect, it } from 'vitest';
import { signV4 } from './sigv4.js';

describe('SigV4', () => {
  it('reproduces the published AWS S3 "GET Object" example signature', () => {
    // AWS documentation, "Signature Calculations for the Authorization Header: Transferring Payload in a Single Chunk", example GET Object (public example credentials).
    const h = signV4(
      { method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { range: 'bytes=0-9' }, payload: new Uint8Array(), region: 'us-east-1' },
      { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      new Date('2013-05-24T00:00:00Z'),
    );
    expect(h['authorization']).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });
  it('signs a session token and changes the signature when the payload changes', () => {
    const base = { method: 'PUT', host: 'h.example.test', path: '/b/k', region: 'r1' };
    const c = { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'TOK' };
    const a = signV4({ ...base, payload: new Uint8Array([1]) }, c, new Date(0));
    const b = signV4({ ...base, payload: new Uint8Array([2]) }, c, new Date(0));
    expect(a['x-amz-security-token']).toBe('TOK');
    expect(a['authorization']).not.toBe(b['authorization']);
  });
});
