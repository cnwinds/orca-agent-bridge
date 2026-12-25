import { spawnSync } from 'node:child_process'
const result = spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--test', 'scripts/smoke.ts', 'scripts/chat-smoke.ts'],
  { stdio: 'inherit', windowsHide: true, env: { ...process.env, ORCA_TEST_NATIVE: '1' } }
)
if (result.error) throw result.error
process.exitCode = result.status ?? 1
