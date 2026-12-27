// Checks that a deployed site really works, not just that it answers.
//   npm run health -- https://your-site.example
// Read-only: a few requests, no sign-in. Exits 1 if anything is wrong.

const site = (process.argv[2] || process.env.SITE_URL || '').replace(/\/+$/, '')
if (!/^https?:\/\//.test(site)) {
  console.error('Usage: npm run health -- https://your-site.example')
  process.exit(1)
}

// More errors in people's browsers than this within an hour counts as a problem.
const MAX_ERRORS = Number(process.env.MAX_ERRORS_PER_HOUR || 50)

const problems = []
const check = (ok, name) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) problems.push(name) }

async function get(path) {
  // A new deployment can take a moment to answer: three tries, 15 s each.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(site + path, { signal: AbortSignal.timeout(15_000) })
      if (res.status < 500 || attempt === 3) return { res, text: await res.text() }
    } catch (e) {
      if (attempt === 3) throw e
    }
    await new Promise(r => setTimeout(r, 3000))
  }
}

try {
  const { res, text } = await get('/')
  check(res.status === 200 && text.includes('id="root"'), 'the page loads')
  check(res.headers.get('x-content-type-options') === 'nosniff', 'security headers are set')

  check(/script-src 'self'/.test(res.headers.get('content-security-policy') ?? ''), 'only the site\'s own scripts may run')

  const script = text.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  check(!!script, 'the page names its script')
  if (script) {
    const js = await get(script)
    check(js.res.status === 200 && /javascript/.test(js.res.headers.get('content-type') ?? ''), 'the script loads')
    check(/immutable/.test(js.res.headers.get('cache-control') ?? ''), 'the script is cached')
    // Hosts report the encoding fetch() already undid.
    check(/^(br|gzip|zstd)$/.test(js.res.headers.get('content-encoding') ?? ''), 'the script is compressed')
  }

  // The database this site uses: its address and public key are in the scripts,
  // where every visitor's browser reads them.
  let code = ''
  for (const path of new Set(text.match(/\/assets\/[^"]+\.js/g) ?? [])) code += (await get(path)).text
  const db = code.match(/https:\/\/[a-z0-9]{20}\.supabase\.co/)?.[0]
  const key = code.match(/sb_publishable_[\w-]+|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/)?.[0]
  check(!!db && !!key, 'the site knows its database')
  if (db && key) {
    const res = await fetch(`${db}/rest/v1/rpc/app_health`, {
      method: 'POST', body: '{}', signal: AbortSignal.timeout(20_000),
      headers: { apikey: key, 'Content-Type': 'application/json' },
    }).catch(e => ({ status: e.name, ok: false }))
    if (res.status === 404) {
      console.log('note the database answers, but can\'t count errors yet: run supabase/migration_indexes_flags_errors_2fa.sql')
    } else {
      check(res.ok, `the database answers (${res.status})`)
      if (res.ok) {
        const { errors_last_hour: n } = await res.json()
        check(n <= MAX_ERRORS, `few errors in browsers (${n} in the last hour; see Admin → System)`)
      }
    }
  }

  // Without its own, looser rules students' scripts would not run in the preview.
  const preview = await get('/preview.html')
  check(preview.text.includes('__previewPage') && !/script-src/.test(preview.res.headers.get('content-security-policy') ?? ''), 'the exam preview page is in place')
  const deep = await get('/login')
  check(deep.res.status === 200 && deep.text.includes('id="root"'), 'a direct link opens the app')
  const gone = await get('/assets/no-such-file.js')
  check(gone.res.status === 404, 'a missing file is a 404, not the page')
} catch (e) {
  check(false, `the site answers (${e.name}: ${e.message})`)
}

process.exit(problems.length ? 1 : 0)
