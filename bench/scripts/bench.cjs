// One benchmark trial of one version. Prints a JSON result line prefixed with RESULT.
//   node bench.cjs <base|fork|upstream> <trial>
const fs = require('node:fs')
const path = require('node:path')
const { BENCH, startServer, stopServer, openBrowser } = require('./common.cjs')

// Every review file listed in the downloaded index; the import is done when all have been read.
const REVIEW_FILES = JSON.parse(fs.readFileSync(path.join(BENCH, 'base', 'ci-reviews', 'index.json'), 'utf8')).files.length
const GAME = 'pollux0441'

// Installed before any app code: input-to-next-frame latency, long tasks, frame gaps.
function instrument() {
  const P = (window.__perf = { keys: [], longtasks: [], frames: [], recording: false })
  window.addEventListener(
    'keydown',
    (e) => {
      const ts = e.timeStamp
      requestAnimationFrame(() => {
        const mc = new MessageChannel()
        mc.port1.onmessage = () => P.keys.push(performance.now() - ts)
        mc.port2.postMessage(0)
      })
    },
    true,
  )
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) P.longtasks.push([e.startTime, e.duration])
  }).observe({ type: 'longtask', buffered: true })
  let last = 0
  const tick = (t) => {
    if (P.recording && last) P.frames.push(t - last)
    last = t
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

const stats = (xs) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))]
  return { n: s.length, p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1) }
}

/** Long tasks and frames within a window of page time, measured on the page. */
async function windowed(page, fn) {
  const t0 = await page.evaluate(() => {
    const P = window.__perf
    P.keys = []
    P.frames = []
    P.recording = true
    return performance.now()
  })
  await fn()
  return page.evaluate((t0) => {
    const P = window.__perf
    P.recording = false
    const lt = P.longtasks.filter(([s]) => s >= t0)
    return {
      keys: P.keys,
      frames: P.frames,
      blockingMs: lt.reduce((a, [, d]) => a + Math.max(0, d - 50), 0),
      longtaskMs: lt.reduce((a, [, d]) => a + d, 0),
      longtasks: lt.length,
      elapsed: performance.now() - t0,
    }
  }, t0)
}

const frameSummary = (frames, elapsed) => ({
  fps: +((frames.length / elapsed) * 1000).toFixed(1),
  over50ms: frames.filter((f) => f > 50).length,
  worstFrame: +Math.max(0, ...frames).toFixed(0),
})

;(async () => {
  const [name, trial] = process.argv.slice(2)
  const out = { version: name, trial: Number(trial) }
  const server = await startServer(name)
  out.serverStartMs = Math.round(server.upMs)
  const profile = path.join(BENCH, 'profiles', `bench-${name}-${trial}`)
  fs.rmSync(profile, { recursive: true, force: true })
  const ctx = await openBrowser({ profile })
  try {
    await ctx.addInitScript(instrument)
    const page = ctx.pages()[0] ?? (await ctx.newPage())
    page.on('pageerror', (e) => console.error('pageerror', e.message))
    const shot = (s) => page.screenshot({ path: path.join(BENCH, 'shots', `${name}-${trial}-${s}.png`) })

    // --- Cold: fresh profile, everything imported from scratch.
    let reviewFiles = 0
    let syncDone
    const synced = new Promise((r) => (syncDone = r))
    page.on('response', (r) => {
      const u = r.url()
      if (u.includes('/ci-reviews/') && u.endsWith('.ndjson.gz')) reviewFiles++
      // The sync asks GitHub for its runs again once the import is finished.
      if (u.includes('/api/github/runs') && reviewFiles >= REVIEW_FILES) syncDone(Date.now())
    })
    const tCold = Date.now()
    await page.goto(server.url)
    await page.getByRole('button', { name: 'Settings' }).waitFor({ timeout: 120000 })
    out.coldShellMs = Date.now() - tCold
    const syncedAt = await Promise.race([synced, new Promise((_, rej) => setTimeout(() => rej(new Error(`import not done in 10 min (${reviewFiles} files)`)), 600000))])
    out.coldImportMs = syncedAt - tCold
    out.coldImportBlockingMs = Math.round(await page.evaluate(() => window.__perf.longtasks.reduce((a, [, d]) => a + Math.max(0, d - 50), 0)))
    await page.waitForTimeout(3000)
    await shot('cold')

    // --- Warm: reload with everything cached.
    const tWarm = Date.now()
    await page.reload()
    await page.getByRole('button', { name: 'Settings' }).waitFor()
    out.warmShellMs = Date.now() - tWarm
    await page.waitForTimeout(10000)
    const warm = await page.evaluate(() => ({
      blocking: window.__perf.longtasks.reduce((a, [, d]) => a + Math.max(0, d - 50), 0),
      heapMB: performance.memory.usedJSHeapSize / 2 ** 20,
      nav: performance.getEntriesByType('navigation')[0],
    }))
    out.warmBlocking10sMs = Math.round(warm.blocking)
    out.warmLoadEventMs = Math.round(warm.nav.loadEventEnd)
    out.warmDomContentLoadedMs = Math.round(warm.nav.domContentLoadedEventEnd)
    out.warmHeapMB = +warm.heapMB.toFixed(1)
    await shot('warm')

    // --- Open a review.
    await page.getByRole('button', { name: 'Games', exact: true }).click()
    const row = page.getByText(GAME).filter({ visible: true }).first()
    await row.waitFor({ timeout: 30000 })
    const tOpen = Date.now()
    await row.click()
    await page.locator('[data-piece]').first().waitFor({ timeout: 30000 })
    out.openReviewMs = Date.now() - tOpen
    await page.waitForTimeout(4000)
    await shot('review')
    await page.mouse.click(5, 450) // focus the page body, away from any control
    await page.keyboard.press('Home')
    await page.waitForTimeout(1500)

    // Human pace: one move every 250 ms.
    const step = await windowed(page, async () => {
      for (let i = 0; i < 30; i++) {
        await page.keyboard.press('ArrowRight')
        await page.waitForTimeout(250)
      }
      await page.waitForTimeout(500)
    })
    out.stepLatency = stats(step.keys)
    out.stepBlockingMs = Math.round(step.blockingMs)
    out.stepFrames = frameSummary(step.frames, step.elapsed)

    await page.keyboard.press('Home')
    await page.waitForTimeout(1500)

    // Holding the key: a press every 40 ms, like key repeat.
    const hold = await windowed(page, async () => {
      for (let i = 0; i < 50; i++) {
        await page.keyboard.press('ArrowRight')
        await page.waitForTimeout(40)
      }
      await page.waitForTimeout(500)
    })
    out.holdLatency = stats(hold.keys)
    out.holdBlockingMs = Math.round(hold.blockingMs)
    out.holdFrames = frameSummary(hold.frames, hold.elapsed)
    await shot('after-hold')

    // Sitting on a move while the engine searches deeper.
    const sit = await windowed(page, () => page.waitForTimeout(8000))
    out.sitBlockingMs = Math.round(sit.blockingMs)
    out.sitLongtasks = sit.longtasks
    out.sitFrames = frameSummary(sit.frames, sit.elapsed)
    out.endHeapMB = +(await page.evaluate(() => performance.memory.usedJSHeapSize / 2 ** 20)).toFixed(1)

    console.log('RESULT ' + JSON.stringify(out))
  } finally {
    await ctx.close()
    stopServer(server)
  }
})().catch((e) => {
  console.error('FAILED', e)
  process.exit(1)
})
