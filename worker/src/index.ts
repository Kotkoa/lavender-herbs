import { renderThankYouEmail } from './thank-you-email.ts'

interface Env {
  STRIPE_PAYMENT_LINK_ID: string
  STRIPE_LIVEMODE: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  RESEND_API_KEY?: string
  SKIP_EMAIL_SESSION_IDS?: string // comma-separated, cutover only
}

interface CheckoutSession {
  id?: unknown
  livemode?: boolean
  payment_link?: string | { id?: string } | null
  payment_status?: string
  currency?: string | null
  amount_total?: number | null
  currency_conversion?: { source_currency?: string, amount_total?: number } | null
  customer_details?: { email?: string | null, name?: string | null } | null
}

const STRIPE_API_VERSION = '2026-08-26.dahlia'
const CACHE_URL = 'https://api.lavenderherbs.org/stats'
const STATS_TIMEOUT_MS = 8000 // below the 10 s client timeout
const MAX_PAGES = 40 // the free plan allows 50 subrequests
const SIGNATURE_TOLERANCE_S = 300
const PAID_EVENTS: Record<string, true> = {
  'checkout.session.completed': true,
  'checkout.session.async_payment_succeeded': true,
}

/**
 * Bushes bought by a session, or null when the session does not count.
 * Throws when a counted session carries broken data.
 */
function paidBushes(session: CheckoutSession, env: Env): number | null {
  const link = typeof session.payment_link === 'string' ? session.payment_link : session.payment_link?.id
  // With Adaptive Pricing the customer may pay in a local currency; the price itself stays in EUR.
  const conversion = session.currency_conversion
  const currency = conversion ? conversion.source_currency : session.currency
  if (session.livemode !== (env.STRIPE_LIVEMODE === 'true') || link !== env.STRIPE_PAYMENT_LINK_ID ||
    session.payment_status !== 'paid' || currency !== 'eur') {
    return null
  }

  const cents = conversion ? conversion.amount_total : session.amount_total
  if (typeof session.id !== 'string' || !session.id ||
    typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents <= 0 || cents % 100 !== 0) {
    throw new Error('Invalid paid Checkout Session')
  }
  return cents / 100
}

function statsResponse(body: object, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': status === 200 ? 'public, max-age=60' : 'no-store',
      'Content-Type': 'application/json',
    },
  })
}

async function countSessions(env: Env): Promise<{ totalBushes: number, totalDonors: number }> {
  const url = new URL('https://api.stripe.com/v1/checkout/sessions')
  url.searchParams.set('payment_link', env.STRIPE_PAYMENT_LINK_ID)
  url.searchParams.set('status', 'complete')
  url.searchParams.set('limit', '100')
  const init = {
    headers: { 'Authorization': `Bearer ${env.STRIPE_SECRET_KEY}`, 'Stripe-Version': STRIPE_API_VERSION },
    signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
  }
  const seen = new Set<string>()
  const cursors = new Set<string>()
  let totalBushes = 0
  let totalDonors = 0

  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await fetch(url.href, init)
    if (!response.ok) {
      throw Object.assign(new Error('Stripe request failed'), { name: 'StripeHttpError', status: response.status })
    }
    const { data, has_more: hasMore } = await response.json() as { data?: unknown, has_more?: unknown }
    if (!Array.isArray(data) || typeof hasMore !== 'boolean') throw new Error('Invalid Stripe page')

    let lastId = ''
    for (const session of data as (CheckoutSession | null)[]) {
      if (typeof session !== 'object' || session === null || typeof session.id !== 'string') {
        throw new Error('Invalid Stripe session')
      }
      lastId = session.id
      if (seen.has(lastId)) continue
      seen.add(lastId)
      const bushes = paidBushes(session, env)
      if (bushes === null) continue
      totalBushes += bushes
      totalDonors++
      if (!Number.isSafeInteger(totalBushes)) throw new Error('Unsafe total')
    }

    if (!hasMore) return { totalBushes, totalDonors }
    if (!lastId || cursors.has(lastId)) throw new Error('Stripe cursor did not advance')
    cursors.add(lastId)
    url.searchParams.set('starting_after', lastId)
  }
  throw new Error('Too many Stripe pages')
}

async function handleStats(env: Env, ctx: ExecutionContext): Promise<Response> {
  const key = new Request(CACHE_URL)
  try {
    const cached = await caches.default.match(key)
    if (cached) return cached
  } catch {
    console.error('Stats cache read failed')
  }

  if (!env.STRIPE_SECRET_KEY) return statsResponse({ error: 'stats_unavailable' }, 503)

  try {
    const response = statsResponse(await countSessions(env), 200)
    ctx.waitUntil(caches.default.put(key, response.clone()).catch(() => console.error('Stats cache write failed')))
    return response
  } catch (error) {
    // Messages may echo Stripe data: log the error type and the HTTP status only.
    const { name, status = '' } = error as Error & { status?: number }
    console.error('Stats failed:', name, status)
    return statsResponse({ error: 'stats_unavailable' }, 502)
  }
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

async function verifySignature(body: ArrayBuffer, header: string, secret: string): Promise<boolean> {
  let timestamp = ''
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const [name, value = ''] = part.split('=', 2)
    if (name === 't' && /^\d+$/.test(value)) timestamp = value
    else if (name === 'v1' && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value)
  }
  if (!timestamp || !signatures.length ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > SIGNATURE_TOLERANCE_S) {
    return false
  }

  const encoder = new TextEncoder()
  const prefix = encoder.encode(`${timestamp}.`)
  const signed = new Uint8Array(prefix.length + body.byteLength)
  signed.set(prefix)
  signed.set(new Uint8Array(body), prefix.length)
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false,
    ['verify'])
  for (const signature of signatures) {
    if (await crypto.subtle.verify('HMAC', key, fromHex(signature), signed)) return true
  }
  return false
}

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET || !env.RESEND_API_KEY) {
    return new Response('Webhook is not configured', { status: 503 })
  }

  const body = await request.arrayBuffer()
  if (!await verifySignature(body, request.headers.get('stripe-signature') ?? '', env.STRIPE_WEBHOOK_SECRET)) {
    return new Response('Invalid signature', { status: 400 })
  }

  let eventId: string | undefined
  try {
    const event = JSON.parse(new TextDecoder().decode(body)) as
      { id?: string, type: string, data: { object: CheckoutSession } }
    eventId = event.id
    if (!PAID_EVENTS[event.type]) return new Response('Ignored')

    const session = event.data.object
    const bushes = paidBushes(session, env)
    const email = session.customer_details?.email
    if (bushes === null || !email) return new Response('Ignored')
    const id = session.id as string // checked by paidBushes
    if (env.SKIP_EMAIL_SESSION_IDS?.split(',').some((skipped) => skipped.trim() === id)) {
      return new Response('Skipped')
    }

    const { subject, html, text } = renderThankYouEmail({ name: session.customer_details?.name, bushes })
    const sent = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        // Stripe retries and concurrent deliveries of one session send one email for 24 hours.
        'Idempotency-Key': `thank-you/${id}`,
      },
      body: JSON.stringify({ from: 'Lavender Herbs <support@lavenderherbs.org>', to: [email], subject, html, text }),
      signal: AbortSignal.timeout(10000),
    })
    if (sent.ok) return new Response('Sent')

    // Log only the Resend error name: validation messages may echo the recipient address.
    const { name } = await sent.json().catch(() => ({})) as { name?: string }
    console.error('Thank-you email failed:', eventId, sent.status, name)
    const retry = sent.status === 401 || sent.status === 403 || sent.status === 429 || sent.status >= 500 ||
      (sent.status === 409 && name === 'concurrent_idempotent_requests')
    // A permanent rejection is acknowledged for manual review; retrying it would get the endpoint disabled.
    return new Response('Email not sent', { status: retry ? 500 : 200 })
  } catch (error) {
    console.error('Webhook failed:', eventId, (error as Error).name)
    return new Response('Webhook processing failed', { status: 500 })
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && pathname === '/stats') return handleStats(env, ctx)
    if (request.method === 'POST' && pathname === '/stripe-webhook') return handleWebhook(request, env)
    return new Response('Not found', { status: 404 })
  },
}
