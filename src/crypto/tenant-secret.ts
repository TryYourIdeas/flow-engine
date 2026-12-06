import { createDecipheriv } from 'node:crypto';

/**
 * Decrypts a value in home's tenant secret format:
 * `base64(iv):base64(tag):base64(ciphertext)`, AES-256-GCM.
 * Throws on a malformed value or a failed authentication tag.
 */
export function decryptTenantSecret(value: string, key: Buffer): string {
  const [iv, tag, ciphertext, ...rest] = value.split(':');
  if (!iv || !tag || !ciphertext || rest.length > 0) {
    throw new Error('Malformed encrypted secret');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}
