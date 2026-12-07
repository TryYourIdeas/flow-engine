"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.describeCause = describeCause;
const node_util_1 = require("node:util");
function describeCause(err) {
    const cause = err?.cause;
    if (cause === undefined)
        return '';
    if (cause instanceof Error) {
        const { code, detail } = cause;
        return ` | cause: ${cause.message}${code ? ` (code=${code})` : ''}${detail ? ` detail=${detail}` : ''}`;
    }
    return ` | cause: ${(0, node_util_1.inspect)(cause)}`;
}
//# sourceMappingURL=describe-cause.js.map