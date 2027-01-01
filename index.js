require('./instrument.js')
const Sentry = require('@sentry/node')
require('dotenv').config()
const express = require('express')
const cors = require('cors')
const fetch = require('node-fetch')
const multer = require('multer')
const Anthropic = require('@anthropic-ai/sdk')
const cron = require('node-cron');
const rateLimit = require('express-rate-limit')
const app = express()
app.set('trust proxy', 1)
const PORT = process.env.PORT || 3001

app.use(cors({ origin: true, credentials: true }))
app.use(express.json({ limit: '10mb' }))

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
const { createClient } = require('@supabase/supabase-js')
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)

// ── Security: AI-cost rate limit + Supabase-auth gate ────────────────────────────
const aiLimiter = rateLimit({
 windowMs: 24 * 60 * 60 * 1000,
 max: 50,
 standardHeaders: true,
 legacyHeaders: false,
 keyGenerator: (req) => (req.user && req.user.id) || req.ip,
 message: { error: 'Daily AI usage limit reached. Please try again tomorrow.' }
})

async function requireAuth(req, res, next) {
 try {
 const internalKey = req.headers['x-internal-key']
 if (internalKey && process.env.SUPABASE_SERVICE_KEY && internalKey === process.env.SUPABASE_SERVICE_KEY) {
 req.user = null
 return next()
 }
 const authHeader = req.headers.authorization || ''
 const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
 if (!token) {
 console.warn(`[requireAuth] 401 no-token path=${req.path} ip=${req.ip}`)
 return res.status(401).json({ error: 'Missing or invalid Authorization header' })
 }
 const { data, error } = await supabase.auth.getUser(token)
 if (error || !data || !data.user) {
 console.warn(`[requireAuth] 401 invalid-session path=${req.path} reason=${error && error.message} tokenLen=${token.length}`)
 return res.status(401).json({ error: 'Invalid or expired session' })
 }
 req.user = data.user
 next()
 } catch (e) {
 console.error('[requireAuth] error:', e.message)
 res.status(401).json({ error: 'Authentication failed' })
 }
}

// ── eBay OAuth token cache ──────────────────────────────────────────────────
let ebayToken = null
let ebayTokenExpiry = 0

async function getEbayToken() {
  if (ebayToken && Date.now() < ebayTokenExpiry - 60000) return ebayToken
  const clientId = process.env.EBAY_CLIENT_ID
  const clientSecret = process.env.EBAY_CLIENT_SECRET
  if (!clientId || !clientSecret) throw new Error('EBAY_CLIENT_ID or EBAY_CLIENT_SECRET not set in Railway')
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  const res = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope'
  })
  const data = await res.json()
  if (!data.access_token) {
    console.error('eBay token error:', JSON.stringify(data))
    throw new Error('Failed to get eBay OAuth token: ' + (data.error_description || data.error || 'unknown'))
  }
  ebayToken = data.access_token
  ebayTokenExpiry = Date.now() + (data.expires_in * 1000)
  console.log('eBay OAuth token acquired, expires in', data.expires_in, 'seconds')
  return ebayToken
}

// ── Core eBay Browse API fetcher (still used by /api/comps single-grade lookup + /api/comps/bulk) ─
async function fetchItems(query, limit, filter, categoryIds) {
  limit = limit || 100
  const token = await getEbayToken()
  const paramsObj = {
    q: query,
    limit: Math.min(limit, 200).toString(),
    sort: 'newlyListed',
    fieldgroups: 'MATCHING_ITEMS'
  }
  if (filter) paramsObj.filter = filter
  if (categoryIds) paramsObj.category_ids = categoryIds // e.g. Sports Trading Card Singles, so jerseys/apparel stay out
  const params = new URLSearchParams(paramsObj)
  const url = `https://api.ebay.com/buy/browse/v1/item_summary/search?${params}`
  console.log('eBay query:', query)
  const res = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
      'Content-Type': 'application/json'
    }
  })
  const text = await res.text()
  if (res.status === 401) { ebayToken = null; throw new Error('eBay auth failed') }
  if (text.startsWith('<')) throw new Error('eBay returned HTML')
  const data = JSON.parse(text)
  if (data.errors && data.errors.length) {
    const warn = data.errors[0]
    if (warn.severity === 'WARNING') {
      // non-fatal warnings (e.g. filter issues) — still return results
      console.warn('eBay warning:', warn.message)
      return data.itemSummaries || []
    }
    throw new Error('eBay API error: ' + warn.message)
  }
  const items = data.itemSummaries || []
  console.log(` → ${items.length} items for: ${query}`)
  return items
}

// ── Build precise eBay search queries per grade tier ───────────────────────
function buildRawQuery(player, year, brand, cardNum, parallel) {
  const parts = []
  if (player) parts.push(player.trim())
  if (year) parts.push(String(year))
  if (brand) {
    const words = brand.trim().split(/\s+/).slice(0, 2).join(' ')
    parts.push(words)
  }
  if (cardNum) parts.push('#' + String(cardNum).replace(/^#/, ''))
  if (parallel) parts.push(parallel.trim())
  const q = parts.join(' ')
  return q + ' -PSA -BGS -SGC -CGC -graded'
}

function buildGradedQuery(player, year, brand, cardNum, psaGrade) {
  const parts = []
  if (player) parts.push(player.trim())
  if (year) parts.push(String(year))
  if (brand) {
    const words = brand.trim().split(/\s+/).slice(0, 2).join(' ')
    parts.push(words)
  }
  if (cardNum) parts.push('#' + String(cardNum).replace(/^#/, ''))
  parts.push(`PSA ${psaGrade}`)
  return parts.join(' ')
}

// Build an eBay Browse API filter string for price range + listing (buying) type
function buildEbayFilter(minPrice, maxPrice, listingType) {
  const clauses = []
  if (minPrice != null || maxPrice != null) {
    const lo = minPrice != null ? minPrice : ''
    const hi = maxPrice != null ? maxPrice : ''
    clauses.push(`price:[${lo}..${hi}]`)
    clauses.push('priceCurrency:USD')
  }
  if (listingType === 'FIXED_PRICE') clauses.push('buyingOptions:{FIXED_PRICE}')
  else if (listingType === 'AUCTION') clauses.push('buyingOptions:{AUCTION}')
  return clauses.length ? clauses.join(',') : null
}

// ── IQR outlier filter + stats ─────────────────────────────────────────────
function calcStats(prices) {
  const sorted = prices.filter(p => p > 1).sort((a, b) => a - b)
  if (sorted.length === 0) return null

  let cleaned = sorted
  if (sorted.length >= 5) {
    const q1 = sorted[Math.floor(sorted.length * 0.25)]
    const q3 = sorted[Math.floor(sorted.length * 0.75)]
    const iqr = q3 - q1
    const lo = q1 - 1.5 * iqr
    const hi = q3 + 1.5 * iqr
    cleaned = sorted.filter(p => p >= lo && p <= hi)
    if (cleaned.length < 3) cleaned = sorted
  }

  let w = cleaned
  if (cleaned.length >= 8) {
    const t = Math.max(1, Math.floor(cleaned.length * 0.1))
    w = cleaned.slice(t, cleaned.length - t)
  }

  const avg = w.reduce((a, b) => a + b, 0) / w.length
  return {
    count: sorted.length,
    cleanCount: w.length,
    avg: Math.round(avg * 100) / 100,
    median: Math.round(w[Math.floor(w.length / 2)] * 100) / 100,
    high: sorted[sorted.length - 1],
    low: sorted[0],
    recommended: Math.round(avg * 100) / 100
  }
}

// ── Parse Browse API items into price + date ───────────────────────────────
function parseItems(rawItems) {
  const now = Date.now()
  return rawItems.map(item => {
    const priceVal = item.lastSoldPrice?.value || item.price?.value || item.currentBidPrice?.value || '0'
    const price = parseFloat(priceVal)
    const endTimeStr = item.lastSoldDate || item.itemEndDate || item.itemCreationDate || null
    const endTime = endTimeStr ? new Date(endTimeStr) : null
    const daysAgo = endTime ? Math.round((now - endTime.getTime()) / (1000 * 60 * 60 * 24)) : 0
    return {
      title: item.title || '',
      price,
      soldDate: endTime?.toISOString() || null,
      daysAgo,
      url: item.itemWebUrl || '',
      image: item.image?.imageUrl || null,
      condition: item.condition || 'Unknown'
    }
  }).filter(c => c.price > 1).sort((a, b) => a.daysAgo - b.daysAgo)
}

// ── SportsCardsPro helpers (sold-price based — primary comp source) ────────
async function scpFetch(path, params) {
  const token = process.env.SPORTSCARDSPRO_API_TOKEN
  if (!token) throw new Error('SPORTSCARDSPRO_API_TOKEN not set')
  const url = new URL(`https://www.sportscardspro.com/api/${path}`)
  url.searchParams.set('t', token)
  Object.entries(params).forEach(([k, v]) => { if (v != null && v !== '') url.searchParams.set(k, v) })
  const r = await fetch(url.toString())
  if (!r.ok) throw new Error(`SportsCardsPro API error: ${r.status}`)
  return r.json()
}
const centsToDollars = v => (v == null ? null : Math.round(v) / 100)

// Best-effort extraction of a player name from an SCP product title. SCP's console-name field
// already carries the year/brand/set (e.g. "2024 Panini Prizm"), so product-name is typically just
// the player plus a card number and/or bracketed parallel — strip those and what's left is the name.
function extractPlayerNameFromProduct(productName) {
  if (!productName) return ''
  return productName
    .replace(/#\S+/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// ── Strict card matcher ─────────────────────────────────────────────────────
// Scores SportsCardsPro products against the details typed on the card. Player, sport and card
// number are hard requirements; set and parallel words must line up. Returning "no exact match"
// (with close options) is always better than pricing a different card.
const CM_COLORS = ['red','blue','green','gold','orange','purple','pink','black','white','silver','aqua','teal','yellow','bronze','copper','platinum','magenta','fuchsia','neon','rose','camo','sepia','lime','navy','violet','burgundy','maroon','turquoise','lavender','brown','gray','grey','cyan','crimson','peach','ruby','emerald']
const CM_FINISH = new Set([...CM_COLORS, 'auto','mini','patch','relic','xfractor','superfractor','wave','shimmer','geometric','pulsar','raywave','mojo','lava','speckle','atomic','sapphire','ice','scope','disco','hyper','velocity','sandglitter','glitter','diamond','burst','tiger','zebra','checkerboard','logofractor','reptilian','snakeskin','fireworks','negative','mosaic','fluorescent','marble','sparkle','laser'])
const CM_WEAK = new Set(['rainbow','refractor','prizm','foil','holo','holofoil','parallel','insert','base','rc','rookie','the','of','and','a','in','card','edition','variation','sp','ssp','numbered','nba','nfl','mlb','basketball','football','baseball','hockey','soccer','box','mega','megabox','hobby','retail','blaster'])
const CM_SPORTS = ['baseball', 'basketball', 'football', 'hockey', 'soccer']
function cmTokens(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    .replace(/['’]/g, '').replace(/x[\s-]?fractor/g, 'xfractor').replace(/super[\s-]?fractor/g, 'superfractor').replace(/ray[\s-]?wave/g, 'raywave')
    .split(/[^a-z0-9]+/).filter(Boolean)
    .map(w => /^(autographs?|autos?|signatures?|signed|signings?)$/.test(w) ? 'auto' : w)
    .map(w => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) ? w.slice(0, -1) : w)
}
// Print run only: "12/75", "/75" and "#12/75" are all 75. The copy number never matters for a comp.
const printRun = s => { const m = String(s || '').match(/\/\s*(\d{1,5})\b/); return m ? Number(m[1]) : null }
const dropSerials = s => String(s || '').replace(/#?\b\d*\s*\/\s*\d+\b/g, ' ')
const cmNum = n => String(n || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=\d)/, '')
const cmNameTokens = n => cmTokens(String(n || '').toLowerCase()).filter(w => !/^(jr|sr|ii|iii|iv)$/.test(w))
function scoreCardMatch(card, prod) {
  const name = String(prod['product-name'] || ''), consoleName = String(prod['console-name'] || '')
  const last = cmNameTokens(card.player).pop()
  if (last && !cmTokens(name.replace(/\[[^\]]*\]/g, ' ').toLowerCase()).includes(last)) return null
  const pNum = (name.match(/#(\S+)/) || [])[1]
  if (card.cardNum && cmNum(pNum) !== cmNum(card.cardNum)) return null
  const pSport = CM_SPORTS.find(s => consoleName.toLowerCase().includes(s)), cSport = String(card.sport || '').toLowerCase()
  if (pSport && CM_SPORTS.includes(cSport) && pSport !== cSport) return null
  let score = 0, strong = 0, soft = 0
  const py = (consoleName.match(/\b(19|20)\d{2}\b/) || [])[0]
  if (card.year && py) {
    // SCP files a 2025-26 season as 2025 while the card's copyright says 2026, so "typed one year
    // later" is normal for season sports. Any other one-year gap is only a possible match.
    const d = parseInt(card.year, 10) - parseInt(py, 10)
    if (Math.abs(d) > 1) return null
    const sportName = pSport || cSport
    if (d === 0) score += 4
    else if (!(d === 1 && sportName !== 'baseball')) { score -= 2; soft++ }
  }
  const setT = [...new Set(cmTokens(consoleName.replace(/^[A-Za-z]+\s+Cards\s+/i, '').replace(/\([^)]*\)/g, ' ').replace(/\b(19|20)\d{2}\b/, ' ')))]
  const parT = [...new Set((name.match(/\[([^\]]+)\]/g) || []).flatMap(t => cmTokens(dropSerials(t))))].filter(w => !/^(rc|sp|ssp)$/.test(w))
  const brandT = [...new Set(cmTokens(dropSerials(card.brand).replace(/\b(19|20)\d{2}\b/, ' ')))]
  const varT = [...new Set([...cmTokens(dropSerials(card.parallel)), ...(card.signature ? ['auto'] : [])])]
  // Parallel words repeated in the brand box are already covered by the parallel check.
  for (let i = brandT.length - 1; i >= 0; i--) if (varT.includes(brandT[i]) && !setT.includes(brandT[i])) brandT.splice(i, 1)
  const all = new Set([...brandT, ...varT])
  for (const w of setT) {
    if (all.has(w)) score += CM_WEAK.has(w) ? 0.5 : 3
    else if (w === 'auto' || w === 'relic' || w === 'patch') { score -= 6; strong++ }
    else if (!CM_WEAK.has(w)) { score -= 2; soft++ }
  }
  for (const w of parT) {
    if (varT.includes(w) || (all.has(w) && !setT.includes(w))) score += CM_WEAK.has(w) ? 1.5 : 4
    else if (CM_WEAK.has(w)) score -= 1
    else { score -= 6; strong++ }
  }
  for (const w of brandT) if (!setT.includes(w) && !CM_WEAK.has(w)) { score -= 4; soft++; if (CM_COLORS.includes(w) && !parT.includes(w)) strong++ }
  for (const w of varT) if (!parT.includes(w) && !setT.includes(w)) {
    if (CM_FINISH.has(w)) { score -= 6; strong++ } else if (CM_WEAK.has(w)) score -= 0.5; else { score -= 2; soft++ }
  }
  // A variation was typed but this is the plain card and its set shares none of those words: wrong price.
  const varStrong = varT.filter(w => !CM_WEAK.has(w) && w !== 'auto')
  if (!parT.length && varStrong.length && !varStrong.some(w => setT.includes(w))) strong++
  // Serial number: a different print run is a different card; the same run backs the match up. A numbered
  // card with no variation typed can't be told from the plain version, so it is only ever a likely match.
  const run = printRun(card.numbered), prodRun = printRun((name.match(/\[[^\]]+\]/g) || []).join(' ') + ' ' + ((name.match(/\s\/\s*\d+/) || [])[0] || ''))
  if (run && prodRun) { if (run === prodRun) score += 4; else { score -= 8; strong++ } }
  else if (run && !parT.length && !varT.length) soft++
  // Without a card number the set has to agree completely before we trust it.
  if (!card.cardNum && soft) strong++
  // A name + number coincidence in some other product line is not a match.
  const lineWords = brandT.filter(w => !CM_WEAK.has(w) && !CM_COLORS.includes(w))
  if (lineWords.length && lineWords.filter(w => setT.includes(w)).length < Math.ceil(lineWords.length / 2)) strong++
  return { score, strong, soft, year: py ? parseInt(py, 10) : null, num: pNum || null }
}
function rankCardMatches(card, products) {
  const seen = new Set()
  const ranked = (products || []).filter(p => { const k = p.id || p['product-name'] + p['console-name']; if (seen.has(k)) return false; seen.add(k); return true })
    .map(p => ({ p, ...(scoreCardMatch(card, p) || { score: null }) })).filter(r => r.score !== null)
    .sort((a, b) => a.strong - b.strong || b.score - a.score)
  const top = ranked[0]
  let exact = !!top && top.strong === 0
  // Different card numbers tied at the top (no number typed) = can't tell which card it is.
  if (exact && !card.cardNum && ranked.some(r => r !== top && r.strong === 0 && r.score >= top.score - 0.5 && r.num !== top.num)) exact = false
  return { ranked, best: exact ? top : null }
}

// Runs the searches most likely to surface the exact card first. SCP's search works best as
// "Player #Number Set"; leading with the year hides cards filed under the other half of a season.
// Unattended refreshes may only save a match that is exact, or a likely one whose price is in line
// with what is already saved. Anything else keeps the old price until the owner checks it.
function safeToAutoSave(card, scp) {
  if (!scp.matched) return false
  if (scp.confirmed) return true
  for (const [k, c] of [['psa10', 'comp_psa10'], ['psa9', 'comp_psa9'], ['raw', 'comp_raw']]) {
    const now = Number(scp[k]), before = Number(card[c])
    if (now > 0 && before > 0) return now / before < 2 && before / now < 2
  }
  return false
}
async function findScpCard(card, maxQueries = 4) {
  const num = card.cardNum ? '#' + String(card.cardNum).trim().replace(/^#/, '') : ''
  const player = String(card.player || '').trim(), brand = String(card.brand || '').trim(), parallel = String(card.parallel || '').trim()
  const attempts = (num
    ? [[player, num, brand, parallel], [player, num, brand], [player, num], [card.year, brand, player, parallel]]
    : [[card.year, brand, player, parallel], [brand, player, parallel], [card.year, brand, player]])
    .map(parts => parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim())
  let pool = [], ranked = [], best = null, query = ''
  for (const q of [...new Set(attempts)].filter(Boolean).slice(0, maxQueries)) {
    query = q
    pool = pool.concat(await withRetry429(() => scpSearchCached(q), [2500, 5000]))
    const r = rankCardMatches(card, pool)
    ranked = r.ranked; best = r.best
    if (best && best.soft === 0 && (!card.year || best.year === Number(card.year))) break
  }
  return { best, ranked, query }
}
const cmOption = r => ({ id: r.p.id, product: r.p['product-name'], set: r.p['console-name'] })
function scpTierPrices(detail) {
  return {
    matchedProduct: detail['product-name'],
    matchedSet: detail['console-name'],
    productId: detail.id,
    raw: centsToDollars(detail['loose-price']),
    psa8: centsToDollars(detail['new-price']),
    psa9: centsToDollars(detail['graded-price']),
    psa10: centsToDollars(detail['manual-only-price']),
    bgs10: centsToDollars(detail['bgs-10-price']),
    cgc10: centsToDollars(detail['condition-17-price']),
    sgc10: centsToDollars(detail['condition-18-price']),
    // Extra SCP grade columns (PriceCharting API docs): 9.5 is any-grader, 19/20 are grader-specific 10s.
    grade95: centsToDollars(detail['box-only-price']),
    cgcPristine: centsToDollars(detail['condition-19-price']),
    bgsBlack: centsToDollars(detail['condition-20-price']),
    salesVolume: detail['sales-volume'] ?? null,
  }
}
const scpProduct = id => withRetry429(() => scpFetchGated('product', { id }), [2500, 5000])

// Look up one card's multi-grade comps. Prices come back only when the product matches the typed
// details; otherwise the closest cards are returned as options for the user to choose from.
async function fetchTiersFromSCP(card) {
  if (card.scp_product_id) {
    const chosen = await scpProduct(String(card.scp_product_id))
    if (chosen.status === 'success') return { matched: true, query: 'chosen card', confirmed: true, options: [], ...scpTierPrices(chosen) }
  }
  const want = {
    player: card.player_name, year: card.year, sport: card.sport, signature: !!card.signature,
    brand: card.brand || card.brand_parallel, parallel: card.brand ? card.parallel : '', cardNum: card.card_number, numbered: card.numbered,
  }
  const { best, ranked, query } = await findScpCard(want)
  const options = ranked.filter(r => r !== best).slice(0, 6).map(cmOption)
  if (!best) return { matched: false, query, options }
  const detail = await scpProduct(best.p.id)
  if (detail.status !== 'success') return { matched: false, query, options: [cmOption(best), ...options] }
  return { matched: true, query, confirmed: best.soft === 0, options, ...scpTierPrices(detail) }
}

// Build a sparkline-compatible weekly trend from our own stored comp_history snapshots.
// SportsCardsPro's API only exposes current aggregate values (no per-sale historical listings),
// so trend continuity now comes from what we save on each refresh, accumulating over time.
function buildWeeklyTrendFromHistory(history, key) {
  if (!Array.isArray(history) || !history.length) return []
  return history.slice(-8).map((h, i) => ({
    label: `W${i + 1}`,
    avg: h[key] != null ? Number(h[key]) : null,
    count: h[key] != null ? 1 : 0,
  }))
}

// Which comp tier represents "today's" value for the Sell/Watch/Hold signal, based on the card's
// current grading state. SCP only gives us raw/PSA9/PSA10 as clean tiers, so grades other than
// exactly 9 or 10 are anchored to the nearest of those rather than exactly matched.
function tierKeyForCard(card) {
  const grade = card.grade != null ? Number(card.grade) : null
  if (grade == null) return 'raw'
  if (grade >= 10) return 'psa10'
  if (grade >= 9) return 'psa9'
  return 'raw'
}
function pickTodayComp(scp, tierKey) {
  if (!scp.matched) return null
  return scp[tierKey] ?? null
}

// Find the comp value closest to 30 days ago in a card's stored history, for the given tier key.
// Falls back to the oldest available snapshot while history is still thinner than 30 days.
function find30dAgoValue(history, tierKey) {
  if (!Array.isArray(history) || !history.length) return null
  const targetMs = Date.now() - 30 * 24 * 60 * 60 * 1000
  let best = null, bestDiff = Infinity
  for (const h of history) {
    if (h[tierKey] == null || !h.date) continue
    const diff = Math.abs(new Date(h.date).getTime() - targetMs)
    if (diff < bestDiff) { bestDiff = diff; best = h[tierKey] }
  }
  return best
}

// ── Sell / Watch / Hold signal engine ───────────────────────────────────────
// Design goal (per owner): fire GREEN only when there's real, confirmed upward momentum AND
// the card would net a genuinely profitable sale after marketplace fees/shipping — not just
// "price ticked up." Fire RED when trending down or when selling today would net a loss.
// Everything else (including "not enough data yet") is YELLOW/GRAY so the signal never guesses.
//
// Timeframes are anchored to the weekly comp-refresh cadence (Sundays 2 AM Mountain), since that's
// the finest granularity the data supports:
//   short window  = most recent ~2 weekly snapshots + today  (~7–14 days)  → catches active momentum/spikes
//   medium window = the 4 snapshots before that                (~30–45 days) → baseline to compare against
// A card needs at least 3 weekly snapshots of real price history before the signal will commit to
// green or red — before that it shows gray ("gathering data") rather than reacting to a single noisy point.
const SIGNAL_FEE_RATE = 0.135   // ~eBay final value fee + payment processing, as a fraction of sale price
const SIGNAL_SHIP_EST = 5       // flat estimated shipping/supplies cost per card, dollars
const SIGNAL_MOMENTUM_UP = 8    // % above baseline to count as "trending up"
const SIGNAL_MOMENTUM_DOWN = -8 // % below baseline to count as "trending down"
const SIGNAL_MIN_MARGIN = 15    // minimum net margin % required to call it GREEN

// —— Event calendar for sell-timing signal ——————————————————————
// Verified dates as of Aug 2026; approximate:true entries are typical seasonal
// timing (not yet officially confirmed) and should be updated once announced.
// Keep this in sync with EVENT_CALENDAR in gradeedge-app/src/App.jsx.
const EVENT_CALENDAR = [
  { sport: 'Pokemon TCG', name: 'Pokémon World Championships (San Francisco)', date: '2026-08-28' },
  { sport: 'Football', name: 'NFL 2026 Season Kickoff', date: '2026-09-09' },
  { sport: 'Baseball', name: 'MLB Wild Card Round', date: '2026-09-29' },
  { sport: 'Hockey', name: '2026-27 NHL Season Start', date: '2026-09-29' },
  { sport: 'Baseball', name: 'MLB Division Series', date: '2026-10-03' },
  { sport: 'Basketball', name: '2026-27 NBA Opening Night', date: '2026-10-20' },
  { sport: 'Baseball', name: 'MLB World Series (Game 1)', date: '2026-10-23' },
  { sport: 'Football', name: 'Super Bowl LXI', date: '2027-02-14' },
  { sport: 'Basketball', name: 'NBA All-Star Weekend (Phoenix)', date: '2027-02-19' },
  { sport: 'Baseball', name: 'MLB Opening Day (typical timing)', date: '2027-03-26', approximate: true },
  { sport: 'Basketball', name: 'NBA Playoffs (typical start)', date: '2027-04-18', approximate: true },
  { sport: 'Hockey', name: 'NHL Playoffs (typical start)', date: '2027-04-18', approximate: true },
  { sport: 'Football', name: 'NFL Draft (typical timing)', date: '2027-04-22', approximate: true },

  { sport: 'Basketball', name: 'NBA Finals 2027 (typical timing)', date: '2027-06-10', approximate: true },
  { sport: 'Hockey', name: 'Stanley Cup Final 2027 (typical timing)', date: '2027-06-10', approximate: true },
  { sport: 'Baseball', name: 'MLB All-Star Game 2027 (typical timing)', date: '2027-07-13', approximate: true },
  { sport: 'Pokemon TCG', name: 'Pokémon World Championships 2027 (typical timing)', date: '2027-08-15', approximate: true },
  { sport: 'Football', name: 'NFL 2027 Season Kickoff (typical timing)', date: '2027-09-08', approximate: true },
  { sport: 'Hockey', name: '2027-28 NHL Season Start (typical timing)', date: '2027-10-05', approximate: true },
  { sport: 'Basketball', name: '2027-28 NBA Opening Night (typical timing)', date: '2027-10-19', approximate: true },
  { sport: 'Baseball', name: 'MLB World Series 2027 (Game 1, typical timing)', date: '2027-10-22', approximate: true },
  { sport: 'Football', name: 'Super Bowl LXII (typical timing)', date: '2028-02-13', approximate: true },
  { sport: 'Basketball', name: 'NBA All-Star Weekend 2028 (typical timing)', date: '2028-02-18', approximate: true },
  { sport: 'Baseball', name: 'MLB Opening Day 2028 (typical timing)', date: '2028-03-30', approximate: true },
]
const EVENT_WINDOW_DAYS = 21
const SIGNAL_VOLUME_UP = 15     // % rise in sales volume (comp_history[].vol) vs baseline to count as "demand rising" // an event within this many days counts as "imminent" for the sell signal

// Returns the soonest upcoming event for a sport (or null), with daysUntil computed from now.
function nextEventForSport(sport) {
  if (!sport) return null
  const now = Date.now()
  const upcoming = EVENT_CALENDAR
    .filter(e => e.sport === sport)
    .map(e => ({ ...e, daysUntil: Math.ceil((new Date(e.date + 'T00:00:00Z').getTime() - now) / 86400000) }))
    .filter(e => e.daysUntil >= 0)
    .sort((a, b) => a.daysUntil - b.daysUntil)
  return upcoming[0] || null
}

const ELITE_PLAYERS = [
  'michael jordan', 'kobe bryant', 'lebron james', 'magic johnson', 'larry bird', 'wilt chamberlain', 'kareem abdul-jabbar', 'shaquille o\'neal', 'tim duncan', 'stephen curry',
  'tom brady', 'patrick mahomes', 'jerry rice', 'peyton manning', 'joe montana', 'joe burrow',
  'shohei ohtani', 'babe ruth', 'mickey mantle', 'derek jeter', 'ken griffey jr', 'mike trout', 'barry bonds', 'hank aaron', 'willie mays', 'juan soto',
  'wayne gretzky', 'sidney crosby', 'connor mcdavid'
]
function isElitePlayer(name) {
  if (!name) return false
  const n = String(name).toLowerCase()
  return ELITE_PLAYERS.some(p => n.includes(p))
}

const SIGNAL_NEAR_PEAK_PCT = 5  // today's price within this % of its tracked high counts as "at the real peak window"
const SIGNAL_OFF_PEAK_PCT = 20  // today's price this far below its tracked high, combined with falling momentum, confirms the peak has passed

function computeSellSignal(card) {
  const history = Array.isArray(card.comp_history) ? card.comp_history : []
  const tierKey = tierKeyForCard(card)
  const withVals = history.filter(h => h[tierKey] != null).map(h => Number(h[tierKey]))
  const todayVal = card.comp_today != null ? Number(card.comp_today) : (withVals.length ? withVals[withVals.length - 1] : null)

  if (withVals.length < 3 || todayVal == null) {
    return { color: 'gray', momentum_pct: null, volume_momentum_pct: null, net_margin_pct: null, reason: 'Gathering price history — need 3+ weekly comp pulls before this signal is reliable' }
  }

  const recentPoints = [...withVals.slice(-2), todayVal]
  const shortAvg = recentPoints.reduce((a, b) => a + b, 0) / recentPoints.length
  const priorPoints = withVals.slice(-6, -2)
  const baselinePoints = priorPoints.length ? priorPoints : withVals.slice(0, -2)
  const mediumAvg = baselinePoints.length ? baselinePoints.reduce((a, b) => a + b, 0) / baselinePoints.length : shortAvg
  const momentumPct = mediumAvg > 0 ? ((shortAvg - mediumAvg) / mediumAvg) * 100 : 0

  // Volume/quantity momentum — rising sales volume signals demand heating up,
  // independent of price. Same recent-vs-baseline windowing as price momentum,
  // gracefully skipped when older comp_history entries predate volume tracking.
  const volVals = history.filter(h => h.vol != null).map(h => Number(h.vol))
  let volumeMomentumPct = null
  if (volVals.length >= 2) {
    const recentVol = volVals.slice(-2)
    const shortVolAvg = recentVol.reduce((a, b) => a + b, 0) / recentVol.length
    const priorVol = volVals.slice(0, -2)
    const baselineVolAvg = priorVol.length ? priorVol.reduce((a, b) => a + b, 0) / priorVol.length : shortVolAvg
    volumeMomentumPct = baselineVolAvg > 0 ? ((shortVolAvg - baselineVolAvg) / baselineVolAvg) * 100 : null
  }

  const allInCost = card.all_in_cost != null ? Number(card.all_in_cost) : null
  let netMarginPct = null
  if (allInCost && allInCost > 0) {
    const netProceeds = todayVal * (1 - SIGNAL_FEE_RATE) - SIGNAL_SHIP_EST
    netMarginPct = ((netProceeds - allInCost) / allInCost) * 100
  }

  const roundedMomentum = Math.round(momentumPct * 10) / 10
  const roundedVolMomentum = volumeMomentumPct != null ? Math.round(volumeMomentumPct * 10) / 10 : null
  const roundedMargin = netMarginPct != null ? Math.round(netMarginPct * 10) / 10 : null

  let color = 'yellow', reason = 'Stable — price within normal range of baseline'
  const nextEvent = nextEventForSport(card.sport)
  const eventSoon = !!(nextEvent && nextEvent.daysUntil <= EVENT_WINDOW_DAYS)
  const volumeRising = roundedVolMomentum != null && roundedVolMomentum >= SIGNAL_VOLUME_UP
  const marginNote = netMarginPct == null
    ? ''
    : netMarginPct < 0
      ? ` (would net ~${roundedMargin}% loss after fees/shipping at today's price — your call)`
      : ` (≈${roundedMargin}% net margin at today's price)`

  if (momentumPct <= SIGNAL_MOMENTUM_DOWN) {
    color = 'red'
    reason = `Price trending down ${Math.abs(roundedMomentum)}% vs recent baseline — don't list into a falling market`
  } else if (momentumPct >= SIGNAL_MOMENTUM_UP && volumeRising && eventSoon) {
    color = 'green'
    reason = `Price up ${roundedMomentum}% AND demand up ${roundedVolMomentum}% AND ${nextEvent.name} is ${nextEvent.daysUntil} day${nextEvent.daysUntil === 1 ? '' : 's'} away — this is the window, list now`
  } else if (momentumPct >= SIGNAL_MOMENTUM_UP && volumeRising) {
    color = 'green'
    reason = `Price up ${roundedMomentum}% and buyer demand (sales volume) up ${roundedVolMomentum}% — cards moving fast at rising prices, strong time to sell`
  } else if (momentumPct >= SIGNAL_MOMENTUM_UP && eventSoon) {
    color = 'green'
    reason = `Price up ${roundedMomentum}% AND ${nextEvent.name} is ${nextEvent.daysUntil} day${nextEvent.daysUntil === 1 ? '' : 's'} away — strong window to sell`
  } else if (momentumPct >= SIGNAL_MOMENTUM_UP) {
    color = 'green'
    reason = `Price up ${roundedMomentum}% vs baseline — good time to sell`
  } else if (volumeRising && momentumPct > 0) {
    color = 'green'
    reason = `Demand rising — sales volume up ${roundedVolMomentum}% with price already ticking up ${roundedMomentum}% — good time to sell before it cools`
  } else if (eventSoon) {
    color = 'green'
    reason = `${nextEvent.name} is ${nextEvent.daysUntil} day${nextEvent.daysUntil === 1 ? '' : 's'} away — ${card.sport || 'this'} cards often see buyer interest spike around this window`
  } else if (volumeRising) {
    reason = `Buyer demand climbing — sales volume up ${roundedVolMomentum}%, price hasn't followed yet. Worth watching closely.`
  } else if (nextEvent) {
    reason = `Stable for now — ${nextEvent.name} is ${nextEvent.daysUntil} days out, worth watching as it nears`
  }

  reason += marginNote

  return { color, momentum_pct: roundedMomentum, volume_momentum_pct: roundedVolMomentum, net_margin_pct: roundedMargin, reason, next_event_name: nextEvent ? nextEvent.name : null, next_event_days: nextEvent ? nextEvent.daysUntil : null }
}

// ── Routes ──────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'GradeEdge API running', version: '8.10.4' })
})

// Single-grade comp (used by edit modal / LiveCompFetcher) — still eBay-based for now.
app.get('/api/comps', requireAuth, async (req, res) => {
  try {
    const { player, brand, year, grade, cardNum, numbered } = req.query
    if (!player) return res.status(400).json({ error: 'player is required' })

    const parts = []
    if (year) parts.push(String(year).trim())
    if (brand) parts.push(brand.trim())
    if (player) parts.push(player.trim())
    if (cardNum) parts.push(`#${String(cardNum).trim()}`)
    if (numbered) {
      const match = String(numbered).match(/\/(\d+)/)
      if (match) parts.push(`/${match[1]}`)
      else parts.push(numbered)
    }
    const gradeSuffix = grade && !/^raw$/i.test(grade) ? grade : ''
    if (gradeSuffix) parts.push(gradeSuffix)
    const query = parts.join(' ')

    console.log('Fetching comps for:', query)
    const rawItems = await fetchItems(query, 100)

    if (rawItems.length === 0) {
      return res.json({
        query, count: 0,
        stats: { avg: 0, median: 0, high: 0, low: 0, recommended: 0, trendLabel: 'No data found' },
        comps: [], message: 'No listings found. Try fewer search terms.',
        source: 'eBay Browse API'
      })
    }

    const comps = parseItems(rawItems)
    const recent = comps.filter(c => c.daysAgo <= 30)
    const older = comps.filter(c => c.daysAgo > 30 && c.daysAgo <= 60)
    const aStats = calcStats(comps.map(c => c.price))
    const rStats = calcStats(recent.map(c => c.price))
    const oStats = calcStats(older.map(c => c.price))
    const trend = rStats?.avg && oStats?.avg
      ? rStats.avg > oStats.avg ? '📈 Rising' : rStats.avg < oStats.avg ? '📉 Falling' : '➡️ Stable'
      : '➡️ Stable'
    const trendLabel = trend

    res.json({
      query, count: comps.length, recentCount: recent.length, olderCount: older.length,
      stats: {
        avg: aStats?.avg || 0, median: aStats?.median || 0,
        high: aStats?.high || 0, low: aStats?.low || 0,
        recommended: rStats?.recommended || aStats?.recommended || 0,
        trend, trendLabel
      },
      recentStats: rStats, olderStats: oStats,
      comps: comps.slice(0, 15),
      source: 'eBay Browse API',
      fetchedAt: new Date().toISOString()
    })
  } catch (err) {
    console.error('Comps error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// THREE-TIER COMP: Raw + PSA 9 + PSA 10 in one call.
// Primary automated comp source — powers the inventory table columns, Approve & Save,
// the weekly auto-refresh cron, and the Sell/Watch/Hold signal.
// Migrated from eBay Browse API (active listings) to SportsCardsPro (sold-price based) for accuracy.
app.post('/api/comps/tiers', requireAuth, async (req, res) => {
  const { card } = req.body
  if (!card) return res.status(400).json({ error: 'Card data is required' })
  if (!card.player_name && !card.brand_parallel) {
    return res.status(400).json({ error: 'Card must have at least a player name or brand' })
  }

  try {
    const scp = await fetchTiersFromSCP(card)
    const history = card.comp_history || []

    if (!scp.matched) {
      return res.json({
        raw: { query: scp.query, median: null, count: 0, filteredCount: 0, items: [], weeklyTrend: buildWeeklyTrendFromHistory(history, 'raw') },
        psa9: { query: scp.query, median: null, count: 0, filteredCount: 0, items: [], weeklyTrend: buildWeeklyTrendFromHistory(history, 'psa9') },
        psa10: { query: scp.query, median: null, count: 0, filteredCount: 0, items: [], weeklyTrend: buildWeeklyTrendFromHistory(history, 'psa10') },
        source: 'SportsCardsPro',
        matched: false,
        options: scp.options || [],
      })
    }

    res.json({
      productId: scp.productId, confirmed: scp.confirmed, options: scp.options || [],
      raw: { query: scp.query, median: scp.raw, count: scp.salesVolume || 0, filteredCount: scp.salesVolume || 0, items: [], weeklyTrend: buildWeeklyTrendFromHistory(history, 'raw') },
      psa9: { query: scp.query, median: scp.psa9, count: scp.salesVolume || 0, filteredCount: scp.salesVolume || 0, items: [], weeklyTrend: buildWeeklyTrendFromHistory(history, 'psa9') },
      psa10: { query: scp.query, median: scp.psa10, count: scp.salesVolume || 0, filteredCount: scp.salesVolume || 0, items: [], weeklyTrend: buildWeeklyTrendFromHistory(history, 'psa10') },
      matchedProduct: scp.matchedProduct,
      matchedSet: scp.matchedSet,
      psa8: scp.psa8, bgs10: scp.bgs10, cgc10: scp.cgc10, sgc10: scp.sgc10,
      grade95: scp.grade95, cgcPristine: scp.cgcPristine, bgsBlack: scp.bgsBlack,
      source: 'SportsCardsPro',
      matched: true,
    })
  } catch (err) {
    console.error('[Comps] Tiers error (SCP):', err?.message)
    res.status(500).json({ error: 'Failed to fetch comps', detail: err.message })
  }
})

// APPROVE COMPS — save to Supabase + enable auto-refresh
app.post('/api/comps/approve', requireAuth, async (req, res) => {
  const { cardId, raw, psa9, psa10, vol, autoRefresh } = req.body
  if (!cardId) return res.status(400).json({ error: 'cardId required' })
  try {
    const now = new Date().toISOString()
    const { data: existing } = await supabase.from('cards').select('grade, sport, all_in_cost, comp_today, comp_30d, comp_history').eq('id', cardId).single()
    const prevHistory = existing?.comp_history || []
    const updatedHistory = [...prevHistory, { date: now, raw: raw ?? null, psa9: psa9 ?? null, psa10: psa10 ?? null, vol: vol ?? null, source: 'SportsCardsPro' }].slice(-52)
    const tierKey = tierKeyForCard({ grade: existing?.grade })
    const todayComp = pickTodayComp({ matched: true, raw, psa9, psa10 }, tierKey)
    const comp30 = find30dAgoValue(prevHistory, tierKey) ?? existing?.comp_30d ?? null
    const signal = computeSellSignal({ grade: existing?.grade, sport: existing?.sport, all_in_cost: existing?.all_in_cost, comp_today: todayComp ?? existing?.comp_today, comp_history: updatedHistory })
    const { error } = await supabase.from('cards').update({
      comp_raw: raw ?? null, comp_psa9: psa9 ?? null, comp_psa10: psa10 ?? null,
      comp_today: todayComp ?? existing?.comp_today ?? null,
      comp_30d: comp30,
      comp_source: 'SportsCardsPro',
      comp_auto_refresh: autoRefresh ?? false,
      comp_last_refreshed: now, comp_history: updatedHistory,
      signal_color: signal.color, signal_momentum_pct: signal.momentum_pct,
      signal_net_margin_pct: signal.net_margin_pct, signal_reason: signal.reason, signal_updated_at: now,
    }).eq('id', cardId)
    if (error) throw error
    res.json({ success: true, lastRefreshed: now, signal })
  } catch (err) {
    console.error('[Comps] Approve error:', err.message)
    res.status(500).json({ error: 'Failed to save comps', detail: err.message })
  }
})

// ── Buying Sector: live eBay listing alerts for watchlist players ──────────
// Unlike the SportsCardsPro-based comp pipeline above (sold prices, for valuing what you own),
// this deliberately searches eBay's Browse API for CURRENT ACTIVE listings — because a buy alert
// is about "what can I buy right now," which is exactly what active listings show. Excludes graded
// listings (buildRawQuery appends -PSA -BGS -SGC -CGC -graded) since Buying Sector is for sourcing
// raw cards to grade. A listing is flagged as a "good buy" if its price is at/below the user's
// target price, or — if no target is set — at least 15% below the current SportsCardsPro raw comp.
// Player-name autocomplete for the Buying Sector "Player Name" field. No standalone athlete
// database exists here, so this searches SportsCardsPro's card catalog for the partial query and
// dedupes the player names found in matching card titles — coverage follows whatever players SCP
// has cards for, which is effectively every notable athlete across the sports/TCG categories it sells.
app.get('/api/players/search', requireAuth, async (req, res) => {
  try {
    const q = (req.query.q || '').trim()
    if (q.length < 2) return res.json({ players: [] })
    const search = await scpFetch('products', { q })
    if (search.status !== 'success' || !search.products?.length) return res.json({ players: [] })
    const qLower = q.toLowerCase()
    const seen = new Map()
    for (const p of search.products) {
      const raw = extractPlayerNameFromProduct(p['product-name'])
      if (!raw) continue
      const consoleName = p['console-name'] || ''
      const sportMatch = consoleName.match(/^([A-Za-z]+)\s+Cards/)
      const sport = sportMatch ? sportMatch[1] : ''
      const parts = raw.split('/').map(s => s.trim()).filter(Boolean)
      const matched = parts.length > 1 ? parts.filter(part => part.toLowerCase().includes(qLower)) : [raw]
      const names = matched.length ? matched : parts
      for (const name of names) {
        const key = name.toLowerCase()
        if (!seen.has(key)) seen.set(key, { player: name, sport })
      }
    }
    res.json({ players: Array.from(seen.values()).slice(0, 10) })
  } catch (err) { res.status(500).json({ error: err.message }) }
})


// ── Set Checklists (Buying Sector → "Set Checklist" mode) ───────────────────
// Card lists come from the per-set price-list CSV that SportsCardsPro exposes to Legendary
// subscribers (same token as the Prices API). One CSV = every product SCP catalogs for that
// set, parallels included, so it doubles as a full checklist. A set is resolved to SCP's
// internal console uid by fetching its public set page once (cached in scp_sets), then the
// CSV is fetched and parsed and held in memory for 24h — nothing per-card is stored server-side.
const SET_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const setCache = new Map() // scp_uid -> { at, meta, cards }

function slugCandidatesForConsole(name) {
  const base = String(name || '').trim().toLowerCase()
  const a = base.replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const b = base.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return Array.from(new Set([a, b]))
}

function parseCsv(text) {
  const rows = []
  let row = [], field = '', inQ = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else inQ = false }
      else field += c
    } else if (c === '"') inQ = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (c !== '\r') field += c
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}
const csvMoney = v => { const n = parseFloat(String(v || '').replace(/[$,]/g, '')); return Number.isFinite(n) && n > 0 ? n : null }
function parseSetProductName(productName) {
  const name = String(productName || '')
  const numM = name.match(/#(\S+)/)
  const parM = name.match(/\[([^\]]+)\]/)
  const player = name.replace(/#\S+/g, '').replace(/\[[^\]]*\]/g, '').replace(/\s{2,}/g, ' ').trim()
  return { player, number: numM ? numM[1] : '', parallel: parM ? parM[1].trim() : '' }
}
const cardNumSortKey = n => { const m = String(n || '').match(/(\d+)/); return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER }

// Resolve a console-name (as returned by /api/products) to SCP's set uid, via the scp_sets
// cache table first and the public set page second (the "Download Price List" link on the page
// carries the uid). Returns null when the set can't be resolved.
async function resolveScpSet(consoleName) {
  const { data: cached } = await supabase.from('scp_sets').select('*').eq('console_name', consoleName).maybeSingle()
  if (cached && cached.scp_uid) return cached
  for (const slug of slugCandidatesForConsole(consoleName)) {
    try {
      const r = await fetch(`https://www.sportscardspro.com/console/${slug}`, { headers: { 'User-Agent': 'GradeEdgePro/1.0 (set checklist; Legendary subscriber)' } })
      if (!r.ok) continue
      const html = await r.text()
      // Logged-in pages carry the uid in the Download Price List link; anonymous pages (what the
      // server sees) carry it in an inline VGPC.console_uid assignment — accept either.
      const uid = (html.match(/console-uids=([A-Za-z0-9]+)/) || html.match(/VGPC\.console_uid\s*=\s*["']([A-Za-z0-9]+)["']/) || [])[1]
      if (!uid) continue
      const total = parseInt((html.match(/You own:\s*\d+\s*\/\s*([\d,]+)/) || ['', '0'])[1].replace(/,/g, ''), 10) || null
      const sportM = consoleName.match(/^([A-Za-z]+)\s+Cards/)
      const row = { console_name: consoleName, slug, scp_uid: uid, sport: sportM ? sportM[1] : null, card_count: total, last_loaded_at: null }
      await supabase.from('scp_sets').upsert(row, { onConflict: 'console_name' })
      return row
    } catch (e) { console.warn('[Sets] resolve failed', slug, e.message) }
  }
  return null
}

async function loadSetCards(setRow) {
  const hit = setCache.get(setRow.scp_uid)
  if (hit && Date.now() - hit.at < SET_CACHE_TTL_MS) return hit
  const token = process.env.SPORTSCARDSPRO_API_TOKEN
  if (!token) throw new Error('SPORTSCARDSPRO_API_TOKEN not set')
  const url = `https://www.sportscardspro.com/price-guide/download-custom?t=${encodeURIComponent(token)}&console-uids=${encodeURIComponent(setRow.scp_uid)}`
  const r = await fetch(url, { headers: { 'User-Agent': 'GradeEdgePro/1.0 (set checklist; Legendary subscriber; support@boisesummitcards.com)', 'Accept': 'text/csv,text/plain;q=0.9,*/*;q=0.8' } })
  if (!r.ok) {
    const snippet = (await r.text().catch(() => '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
    console.warn('[Sets] CSV fetch failed', r.status, setRow.scp_uid, snippet)
    throw new Error(`SportsCardsPro CSV error: ${r.status}`)
  }
  const rows = parseCsv(await r.text())
  const header = rows.shift() || []
  const col = name => header.indexOf(name)
  const iId = col('id'), iName = col('product-name'), iLoose = col('loose-price'), iPsa9 = col('graded-price'), iPsa10 = col('manual-only-price'), iVol = col('sales-volume'), iRel = col('release-date')
  const cards = []
  const parallelCounts = new Map()
  let releaseDate = null
  for (const row of rows) {
    if (!row[iId]) continue
    const p = parseSetProductName(row[iName])
    if (p.parallel) parallelCounts.set(p.parallel, (parallelCounts.get(p.parallel) || 0) + 1)
    if (!releaseDate && row[iRel]) releaseDate = row[iRel]
    cards.push({ id: String(row[iId]), name: row[iName], player: p.player, number: p.number, parallel: p.parallel, raw: csvMoney(row[iLoose]), psa9: csvMoney(row[iPsa9]), psa10: csvMoney(row[iPsa10]), vol: parseInt(row[iVol], 10) || 0 })
  }
  cards.sort((a, b) => cardNumSortKey(a.number) - cardNumSortKey(b.number) || a.name.localeCompare(b.name))
  const baseCount = cards.filter(c => !c.parallel).length
  const parallels = Array.from(parallelCounts.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  const entry = { at: Date.now(), meta: { uid: setRow.scp_uid, console_name: setRow.console_name, sport: setRow.sport, total: cards.length, base_count: baseCount, release_date: releaseDate, parallels }, cards }
  setCache.set(setRow.scp_uid, entry)
  supabase.from('scp_sets').update({ card_count: cards.length, base_count: baseCount, last_loaded_at: new Date().toISOString() }).eq('console_name', setRow.console_name).then(() => {}, () => {})
  return entry
}

// Set search: SCP's product search is the only catalog we have, so search it and dedupe the
// console-names of what comes back; previously-loaded sets (scp_sets) are matched by name too.
app.get('/api/sets/search', requireAuth, async (req, res) => {
  try {
    const q = (req.query.q || '').trim()
    if (q.length < 3) return res.json({ sets: [] })
    const seen = new Map()
    const { data: known } = await supabase.from('scp_sets').select('console_name, sport, card_count, base_count').ilike('console_name', `%${q.replace(/[%_]/g, ' ')}%`).limit(10)
    for (const s of known || []) seen.set(s.console_name, { console_name: s.console_name, sport: s.sport, card_count: s.card_count, base_count: s.base_count, known: true })
    const search = await scpFetch('products', { q })
    for (const p of (search.products || [])) {
      const cn = p['console-name']
      if (cn && !seen.has(cn)) seen.set(cn, { console_name: cn, sport: (cn.match(/^([A-Za-z]+)\s+Cards/) || [])[1] || null, known: false })
    }
    res.json({ sets: Array.from(seen.values()).slice(0, 15) })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Card list for one set. Default = base cards only (no bracketed parallel); ?parallel=<name>
// returns that parallel's cards; ?all=1 returns everything (can be 30k+ rows — desktop only).
app.get('/api/sets/cards', requireAuth, async (req, res) => {
  try {
    const consoleName = (req.query.console || '').trim()
    if (!consoleName) return res.status(400).json({ error: 'console required' })
    const setRow = await resolveScpSet(consoleName)
    if (!setRow) return res.status(404).json({ error: 'Set not found on SportsCardsPro' })
    const entry = await loadSetCards(setRow)
    const parallel = (req.query.parallel || '').trim()
    let cards = entry.cards
    if (!req.query.all) cards = parallel ? cards.filter(c => c.parallel === parallel) : cards.filter(c => !c.parallel)
    res.json({ set: entry.meta, cards })
  } catch (err) {
    console.error('[Sets] cards error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

app.post('/api/watchlist/alerts', requireAuth, async (req, res) => {
  try {
    const { items } = req.body
    if (!items || !Array.isArray(items) || !items.length) return res.status(400).json({ error: 'items array required' })

    const results = []
    for (const item of items.slice(0, 25)) {
      try {
        const query = buildRawQuery(item.player_name, item.year, item.brand, item.card_number, item.parallel)
        const ebayFilter = buildEbayFilter(item.min_price, item.max_price, item.listing_type)
        const rawItems = await fetchItems(query, 100, ebayFilter, TCG_SPORTS.includes(item.sport) ? undefined : SPORTS_CARD_CATEGORY)
        let listings = parseItems(rawItems)
        if (item.min_price != null || item.max_price != null) {
          listings = listings.filter(l => {
            if (item.min_price != null && l.price < Number(item.min_price)) return false
            if (item.max_price != null && l.price > Number(item.max_price)) return false
            return true
          })
        }

        let benchmark = null, benchmarkSource = null
        if (item.target_price) {
          benchmark = Number(item.target_price)
          benchmarkSource = 'target price'
        } else {
          try {
            const scp = await fetchTiersFromSCP({ player_name: item.player_name, brand: item.brand || '', parallel: item.parallel || '', brand_parallel: [item.brand, item.parallel].filter(Boolean).join(' '), card_number: item.card_number || '', year: item.year || '' })
            if (scp.matched && scp.raw) { benchmark = scp.raw; benchmarkSource = 'market comp' }
          } catch (e) { /* no SCP match — fall back to unranked listings below */ }
        }
        const threshold = benchmarkSource === 'target price' ? benchmark : (benchmark ? benchmark * 0.85 : null)

        const sorted = [...listings].sort((a, b) => a.price - b.price)
        const goodBuys = threshold != null ? sorted.filter(l => l.price <= threshold) : []
        const flagged = goodBuys.length > 0 ? goodBuys.slice(0, 8) : sorted.slice(0, 5)

        results.push({
          id: item.id,
          player: item.player_name,
          query,
          benchmark, benchmarkSource, threshold,
          totalListings: listings.length,
          goodBuyCount: goodBuys.length,
          listings: flagged,
        })
        await new Promise(r => setTimeout(r, 250))
      } catch (e) {
        console.error(`[WatchlistAlerts] ${item.player_name}:`, e.message)
        results.push({ id: item.id, player: item.player_name, error: e.message, listings: [] })
      }
    }
    res.json({ results, checkedAt: new Date().toISOString() })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Shared card-identification guidance (used by /api/scan and /api/pregrade) ──────────────
// The original one-line prompt never defined what each field meant or where on a card the info
// lives, so Claude Vision reliably got the player (big text) but guessed year / brand / parallel /
// card number (small print). This spells each field out and tells the model to return null rather
// than a plausible-looking wrong value. `brand` deliberately means manufacturer + product line
// ("Topps Chrome", "Panini Prizm") because that is what the app's Brand field and SCP queries use.
const CARD_ID_GUIDE = `Identify this trading card as precisely as possible. Read every piece of printed text you can find before deciding — small print on the front (bottom edge, corners, along the border) and on the back (copyright line, card number, product name) is more reliable than the design alone.

Field definitions — follow these exactly:
- "player": the athlete's full name as printed. For multi-player cards, the first-listed player.
- "year": the SET year as a 4-digit number. Use the year in the product name or copyright line (e.g. "2024 Topps", "© 2023 Panini"). If the copyright year and the product-name year differ, prefer the product name. For a season that spans two years ("2025-26"), use the FIRST year. If no year is printed anywhere, estimate from the design and set confidence to "low".
- "brand": the manufacturer PLUS product line exactly as it appears on the card, without the year — e.g. "Topps Chrome", "Topps Series 1", "Bowman Chrome", "Panini Prizm", "Panini Select", "Panini Mosaic", "Donruss Optic", "Upper Deck Series 1". Never just "Topps" or "Panini" alone when the product line is visible.
- "setName": the specific insert or subset name if this is NOT a base card (e.g. "1989 Topps Baseball", "All Aces", "Kaboom!", "Downtown", "Color Blast"). For a plain base card, repeat the brand value.
- "parallel": the parallel/variation as printed or as visible from the card's finish — Refractor, X-Fractor, Sapphire, Silver Prizm, Gold, Blue Wave, Pink, Mojo, Holo, etc. Include the color when there is one ("Gold Refractor", "Red Prizm"). Serial-numbered cards are almost always a parallel — if you see "x/99"-style numbering, parallel must not be null. Use null ONLY when the card is clearly a plain base card with no special finish or color.
- "cardNum": the card number as printed, without any "#" or "No." prefix. It is usually on the back near the copyright line, or in a corner of the front on Chrome/Prizm-style cards. Keep letter prefixes exactly ("BCP-12", "RC-5", "T89-3"). Never guess a card number — use null if you cannot actually read one.
- "sport": one of Baseball, Basketball, Football, Hockey, Soccer, Other — infer from the team, league logo, or uniform.
- "team": the team name as printed or shown on the uniform.
- "rookie": true only if you can see an RC logo, "Rookie", "Rookie Card", or "1st Bowman" printed on the card.
- "autograph": true only if there is a visible signature or "Autograph"/"Auto" wording on the card.
- "serialNumber": the printed serial numbering in "x/y" form (e.g. "12/99"), otherwise null.
- "grader" / "grade" / "certNum": fill only if the card is in a graded slab (PSA, BGS, SGC, CGC) and the label is readable — copy the grade and cert number exactly. Otherwise all three null.
- "confidence": "high" only when year, brand, and cardNum were all actually read from printed text. "medium" when one of those was inferred. "low" when more than one was inferred or the photo is blurry/cropped.
- "confidenceReason": one short sentence naming which fields were read vs. inferred, and whether a photo of the back would help.

Do not pad fields with guesses to look complete — a null is far more useful to the collector than a plausible-looking wrong value.`

const CARD_ID_JSON = '{"player":"name","year":2024,"brand":"manufacturer + product line","setName":"insert/subset name or brand","parallel":"parallel or null","cardNum":"card number or null","sport":"Baseball|Basketball|Football|Hockey|Soccer|Other","team":"team name","rookie":false,"autograph":false,"serialNumber":"x/y or null","grader":"PSA|BGS|SGC|CGC or null","grade":null,"certNum":null,"confidence":"high|medium|low","confidenceReason":"brief reason"}'

// ── Catalog cross-check for scans ───────────────────────────────────────────
// Confirms a scan against the SportsCardsPro catalog with the same strict matcher the comps use.
// It can correct the year or fill in a missing card number, but only from an exact match, and it
// never replaces a card number that was actually read off the card.
function scpSetYear(consoleName) {
  const m = String(consoleName || '').match(/\b(19|20)\d{2}\b/)
  return m ? parseInt(m[0], 10) : null
}
function scpProductNum(productName) {
  const m = String(productName || '').match(/#([A-Za-z0-9-]+)/)
  return m ? m[1] : null
}
async function catalogCrossCheck(card) {
  const out = { applied: [], candidates: [], note: null }
  if (!card) return out
  try {
    if (card.player && process.env.SPORTSCARDSPRO_API_TOKEN) {
      const variation = [card.setName, card.parallel].filter(Boolean).join(' ')
      const { best, ranked, query } = await findScpCard({ player: card.player, year: card.year, brand: card.brand, parallel: variation, cardNum: card.cardNum, sport: card.sport, signature: !!card.autograph }, 2)
      out.query = query
      out.candidates = ranked.slice(0, 6).map(cmOption)
      if (best && (best.soft === 0 || (card.cardNum && best.soft <= 2))) {
        if (best.year && best.year !== Number(card.year)) { card.year = best.year; out.applied.push('year') }
        if (!card.cardNum && best.num) { card.cardNum = best.num; out.applied.push('cardNum') }
        card.confidenceReason = `${card.confidenceReason || ''} Catalog match: ${best.p['product-name']} (${best.p['console-name']}).`.trim()
      } else {
        out.note = card.cardNum ? `Could not confirm #${card.cardNum} in the price catalog. Please check the details.` : 'No card number was readable. Add a back photo or type it in.'
        if (card.confidence === 'high') card.confidence = 'medium'
        card.confidenceReason = `${card.confidenceReason || ''} ${out.note}`.trim()
      }
    }
  } catch (e) {
    console.error('[Scan] catalog cross-check failed:', e.message)
  }
  applyVariation(card)
  return out
}
// The app's Parallel / Variation box holds the insert name plus the color/finish
// ("Stratospheric Stars Green Refractor"), so build it from both fields.
function applyVariation(card) {
  const have = new Set([...cmTokens(card.brand), ...cmTokens(card.parallel)])
  const extra = cmTokens(card.setName).filter(w => !have.has(w) && !/^\d{4}$/.test(w) && !['base', 'set', 'card'].includes(w))
  if (extra.length) card.parallel = [String(card.setName).trim(), card.parallel].filter(Boolean).join(' ')
}

// ── AI Card Scanner ─────────────────────────────────────────────────────────
app.post('/api/scan', requireAuth, aiLimiter, upload.fields([{ name: 'image', maxCount: 1 }, { name: 'imageBack', maxCount: 1 }]), async (req, res) => {
  try {
    function extractImage(fileField, bodyField) {
      if (req.files && req.files[fileField] && req.files[fileField][0]) {
        const f = req.files[fileField][0]
        return { mediaType: f.mimetype || 'image/jpeg', base64: f.buffer.toString('base64') }
      }
      if (req.body[bodyField]) {
        const match = req.body[bodyField].match(/^data:([^;]+);base64,(.+)$/)
        if (match) return { mediaType: match[1], base64: match[2] }
        return { mediaType: 'image/jpeg', base64: req.body[bodyField] }
      }
      return null
    }
    const front = extractImage('image', 'image')
    const back = extractImage('imageBack', 'imageBack')
    if (!front) return res.status(400).json({ error: 'No front image provided' })

    const content = [
      { type: 'image', source: { type: 'base64', media_type: front.mediaType, data: front.base64 } }
    ]
    if (back) content.push({ type: 'image', source: { type: 'base64', media_type: back.mediaType, data: back.base64 } })
    content.push({ type: 'text', text:
      (back
        ? 'You are a sports card expert. The first image is the FRONT of the card, the second image is the BACK. Use both — the back usually carries the card number, product name, and copyright year, and graded-slab labels may be visible in either image.\n\n'
        : 'You are a sports card expert. This is a photo of the FRONT of a card only (no back photo was provided), so read the front\'s fine print carefully and lower confidence for anything you could not actually read.\n\n')
      + CARD_ID_GUIDE
      + '\n\nReturn ONLY valid JSON with no markdown, in exactly this shape: ' + CARD_ID_JSON
    })

    const out = await askModel(content, 1500)
    if (out.refused) return res.status(422).json({ error: 'The AI could not read this photo. Try a clearer, well-lit photo of the card.' })
    let cardData
    try { cardData = extractJson(out.text) }
    catch (e) { console.error('[Scan] unparseable reply:', out.text.slice(0, 300)); return res.status(502).json({ error: 'The scan came back incomplete. Please try again.' }) }
    const catalog = await catalogCrossCheck(cardData)
    res.json({ success: true, card: cardData, catalog, scannedAt: new Date().toISOString() })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── AI Pre-Grade Estimate ───────────────────────────────────────────────────
// Grading-standard reference notes per company — brief, not exhaustive. Used to steer Claude
// Vision's assessment toward how each grader actually tends to score, since a flat "grade this
// card" prompt would ignore real differences between PSA/BGS/SGC/CGC standards.
const GRADER_STANDARDS = {
  PSA: 'PSA grades on a whole-number 1-10 scale (no half grades). Gem Mint 10 requires centering of roughly 55/45 or better on the front (up to 60/40 on some earlier issues), corners sharp with no visible wear, edges clean with no chipping, and a surface free of print defects, scratches, creases, or wax staining. PSA is generally considered stricter on centering than SGC.',
  BGS: 'Beckett (BGS) grades each of centering, corners, edges, and surface individually on a 1-10 scale (half-points allowed, e.g. 9.5) and averages them into an overall grade; a "Black Label" 10 requires all four subgrades at a true 10. Centering tolerance is comparable to PSA. Because subgrades are reported separately, a single weak corner can cap the overall grade even if everything else is pristine.',
  SGC: 'SGC grades on a whole-number 1-10 scale (Pristine 10 at the top). SGC has a reputation for being somewhat more consistent/lenient on centering tolerance than PSA on some vintage issues, but still penalizes soft corners, edge chipping, and surface wear heavily at the top grades.',
  CGC: 'CGC (Certified Guaranty Company) grades on a whole-number 1-10 scale including a Pristine 10 tier. Standards are broadly comparable to PSA/SGC for centering, corners, edges, and surface; CGC has built strong market trust particularly for modern and Pokémon/TCG cards.',
}

// ── AI Pre-Grade v2 ──────────────────────────────────────────────────────────
// Two calls from the app:
//   1) POST /api/pregrade/locate  — finds the card's outline in each photo (cheap, fast) so the app can
//      crop to the card and cut high-resolution close-ups of all 8 corners from the ORIGINAL photo.
//   2) POST /api/pregrade         — grades from the cropped card images + corner close-ups.
// Centering is measured by the model as border widths, but the ratios and the grade cap they imply are
// computed here in code from each grader's published centering limits, so the same card always gets the
// same centering verdict. The overall grade is then capped by the weakest category (how PSA grades).
const PREGRADE_MODEL = process.env.PREGRADE_MODEL || 'claude-sonnet-5'
const PREGRADE_FALLBACK_MODEL = 'claude-sonnet-5'

const locateLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => (req.user && req.user.id) || req.ip,
  message: { error: 'Daily AI usage limit reached. Please try again tomorrow.' }
})

function parseDataUrl(v) {
  if (!v || typeof v !== 'string') return null
  const m = v.match(/^data:([^;]+);base64,(.+)$/)
  if (m) return { mediaType: m[1], base64: m[2] }
  return { mediaType: 'image/jpeg', base64: v }
}
function imgBlock(img) { return { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.base64 } } }

// Pull the first complete JSON object out of a model reply (tolerates code fences / stray text).
function extractJson(text) {
  const s = text.indexOf('{'), e = text.lastIndexOf('}')
  if (s < 0 || e <= s) throw new Error('no JSON object in reply')
  return JSON.parse(text.slice(s, e + 1))
}

// Calls the model; falls back to the known-good model if the configured one is unavailable,
// and retries once with a bigger budget if the reply was cut off.
async function askModel(content, maxTokens) {
  let model = PREGRADE_MODEL
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const msg = await anthropic.messages.create({ model, max_tokens: maxTokens, messages: [{ role: 'user', content }] })
      const textBlock = (msg.content || []).find(b => b.type === 'text')
      if (msg.stop_reason === 'refusal' || !textBlock) return { refused: true }
      if (msg.stop_reason === 'max_tokens' && attempt < 2) { maxTokens = Math.min(maxTokens * 2, 12000); continue }
      return { text: textBlock.text.trim(), model }
    } catch (err) {
      const status = err && err.status
      if ((status === 404 || (status === 400 && /model/i.test(err.message || ''))) && model !== PREGRADE_FALLBACK_MODEL) { model = PREGRADE_FALLBACK_MODEL; continue }
      throw err
    }
  }
  throw new Error('The AI reply was too long to finish — please try again.')
}

app.post('/api/pregrade/locate', requireAuth, locateLimiter, async (req, res) => {
  try {
    const front = parseDataUrl(req.body.image), back = parseDataUrl(req.body.imageBack)
    if (!front || !back) return res.status(400).json({ error: 'Front and back images are required' })
    const content = [
      { type: 'text', text: 'Image A is the FRONT of a trading card photo, image B is the BACK.' },
      imgBlock(front), imgBlock(back),
      { type: 'text', text: `For each image, find the outer edge of the physical card itself (NOT a sleeve, top-loader, slab, hand, mat or table). Give its bounding box as fractions of the image width/height (0 = left/top, 1 = right/bottom), as tight to the card's actual cut edge as you can. Also report anything that will hurt a condition inspection.
Return ONLY JSON: {"front":{"found":true,"x0":0.0,"y0":0.0,"x1":1.0,"y1":1.0,"tiltDegrees":0,"inHolder":"none|sleeve|toploader|slab|unknown"},"back":{same shape},"quality":{"glare":false,"blurry":false,"tooDark":false,"cardTooSmall":false,"notes":"one short sentence or empty"}}` }
    ]
    const out = await askModel(content, 400)
    if (out.refused) return res.status(422).json({ error: 'Could not find a card in these photos.' })
    let data
    try { data = extractJson(out.text) } catch (e) { return res.status(502).json({ error: 'Could not read card position' }) }
    const clamp = v => Math.max(0, Math.min(1, Number(v)))
    for (const side of ['front', 'back']) {
      const b = data[side]
      if (!b || !b.found || !(clamp(b.x1) - clamp(b.x0) > 0.2) || !(clamp(b.y1) - clamp(b.y0) > 0.2)) { data[side] = { found: false }; continue }
      data[side] = { found: true, x0: clamp(b.x0), y0: clamp(b.y0), x1: clamp(b.x1), y1: clamp(b.y1), tiltDegrees: Number(b.tiltDegrees) || 0, inHolder: b.inHolder || 'unknown' }
    }
    res.json({ success: true, ...data })
  } catch (err) {
    console.error('[Pregrade/locate] error:', err.message)
    res.status(500).json({ error: 'Card locate failed: ' + err.message })
  }
})

// Published front/back centering limits for each grade (worst-side ratio, e.g. 60 means 60/40).
const CENTERING_LIMITS = {
  PSA: [[10, 55, 75], [9, 60, 90], [8, 65, 90], [7, 70, 90], [6, 80, 90], [5, 85, 90], [4, 85, 90], [3, 90, 90], [2, 90, 90]],
  SGC: [[10, 55, 70], [9, 60, 80], [8, 65, 90], [7, 70, 90], [6, 80, 90], [5, 85, 90], [4, 85, 90], [3, 90, 90], [2, 90, 90]],
  CGC: [[10, 55, 75], [9, 60, 90], [8, 65, 90], [7, 70, 90], [6, 80, 90], [5, 85, 90], [4, 85, 90], [3, 90, 90], [2, 90, 90]],
  BGS: [[10, 50, 55], [9.5, 55, 60], [9, 55, 70], [8.5, 60, 80], [8, 65, 90], [7, 70, 95], [6, 80, 100], [5, 85, 100], [4, 90, 100]],
}
function sideRatio(m) {
  if (!m) return null
  const l = Number(m.left), r = Number(m.right), t = Number(m.top), b = Number(m.bottom)
  if (![l, r, t, b].every(v => isFinite(v) && v >= 0) || l + r <= 0 || t + b <= 0) return null
  const lr = Math.round(Math.max(l, r) / (l + r) * 100), tb = Math.round(Math.max(t, b) / (t + b) * 100)
  return { lr, tb, worst: Math.max(lr, tb), lrText: `${lr}/${100 - lr}`, tbText: `${tb}/${100 - tb}` }
}
function centeringCap(grader, front, back) {
  const table = CENTERING_LIMITS[grader] || CENTERING_LIMITS.PSA
  const f = front ? front.worst : 50, b = back ? back.worst : 50
  for (const [grade, fMax, bMax] of table) if (f <= fMax && b <= bMax) return grade
  return 1
}
const roundGrade = (g, grader) => grader === 'BGS' ? Math.round(g * 2) / 2 : Math.floor(g)

app.post('/api/pregrade', requireAuth, aiLimiter, upload.fields([{ name: 'image', maxCount: 1 }, { name: 'imageBack', maxCount: 1 }]), async (req, res) => {
  try {
    function extractImage(fileField, bodyField) {
      if (req.files && req.files[fileField] && req.files[fileField][0]) {
        const f = req.files[fileField][0]
        return { mediaType: f.mimetype || 'image/jpeg', base64: f.buffer.toString('base64') }
      }
      return parseDataUrl(req.body[bodyField])
    }
    const front = extractImage('image', 'image')
    const back = extractImage('imageBack', 'imageBack')
    if (!front) return res.status(400).json({ error: 'No front image provided' })
    if (!back) return res.status(400).json({ error: 'A back image is required for an accurate pre-grade estimate' })
    const graderInput = (req.body.grader || 'PSA').toUpperCase()
    const grader = GRADER_STANDARDS[graderInput] ? graderInput : 'PSA'
    const standardsNote = GRADER_STANDARDS[grader]
    const CORNER_NAMES = ['top-left', 'top-right', 'bottom-left', 'bottom-right']
    const crops = req.body.crops || {}
    const frontCrops = Array.isArray(crops.front) ? crops.front.map(parseDataUrl).filter(Boolean).slice(0, 4) : []
    const backCrops = Array.isArray(crops.back) ? crops.back.map(parseDataUrl).filter(Boolean).slice(0, 4) : []
    const hasCrops = frontCrops.length === 4 && backCrops.length === 4

    const content = [{ type: 'text', text: 'FRONT of the card (full view):' }, imgBlock(front), { type: 'text', text: 'BACK of the card (full view):' }, imgBlock(back)]
    if (hasCrops) {
      frontCrops.forEach((c, i) => content.push({ type: 'text', text: `FRONT ${CORNER_NAMES[i]} corner, high-resolution close-up:` }, imgBlock(c)))
      backCrops.forEach((c, i) => content.push({ type: 'text', text: `BACK ${CORNER_NAMES[i]} corner, high-resolution close-up (note: left/right are as seen when looking at the back):` }, imgBlock(c)))
    }
    content.push({
      type: 'text',
      text: `You are a meticulous professional card grader pre-screening this card for ${grader}. ${grader} standards: ${standardsNote}

Inspect like a grader under a lamp, in this order, and record what you actually SEE — never assume a category is fine because the card looks new:
1. CENTERING — on the FRONT and the BACK separately, estimate the width of each printed border (left, right, top, bottom) as a percentage of the card's total width (left/right) or height (top/bottom). Measure to the edge of the printed design/frame. If a side is full-bleed (no visible border), set "borderless": true for that side and judge print alignment visually instead.
2. CORNERS — ${hasCrops ? 'use the 8 close-ups' : 'zoom into each corner of both full views'}. Each corner is one of: "sharp" (pointed, no white), "minor wear" (faint whitening or a tiny touch), "soft" (visibly rounded/fuzzy), "damaged" (ding, bend, layering, peel). Back corners show whitening most clearly.
3. EDGES — each of the 4 edges, front and back: "clean", "minor whitening", "chipping" (colored border flaking, common on dark borders), or "rough cut".
4. SURFACE — list every flaw you can see with side and location: scratches, print lines, print dots/snow, roller marks, dimples/indents, creases, stains, loss of gloss, refractor scuffing, off-registration/focus. Distinguish real flaws from glare, reflections, sleeve marks or dust; if glare hides an area, say so.
5. Then grade each category on the ${grader} scale${grader === 'BGS' ? ' (half grades allowed)' : ''}, and give the overall estimate. ${grader === 'BGS' ? 'BGS overall is roughly the average of subgrades, but cannot be more than ~1 grade above the lowest subgrade.' : `${grader} overall grade is limited by the weakest category — one soft corner or one visible surface flaw keeps a card out of a 10.`}

Be honest and conservative: this decides whether a collector spends money grading (or buying) the card. Treat modern cards as NOT automatically gem mint. If photo quality limits a judgment, lower your confidence and say what to reshoot.

Also identify the card itself from these photos. ${CARD_ID_GUIDE}

Return ONLY valid JSON, no markdown, in exactly this shape (findings first, grades last):
{"card":${CARD_ID_JSON},
"photoQuality":{"rating":"good|fair|poor","issues":["e.g. glare across the top half of the front"],"reshootTips":"one sentence, or empty"},
"centering":{"front":{"borderless":false,"left":0,"right":0,"top":0,"bottom":0},"back":{"borderless":false,"left":0,"right":0,"top":0,"bottom":0},"assessment":"1-2 sentences"},
"corners":{"front":{"topLeft":"sharp","topRight":"sharp","bottomLeft":"sharp","bottomRight":"sharp"},"back":{"topLeft":"sharp","topRight":"sharp","bottomLeft":"sharp","bottomRight":"sharp"},"assessment":"1-2 sentences naming the worst corner","condition":"sharp|slightly worn|worn"},
"edges":{"front":{"top":"clean","right":"clean","bottom":"clean","left":"clean"},"back":{"top":"clean","right":"clean","bottom":"clean","left":"clean"},"assessment":"1-2 sentences","condition":"clean|minor chipping|worn"},
"surface":{"flaws":[{"side":"front|back","location":"e.g. upper-left near the logo","type":"scratch","severity":"minor|moderate|major"}],"assessment":"1-2 sentences","condition":"clean|minor flaws|notable flaws"},
"subgrades":{"centering":9,"corners":9,"edges":9,"surface":9},
"mostLikelyGrade":9,
"estimatedGradeRange":"8-9",
"gradeOdds":{"10":10,"9":50,"8":30,"7 or lower":10},
"confidence":"high|medium|low",
"gradable":true,
"gradableReasoning":"1-2 sentences on whether it is worth submitting at this range",
"buyRecommendation":{"verdict":"buy|caution|pass","reasoning":"2-3 sentences based purely on condition and grading potential (you have no price data)"},
"limitations":"1 sentence: photo-based estimate, not a substitute for in-hand grading, plus what limited this one"}`
    })

    const out = await askModel(content, 4000)
    if (out.refused) return res.status(422).json({ error: 'The AI could not analyze these photos. Try clearer, well-lit photos of the front and back of the actual card, then try again.' })
    let data
    try { data = extractJson(out.text) }
    catch (e) { console.error('[Pregrade] unparseable reply:', out.text.slice(0, 300)); return res.status(502).json({ error: 'The AI reply came back incomplete — please tap Analyze again.' }) }

    const { card: cardData, ...pg } = data || {}
    pg.grader = grader

    // ── Deterministic centering + grade capping ──
    const c = pg.centering || (pg.centering = {})
    const fr = c.front && !c.front.borderless ? sideRatio(c.front) : null
    const br = c.back && !c.back.borderless ? sideRatio(c.back) : null
    c.frontRatio = fr ? { leftRight: fr.lrText, topBottom: fr.tbText } : null
    c.backRatio = br ? { leftRight: br.lrText, topBottom: br.tbText } : null
    c.estimate = fr ? `Front ${fr.worst}/${100 - fr.worst}` + (br ? `, back ${br.worst}/${100 - br.worst}` : '') : (c.front && c.front.borderless ? 'Borderless — judged visually' : null)
    const sub = pg.subgrades || (pg.subgrades = {})
    if (fr || br) {
      const cap = centeringCap(grader, fr, br)
      c.gradeCap = cap
      const lim = (CENTERING_LIMITS[grader] || CENTERING_LIMITS.PSA)[0]
      c.capNote = `${grader} ${lim[0]} needs ≤${lim[1]}/${100 - lim[1]} front and ≤${lim[2]}/${100 - lim[2]} back; measured centering supports up to ${grader} ${cap}.`
      if (!(Number(sub.centering) <= cap)) sub.centering = cap
    }
    const vals = ['centering', 'corners', 'edges', 'surface'].map(k => Number(sub[k])).filter(v => isFinite(v) && v > 0)
    if (vals.length === 4) {
      const lowest = Math.min(...vals)
      const ceiling = grader === 'BGS' ? Math.min(10, lowest + 1, vals.reduce((a, b) => a + b, 0) / 4 + 0.25) : lowest
      const capped = roundGrade(ceiling, grader)
      pg.gradeCeiling = capped
      if (!(Number(pg.mostLikelyGrade) <= capped)) pg.mostLikelyGrade = capped
      // Keep the range consistent with the ceiling.
      const nums = String(pg.estimatedGradeRange || '').match(/\d+(\.\d)?/g)
      if (nums && nums.length) {
        let lo = Math.min(...nums.map(Number)), hi = Math.max(...nums.map(Number))
        hi = Math.min(hi, capped); lo = Math.min(lo, hi)
        pg.estimatedGradeRange = lo === hi ? String(hi) : `${lo}-${hi}`
      } else pg.estimatedGradeRange = String(capped)
      // Odds can't put weight on grades above the ceiling.
      if (pg.gradeOdds && typeof pg.gradeOdds === 'object') {
        const entries = Object.entries(pg.gradeOdds).map(([k, v]) => [k, Number(v) || 0])
        let moved = 0
        const kept = entries.map(([k, v]) => { const g = parseFloat(k); if (isFinite(g) && g > capped) { moved += v; return [k, 0] } return [k, v] })
        if (moved) { const tgt = kept.find(([k]) => parseFloat(k) === capped) || kept.find(([k]) => /lower/i.test(k)); if (tgt) tgt[1] += moved }
        pg.gradeOdds = Object.fromEntries(kept)
      }
    }
    pg.model = out.model
    pg.usedCloseUps = hasCrops
    const catalog = cardData ? await catalogCrossCheck(cardData) : null
    res.json({ success: true, card: cardData || null, catalog, pregrade: pg, assessedAt: new Date().toISOString() })
  } catch (err) {
    console.error('[Pregrade] error:', err.message)
    try { Sentry.captureException(err) } catch (e) {}
    const status = err && err.status
    const msg = status === 429 || status === 529 ? 'The AI service is busy right now — please try again in a minute.' : 'Pre-grade failed: ' + err.message
    res.status(500).json({ error: msg })
  }
})

// ── Bulk Comps (legacy eBay path — small manual batches, unrelated to the SCP backfill below) ──
app.post('/api/comps/bulk', requireAuth, async (req, res) => {
  try {
    const { cards } = req.body
    if (!cards || !Array.isArray(cards)) return res.status(400).json({ error: 'cards array required' })
    const results = []
    for (const card of cards.slice(0, 10)) {
      try {
        const query = buildRawQuery(card.player, card.year, card.brand, card.card_num)
        const items = await fetchItems(query, 20)
        const prices = parseItems(items).map(i => i.price)
        const stats = calcStats(prices)
        results.push({ id: card.id, comp: stats?.recommended || null, count: prices.length, query })
        await new Promise(r => setTimeout(r, 400))
      } catch (err) { results.push({ id: card.id, comp: null, error: err.message }) }
    }
    res.json({ results, processed: results.length })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── SportsCardsPro multi-grade pricing (raw / PSA / BGS / CGC / SGC) — on-demand lookup tool ──
// ── PSA population (Gem Rate) via SportsCardsPro card pages ───────────────────────────────
// SCP embeds PSA's population census for a card (grades 1-10, updated monthly) on its public
// card page as VGPC.pop_data. Cached 24h per product so each card is fetched at most once a day.
const popCache = new Map()
const POP_TTL_MS = 24 * 60 * 60 * 1000
function summarizePop(arr) {
  if (!Array.isArray(arr) || arr.length < 10) return null
  const counts = arr.slice(0, 10).map(n => Number(n) || 0)
  const total = counts.reduce((a, b) => a + b, 0)
  if (!total) return null
  const pct = n => Math.round((n / total) * 1000) / 10
  return { total, g10: counts[9], g9: counts[8], g8: counts[7], rate10: pct(counts[9]), rate9: pct(counts[8]), rate8: pct(counts[7]), byGrade: counts }
}
function parseScpPop(html) {
  const m = String(html || '').match(/VGPC\.pop_data\s*=\s*(\{[^;<]*\})/)
  let raw = null
  if (m) { try { raw = JSON.parse(m[1]) } catch (e) { raw = null } }
  return raw ? { psa: summarizePop(raw.psa), cgc: summarizePop(raw.cgc) } : { psa: null, cgc: null }
}
async function fetchScpPop(productId) {
  const hit = popCache.get(productId)
  if (hit && Date.now() - hit.at < POP_TTL_MS) return hit.data
  const r = await fetch(`https://www.sportscardspro.com/game/${productId}`, { headers: { 'User-Agent': 'GradeEdgePro/1.0 (gem rate; Legendary subscriber; support@boisesummitcards.com)', 'Accept': 'text/html' } })
  if (!r.ok) throw new Error(`SportsCardsPro page error: ${r.status}`)
  const data = parseScpPop(await r.text())
  popCache.set(productId, { at: Date.now(), data })
  if (popCache.size > 5000) popCache.delete(popCache.keys().next().value)
  return data
}

app.get('/api/pop', requireAuth, async (req, res) => {
  try {
    const productId = String(req.query.productId || '').trim()
    if (!/^\d{1,12}$/.test(productId)) return res.status(400).json({ error: 'productId must be a SportsCardsPro product id' })
    const data = await fetchScpPop(productId)
    if (!data.psa) return res.json({ status: 'no_pop', productId })
    res.json({ status: 'success', productId, ...data, source: 'PSA population report via SportsCardsPro (updated monthly)' })
  } catch (err) {
    console.warn('[Pop]', err.message)
    res.status(502).json({ error: 'Could not load population data right now' })
  }
})

// ── CSV import helpers: read PSA descriptions with the AI, and pull PSA slab photos ─────────
// POST /api/identify-text  { items: [{ description, year? }] }  (max 50)
// PSA order files give one line per card ("2023 TOPPS ALL ACES AA11 SHOHEI OHTANI") with no
// separators, so split it into fields (and add the team) with one cheap text-only model call.
app.post('/api/identify-text', requireAuth, aiLimiter, async (req, res) => {
  try {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 50) : []
    const lines = items.map((it, i) => `${i + 1}. ${String((it && it.description) || '').replace(/\s+/g, ' ').trim().slice(0, 200)}`).filter(l => !/^\d+\.\s*$/.test(l))
    if (!lines.length) return res.status(400).json({ error: 'No descriptions provided' })
    const prompt = `Each line below is a graded trading card's label text from PSA (all caps, no separators), in this order: year, set/brand, card number, player, then sometimes a parallel/variety at the end.
Split each into fields. Rules:
- brand = manufacturer + product line + insert set as printed (e.g. "Topps All Aces", "Panini Prizm", "Topps Chrome"), in normal title case.
- cardNum = the card number exactly as printed, without "#" (e.g. "AA11", "150", "US175"). null if there is none.
- player = the person's (or character's) name only, in normal capitalization (e.g. "Shohei Ohtani", "Patrick Mahomes II").
- parallel = the color/refractor/variation name if one is given (e.g. "Gold Refractor", "Silver Prizm"), else null. Do not put the insert set here.
- team = the team the player was on for that card/year (e.g. "Los Angeles Angels"), or null if not a team sport or unknown.
- sport = Baseball | Basketball | Football | Hockey | Soccer | Pokemon TCG | Other.
- rookie = true only if the text says RC / ROOKIE.
Return ONLY JSON in this exact shape, one item per line in the same order: {"items":[{"n":1,"year":"2023","brand":"...","cardNum":"...","player":"...","parallel":null,"team":"...","sport":"...","rookie":false}]}

${lines.join('\n')}`
    const out = await askModel([{ type: 'text', text: prompt }], 3000)
    if (out.refused) return res.status(422).json({ error: 'Could not read these descriptions' })
    let data
    try { data = extractJson(out.text) } catch (e) { return res.status(502).json({ error: 'The AI reply came back incomplete — please try again.' }) }
    if (!Array.isArray(data)) data = Array.isArray(data && data.items) ? data.items : []
    res.json({ success: true, items: data })
  } catch (err) {
    console.warn('[identify-text]', err.message)
    res.status(500).json({ error: 'Could not read these descriptions right now' })
  }
})

// GET /api/psa/cert-images?cert=12345678 → { front, back } as data URLs, from PSA's official
// Public API (needs PSA_API_TOKEN in Railway variables; free tier = 100 calls/day).
app.get('/api/psa/cert-images', requireAuth, async (req, res) => {
  try {
    const cert = String(req.query.cert || '').trim()
    if (!/^\d{6,12}$/.test(cert)) return res.status(400).json({ error: 'cert must be a PSA cert number' })
    // PSA's free API license covers the owner's own sales, not a subscription product's users, so only the
    // accounts listed here (default: Derick's) may pull PSA photos until a commercial agreement is in place.
    const allowed = (process.env.PSA_IMAGES_USER_IDS || 'e07450f6-9bfd-433b-b5dd-0f1883ad53bf').split(',').map(s => s.trim()).filter(Boolean)
    if (!req.user || !allowed.includes(req.user.id)) return res.status(403).json({ error: 'PSA slab photos are not available on this account yet.' })
    const token = process.env.PSA_API_TOKEN
    if (!token) return res.status(501).json({ error: 'not_configured' })
    const r = await fetch(`https://api.psacard.com/publicapi/cert/GetImagesByCertNumber/${cert}`, { headers: { Authorization: `bearer ${token}`, Accept: 'application/json' } })
    if (r.status === 401 || r.status === 403) {
      // Include PSA's own reason (never the token) so a bad/expired token is easy to diagnose.
      const why = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200)
      console.warn('[psa-images] PSA', r.status, why)
      return res.status(502).json({ error: 'PSA rejected the API token', psaStatus: r.status, psaReason: why })
    }
    if (r.status === 429) return res.status(429).json({ error: 'PSA daily API limit reached — try again tomorrow' })
    if (!r.ok) return res.status(502).json({ error: `PSA error ${r.status}` })
    const body = await r.json().catch(() => null)
    const list = Array.isArray(body) ? body : (body && (body.Images || body.images || body.ImageList)) || []
    const pick = front => {
      const hit = list.find(x => x && (x.IsFrontImage === front || x.isFrontImage === front))
      return hit && (hit.ImageURL || hit.imageURL || hit.ImageUrl || hit.url) || null
    }
    const toDataUrl = async (url) => {
      if (!url || !/^https:\/\//i.test(url)) return null
      const ir = await fetch(url)
      if (!ir.ok) return null
      const type = (ir.headers.get('content-type') || 'image/jpeg').split(';')[0]
      if (!/^image\//.test(type)) return null
      const buf = Buffer.from(await ir.arrayBuffer())
      if (buf.length > 8 * 1024 * 1024) return null
      return `data:${type};base64,${buf.toString('base64')}`
    }
    const [front, back] = await Promise.all([toDataUrl(pick(true)), toDataUrl(pick(false))])
    if (!front && !back) return res.json({ status: 'no_images', cert })
    res.json({ status: 'success', cert, front, back })
  } catch (err) {
    console.warn('[psa-images]', err.message)
    res.status(502).json({ error: 'Could not load PSA images right now' })
  }
})

app.get('/api/comps/multigrade', requireAuth, async (req, res) => {
  try {
    const { player, year, brand, cardNum, parallel, numbered, sport, signature } = req.query
    if (!player) return res.status(400).json({ error: 'player is required' })
    const { best, ranked, query } = await findScpCard({ player, year, brand, cardNum, parallel, numbered, sport, signature: signature === 'true' })
    const options = ranked.filter(r => r !== best).slice(0, 6).map(cmOption)
    if (!best) return res.json({ status: 'no_match', query, options })
    const picks = [best, ...ranked.filter(r => r !== best && r.strong === 0)].slice(0, 3)
    const results = []
    for (const r of picks) {
      const detail = await scpProduct(r.p.id)
      if (detail.status === 'success') results.push(scpTierPrices(detail))
      else if (r === best) return res.json({ status: 'no_match', query, options })
    }
    const [top, ...alternates] = results
    res.json({ status: 'success', query, confirmed: best.soft === 0, ...top, alternates, options })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

app.post('/api/comps/bulk-scp-refresh', requireAuth, async (req, res) => {
  try {
    // NOTE: actual Supabase column names are player/brand/parallel/card_num (not the
    // player_name/brand_parallel/card_number naming used internally by fetchTiersFromSCP) —
    // map them here rather than selecting nonexistent columns.
    const { data: rows, error } = await supabase.from('cards')
      .select('id, player, brand, parallel, card_num, year, numbered, signature, grade, sport, all_in_cost, comp_raw, comp_psa9, comp_psa10, comp_today, comp_30d, comp_history')
    if (error) throw error
    const cards = rows.map(row => ({
      id: row.id,
      player_name: row.player || '',
      brand: row.brand || '',
      parallel: row.parallel || '',
      signature: !!row.signature,
      brand_parallel: [row.brand, row.parallel].filter(Boolean).join(' '),
      card_number: row.card_num || '',
      year: row.year,
      numbered: row.numbered,
      grade: row.grade,
      sport: row.sport,
      all_in_cost: row.all_in_cost,
      comp_raw: row.comp_raw,
      comp_psa9: row.comp_psa9,
      comp_psa10: row.comp_psa10,
      comp_today: row.comp_today,
      comp_30d: row.comp_30d,
      comp_history: row.comp_history,
    }))
    res.json({ started: true, totalCards: cards.length })

    ;(async () => {
      let ok = 0, notFound = 0, fail = 0
      for (const card of cards) {
        try {
          const scp = await fetchTiersFromSCP(card)
          const now = new Date().toISOString()
          if (!safeToAutoSave(card, scp)) {
            notFound++
            console.log(`[BulkSCP] no match: ${card.player_name} (${card.id})`)
          } else {
            const tierKey = tierKeyForCard(card)
            const todayComp = pickTodayComp(scp, tierKey)
            const comp30 = find30dAgoValue(card.comp_history || [], tierKey) ?? card.comp_30d ?? null
            const history = [...(card.comp_history || []), { date: now, raw: scp.raw, psa9: scp.psa9, psa10: scp.psa10, source: 'SportsCardsPro' }].slice(-52)
            const signal = computeSellSignal({ grade: card.grade, sport: card.sport, all_in_cost: card.all_in_cost, comp_today: todayComp ?? card.comp_today, comp_history: history })
            await supabase.from('cards').update({
              comp_raw: scp.raw, comp_psa9: scp.psa9, comp_psa10: scp.psa10,
              comp_today: todayComp ?? card.comp_today ?? null, comp_30d: comp30,
              comp_source: 'SportsCardsPro', comp_last_refreshed: now, comp_history: history,
              signal_color: signal.color, signal_momentum_pct: signal.momentum_pct,
              signal_net_margin_pct: signal.net_margin_pct, signal_reason: signal.reason, signal_updated_at: now,
            }).eq('id', card.id)
            ok++
            console.log(`[BulkSCP] ✅ ${card.player_name} raw=${scp.raw} psa9=${scp.psa9} psa10=${scp.psa10} today(${tierKey})=${todayComp} 30d=${comp30} signal=${signal.color}`)
          }
        } catch (e) {
          fail++
          console.error(`[BulkSCP] ❌ ${card.id}:`, e.message)
        }
        await new Promise(r => setTimeout(r, 1100))
      }
      console.log(`[BulkSCP] Backfill complete — ok:${ok} notFound:${notFound} fail:${fail}`)
    })()
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── ONE-TIME (and re-runnable) SIGNAL RECOMPUTE: recalculate signal_color for every card ──────
// from data already stored in Supabase (comp_today, comp_history, all_in_cost) — no external API
// calls, so it runs fast with no rate-limit wait. Use this after deploying a new signal algorithm
// version, or any time thresholds change, to re-grade all cards without re-pulling comps.
app.post('/api/signal/recompute-all', requireAuth, async (req, res) => {
  try {
    const { data: rows, error } = await supabase.from('cards')
      .select('id, grade, sport, all_in_cost, comp_today, comp_history')
    if (error) throw error
    res.json({ started: true, totalCards: rows.length })

    ;(async () => {
      let updated = 0, fail = 0
      const now = new Date().toISOString()
      for (const row of rows) {
        try {
          const signal = computeSellSignal(row)
          await supabase.from('cards').update({
            signal_color: signal.color, signal_momentum_pct: signal.momentum_pct,
            signal_net_margin_pct: signal.net_margin_pct, signal_reason: signal.reason, signal_updated_at: now,
          }).eq('id', row.id)
          updated++
        } catch (e) { fail++; console.error(`[SignalRecompute] ❌ ${row.id}:`, e.message) }
      }
      console.log(`[SignalRecompute] Done — updated:${updated} fail:${fail}`)
    })()
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// Weekly comp auto-refresh — runs Sundays 2 AM Mountain Time.
// Now pulls through /api/comps/tiers, which is SportsCardsPro-backed as of this deploy.
cron.schedule('0 2 * * 0', async () => {
  console.log('[CronRefresh] Starting weekly comp refresh (SportsCardsPro) —', new Date().toISOString())
  try {
    // NOTE: real Supabase columns are player/brand/parallel/card_num — this select previously
    // referenced player_name/brand_parallel/card_number, which don't exist on the table, so this
    // cron has been throwing (and silently doing nothing) on every scheduled run. Fixed here.
    const { data: rows } = await supabase.from('cards')
      .select('id, player, brand, parallel, card_num, year, numbered, signature, grade, sport, all_in_cost, comp_raw, comp_psa9, comp_psa10, comp_today, comp_30d, comp_history')
      .eq('comp_auto_refresh', true)
    if (!rows || rows.length === 0) return console.log('[CronRefresh] No cards to refresh')
    const cards = rows.map(row => ({
      id: row.id,
      player_name: row.player || '',
      brand: row.brand || '',
      parallel: row.parallel || '',
      signature: !!row.signature,
      brand_parallel: [row.brand, row.parallel].filter(Boolean).join(' '),
      card_number: row.card_num || '',
      year: row.year,
      numbered: row.numbered,
      grade: row.grade,
      sport: row.sport,
      all_in_cost: row.all_in_cost,
      comp_raw: row.comp_raw,
      comp_psa9: row.comp_psa9,
      comp_psa10: row.comp_psa10,
      comp_today: row.comp_today,
      comp_30d: row.comp_30d,
      comp_history: row.comp_history,
    }))
    console.log(`[CronRefresh] Refreshing ${cards.length} cards`)
    for (const card of cards) {
      try {
        const r = await fetch('https://gradeedge-api-production.up.railway.app/api/comps/tiers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-internal-key': process.env.SUPABASE_SERVICE_KEY },
          body: JSON.stringify({ card })
        })
        const { raw, psa9, psa10, matched, confirmed } = await r.json()
        if (!safeToAutoSave(card, { matched, confirmed, raw: raw?.median, psa9: psa9?.median, psa10: psa10?.median })) { console.log(`[CronRefresh] kept saved comps, no safe match: ${card.player_name} (${card.id})`); continue }
        const now = new Date().toISOString()
        const scpFlat = { matched: !!matched, raw: raw?.median ?? null, psa9: psa9?.median ?? null, psa10: psa10?.median ?? null, vol: raw?.count ?? psa9?.count ?? psa10?.count ?? null }
        const tierKey = tierKeyForCard(card)
        const todayComp = pickTodayComp(scpFlat, tierKey)
        const comp30 = find30dAgoValue(card.comp_history || [], tierKey) ?? card.comp_30d ?? null
        const history = [...(card.comp_history || []), { date: now, raw: scpFlat.raw, psa9: scpFlat.psa9, psa10: scpFlat.psa10, vol: scpFlat.vol, source: 'SportsCardsPro' }].slice(-52)
        const signal = computeSellSignal({ grade: card.grade, sport: card.sport, all_in_cost: card.all_in_cost, comp_today: todayComp ?? card.comp_today, comp_history: history })
        await supabase.from('cards').update({
          comp_raw: scpFlat.raw ?? card.comp_raw,
          comp_psa9: scpFlat.psa9 ?? card.comp_psa9,
          comp_psa10: scpFlat.psa10 ?? card.comp_psa10,
          comp_today: todayComp ?? card.comp_today ?? null,
          comp_30d: comp30,
          comp_source: 'SportsCardsPro',
          comp_last_refreshed: now,
          comp_history: history,
          signal_color: signal.color, signal_momentum_pct: signal.momentum_pct,
          signal_net_margin_pct: signal.net_margin_pct, signal_reason: signal.reason, signal_updated_at: now,
        }).eq('id', card.id)
        console.log(`[CronRefresh] ✅ ${card.player_name} today(${tierKey})=${todayComp} 30d=${comp30} signal=${signal.color}`)
        await new Promise(r => setTimeout(r, 2200))
      } catch (e) { console.error(`[CronRefresh] ❌ ${card.id}:`, e.message) }
    }
  } catch (e) { console.error('[CronRefresh] Fatal:', e.message) }
}, { timezone: 'America/Denver' })

// ── Buying Sector v2: Player Deal Finder + daily Snack Pack ───────────────────────────────
// Player Deal Finder (GET /api/buying/player-deals): live eBay listings for one player, split into
// auctions ending soonest and Buy It Now / Best Offer, each matched to a SportsCardsPro product and
// valued against its sold-price comp (raw, PSA 9 or PSA 10, whichever the listing actually is).
// Snack Pack (GET /api/buying/snack-pack): once a day, 5 raw cards (one per player) that are
//   - raw price >= $50 (mid/upper-tier raw, per owner)
//   - PSA gem rate >= 40% (PSA population via SCP card page, >= 25 graded for a real sample)
//   - PSA 10 value >= 2x all-in cost (raw + PSA Standard $59.99 + ~$15 shipping both ways)
//   - down in value now (raw below its 6-month high or below 3 months ago, from SCP's monthly chart)
// ranked by a transparent upside score. "Potential to go up" is a heuristic, never a prediction.
// Candidate pool = user's Buying Sector players + followed Set Checklist sets + a curated list of
// current flagship sets. All data is free: eBay Browse API + the SCP Legendary feed already paid for.
const BUY_PSA_FEE = 59.99
const BUY_SHIP_EST = 15
const SNACK_MIN_RAW = 50
const SNACK_MIN_GEM = 40
const SNACK_MIN_POP = 25
const SNACK_MULT = 2
const SNACK_SIZE = 5
// Exact SportsCardsPro set (console) names; one that SCP doesn't have is skipped quietly.
const SNACK_FLAGSHIP_SETS = [
  'Baseball Cards 2025 Topps Chrome', 'Baseball Cards 2025 Bowman Chrome', 'Baseball Cards 2025 Bowman Draft',
  'Baseball Cards 2025 Topps', 'Baseball Cards 2025 Topps Update', 'Baseball Cards 2024 Topps Chrome',
  'Baseball Cards 2024 Bowman Chrome', 'Baseball Cards 2024 Bowman Draft', 'Baseball Cards 2024 Topps Chrome Update',
  'Baseball Cards 2023 Topps Chrome', 'Baseball Cards 2023 Bowman Chrome',
  'Football Cards 2025 Panini Prizm', 'Football Cards 2024 Panini Prizm', 'Football Cards 2025 Donruss Optic',
  'Football Cards 2024 Donruss Optic', 'Football Cards 2025 Panini Select', 'Football Cards 2024 Panini Mosaic',
  'Football Cards 2025 Topps Chrome',
  'Basketball Cards 2024 Panini Prizm', 'Basketball Cards 2023 Panini Prizm', 'Basketball Cards 2025 Topps Chrome',
  'Basketball Cards 2024 Donruss Optic', 'Basketball Cards 2024 Panini Select',
  'Hockey Cards 2024 Upper Deck', 'Hockey Cards 2025 Upper Deck', 'Hockey Cards 2024 Upper Deck Extended',
]
const SNACK_MIN_VOL = 8          // SCP sales volume — enough trades for a real price and a PSA pop sample
const SNACK_MAX_DEEP = 200       // card pages checked per build (2.5s each, cached 24h)
const SNACK_ENOUGH = 15          // stop deep-checking once this many cards pass every rule

// One shared gate so all new SportsCardsPro traffic stays at ~1 request/second.
let scpGateChain = Promise.resolve()
function scpGate() {
  const next = scpGateChain.then(() => new Promise(r => setTimeout(r, 1100)))
  scpGateChain = next.catch(() => {})
  return next
}
async function scpFetchGated(path, params) { await scpGate(); return scpFetch(path, params) }

const scpSearchCache = new Map() // q -> { at, products }
async function scpSearchCached(q) {
  const key = String(q || '').trim().toLowerCase()
  if (!key) return []
  const hit = scpSearchCache.get(key)
  if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.products
  const r = await scpFetchGated('products', { q: key })
  const products = (r.status === 'success' && r.products) || []
  scpSearchCache.set(key, { at: Date.now(), products })
  if (scpSearchCache.size > 2000) scpSearchCache.delete(scpSearchCache.keys().next().value)
  return products
}

// SCP card page: PSA pop (gem rate), ~30 months of monthly prices (cents) and the product image.
const scpPageCache = new Map()
async function fetchScpPage(productId) {
  const hit = scpPageCache.get(productId)
  if (hit && Date.now() - hit.at < 24 * 60 * 60 * 1000) return hit.data
  const r = await withRetry429(async () => {
    await slowGate('page', 2500)
    const resp = await fetch(`https://www.sportscardspro.com/game/${productId}`, { headers: { 'User-Agent': 'GradeEdgePro/1.0 (snack pack; Legendary subscriber; support@boisesummitcards.com)', 'Accept': 'text/html' } })
    if (!resp.ok) throw new Error(`SportsCardsPro page error: ${resp.status}`)
    return resp
  }, [20000])
  const html = await r.text()
  let chart = null
  const cm = html.match(/VGPC\.chart_data\s*=\s*(\{[^;<]*\})/)
  if (cm) { try { chart = JSON.parse(cm[1]) } catch (e) { chart = null } }
  const img = (html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || null
  const data = { pop: parseScpPop(html), chart, image: img && /^https:\/\//.test(img) ? img : null }
  scpPageCache.set(productId, { at: Date.now(), data })
  if (scpPageCache.size > 3000) scpPageCache.delete(scpPageCache.keys().next().value)
  return data
}

// Monthly series → dollars, dropping empty months.
function chartSeries(chart, key) {
  const arr = chart && Array.isArray(chart[key]) ? chart[key] : []
  return arr.filter(p => Array.isArray(p) && Number(p[1]) > 0).map(p => ({ t: Number(p[0]), v: Number(p[1]) / 100 }))
}
function trendFromSeries(series, nowValue) {
  if (!series.length) return null
  const now = nowValue != null ? nowValue : series[series.length - 1].v
  const cutoff6 = Date.now() - 183 * 86400000
  const last6 = series.filter(p => p.t >= cutoff6)
  const high6 = last6.length ? Math.max(...last6.map(p => p.v)) : null
  const target3 = Date.now() - 91 * 86400000
  let ago3 = null, best = Infinity
  for (const p of series) { const d = Math.abs(p.t - target3); if (d < best) { best = d; ago3 = p.v } }
  if (best > 45 * 86400000) ago3 = null
  const pct = (a, b) => (a != null && b ? Math.round(((a - b) / b) * 1000) / 10 : null)
  return { now, high6, ago3, offHighPct: pct(now, high6), vs3moPct: pct(now, ago3), points: series.slice(-12).map(p => Math.round(p.v * 100) / 100) }
}

// ── eBay Browse search with sort + richer listing fields ──────────────────────────────
async function ebaySearch(q, { filter, sort, limit, categoryIds } = {}) {
  const token = await getEbayToken()
  const p = { q, limit: String(Math.min(limit || 100, 200)) }
  if (filter) p.filter = filter
  if (sort) p.sort = sort
  if (categoryIds) p.category_ids = categoryIds
  const r = await fetch(`https://api.ebay.com/buy/browse/v1/item_summary/search?${new URLSearchParams(p)}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US', 'Content-Type': 'application/json' }
  })
  if (r.status === 401) { ebayToken = null; throw new Error('eBay auth failed') }
  const text = await r.text()
  if (text.startsWith('<')) throw new Error('eBay returned HTML')
  const data = JSON.parse(text)
  if (data.errors && data.errors.length && data.errors[0].severity !== 'WARNING') throw new Error('eBay API error: ' + data.errors[0].message)
  return data.itemSummaries || []
}
const SPORTS_CARD_CATEGORY = '261328' // eBay "Sports Trading Card Singles"
const TCG_SPORTS = ['Pokemon TCG', 'Magic: The Gathering', 'Yu-Gi-Oh!', 'Dragon Ball Z TCG', 'Other TCG']
function bigImage(url) { return url ? String(url).replace(/s-l\d+\./, 's-l500.') : null }
function mapListing(it) {
  const opts = it.buyingOptions || []
  const price = Number((it.currentBidPrice && it.currentBidPrice.value) || (it.price && it.price.value) || 0)
  const shipOpt = (it.shippingOptions || [])[0]
  const ship = shipOpt && shipOpt.shippingCost ? Number(shipOpt.shippingCost.value) || 0 : null
  return {
    id: it.itemId, title: it.title || '', url: it.itemWebUrl || '',
    image: bigImage((it.image && it.image.imageUrl) || (it.thumbnailImages && it.thumbnailImages[0] && it.thumbnailImages[0].imageUrl)),
    price, ship, total: Math.round((price + (ship || 0)) * 100) / 100,
    isAuction: opts.includes('AUCTION'), bestOffer: opts.includes('BEST_OFFER'), buyItNow: opts.includes('FIXED_PRICE'),
    bids: it.bidCount != null ? it.bidCount : null, endsAt: it.itemEndDate || null,
  }
}

// Grade printed in a listing title → which comp tier it should be valued against.
function listingTier(title) {
  const t = String(title || '').toUpperCase()
  const m = t.match(/\b(PSA|BGS|SGC|CGC|BECKETT|TAG|HGA|ISA|GMA|KSA|MNT|AGS|PGI|CSG)\s*(GEM\s*(?:MT|MINT)\s*)?(10|9\.5|9|8\.5|8|7|6|5|4|3|2|1)\b/)
  if (m) {
    if (m[1] === 'PSA' && m[3] === '10') return { tier: 'psa10', label: 'PSA 10' }
    if (m[1] === 'PSA' && m[3] === '9') return { tier: 'psa9', label: 'PSA 9' }
    return { tier: null, label: `${m[1]} ${m[3]}` }
  }
  if (/\b(PSA|BGS|SGC|CGC|ISA|GMA|KSA|MNT|AGS|PGI|CSG|GRADED|SLAB|SLABBED)\b/.test(t) || /GEM\s*(MT|MINT)\s*10/.test(t)) return { tier: null, label: 'Graded' }
  return { tier: 'raw', label: 'Raw' }
}

// Does an eBay title describe this SCP product? Card number + year + set words must all appear,
// and a bracketed parallel must appear too; a base product loses to any parallel the title names.
const NON_PARALLEL_TAGS = /^(rc|rookie|sp|ssp|1st|1st edition|variation|var)$/i
function parallelOf(productName) {
  const tags = (String(productName || '').match(/\[([^\]]+)\]/g) || []).map(t => t.slice(1, -1).trim())
  return tags.find(t => !NON_PARALLEL_TAGS.test(t)) || ''
}
// A base card only matches a title that names no parallel finish (team names stripped first).
const TEAM_COLOR_WORDS = /\b(red sox|white sox|blue jays|red wings|golden state|golden knights|green bay|blue jackets|gold glove|black hawks|blackhawks|orange county)\b/g
const PARALLEL_WORDS = /\b(refractor|x-?fractor|superfractor|prizm|silver|gold|green|blue|red|orange|purple|pink|black|aqua|sapphire|wave|holo|mojo|shimmer|cracked ice|lava|atomic|speckle|sepia|negative|auto|autograph|patch|printing plate)\b/
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function setWordsOf(consoleName) {
  return String(consoleName || '').replace(/^[A-Za-z]+\s+Cards\s*/i, '').replace(/\b(19|20)\d{2}(-\d{2})?\b/g, ' ')
    .toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1)
}
function matchScore(title, prod) {
  const t = ' ' + String(title || '').toLowerCase().replace(/[^a-z0-9#/.\- ]+/g, ' ') + ' '
  const name = String(prod['product-name'] || '')
  const num = (name.match(/#(\S+)/) || [])[1]
  if (!num) return 0
  const numRe = new RegExp(`(?:#|no\\.?\\s*|\\s)${escRe(num.toLowerCase())}(?![a-z0-9])`)
  if (!numRe.test(t)) return 0
  const yr = scpSetYear(prod['console-name'])
  if (yr && !t.includes(String(yr)) && !t.includes(String(yr + 1).slice(2) + ' ') && !t.includes(`${yr}-`)) return 0
  const words = setWordsOf(prod['console-name'])
  if (words.some(w => !t.includes(w))) return 0
  const last = (extractPlayerNameFromProduct(name).split(/\s+/).pop() || '').toLowerCase()
  if (last && !t.includes(last)) return 0
  const par = parallelOf(name)
  if (par) {
    const pw = par.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1 && !/^\d+$/.test(w))
    if (pw.some(w => !t.includes(w))) return 0
    return 10 + pw.length
  }
  return 5
}
function bestProductFor(title, products) {
  let best = null, bestScore = 0
  for (const p of products) {
    const s = matchScore(title, p)
    if (s > bestScore) { best = p; bestScore = s }
  }
  // A base product only wins if the title doesn't name a parallel that some other product carries.
  if (best && bestScore === 5) {
    const t = String(title).toLowerCase().replace(TEAM_COLOR_WORDS, ' ')
    if (PARALLEL_WORDS.test(t) || /\/\s*\d{1,4}\b/.test(t)) return null
  }
  return best
}
function compFor(prod, tier) {
  if (!prod || !tier) return null
  const key = tier === 'raw' ? 'loose-price' : tier === 'psa9' ? 'graded-price' : 'manual-only-price'
  const v = centsToDollars(prod[key])
  return v ? v : null
}
function verdictFor(total, comp) {
  if (!comp || !total) return { verdict: 'unknown', pct: null }
  const pct = Math.round(((total - comp) / comp) * 1000) / 10
  const verdict = total <= comp * 0.80 ? 'great' : total <= comp * 0.92 ? 'good' : total <= comp * 1.05 ? 'fair' : 'over'
  return { verdict, pct }
}
// SCP's /products search may or may not carry prices; fill them from /product when missing.
async function ensurePrices(prod) {
  if (prod['loose-price'] != null || prod['manual-only-price'] != null) return prod
  try { const d = await scpFetchGated('product', { id: prod.id }); if (d.status === 'success') Object.assign(prod, d) } catch (e) {}
  return prod
}
function titleToScpQuery(title, player) {
  const t = String(title || '')
  const yr = (t.match(/\b(19|20)\d{2}\b/) || [])[0] || ''
  const num = (t.match(/#\s*([A-Za-z0-9-]+)/) || [])[1] || ''
  const brands = (t.match(/\b(topps|bowman|panini|donruss|prizm|select|optic|chrome|mosaic|finest|heritage|stadium club|upper deck|leaf|contenders|draft|update|series \d)\b/gi) || [])
  return [yr, Array.from(new Set(brands.map(b => b.toLowerCase()))).join(' '), player, num ? '#' + num : ''].filter(Boolean).join(' ')
}

const dealsCache = new Map() // key -> { at, data }
app.get('/api/buying/player-deals', requireAuth, async (req, res) => {
  try {
    const player = String(req.query.player || '').trim()
    if (player.length < 2) return res.status(400).json({ error: 'player is required' })
    const { year = '', brand = '', cardNum = '', parallel = '', sport = '' } = req.query
    const includeGraded = req.query.graded === '1'
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : null
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : null
    const gemGrader = String(req.query.gemGrader || 'psa').toLowerCase() === 'cgc' ? 'cgc' : 'psa'
    const numOrNull = v => (v === undefined || v === '' || v === null || !Number.isFinite(Number(v))) ? null : Number(v)
    const gemMin = numOrNull(req.query.gemMin), gemMax = numOrNull(req.query.gemMax)
    const gemFilter = gemMin != null || gemMax != null
    const key = JSON.stringify([player, year, brand, cardNum, parallel, includeGraded, minPrice, maxPrice, gemGrader, gemMin, gemMax]).toLowerCase()
    const hit = dealsCache.get(key)
    if (hit && Date.now() - hit.at < 20 * 60 * 1000 && req.query.refresh !== '1') return res.json({ ...hit.data, cached: true })

    const q = [player, year, brand, cardNum ? '#' + String(cardNum).replace(/^#/, '') : '', parallel].filter(Boolean).join(' ') + (includeGraded ? '' : ' -PSA -BGS -SGC -CGC -graded -slab')
    const priceClause = (minPrice != null || maxPrice != null) ? `,price:[${minPrice != null ? minPrice : ''}..${maxPrice != null ? maxPrice : ''}],priceCurrency:USD` : ''
    const cat = TCG_SPORTS.includes(sport) ? undefined : SPORTS_CARD_CATEGORY
    const [aucRaw, binRaw] = await Promise.all([
      ebaySearch(q, { filter: 'buyingOptions:{AUCTION}' + priceClause, sort: 'endingSoonest', limit: 60, categoryIds: cat }),
      ebaySearch(q, { filter: 'buyingOptions:{FIXED_PRICE|BEST_OFFER}' + priceClause, limit: 120, categoryIds: cat }),
    ])
    const lastName = player.toLowerCase().split(/\s+/).pop()
    const keep = l => l.price > 1 && l.title.toLowerCase().includes(lastName)
    const auctions = aucRaw.map(mapListing).filter(keep)
    const bins = binRaw.map(mapListing).filter(l => keep(l) && !l.isAuction)

    // Comp catalog for this player: one structured search, then title-derived searches for the
    // highest-priced listings still unmatched (capped so the request stays ~10-15s worst case).
    const catalog = new Map()
    const addProducts = list => list.forEach(p => { if (p && p.id && !catalog.has(p.id)) catalog.set(p.id, p) })
    addProducts(await scpSearchCached([year, brand, player, parallel, cardNum ? '#' + cardNum : ''].filter(Boolean).join(' ')))
    if (year || brand || cardNum) addProducts(await scpSearchCached(player))
    const all = [...auctions, ...bins]
    const match = l => bestProductFor(l.title, Array.from(catalog.values()))
    // Priority: auctions ending in 48h (what the user sees), then Buy It Now by price. Each unique
    // title-derived query is one SCP search; ~12 run inline, the rest warm the cache in the background
    // so the next refresh matches more listings.
    const soonMs = Date.now() + 48 * 3600 * 1000
    const prioritized = [
      ...auctions.filter(l => l.endsAt && new Date(l.endsAt).getTime() <= soonMs),
      ...bins.slice().sort((a, b) => b.price - a.price),
    ]
    const queue = []
    for (const l of prioritized) {
      if (match(l)) continue
      const qq = titleToScpQuery(l.title, player)
      if (qq && !queue.includes(qq)) queue.push(qq)
    }
    const inline = queue.slice(0, 12), later = queue.slice(12, 60)
    let lookupError = null
    for (const qq of inline) {
      try { addProducts(await scpSearchCached(qq)) } catch (e) { lookupError = e.message; break }
    }
    const warming = later.filter(qq => !scpSearchCache.has(qq.trim().toLowerCase())).length
    if (warming) (async () => { for (const qq of later) { try { await scpSearchCached(qq) } catch (e) { break } } })()
    const pricedIds = new Set()
    for (const l of all) {
      const prod = match(l)
      const tier = listingTier(l.title)
      l.grade = tier.label
      if (!prod) { l.comp = null; Object.assign(l, verdictFor(null, null)); continue }
      if (!pricedIds.has(prod.id)) { await ensurePrices(prod); pricedIds.add(prod.id) }
      const value = compFor(prod, tier.tier)
      l.comp = { value, tier: tier.tier, product: prod['product-name'], set: prod['console-name'], productId: prod.id, psa10: centsToDollars(prod['manual-only-price']), psa9: centsToDollars(prod['graded-price']), raw: centsToDollars(prod['loose-price']) }
      Object.assign(l, verdictFor(l.total, value))
      if (tier.tier === 'raw' && l.comp.psa10) {
        const allIn = l.total + BUY_PSA_FEE + BUY_SHIP_EST
        l.gradeMath = { allIn: Math.round(allIn * 100) / 100, psa10: l.comp.psa10, multiple: Math.round((l.comp.psa10 / allIn) * 100) / 100 }
      }
      if (l.isAuction && value) l.maxBid = Math.max(0, Math.floor(value * 0.85 - (l.ship || 0)))
    }

    // Gem rate per matched card from the SCP card page (PSA or CGC population; SGC/Beckett pop isn't
    // available free). With a min/max set, ~8 lookups run inline and listings without a known rate are
    // held back; the rest warm in the background and the panel refreshes itself.
    const gemOf = pid => {
      const h = scpPageCache.get(String(pid))
      if (!h) return undefined
      const p = h.data.pop && h.data.pop[gemGrader]
      return p && p.total >= 10 ? { rate: p.rate10, total: p.total, g10: p.g10 } : null
    }
    const shownIds = []
    for (const l of all) if (l.comp && l.comp.productId && !shownIds.includes(String(l.comp.productId))) shownIds.push(String(l.comp.productId))
    if (gemFilter) {
      for (const id of shownIds.filter(id => gemOf(id) === undefined).slice(0, 8)) { try { await fetchScpPage(id) } catch (e) { break } }
    }
    const gemRest = shownIds.filter(id => gemOf(id) === undefined).slice(0, 40)
    if (gemRest.length) (async () => { for (const id of gemRest) { try { await fetchScpPage(id) } catch (e) { break } } })()
    for (const l of all) {
      const g = l.comp && l.comp.productId ? gemOf(l.comp.productId) : undefined
      l.gem = g || null
      l.gemKnown = g !== undefined
    }
    const gemOk = l => {
      if (!gemFilter) return true
      if (!l.gem) return false
      if (gemMin != null && l.gem.rate < gemMin) return false
      if (gemMax != null && l.gem.rate > gemMax) return false
      return true
    }
    const gemPending = gemFilter ? gemRest.length : 0

    const soon = Date.now() + 48 * 3600 * 1000
    const auctionsOut = auctions.filter(l => l.endsAt && new Date(l.endsAt).getTime() <= soon && gemOk(l))
      .sort((a, b) => new Date(a.endsAt) - new Date(b.endsAt)).slice(0, 16)
    const rank = { great: 0, good: 1, fair: 2, over: 3, unknown: 4 }
    const dealsOut = bins.filter(l => (l.verdict === 'great' || l.verdict === 'good') && gemOk(l))
      .sort((a, b) => rank[a.verdict] - rank[b.verdict] || a.pct - b.pct).slice(0, 16)
    const data = {
      player, query: q, checkedAt: new Date().toISOString(),
      auctions: auctionsOut, deals: dealsOut,
      warming: warming + gemPending, lookupError, catalogSize: catalog.size,
      gem: { grader: gemGrader.toUpperCase(), min: gemMin, max: gemMax, filtering: gemFilter, pending: gemPending },
      counts: { auctionsScanned: auctions.length, binScanned: bins.length, binWithComp: bins.filter(l => l.comp && l.comp.value).length },
      ebaySearchUrl: `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}&_sacat=${cat || 0}`,
      source: 'Listings: eBay (live). Values: SportsCardsPro sold-price comps.',
    }
    dealsCache.set(key, { at: (warming || gemPending) ? Date.now() - 18 * 60 * 1000 : Date.now(), data })
    if (dealsCache.size > 300) dealsCache.delete(dealsCache.keys().next().value)
    res.json(data)
  } catch (err) {
    console.error('[PlayerDeals]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// ── Snack Pack ─────────────────────────────────────────────────────────────
const snackPacks = new Map() // user_id -> { day, status, startedAt, data, error }
const denverDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' })
const sportOfConsole = cn => { const s = (String(cn || '').match(/^([A-Za-z]+)\s+Cards/) || [])[1]; return s || null }
const flagshipConsoleCache = { day: null, names: [] }

async function resolveFlagshipConsoles() { return SNACK_FLAGSHIP_SETS }

// SCP throttles the per-set CSV download and card pages harder than the JSON API (we saw 429s),
// so those go through their own slower gates and retry once or twice after a pause.
let csvGateChain = Promise.resolve(), pageGateChain = Promise.resolve()
function slowGate(which, ms) {
  const chain = which === 'csv' ? csvGateChain : pageGateChain
  const next = chain.then(() => new Promise(r => setTimeout(r, ms)))
  if (which === 'csv') csvGateChain = next.catch(() => {}); else pageGateChain = next.catch(() => {})
  return next
}
async function withRetry429(fn, waits) {
  for (let i = 0; ; i++) {
    try { return await fn() } catch (e) {
      if (!/429/.test(e.message) || i >= waits.length) throw e
      await new Promise(r => setTimeout(r, waits[i]))
    }
  }
}
async function loadSetCardsPolite(setRow) {
  const hit = setCache.get(setRow.scp_uid)
  if (hit && Date.now() - hit.at < SET_CACHE_TTL_MS) return hit
  return withRetry429(async () => { await slowGate('csv', 8000); return loadSetCards(setRow) }, [45000, 90000])
}

// Rare parallels without a printed run (SCP often omits it) almost never have a real PSA pop sample
// and SCP sometimes merges them with common versions (e.g. a 1/1 Superfractor priced like a base card).
const RARE_PARALLEL = /\b(superfractor|printing plate|gold|orange|red|black|platinum|padparadscha|logofractor|1\/1)\b/i
const SPORT_ORDER = ['Baseball', 'Football', 'Basketball', 'Hockey']

function prelimCandidate(c) {
  // c: { id, name, console, raw, psa9, psa10, vol }
  if (!c.raw || !c.psa10 || c.raw < SNACK_MIN_RAW) return null
  const allIn = c.raw + BUY_PSA_FEE + BUY_SHIP_EST
  const multiple = c.psa10 / allIn
  if (multiple < SNACK_MULT) return null
  // Short prints (/50 and lower) almost never have a usable PSA population sample — skip them.
  const run = (String(c.name || '').match(/\/\s*(\d{1,4})\b/) || [])[1]
  if (run && Number(run) <= 50) return null
  if (RARE_PARALLEL.test(parallelOf(c.name))) return null
  // Cap the multiple in the ranking so a few thin-market outliers can't crowd out liquid cards.
  return { ...c, allIn: Math.round(allIn * 100) / 100, multiple: Math.round(multiple * 100) / 100, prelim: Math.min(multiple, 6) * Math.log(2 + (c.vol || 0)) }
}

// Full check of one card from its SCP page: PSA gem rate, raw + PSA 10 price trend, rule checks,
// upside score. Shared by the Snack Pack and the per-player insight boxes.
async function analyzeCard(c) {
  const page = await fetchScpPage(c.id)
  const psa = page.pop && page.pop.psa
  const rawTrend = trendFromSeries(chartSeries(page.chart, 'used'), c.raw)
  const p10Trend = trendFromSeries(chartSeries(page.chart, 'manualonly'), c.psa10)
  const offHigh = rawTrend && rawTrend.offHighPct != null ? rawTrend.offHighPct : 0
  const vs3 = rawTrend && rawTrend.vs3moPct != null ? rawTrend.vs3moPct : 0
  const p10Off = p10Trend && p10Trend.offHighPct != null ? p10Trend.offHighPct : 0
  const isDown = !!rawTrend && (offHigh <= -8 || vs3 <= -5)
  const isMild = !!rawTrend && !isDown && (offHigh <= -3 || p10Off <= -8)
  const allIn = c.allIn != null ? c.allIn : (c.raw != null ? Math.round((c.raw + BUY_PSA_FEE + BUY_SHIP_EST) * 100) / 100 : null)
  const multiple = c.multiple != null ? c.multiple : (allIn && c.psa10 ? Math.round((c.psa10 / allIn) * 100) / 100 : null)
  const gemRate = psa && psa.total >= SNACK_MIN_POP ? psa.rate10 : null
  const checks = {
    raw50: c.raw != null && c.raw >= SNACK_MIN_RAW,
    gem40: gemRate != null && gemRate >= SNACK_MIN_GEM,
    x2: multiple != null && multiple >= SNACK_MULT,
    down: isDown || isMild,
  }
  const sport = sportOfConsole(c.console)
  const ev = nextEventForSport(sport)
  const eventSoon = ev && ev.daysUntil <= 120 ? ev : null
  const dipAmt = Math.min(60, Math.abs(Math.min(offHigh, vs3, 0)))
  const score = dipAmt * 0.6 + ((multiple || 0) - SNACK_MULT) * 12 + ((gemRate || 0) - SNACK_MIN_GEM) * 0.4 + Math.min(10, Math.log(1 + (c.vol || 0)) * 2) + (eventSoon ? 6 : 0)
  const reasons = []
  if (isMild) reasons.push(p10Off <= -8 && offHigh > -3 ? `Mild dip — PSA 10s are ${Math.abs(p10Off)}% off their 6-month high` : 'Mild dip')
  if (rawTrend && rawTrend.offHighPct != null && rawTrend.offHighPct < 0) reasons.push(`Raw is ${Math.abs(rawTrend.offHighPct)}% below its 6-month high`)
  if (rawTrend && rawTrend.vs3moPct != null && rawTrend.vs3moPct < 0) reasons.push(`down ${Math.abs(rawTrend.vs3moPct)}% vs 3 months ago`)
  if (psa && psa.total) reasons.push(`${psa.rate10}% PSA 10 rate (${psa.g10.toLocaleString()} of ${psa.total.toLocaleString()} graded)`)
  else reasons.push('No PSA population data on this card yet')
  if (multiple != null) reasons.push(`PSA 10 ≈ ${multiple}× your all-in cost`)
  if (eventSoon) reasons.push(`${eventSoon.name} in ${eventSoon.daysUntil} days`)
  return { ...c, allIn, multiple, sport, gem: psa || null, gemRate, rawTrend, p10Trend, event: eventSoon, score: Math.round(score * 10) / 10, reasons, scpImage: page.image, dip: isDown ? 'down' : isMild ? 'mild' : 'none', checks }
}

// Turn an analyzed card into a display pick, with the cheapest matching raw eBay listings.
async function toPick(c) {
  const player = extractPlayerNameFromProduct(c.name)
  const parsed = parseSetProductName(c.name)
  const setWords = setWordsOf(c.console).join(' ')
  const yr = scpSetYear(c.console) || ''
  const q = [yr, setWords, player, parsed.number ? '#' + parsed.number : '', parallelOf(c.name)].filter(Boolean).join(' ')
  let listings = []
  if (c.raw) {
    try {
      const items = await ebaySearch(q + ' -PSA -BGS -SGC -CGC -graded -slab', { filter: `price:[${Math.floor(c.raw * 0.5)}..${Math.ceil(c.raw * 1.2)}],priceCurrency:USD`, limit: 80, categoryIds: SPORTS_CARD_CATEGORY })
      const prodLike = { id: c.id, 'product-name': c.name, 'console-name': c.console }
      listings = items.map(mapListing).filter(l => matchScore(l.title, prodLike) > 0 && listingTier(l.title).tier === 'raw')
      listings.forEach(l => Object.assign(l, verdictFor(l.total, c.raw)))
      listings.sort((a, b) => a.total - b.total)
      listings = listings.slice(0, 3)
    } catch (e) { /* listings are a bonus; the card data still shows */ }
  }
  return {
    productId: c.id, player, card: c.name, dip: c.dip, set: c.console, sport: c.sport, source: c.source,
    raw: c.raw, psa9: c.psa9, psa10: c.psa10, allIn: c.allIn, multiple: c.multiple,
    gemRate: c.gem ? c.gem.rate10 : null, pop: c.gem ? { total: c.gem.total, g10: c.gem.g10, g9: c.gem.g9 } : null,
    rawTrend: c.rawTrend, p10Trend: c.p10Trend, event: c.event, score: c.score, reasons: c.reasons, checks: c.checks,
    image: (listings[0] && listings[0].image) || c.scpImage || null,
    listings,
    ebaySearchUrl: `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q + ' -PSA -BGS -SGC -CGC')}&_sacat=${SPORTS_CARD_CATEGORY}`,
    scpUrl: `https://www.sportscardspro.com/game/${c.id}`,
  }
}

async function buildSnackPack(userId) {
  const log = []
  const cands = new Map()
  const add = (c, source) => { const p = prelimCandidate(c); if (p && !cands.has(p.id)) cands.set(p.id, { ...p, source }) }

  // Pool 1: Buying Sector players (watchlist)
  let watchPlayers = []
  try {
    const { data } = await supabase.from('watchlist').select('player_name').eq('user_id', userId)
    watchPlayers = Array.from(new Set((data || []).map(r => (r.player_name || '').trim()).filter(Boolean))).slice(0, 15)
  } catch (e) {}
  for (const name of watchPlayers) {
    try {
      const prods = await scpSearchCached(name)
      for (const p of prods.slice(0, 20)) {
        if (!String(p['product-name'] || '').toLowerCase().includes(name.toLowerCase().split(/\s+/).pop())) continue
        add({ id: String(p.id), name: p['product-name'], console: p['console-name'], raw: centsToDollars(p['loose-price']), psa9: centsToDollars(p['graded-price']), psa10: centsToDollars(p['manual-only-price']), vol: Number(p['sales-volume']) || 0 }, 'Your Buying Sector players')
      }
    } catch (e) { log.push(`player ${name}: ${e.message}`) }
  }

  // Pool 2 + 3: followed sets, then flagship sets (full SCP set CSVs, parallels included)
  let followed = []
  try {
    const { data } = await supabase.from('set_follows').select('console_name').eq('user_id', userId)
    followed = (data || []).map(r => r.console_name).filter(Boolean)
  } catch (e) {}
  const flagship = await resolveFlagshipConsoles()
  const setList = [...followed.map(n => [n, 'Sets you follow']), ...flagship.filter(n => !followed.includes(n)).map(n => [n, 'Current flagship sets'])]
  for (const [consoleName, source] of setList) {
    try {
      const setRow = await resolveScpSet(consoleName)
      if (!setRow) continue
      const entry = await loadSetCardsPolite(setRow)
      for (const c of entry.cards) add({ id: c.id, name: c.name, console: consoleName, raw: c.raw, psa9: c.psa9, psa10: c.psa10, vol: c.vol }, source)
    } catch (e) { log.push(`set ${consoleName}: ${e.message}`) }
  }

  // Shortlist per sport (max 3 cards per player), interleaved so every sport gets deep checks.
  const bySportCands = {}
  const perPlayer = new Map()
  for (const c of Array.from(cands.values()).filter(c => (c.vol || 0) >= SNACK_MIN_VOL).sort((a, b) => b.prelim - a.prelim)) {
    const pk = extractPlayerNameFromProduct(c.name).toLowerCase()
    if ((perPlayer.get(pk) || 0) >= 3) continue
    perPlayer.set(pk, (perPlayer.get(pk) || 0) + 1)
    const sp = sportOfConsole(c.console) || 'Other'
    ;(bySportCands[sp] = bySportCands[sp] || []).push(c)
  }
  const sports = Object.keys(bySportCands).sort((a, b) => (SPORT_ORDER.indexOf(a) + 1 || 99) - (SPORT_ORDER.indexOf(b) + 1 || 99))
  const perSport = Math.max(25, Math.floor(SNACK_MAX_DEEP / Math.max(1, sports.length)))
  const queue = []
  for (let i = 0; i < perSport; i++) for (const sp of sports) if (bySportCands[sp][i]) queue.push(bySportCands[sp][i])

  const passed = {}, mildBy = {}
  let deepChecked = 0
  const why = { noPop: 0, lowPop: 0, lowGem: 0, noHistory: 0, notDown: 0, errors: 0 }
  for (const c of queue) {
    const sp = sportOfConsole(c.console) || 'Other'
    if ((passed[sp] || []).length >= 6) continue
    if (sports.every(s => (passed[s] || []).length >= 6)) break
    deepChecked++
    try {
      const a = await analyzeCard(c)
      if (!a.gem) { why.noPop++; continue }
      if (a.gem.total < SNACK_MIN_POP) { why.lowPop++; continue }
      if (a.gem.rate10 < SNACK_MIN_GEM) { why.lowGem++; continue }
      if (!a.rawTrend) { why.noHistory++; continue }
      if (a.dip === 'none') { why.notDown++; continue }
      const bucket = a.dip === 'down' ? passed : mildBy
      ;(bucket[sp] = bucket[sp] || []).push(a)
    } catch (e) { why.errors++; log.push(`page ${c.id}: ${e.message}`) }
  }

  // Top 5 per sport (clear dips first, then mild), one card per player.
  const sportLists = {}
  for (const sp of sports) {
    const used = new Set(), out = []
    for (const c of [...(passed[sp] || []).sort((a, b) => b.score - a.score), ...(mildBy[sp] || []).sort((a, b) => b.score - a.score)]) {
      if (out.length >= SNACK_SIZE) break
      const pk = extractPlayerNameFromProduct(c.name).toLowerCase()
      if (used.has(pk)) continue
      used.add(pk); out.push(c)
    }
    if (out.length) sportLists[sp] = out
  }
  // Mixed daily pack: round-robin across sports (max 2 per sport), one per player; then fill by score.
  const mixed = [], usedP = new Set(), perSportCount = {}
  const take = c => { const pk = extractPlayerNameFromProduct(c.name).toLowerCase(); if (usedP.has(pk) || mixed.includes(c)) return false; usedP.add(pk); mixed.push(c); perSportCount[c.sport] = (perSportCount[c.sport] || 0) + 1; return true }
  const sportRank = Object.keys(sportLists).sort((a, b) => sportLists[b][0].score - sportLists[a][0].score)
  for (let r = 0; r < SNACK_SIZE && mixed.length < SNACK_SIZE; r++) {
    for (const sp of sportRank) {
      if (mixed.length >= SNACK_SIZE) break
      const c = sportLists[sp][r]
      if (c && (perSportCount[sp] || 0) < 2) take(c)
    }
  }
  if (mixed.length < SNACK_SIZE) for (const c of Object.values(sportLists).flat().sort((a, b) => b.score - a.score)) { if (mixed.length >= SNACK_SIZE) break; take(c) }

  const pickById = {}
  for (const c of [...mixed, ...Object.values(sportLists).flat()]) if (!pickById[c.id]) pickById[c.id] = await toPick(c)
  return {
    day: denverDay(), builtAt: new Date().toISOString(),
    picks: mixed.map(c => pickById[c.id]),
    bySport: Object.fromEntries(Object.entries(sportLists).map(([s, l]) => [s, l.map(c => pickById[c.id])])),
    rules: { minRaw: SNACK_MIN_RAW, minGemRate: SNACK_MIN_GEM, minPop: SNACK_MIN_POP, multiple: SNACK_MULT, psaFee: BUY_PSA_FEE, shipEst: BUY_SHIP_EST },
    scanned: { candidates: cands.size, deepChecked, sports, passedBySport: Object.fromEntries(sports.map(s => [s, (passed[s] || []).length + (mildBy[s] || []).length])), sets: setList.length, players: watchPlayers.length, filteredOut: why },
    note: 'Down-in-value and upside are based on SportsCardsPro sold-price history, PSA population and the sports calendar — a screening tool, not a price prediction.',
    warnings: log.slice(0, 10),
  }
}

function startSnackBuild(userId) {
  const cur = snackPacks.get(userId)
  if (cur && cur.status === 'building') return cur
  const state = { day: denverDay(), status: 'building', startedAt: new Date().toISOString() }
  snackPacks.set(userId, state)
  buildSnackPack(userId).then(data => {
    snackPacks.set(userId, { day: data.day, status: 'ready', startedAt: state.startedAt, data })
    console.log(`[SnackPack] built for ${userId}: ${data.picks.length} picks (${data.scanned.candidates} candidates, ${data.scanned.passedAll} passed)`)
  }).catch(e => {
    console.error('[SnackPack] build failed', e.message)
    snackPacks.set(userId, { day: denverDay(), status: 'error', error: e.message })
  })
  return state
}

app.get('/api/buying/snack-pack', requireAuth, async (req, res) => {
  try {
    if (!req.user) return res.status(400).json({ error: 'user session required' })
    const uid = req.user.id
    const cur = snackPacks.get(uid)
    const today = denverDay()
    if (req.query.refresh === '1' || !cur || (cur.day !== today && cur.status !== 'building') || cur.status === 'error') {
      const s = startSnackBuild(uid)
      return res.json({ status: 'building', startedAt: s.startedAt, previous: cur && cur.data ? cur.data : null })
    }
    if (cur.status === 'building') return res.json({ status: 'building', startedAt: cur.startedAt })
    res.json({ status: 'ready', ...cur.data })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

// ── Player insight box (Buying Sector follow rows) ───────────────────────────
// For one followed player: find their best raw-to-grade card on SportsCardsPro (respecting any
// year/brand/card #/parallel on the follow), run the same full check as the Snack Pack, and return
// it as a pick with rule checks. Cached 12h per follow.
const insightCache = new Map()
app.get('/api/buying/player-insight', requireAuth, async (req, res) => {
  try {
    const player = String(req.query.player || '').trim()
    if (player.length < 2) return res.status(400).json({ error: 'player is required' })
    const { year = '', brand = '', cardNum = '', parallel = '' } = req.query
    const key = JSON.stringify([player, year, brand, cardNum, parallel]).toLowerCase()
    const hit = insightCache.get(key)
    if (hit && Date.now() - hit.at < 12 * 3600 * 1000 && req.query.refresh !== '1') return res.json(hit.data)
    const last = player.toLowerCase().split(/\s+/).pop()
    const prods = new Map()
    const addP = list => list.forEach(p => { if (p && p.id && String(p['product-name'] || '').toLowerCase().includes(last)) prods.set(String(p.id), p) })
    addP(await scpSearchCached([year, brand, player, parallel, cardNum ? '#' + String(cardNum).replace(/^#/, '') : ''].filter(Boolean).join(' ')))
    if (!(year || brand || cardNum || parallel)) addP(await scpSearchCached(player + ' rookie'))
    let list = Array.from(prods.values())
    for (const p of list.slice(0, 10)) await ensurePrices(p)
    let cards = list.map(p => ({ id: String(p.id), name: p['product-name'], console: p['console-name'], raw: centsToDollars(p['loose-price']), psa9: centsToDollars(p['graded-price']), psa10: centsToDollars(p['manual-only-price']), vol: Number(p['sales-volume']) || 0, source: 'Player you follow' }))
      .filter(c => c.raw && c.psa10)
    if (cardNum) { const exact = cards.filter(c => parseSetProductName(c.name).number.toLowerCase() === String(cardNum).replace(/^#/, '').toLowerCase()); if (exact.length) cards = exact }
    if (!cards.length) { const data = { player, status: 'no_data' }; insightCache.set(key, { at: Date.now(), data }); return res.json(data) }
    const rank = c => {
      const allIn = c.raw + BUY_PSA_FEE + BUY_SHIP_EST, mult = c.psa10 / allIn
      const run = (String(c.name).match(/\/\s*(\d{1,4})\b/) || [])[1]
      const rare = RARE_PARALLEL.test(parallelOf(c.name)) || (run && Number(run) <= 50)
      return (c.raw >= SNACK_MIN_RAW ? 2 : 0) + (mult >= SNACK_MULT ? 2 : 0) - (rare ? 3 : 0) + Math.min(mult, 6) * 0.3 + Math.log(2 + c.vol) * 0.2
    }
    const top = cards.sort((a, b) => rank(b) - rank(a)).slice(0, 3)
    const analyzed = []
    for (const c of top) { try { analyzed.push(await analyzeCard(c)) } catch (e) { /* skip */ } }
    if (!analyzed.length) return res.json({ player, status: 'no_data' })
    const passes = a => Object.values(a.checks).filter(Boolean).length
    analyzed.sort((a, b) => passes(b) - passes(a) || b.score - a.score)
    const best = await toPick(analyzed[0])
    const others = analyzed.slice(1).map(a => ({ card: a.name, set: a.console, raw: a.raw, psa10: a.psa10, gemRate: a.gem ? a.gem.rate10 : null, multiple: a.multiple, checks: a.checks, scpUrl: `https://www.sportscardspro.com/game/${a.id}` }))
    const data = { player, status: 'ready', pick: best, others, checkedAt: new Date().toISOString() }
    insightCache.set(key, { at: Date.now(), data })
    if (insightCache.size > 500) insightCache.delete(insightCache.keys().next().value)
    res.json(data)
  } catch (err) {
    console.error('[PlayerInsight]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// Daily pre-build at 5:20 AM Mountain for everyone using the Buying Sector, so the pack is ready
// when the app opens. Users are built one after another; SCP pages are cached, so overlap is cheap.
cron.schedule('20 5 * * *', async () => {
  try {
    const [{ data: w }, { data: s }] = await Promise.all([
      supabase.from('watchlist').select('user_id'),
      supabase.from('set_follows').select('user_id'),
    ])
    const users = Array.from(new Set([...(w || []), ...(s || [])].map(r => r.user_id).filter(Boolean)))
    console.log(`[SnackPack] daily build for ${users.length} users`)
    for (const uid of users) {
      startSnackBuild(uid)
      while (snackPacks.get(uid) && snackPacks.get(uid).status === 'building') await new Promise(r => setTimeout(r, 5000))
    }
  } catch (e) { console.error('[SnackPack] cron', e.message) }
}, { timezone: 'America/Denver' })

// ── Start ───────────────────────────────────────────────────────────────────
Sentry.setupExpressErrorHandler(app)

app.listen(PORT, () => {
  console.log('GradeEdge API v8.10.4 running on port ' + PORT)
  console.log('Primary comp source: SportsCardsPro (sold-price based)')
  console.log('Sell/Watch/Hold signal engine: momentum + event-timing (strike-while-hot), active')
  console.log('SportsCardsPro token configured:', !!process.env.SPORTSCARDSPRO_API_TOKEN)
  console.log('eBay Client ID configured (legacy /api/comps + /api/comps/bulk only):', !!process.env.EBAY_CLIENT_ID)
  console.log('Anthropic configured:', !!process.env.ANTHROPIC_API_KEY)
})
