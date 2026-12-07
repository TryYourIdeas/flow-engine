"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CHECKED_IN_MIGRATION = exports.HOME_MIGRATION = void 0;
exports.readFlowVersionsMigration = readFlowVersionsMigration;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const FILE_NAME = '0015_flow_versions_agents.sql';
exports.HOME_MIGRATION = (0, node_path_1.join)(__dirname, '../../../../home/server/db/migrations/tenant', FILE_NAME);
exports.CHECKED_IN_MIGRATION = (0, node_path_1.join)(__dirname, 'sql', FILE_NAME);
function readFlowVersionsMigration() {
    const path = (0, node_fs_1.existsSync)(exports.HOME_MIGRATION)
        ? exports.HOME_MIGRATION
        : exports.CHECKED_IN_MIGRATION;
    return (0, node_fs_1.readFileSync)(path, 'utf8');
}
//# sourceMappingURL=migration-sql.js.map