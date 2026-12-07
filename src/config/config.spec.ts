import { ConfigError, loadConfig } from './config';

const MASTER = 'a'.repeat(64);
const TENANT = 'b'.repeat(64);

function validEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: 'postgres://u:pw-secret@localhost:5433/db',
    AGENT_KEY_MASTER_SECRET: MASTER,
    NUXT_TENANT_SECRET_ENCRYPTION_KEY: TENANT,
    IAM_URL: 'https://iam.example.com',
    IAM_CLIENT_ID: 'flow-engine',
  };
}

describe('loadConfig', () => {
  it('parses a valid environment and applies defaults', () => {
    const cfg = loadConfig(validEnv());
    expect(cfg.databaseUrl).toBe('postgres://u:pw-secret@localhost:5433/db');
    expect(cfg.agentKeyMasterSecret).toEqual(Buffer.from(MASTER, 'hex'));
    expect(cfg.agentKeyMasterSecret).toHaveLength(32);
    expect(cfg.tenantSecretKey).toEqual(Buffer.from(TENANT, 'hex'));
    expect(cfg.iamUrl).toBe('https://iam.example.com');
    expect(cfg.iamClientId).toBe('flow-engine');
    expect(cfg.iamHttpTimeoutMs).toBe(10000);
    expect(cfg.lifecycleMaxAttempts).toBe(6);
    expect(cfg.lifecycleRetireMaxAttempts).toBe(150);
  });

  it('honours explicit numeric overrides', () => {
    const cfg = loadConfig({
      ...validEnv(),
      IAM_HTTP_TIMEOUT_MS: '2500',
      LIFECYCLE_JOB_MAX_ATTEMPTS: '3',
      LIFECYCLE_RETIRE_MAX_ATTEMPTS: '9',
    });
    expect(cfg.iamHttpTimeoutMs).toBe(2500);
    expect(cfg.lifecycleMaxAttempts).toBe(3);
    expect(cfg.lifecycleRetireMaxAttempts).toBe(9);
  });

  it.each([
    'DATABASE_URL',
    'AGENT_KEY_MASTER_SECRET',
    'NUXT_TENANT_SECRET_ENCRYPTION_KEY',
    'IAM_URL',
    'IAM_CLIENT_ID',
  ])('names %s when it is missing', (name) => {
    const env = validEnv();
    delete env[name];
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(name);
  });

  it('treats an empty value as missing', () => {
    expect(() => loadConfig({ ...validEnv(), IAM_CLIENT_ID: '  ' })).toThrow(
      'IAM_CLIENT_ID',
    );
  });

  it('rejects a 63-character hex secret', () => {
    expect(() =>
      loadConfig({ ...validEnv(), AGENT_KEY_MASTER_SECRET: 'a'.repeat(63) }),
    ).toThrow('AGENT_KEY_MASTER_SECRET');
    expect(() =>
      loadConfig({
        ...validEnv(),
        NUXT_TENANT_SECRET_ENCRYPTION_KEY: 'b'.repeat(63),
      }),
    ).toThrow('NUXT_TENANT_SECRET_ENCRYPTION_KEY');
  });

  it('rejects non-hex secrets of the right length', () => {
    expect(() =>
      loadConfig({ ...validEnv(), AGENT_KEY_MASTER_SECRET: 'z'.repeat(64) }),
    ).toThrow('AGENT_KEY_MASTER_SECRET');
  });

  it('rejects a non-URL or non-http(s) IAM_URL', () => {
    expect(() => loadConfig({ ...validEnv(), IAM_URL: 'not a url' })).toThrow(
      'IAM_URL',
    );
    expect(() =>
      loadConfig({ ...validEnv(), IAM_URL: 'ftp://iam.example.com' }),
    ).toThrow('IAM_URL');
  });

  it.each([
    ['IAM_HTTP_TIMEOUT_MS', 'abc'],
    ['IAM_HTTP_TIMEOUT_MS', '0'],
    ['LIFECYCLE_JOB_MAX_ATTEMPTS', '1.5'],
    ['LIFECYCLE_JOB_MAX_ATTEMPTS', '-2'],
    ['LIFECYCLE_RETIRE_MAX_ATTEMPTS', '0'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadConfig({ ...validEnv(), [name]: value })).toThrow(name);
  });

  it('never includes secret values in the error text', () => {
    const bad = [
      { AGENT_KEY_MASTER_SECRET: 'a'.repeat(63) },
      { NUXT_TENANT_SECRET_ENCRYPTION_KEY: 'q'.repeat(64) },
      { IAM_URL: 'not a url with pw-secret' },
      { IAM_HTTP_TIMEOUT_MS: 'pw-secret' },
    ];
    for (const override of bad) {
      let message = '';
      try {
        loadConfig({ ...validEnv(), ...override });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      for (const secret of [
        'a'.repeat(63),
        'q'.repeat(64),
        TENANT,
        'pw-secret',
      ]) {
        expect(message).not.toContain(secret);
      }
    }
  });
});
