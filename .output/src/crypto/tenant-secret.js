"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.decryptTenantSecret = decryptTenantSecret;
const node_crypto_1 = require("node:crypto");
function decryptTenantSecret(value, key) {
    const [iv, tag, ciphertext, ...rest] = value.split(':');
    if (!iv || !tag || !ciphertext || rest.length > 0) {
        throw new Error('Malformed encrypted secret');
    }
    const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'base64')),
        decipher.final(),
    ]).toString('utf8');
}
//# sourceMappingURL=tenant-secret.js.map