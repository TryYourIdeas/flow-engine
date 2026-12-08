import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A throwaway CA and server certificate for the fake endpoint, made fresh for each run. Nothing is committed. */
export function makeTestCerts(): { caPath: string; cert: string; key: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agent-certs-'))
  chmodSync(dir, 0o755)
  const at = (name: string) => join(dir, name)
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore' })
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']

  openssl('req', '-x509', ...ec, '-days', '1', '-subj', '/CN=agent test CA', '-keyout', at('ca.key'), '-out', at('ca.pem'),
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign')
  openssl('req', ...ec, '-subj', '/CN=localhost', '-keyout', at('server.key'), '-out', at('server.csr'))
  writeFileSync(at('ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1,DNS:host.docker.internal\nbasicConstraints=CA:FALSE\n')
  openssl('x509', '-req', '-in', at('server.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial',
    '-days', '1', '-extfile', at('ext'), '-out', at('server.pem'))
  chmodSync(at('ca.pem'), 0o644)

  return { caPath: at('ca.pem'), cert: readFileSync(at('server.pem'), 'utf-8'), key: readFileSync(at('server.key'), 'utf-8') }
}
