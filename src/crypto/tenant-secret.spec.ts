import { decryptTenantSecret } from './tenant-secret';

// Test vector produced by home's encryptSecret (server/utils/tenantSecretCrypto.ts).
// Throwaway key and token; not real secrets.
const KEY_HEX =
  '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const PLAINTEXT = 'iam-registrar-test-token-not-a-real-secret';
const CIPHERTEXT =
  'WjzkZVMCj0bDT7ga:3ciXhFpnvVkIhq1BsnFR+w==:i7uTv33U7AYwgdRqmHucJUH76JPCQzlfiw3ZnFmXOiSKmLE97+Jj4Y2a';

describe('decryptTenantSecret', () => {
  const key = Buffer.from(KEY_HEX, 'hex');

  it("decrypts home's fixed vector", () => {
    expect(decryptTenantSecret(CIPHERTEXT, key)).toBe(PLAINTEXT);
  });

  it('rejects a tampered ciphertext', () => {
    const [iv, tag, ct] = CIPHERTEXT.split(':');
    const bytes = Buffer.from(ct, 'base64');
    bytes[0] ^= 1;
    expect(() =>
      decryptTenantSecret(`${iv}:${tag}:${bytes.toString('base64')}`, key),
    ).toThrow();
  });

  it('rejects a malformed value', () => {
    expect(() => decryptTenantSecret('abc:def', key)).toThrow(/Malformed/);
  });

  it('rejects a wrong key', () => {
    expect(() =>
      decryptTenantSecret(CIPHERTEXT, Buffer.alloc(32, 1)),
    ).toThrow();
  });
});
