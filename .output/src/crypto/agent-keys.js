"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.deriveAgentKey = deriveAgentKey;
exports.keyId = keyId;
const node_crypto_1 = require("node:crypto");
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function hkdf(key, info) {
    return Buffer.from((0, node_crypto_1.hkdfSync)('sha256', key, Buffer.alloc(0), info, 32));
}
function deriveAgentKey(input) {
    const tenantKey = hkdf(input.master, `tenant:${input.tenantSlug}`);
    const seed = hkdf(tenantKey, `agent:${input.iamName}:v${input.graphVersion}:k${input.keyVersion}`);
    const privateKey = (0, node_crypto_1.createPrivateKey)({
        key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
        format: 'der',
        type: 'pkcs8',
    });
    const { x } = privateKey.export({ format: 'jwk' });
    return { privateKey, publicJwk: { kty: 'OKP', crv: 'Ed25519', x } };
}
function keyId({ x }) {
    return (0, node_crypto_1.createHash)('sha256')
        .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x }))
        .digest('base64url');
}
//# sourceMappingURL=agent-keys.js.map