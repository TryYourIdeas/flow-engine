import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TestCerts {
  /** The CA certificate, to mount into the container. */
  ca: string;
  cert: string;
  key: string;
}

/**
 * A throwaway CA and a server certificate valid for `address`, made fresh for
 * each run through openssl. Nothing is committed and nothing outlives the call.
 */
export function makeTestCerts(address: string): TestCerts {
  const dir = mkdtempSync(join(tmpdir(), 'engine-certs-'));
  const at = (name: string) => join(dir, name);
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { stdio: 'ignore' });
  const ec = [
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
  ];
  try {
    openssl(
      'req',
      '-x509',
      ...ec,
      '-days',
      '1',
      '-subj',
      '/CN=engine test CA',
      '-keyout',
      at('ca.key'),
      '-out',
      at('ca.pem'),
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign',
    );
    openssl(
      'req',
      ...ec,
      '-subj',
      '/CN=fake-anthropic',
      '-keyout',
      at('server.key'),
      '-out',
      at('server.csr'),
    );
    writeFileSync(
      at('ext'),
      `subjectAltName=IP:${address},DNS:localhost\nbasicConstraints=CA:FALSE\n`,
    );
    openssl(
      'x509',
      '-req',
      '-in',
      at('server.csr'),
      '-CA',
      at('ca.pem'),
      '-CAkey',
      at('ca.key'),
      '-CAcreateserial',
      '-days',
      '1',
      '-extfile',
      at('ext'),
      '-out',
      at('server.pem'),
    );
    return {
      ca: readFileSync(at('ca.pem'), 'utf-8'),
      cert: readFileSync(at('server.pem'), 'utf-8'),
      key: readFileSync(at('server.key'), 'utf-8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
