import { createPublicKey, sign, verify } from 'node:crypto';
import { deriveAgentKey } from './agent-keys';

const base = {
  master: Buffer.alloc(32, 7),
  tenantSlug: 'acme',
  iamName: 'flow-a',
  graphVersion: 1,
  keyVersion: 1,
};

describe('deriveAgentKey', () => {
  it('is deterministic', () => {
    expect(deriveAgentKey(base).publicJwk.x).toBe(
      deriveAgentKey(base).publicJwk.x,
    );
  });

  it.each([
    ['tenant', { tenantSlug: 'other' }],
    ['name', { iamName: 'flow-b' }],
    ['graph version', { graphVersion: 2 }],
    ['key version', { keyVersion: 2 }],
    ['master', { master: Buffer.alloc(32, 8) }],
  ])('changes the key when the %s changes', (_n, patch) => {
    expect(deriveAgentKey({ ...base, ...patch }).publicJwk.x).not.toBe(
      deriveAgentKey(base).publicJwk.x,
    );
  });

  it('signs and the JWK verifies, with no private part', () => {
    const { privateKey, publicJwk } = deriveAgentKey(base);
    expect(publicJwk.kty).toBe('OKP');
    expect(publicJwk.crv).toBe('Ed25519');
    expect(Object.keys(publicJwk).sort()).toEqual(['crv', 'kty', 'x']);
    const data = Buffer.from('hello');
    const sig = sign(null, data, privateKey);
    const pub = createPublicKey({ key: publicJwk, format: 'jwk' });
    expect(verify(null, data, pub, sig)).toBe(true);
  });
});
