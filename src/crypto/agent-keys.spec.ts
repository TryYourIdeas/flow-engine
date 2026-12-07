import { createPublicKey, sign, verify } from 'node:crypto';
import { deriveAgentKey, keyId } from './agent-keys';

const base = {
  master: Buffer.alloc(32, 7),
  tenantSlug: 'acme',
  iamName: 'flow-a',
  graphVersion: 1,
  keyVersion: 1,
};

describe('deriveAgentKey', () => {
  // Fixed vector, computed independently of this code (HKDF by hand, public key
  // by openssl). If it fails, every key already registered in iam would change.
  it('derives the pinned key and key id', () => {
    const { publicJwk } = deriveAgentKey(base);
    expect(publicJwk.x).toBe('wO8FDTzauW1vp1fE7GhE-Shrkd5TQEdZlvcfCdxS2Sk');
    expect(keyId(publicJwk)).toBe(
      'wsIOisLQqIzD6iOzFnK7DN6rtZEB6ktaHUu_rOAXjoY',
    );
  });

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
