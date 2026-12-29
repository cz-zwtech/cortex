// Runs inside one memory-limited scope: starts every hook of a JSON job list at once and writes each
// one's exit code, signal, stdout and peak RSS, plus the scope's own memory figures, to a JSON file.
// usage: node burst.mjs <jobs.json> <results.json>
import { spawn } from 'node:child_process'
import fs from 'node:fs'

const [jobsFile, resultsFile] = process.argv.slice(2)
const jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf-8'))

const peakMbOf = (file) => {
  try {
    return Number(fs.readFileSync(file, 'utf-8')) / 1024
  } catch {
    return null
  }
}

const run = (job) =>
  new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(job.command[0], job.command.slice(1), { env: { ...process.env, ...job.env } })
    let stdout = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.resume()
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, ms: Date.now() - started, peakMb: peakMbOf(job.env.CKN_MAXRSS_FILE) })
    })
    child.stdin.end(JSON.stringify(job.payload))
  })

// The scope's own accounting, when cgroup v2 exposes it: its peak and how many processes it OOM-killed.
const scopeMemory = () => {
  try {
    const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf-8').trim().split('\n').find((l) => l.startsWith('0::'))?.slice(3)
    const dir = `/sys/fs/cgroup${cgroup}`
    const oomKills = Number(/^oom_kill (\d+)$/m.exec(fs.readFileSync(`${dir}/memory.events`, 'utf-8'))?.[1] ?? 0)
    return { peakMb: Number(fs.readFileSync(`${dir}/memory.peak`, 'utf-8')) / 1024 / 1024, oomKills }
  } catch {
    return null
  }
}

const results = await Promise.all(jobs.map(run))
fs.writeFileSync(resultsFile, JSON.stringify({ results, scope: scopeMemory() }))
