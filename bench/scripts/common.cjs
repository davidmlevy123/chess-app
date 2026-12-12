// Shared helpers: start a version's server the way its launcher does, open a fresh Chrome profile.
// BENCH_ROOT holds one folder per version (base, fork, upstream), chesscom.har, profiles/ and shots/.
const { spawn } = require('node:child_process')
const path = require('node:path')
const { chromium } = require('playwright-core')

const BENCH = process.env.BENCH_ROOT
if (!BENCH) throw new Error('BENCH_ROOT is not set')
const HAR = path.join(BENCH, 'chesscom.har')
const USER = 'davidmlevy12345'

// Each version is served the way its own launcher serves it.
const VERSIONS = {
  base: { port: 5191, cmd: ['node', ['node_modules/vite/bin/vite.js', '--port', '5191', '--strictPort']] },
  fork: { port: 5192, cmd: ['node', ['node_modules/vite/bin/vite.js', 'preview', '--port', '5192', '--strictPort']] },
  upstream: { port: 5193, cmd: ['node', ['scripts/serve.mjs', '5193']] },
}

async function up(url) {
  try {
    const r = await fetch(url)
    return r.status === 200
  } catch {
    return false
  }
}

async function startServer(name) {
  const v = VERSIONS[name]
  const url = `http://localhost:${v.port}/`
  if (await up(url)) throw new Error(`port ${v.port} already in use`)
  const t0 = performance.now()
  const proc = spawn(v.cmd[0], v.cmd[1], { cwd: path.join(BENCH, name), stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let log = ''
  proc.stdout.on('data', (d) => (log += d))
  proc.stderr.on('data', (d) => (log += d))
  while (!(await up(url))) {
    if (proc.exitCode !== null) throw new Error(`${name} server exited:\n${log}`)
    if (performance.now() - t0 > 60000) throw new Error(`${name} server not up in 60s:\n${log}`)
    await new Promise((r) => setTimeout(r, 50))
  }
  return { url, proc, upMs: performance.now() - t0, log: () => log }
}

function stopServer(s) {
  // The whole process group, so nothing the server started outlives it.
  process.kill(-s.proc.pid, 'SIGKILL')
}

/** A fresh Chrome profile signed in as USER, chess.com replayed from the HAR, GitHub API answered "not set up". */
async function openBrowser({ profile }) {
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: false, // run under xvfb, as a normal window
    viewport: { width: 1400, height: 900 },
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  })
  await ctx.routeFromHAR(HAR, { url: /api\.chess\.com/, notFound: 'abort' })
  await ctx.route(/\/api\/github\//, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"benchmark: GitHub not set up"}' }))
  await ctx.addInitScript((user) => {
    if (!localStorage.getItem('username')) localStorage.setItem('username', user)
  }, USER)
  return ctx
}

module.exports = { BENCH, VERSIONS, startServer, stopServer, openBrowser, USER }
