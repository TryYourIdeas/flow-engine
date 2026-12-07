import { createHash, createPrivateKey, hkdfSync, KeyObject } from 'node:crypto';

export interface AgentKeyInput {
  master: Buffer;
  tenantSlug: string;
  iamName: string;
  graphVersion: number;
  keyVersion: number;
}

export interface AgentKey {
  privateKey: KeyObject;
  publicJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

// PKCS8 DER prefix for an Ed25519 private key; the 32-byte seed follows.
const PKCS8_ED25519_PREFIX = Buffer.from(
  '302e020100300506032b657004220420',
  'hex',
);

function hkdf(key: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), info, 32));
}

/**
 * Derives a deterministic Ed25519 agent key. The private key only exists in
 * memory for the lifetime of the returned object; never log or store it.
 */
export function deriveAgentKey(input: AgentKeyInput): AgentKey {
  const tenantKey = hkdf(input.master, `tenant:${input.tenantSlug}`);
  const seed = hkdf(
    tenantKey,
    `agent:${input.iamName}:v${input.graphVersion}:k${input.keyVersion}`,
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const { x } = privateKey.export({ format: 'jwk' } as never) as unknown as {
    x: string;
  };
  return { privateKey, publicJwk: { kty: 'OKP', crv: 'Ed25519', x } };
}

/** The RFC 7638 thumbprint, which is the kid iam gives a key. */
export function keyId({ x }: AgentKey['publicJwk']): string {
  return createHash('sha256')
    .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x }))
    .digest('base64url');
}
