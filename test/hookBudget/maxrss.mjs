// Preloaded into a hook (NODE_OPTIONS=--import): writes the process's peak RSS in KB on exit.
// The variable is dropped at once so a process the hook starts does not overwrite the figure.
import fs from 'node:fs'

const out = process.env.CKN_MAXRSS_FILE
delete process.env.CKN_MAXRSS_FILE
if (out) process.on('exit', () => fs.writeFileSync(out, String(process.resourceUsage().maxRSS)))
