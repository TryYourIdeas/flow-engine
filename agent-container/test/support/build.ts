import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/** The process tests run the built program, as the image does. */
export default function build() {
  execFileSync('npm', ['run', 'build'], { cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'inherit' })
}
