import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, test } from 'node:test'
import worker from '../src/index.ts'

const env = {
  STRIPE_PAYMENT_LINK_ID: 'plink_site',
  STRIPE_LIVEMODE: 'true',
  STRIPE_SECRET_KEY: 'rk_test',
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
  RESEND_API_KEY: 're_test',
}

type Call = { url: string, init: RequestInit }
let calls: Call[] = []
let puts: Response[] = []
let logs: string[] = []
let cached: (() => Promise<Response | undefined>)
let reply: (call: Call) => Response | Promise<Response>
const originalFetch = globalThis.fetch
// Node has no Workers cache; the tests install a stub under the same name.
const globals = globalThis as unknown as { caches: unknown }
const originalCaches = globals.caches
const originalError = console.error

beforeEach(() => {
  calls = []
  puts = []
  logs = []
  cached = async () => undefined
  reply = () => Response.json({})
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return reply({ url, init })
  }) as typeof fetch
  globals.caches = {
    default: { match: () => cached(), put: async (_key: Request, response: Response) => { puts.push(response) } },
  }
  console.error = (...args: unknown[]) => { logs.push(args.join(' ')) }
})

afterEach(() => {
  globalThis.fetch = originalFetch
  globals.caches = originalCaches
  console.error = originalError
})

function run(request: Request, overrides: object = {}) {
  const waits: Promise<unknown>[] = []
  const ctx = { waitUntil: (promise: Promise<unknown>) => waits.push(promise), passThroughOnException() {} }
  // Only waitUntil is used by the Worker.
  return worker.fetch(request, { ...env, ...overrides }, ctx as unknown as Parameters<typeof worker.fetch>[2])
}

const stats = (query = '', overrides: object = {}) =>
  run(new Request(`https://api.lavenderherbs.org/stats${query}`), overrides)

function session(id: string, extra: object = {}) {
  return {
    id,
    livemode: true,
    payment_link: 'plink_site',
    payment_status: 'paid',
    currency: 'eur',
    amount_total: 500,
    customer_details: { email: 'donor@example.com', name: 'ANNA SMITH' },
    ...extra,
  }
}

const page = (data: unknown[], hasMore = false) => Response.json({ data, has_more: hasMore })

test('counts both pages once per session and follows the cursor', async () => {
  reply = ({ url }) => url.includes('starting_after=cs_2')
    ? page([session('cs_2'), session('cs_3', { amount_total: 100 })])
    : page([session('cs_1'), session('cs_2')], true)
  const response = await stats()
  assert.deepEqual(await response.json(), { totalBushes: 11, totalDonors: 3 })
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.get('cache-control'), 'public, max-age=60')
  assert.equal(calls.length, 2)
  const first = new URL(calls[0].url)
  assert.equal(first.searchParams.get('payment_link'), 'plink_site')
  assert.equal(first.searchParams.get('status'), 'complete')
  assert.equal((calls[0].init.headers as Record<string, string>)['Stripe-Version'], '2026-08-26.dahlia')
  assert.equal(puts.length, 1)
})

test('empty result is zero', async () => {
  reply = () => page([])
  assert.deepEqual(await (await stats()).json(), { totalBushes: 0, totalDonors: 0 })
})

test('filters link, status, mode and currency; uses the EUR source of conversions', async () => {
  reply = () => page([
    session('cs_other', { payment_link: 'plink_kofi' }),
    session('cs_object', { payment_link: { id: 'plink_site' } }),
    session('cs_unpaid', { payment_status: 'unpaid' }),
    session('cs_test', { livemode: false }),
    session('cs_usd', { currency: 'usd', amount_total: 123 }),
    session('cs_converted', {
      currency: 'gbp', amount_total: 433, currency_conversion: { source_currency: 'eur', amount_total: 300 },
    }),
    session('cs_not_eur_source', { currency_conversion: { source_currency: 'usd', amount_total: 300 } }),
  ])
  assert.deepEqual(await (await stats()).json(), { totalBushes: 8, totalDonors: 2 })
})

test('any broken page returns 502 without a partial total or a cache write', async () => {
  let count = 0
  const failures: Record<string, () => Response | Promise<Response>> = {
    'second page fails': () => count++ ? new Response('no', { status: 500 }) : page([session('cs_1')], true),
    'cursor loops': () => page([session('cs_1')], true),
    'page budget': () => page([session(`cs_${count++}`)], true),
    'fractional bush': () => page([session('cs_1'), session('cs_2', { amount_total: 150 })]),
    'no amount': () => page([session('cs_1', { amount_total: null })]),
    'has_more without data': () => page([], true),
    'timeout': () => Promise.reject(new DOMException('late', 'TimeoutError')),
  }
  for (const [label, failure] of Object.entries(failures)) {
    count = 0
    calls = []
    reply = failure
    const response = await stats()
    assert.equal(response.status, 502, label)
    assert.deepEqual(await response.json(), { error: 'stats_unavailable' }, label)
    assert.equal(response.headers.get('cache-control'), 'no-store', label)
    assert.equal(response.headers.get('access-control-allow-origin'), '*', label)
    if (label === 'page budget') assert.equal(calls.length, 40)
  }
  assert.equal(puts.length, 0)
})

test('stats logs carry the error type and status, never the message', async () => {
  reply = () => new Response('SECRET-MARKER', { status: 403 })
  await stats()
  reply = () => Promise.reject(new Error('SECRET-MARKER'))
  await stats()
  reply = () => new Response('SECRET-MARKER')
  await stats()
  assert.equal(logs.length, 3)
  assert.match(logs[0], /StripeHttpError 403/)
  assert.match(logs[2], /SyntaxError/)
  assert.doesNotMatch(logs.join('\n'), /SECRET/)
})

test('cache hit ignores the query and skips Stripe; cache read failure falls back', async () => {
  cached = async () => Response.json({ totalBushes: 6, totalDonors: 2 })
  assert.deepEqual(await (await stats('?bust=1')).json(), { totalBushes: 6, totalDonors: 2 })
  assert.equal(calls.length, 0)

  cached = async () => { throw new Error('cache down') }
  reply = () => page([session('cs_1')])
  assert.deepEqual(await (await stats()).json(), { totalBushes: 5, totalDonors: 1 })
})

test('missing Stripe key is 503', async () => {
  const response = await stats('', { STRIPE_SECRET_KEY: undefined })
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('cache-control'), 'no-store')
})

const now = () => Math.floor(Date.now() / 1000)
const sign = (body: string, t = now(), secret = 'whsec_test') =>
  createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')

function eventBody(object: object, type = 'checkout.session.completed') {
  return JSON.stringify({ id: 'evt_1', type, data: { object } })
}

function hook(body: string, header: string | null = `t=${now()},v1=${sign(body)}`, overrides: object = {}) {
  return run(new Request('https://api.lavenderherbs.org/stripe-webhook', {
    method: 'POST',
    body,
    headers: header === null ? {} : { 'stripe-signature': header },
  }), overrides)
}

test('rejects missing, wrong, stale and tampered signatures', async () => {
  const body = eventBody(session('cs_1'))
  const stale = now() - 301
  for (const header of [
    null,
    `t=${now()},v1=${sign(body, now(), 'whsec_other')}`,
    `t=${stale},v1=${sign(body, stale)}`,
    `t=${now()},v1=nothex`,
  ]) {
    assert.equal((await hook(body, header)).status, 400, String(header))
  }
  assert.equal((await hook(body.replace('ANNA', 'EVIL'), `t=${now()},v1=${sign(body)}`)).status, 400)
  assert.equal(calls.length, 0)
})

test('accepts any matching v1 signature', async () => {
  const body = eventBody(session('cs_1'))
  const response = await hook(body, `t=${now()},v1=${'0'.repeat(64)},v1=${sign(body)}`)
  assert.equal(response.status, 200)
  assert.equal(calls.length, 1)
})

test('missing webhook or Resend secret is 503', async () => {
  const body = eventBody(session('cs_1'))
  assert.equal((await hook(body, undefined, { STRIPE_WEBHOOK_SECRET: undefined })).status, 503)
  assert.equal((await hook(body, undefined, { RESEND_API_KEY: undefined })).status, 503)
  assert.equal(calls.length, 0)
})

test('acknowledges events that must not send email', async () => {
  const cases: [string, object?][] = [
    [eventBody(session('cs_1'), 'checkout.session.expired')],
    [eventBody(session('cs_1', { livemode: false }))],
    [eventBody(session('cs_1', { payment_link: 'plink_kofi' }))],
    [eventBody(session('cs_1', { customer_details: { email: null } }))],
    [eventBody(session('cs_1')), { SKIP_EMAIL_SESSION_IDS: 'cs_0, cs_1' }],
  ]
  for (const [body, overrides] of cases) {
    assert.equal((await hook(body, undefined, overrides)).status, 200, body)
  }
  assert.equal(calls.length, 0)
})

test('sends one email when a delayed payment succeeds, identically on redelivery', async () => {
  await hook(eventBody(session('cs_1', { payment_status: 'unpaid' })))
  assert.equal(calls.length, 0)

  const paid = eventBody(session('cs_1'), 'checkout.session.async_payment_succeeded')
  assert.equal((await hook(paid)).status, 200)
  assert.equal((await hook(paid)).status, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://api.resend.com/emails')
  assert.equal((calls[0].init.headers as Record<string, string>)['Idempotency-Key'], 'thank-you/cs_1')
  assert.equal(calls[0].init.body, calls[1].init.body)

  const email = JSON.parse(calls[0].init.body as string)
  assert.deepEqual(email.to, ['donor@example.com'])
  assert.equal(email.from, 'Lavender Herbs <support@lavenderherbs.org>')
  for (const part of [email.html, email.text]) {
    assert.match(part, /5 bushes/)
    assert.match(part, /wallpapers\/lavender-field-desktop-5120x3413\.jpg/)
    assert.match(part, /wallpapers\/lavender-field-phone-1920x2880\.jpg/)
  }
})

test('retries transient Resend failures and acknowledges permanent ones', async () => {
  const body = eventBody(session('cs_1'))
  const cases: [number, string, number][] = [
    [401, 'missing_api_key', 500],
    [403, 'invalid_api_key', 500],
    [429, 'rate_limit_exceeded', 500],
    [500, 'internal_server_error', 500],
    [409, 'concurrent_idempotent_requests', 500],
    [409, 'invalid_idempotent_request', 200],
    [422, 'validation_error', 200],
  ]
  for (const [status, name, expected] of cases) {
    reply = () => Response.json({ name, message: 'bad donor@example.com' }, { status })
    assert.equal((await hook(body)).status, expected, `${status} ${name}`)
  }
  reply = () => Promise.reject(new DOMException('late', 'TimeoutError'))
  assert.equal((await hook(body)).status, 500)
  assert.equal(logs.length, cases.length + 1)
  assert.doesNotMatch(logs.join('\n'), /donor@example\.com|ANNA/)
})

test('a broken paid session is retried', async () => {
  assert.equal((await hook(eventBody(session('cs_1', { amount_total: 150 })))).status, 500)
  assert.equal(calls.length, 0)
})

test('unknown paths and methods are 404', async () => {
  for (const [method, path] of [['GET', '/'], ['POST', '/stats'], ['HEAD', '/stats'], ['OPTIONS', '/stats'],
    ['GET', '/stripe-webhook']]) {
    const response = await run(new Request(`https://api.lavenderherbs.org${path}`, { method }))
    assert.equal(response.status, 404, `${method} ${path}`)
  }
})
