import { CODEX_VERSION } from '../core/releases.ts'
import { cursorProfile, dshProfile } from '../agents/hooked/profiles.ts'
export const versions = {
  codex: CODEX_VERSION,
  pi: '1.8.0',
  claude: '2.1.347',
  opencode: '1.19.6',
  node: '24.14.0',
  kiro: '3.13.0',
  antigravity: '1.6.3',
  cursor: cursorProfile.version,
  dsh: dshProfile.version
} as const
