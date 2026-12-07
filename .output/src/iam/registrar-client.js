"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.IamRegistrarClient = exports.IamCallError = void 0;
const common_1 = require("@nestjs/common");
const MAX_REASON_LENGTH = 300;
const AGENT_NOT_FOUND = 'Agent not found.';
const KEY_NOT_FOUND = 'Key not found.';
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;
class IamCallError extends Error {
    status;
    transient;
    constructor(message, status, transient) {
        super(message);
        this.status = status;
        this.transient = transient;
        this.name = 'IamCallError';
    }
}
exports.IamCallError = IamCallError;
function dataMessage(text) {
    try {
        const message = JSON.parse(text)?.data?.message;
        return typeof message === 'string' ? message : null;
    }
    catch {
        return null;
    }
}
function isIamNotFound(...messages) {
    return (text) => messages.includes(dataMessage(text) ?? '');
}
class IamRegistrarClient {
    logger = new common_1.Logger(IamRegistrarClient.name);
    agentsUrl;
    timeoutMs;
    constructor(config) {
        const base = config.iamUrl.replace(/\/+$/, '');
        this.agentsUrl = `${base}/api/clients/${encodeURIComponent(config.iamClientId)}/agents`;
        this.timeoutMs = config.iamHttpTimeoutMs;
    }
    async registerAgent(token, input) {
        const { kty, crv, x } = input.publicKey;
        const answer = await this.call(token, {
            operation: 'register agent',
            method: 'POST',
            path: [],
            body: {
                name: input.name,
                version: input.version,
                publicKey: { kty, crv, x },
                applications: input.applications,
            },
        });
        const agent = this.parseAgent('register agent', answer);
        if (agent.kid === null) {
            throw this.unexpected('register agent', answer.status);
        }
        return {
            agentId: agent.agentId,
            subject: agent.subject,
            kid: agent.kid,
            created: answer.status === 201,
        };
    }
    async getAgent(token, agentId) {
        const answer = await this.call(token, {
            operation: 'get agent',
            method: 'GET',
            path: [agentId],
            accept404: () => true,
        });
        return answer.status === 404 ? null : this.parseAgent('get agent', answer);
    }
    async setApplications(token, agentId, applications) {
        await this.call(token, {
            operation: 'set applications',
            method: 'PUT',
            path: [agentId, 'applications'],
            body: { applications },
        });
    }
    async revokeKey(token, agentId, kid, reason) {
        const answer = await this.call(token, {
            operation: 'revoke key',
            method: 'POST',
            path: [agentId, 'keys', kid, 'revoke'],
            body: { reason },
            accept404: isIamNotFound(AGENT_NOT_FOUND, KEY_NOT_FOUND),
        });
        if (answer.status === 404)
            return 'already';
        if (answer.status !== 200 ||
            this.parseAgent('revoke key', answer).agentId !== agentId) {
            throw this.unexpected('revoke key', answer.status);
        }
        return 'revoked';
    }
    async removeAgent(token, agentId) {
        const answer = await this.call(token, {
            operation: 'remove agent',
            method: 'DELETE',
            path: [agentId],
            accept404: isIamNotFound(AGENT_NOT_FOUND),
        });
        if (answer.status === 404)
            return 'absent';
        if (answer.status !== 204) {
            throw this.unexpected('remove agent', answer.status);
        }
        return 'removed';
    }
    async call(token, call) {
        const { operation, method } = call;
        if (!HEADER_SAFE_TOKEN.test(token)) {
            throw this.fail(call, 'the registrar token is not a valid header value', null, false);
        }
        const url = [this.agentsUrl, ...call.path.map(encodeURIComponent)].join('/');
        const headers = {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
        };
        if (call.body !== undefined)
            headers['content-type'] = 'application/json';
        this.debug(`${operation}: ${method} ${url}`);
        let status = null;
        let text;
        try {
            const response = await fetch(url, {
                method,
                headers,
                body: call.body === undefined ? undefined : JSON.stringify(call.body),
                redirect: 'manual',
                signal: AbortSignal.timeout(this.timeoutMs),
            });
            status = response.status;
            text = await response.text();
        }
        catch (err) {
            throw this.fail(call, this.describeNetworkError(err), status, true);
        }
        this.debug(`${operation}: ${method} ${url} answered ${status}`);
        const ok = status >= 200 && status < 300;
        if (ok || (status === 404 && call.accept404?.(text))) {
            return { status, text };
        }
        const reason = this.reasonFrom(text, token);
        throw this.fail(call, `iam answered ${status}${reason ? `: ${reason}` : ''}`, status, status >= 500 || status === 429);
    }
    describeNetworkError(err) {
        const { name, cause } = (err ?? {});
        if (name === 'TimeoutError' || name === 'AbortError') {
            return `timed out after ${this.timeoutMs} ms`;
        }
        const code = cause?.code;
        return typeof code === 'string'
            ? `network error (${code})`
            : 'network error';
    }
    reasonFrom(text, token) {
        const message = dataMessage(text);
        if (message === null)
            return '';
        return (message
            .replaceAll(token, '[redacted]')
            .replace(/[\x00-\x1f\x7f]+/g, ' ')
            .slice(0, MAX_REASON_LENGTH));
    }
    parseAgent(operation, answer) {
        let body;
        try {
            body = JSON.parse(answer.text);
        }
        catch {
            throw this.unexpected(operation, answer.status);
        }
        const { agentId, subject, kid, applications } = body ?? {};
        if (typeof agentId !== 'string' ||
            typeof subject !== 'string' ||
            (typeof kid !== 'string' && kid !== null) ||
            !Array.isArray(applications) ||
            !applications.every((id) => typeof id === 'string')) {
            throw this.unexpected(operation, answer.status);
        }
        return { agentId, subject, kid, applications };
    }
    unexpected(operation, status) {
        const message = `iam ${operation} failed: unexpected response body (status ${status})`;
        this.logger.warn(message);
        return new IamCallError(message, status, false);
    }
    fail(call, reason, status, transient) {
        const message = `iam ${call.operation} failed: ${reason}`;
        const target = call.path.join('/') || '(new agent)';
        this.logger.warn(`${message} [target=${target} transient=${transient}]`);
        return new IamCallError(message, status, transient);
    }
    debug(message) {
        if (process.env.NUXT_ADD_DEBUG_LOGS === 'true')
            this.logger.log(message);
    }
}
exports.IamRegistrarClient = IamRegistrarClient;
//# sourceMappingURL=registrar-client.js.map