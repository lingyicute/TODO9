// Private Sky 0.35.6 server for a small group of friends.
// One process runs the account API (HTTP/WS), the admin console and the UDP game room.
import { createServer } from 'node:http'
import { createServer as createHttps } from 'node:https'
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { startRoom } from './udp/room.js'
import { adminPage, loginPage } from './pages.js'

const env = process.env
const DATA = env.SKY_DATA || './data/data.json'
const UDP_URI = env.SKY_UDP_PUBLIC_URI || '127.0.0.1:19133'
// host:port, or [v6]:port. A malformed value used to be accepted silently and then served to every player as port NaN.
const UDP_ADDR = (() => {
  const m = /^(?:\[([^\]]+)\]|([^:\s[\]]+)):(\d{1,5})$/.exec(UDP_URI), port = m && Number(m[3])
  if (!m || port < 1 || port > 65535) throw new Error(`SKY_UDP_PUBLIC_URI must look like host:port, got "${UDP_URI}"`)
  return { host: m[1] ?? m[2], port }
})()
// Behind a reverse proxy / tunnel every request comes from the proxy's address, so the per-IP lockouts would be shared by
// everybody (one stranger could lock out all players and the console). With SKY_TRUST_PROXY=1 the address the proxy
// appended to X-Forwarded-For (its last entry; earlier ones are client-supplied) is used instead. Only enable it when
// the server is reachable exclusively through such a proxy, otherwise the header can be forged.
const TRUST_PROXY = /^(1|true|yes)$/i.test(env.SKY_TRUST_PROXY || '')
const clientIp = req => {
  const peer = req.socket.remoteAddress
  if (!TRUST_PROXY) return peer
  const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()
  return isIP(last) ? last : peer
}
const LOGIN_TYPE = 'Steam' // the only web-login type left in the patched client
const FIXED = { candles: 9999, heart: 520, prestige: 920, wings: 299 } // always served, never stored; `prestige` = 升华蜡烛
// The client's wing count is the number of collected wing buffs, not outfit wing_count. Names starting with "s_" are counted separately as birthbuffs.
const WING_BUFFS = Array.from({ length: FIXED.wings }, (_, i) => ({ name: `w${i}`, collected: true, deposited: false, last_conversion: 0, deposit_id: 0 }))
const LOGO = readFileSync(new URL('./assets/logo.png', import.meta.url))
const DEFAULTS = JSON.parse(readFileSync(new URL('./assets/defaults.json', import.meta.url), 'utf8'))
// Everything is unlocked. The client hashes each `name` with FNV-1a to get its unlock id.
const UNLOCKS = JSON.parse(readFileSync(new URL('./unlocks.json', import.meta.url), 'utf8')).map(name => ({ name, ack: true }))
// Exact order captured from the official 0.35.6 client's auth response.
const RESOURCES = ['device_capabilities', 'userdata', 'set_friends', 'set_friend_statues', 'online_friends', 'set_rank', 'currency', 'forge_rates',
  'motd', 'outfit_defs', 'achievements', 'achievement_stats', 'relationship_defs', 'questionnaires', 'event_schedule', 'set_world_quests', 'iap_list', 'invite_list',
  'unlocks', 'get_shop', 'spirit_shops', 'collectibles', 'wing_buffs', 'gift_messages', 'set_app_badge_number', 'get_consumable_defs', 'get_consumables',
  'get_buff_defs', 'get_buffs', 'get_lootboxes', 'checkpoints', 'generic_shop_defs', 'external_account_friends', 'serendipity_matches', 'get_star_tag_defs',
  'status_unlocks', 'free_gifts', 'get_map_defs', 'achievement_defs', 'achievement_stats_tracking', 'event_currency_defs', 'infractions', 'get_user_profile',
  'emote_sequences', 'video_defs', 'radiance_spawn_defs', 'messages']
// The default old account: CandleSpace (Home) default, no onboarding, every realm/statue portal open.
const DEFAULT_STATUS_UNLOCKS = ['OnboardedInMainstreet', 'OnboardedInStorySpace', 'MainstreetFinishedOnboarding', 'FinishedIntro', 'PlayedFlyingIntro', 'LearnedResume',
  'DayStatueForm', 'SunsetStatueForm', 'DuskStatueForm', 'NightStatueForm', 'RainStatueForm', 'StormStatueForm',
  'XXDepositingQueueddawn', 'XXDepositingQueuedprairie', 'XXDepositingQueuedrain', 'XXDepositingQueuedsunset', 'XXDepositingQueueddusk', 'XXDepositingQueuednight']
const DEFAULT_USERDATA = {
  misc: { submitTutorialEvents: true, preferredHomeLevel: 1, sharedMemoryRecordMode: 255 },
  tutorial: { lastTeleportHomeTime: 2187878272, lastJoinRandomGameTime: 2187878272, forge: 0, menu: 0, shout: 0, shop: 0, buddyReq: 0, dive: 0, breath: 0,
    diveMove: 0, ff: false, editmode: 0, webRemote: 0, memorySpellsViewed: 0, memoryShrinesViewed: 0, spaceSpellsViewed: 0, spaceShrinesViewed: 0 },
  menu: { emote_groups: [{ name: 'Favorites', userEdited: false, emotes: [
    { type: 1, id: 2253933824, level: 1 }, { type: 0, id: 0, level: 0 }, { type: 1, id: 3325034847, level: 1 }, { type: 0, id: 0, level: 0 },
    { type: 1, id: 3536372366, level: 1 }, { type: 0, id: 0, level: 0 }, { type: 0, id: 0, level: 0 }, { type: 0, id: 0, level: 0 }] }],
    friendConstellationPreferred: false, nestWelcomeLevel: 0 },
  achievements: { daily_quests_activated: [false, false, false, false], daily_quests_reward_given: [false, false, false, false] },
  revealedQuestTimes: [0, 0, 0, 0], last_project: 0
}
const sortValue = v => Array.isArray(v) ? v.map(sortValue) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortValue(v[k])])) : v
const encodeData = v => Buffer.from(JSON.stringify(sortValue(v))).toString('base64')
const DEFAULT_DATA = encodeData(DEFAULT_USERDATA)
const nowSec = () => Math.floor(Date.now() / 1000)

// Storage is one JSON file: {secret, users: {id: {...}}, friends: ["idA|idB"]}
const db = existsSync(DATA) ? JSON.parse(readFileSync(DATA, 'utf8')) : { users: {}, friends: [] }
db.users = Object.assign(Object.create(null), db.users) // no prototype: an id like "constructor" is just a missing user
db.friends ??= []
db.secret ??= env.SKY_SECRET || randomBytes(32).toString('hex')
const save = () => { mkdirSync(dirname(DATA), { recursive: true }); writeFileSync(DATA + '.tmp', JSON.stringify(db, null, 1), { mode: 0o600 }); renameSync(DATA + '.tmp', DATA) } // temp file + rename, so a crash cannot leave a half-written file
const ensureUser = u => {
  u.when_created ??= nowSec()
  u.status_unlocks ??= DEFAULT_STATUS_UNLOCKS.map(name => ({ name, type: 'level', ack: true, unlocked_at: u.when_created }))
  u.userdata ??= { time: u.when_created, version: 3, data: DEFAULT_DATA }
  u.achievement_stats ??= []
  u.forge_acks ??= {}
}
for (const u of Object.values(db.users)) ensureUser(u)
save()
const pair = (a, b) => [a, b].sort().join('|')
const friendsOf = id => db.friends.map(p => p.split('|')).filter(p => p.includes(id)).map(p => p.find(x => x !== id))
const areFriends = (a, b) => db.friends.includes(pair(a, b))
const sessions = new Map() // session token -> user id; in memory, so clients log in again after a restart

const hmac = s => createHmac('sha256', db.secret).update(s).digest('hex')
const sha = s => createHmac('sha256', 'key').update(s).digest('hex')
const hashPw = (pw, salt = randomBytes(8).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y) }
const checkPw = (pw, stored) => { const [salt] = stored.split(':'); return eq(hashPw(pw, salt), stored) }
const sign = (obj, ttlSec) => { const p = Buffer.from(JSON.stringify({ ...obj, exp: Date.now() + ttlSec * 1000 })).toString('base64url'); return `${p}.${hmac(p)}` }
const verify = (tok, use) => {
  try {
    const [p, s] = String(tok || '').split('.')
    if (!p || !eq(s || '', hmac(p))) return null
    const o = JSON.parse(Buffer.from(p, 'base64url').toString())
    return o.exp > Date.now() && o.use === use ? o : null
  } catch { return null }
}
// Brute-force guard: `max` failures lock a key for 15 minutes, during which even the right password is refused.
// Player keys include the IP, so a stranger cannot lock a friend out.
const bad = new Map() // key -> {n, t: last failure, until}
const locked = key => (bad.get(key)?.until ?? 0) > Date.now()
const strike = (key, max) => {
  const now = Date.now(), o = bad.get(key), n = (o && o.t > now - 900_000 ? o.n : 0) + 1
  if (bad.size > 1000) for (const [k, v] of bad) if (v.t < now - 900_000) bad.delete(k) // evict stale entries only, so flooding cannot clear a lock
  bad.set(key, { n, t: now, until: n >= max ? now + 900_000 : 0 })
}
const MAX_PW = 128
const DUMMY = hashPw('x') // unknown names cost the same scrypt time as wrong passwords, so timing does not reveal them
const login = (name, pw, ip) => {
  name = String(name).toLowerCase()
  const key = `u:${name}@${ip}`, ipKey = 'i:' + ip // scrypt blocks the event loop, so each address also has a cap across all names
  pw = String(pw)
  if (locked(key) || locked(ipKey) || pw.length > MAX_PW) return null
  const u = Object.values(db.users).find(x => x.name.toLowerCase() === name)
  if (checkPw(pw, u?.pass ?? DUMMY) && u) return bad.delete(key), u
  strike(key, 5); strike(ipKey, 30)
  return null
}

const flatOutfit = o => {
  const slot = k => ({ id: Number.isFinite(o?.[k]?.id) ? o[k].id : 0 })
  const num = k => Number.isFinite(o?.[k]) ? o[k] : 0
  return {
    wing: slot('wing'), voice: num('voice'), seed: num('seed'), scale: num('scale'), refreshVersion: num('refreshversion'),
    prop: slot('prop'), neck: slot('neck'), misc: slot('misc'), mask: slot('mask'), legs: slot('legs'), horn: slot('horn'),
    height: num('height'), hat: slot('hat'), hair: slot('hair'), feet: slot('feet'), face: slot('face'), body: slot('body'),
    attitude: String(o?.attitude ?? 0), arms: slot('arms'), wing_count: FIXED.wings
  }
}
const outfitOf = u => ({ ...u.outfit, wing_count: FIXED.wings })
const currencyOf = () => ({ candles: FIXED.candles, heart: FIXED.heart, prestige: FIXED.prestige })
const forgeRates = u => DEFAULTS.forge_rates.map(r => ({ ...r, reset_acknowledged: !!u.forge_acks?.[r.source_type] }))
// Friend record as parsed by the client (0x1ab7e54). All friend-tree levels are maxed: friends = everything unlocked.
const friendOf = id => ({
  friend_id: id, nickname: db.users[id]?.name || '', player_badge_type: -1, level: 6, given: 0, recvd: 0, given_wax: 0, recvd_wax: 0,
  favorite: false, buffed: false, wax: false, mute: false, warp_blocked: false, local_warp_blocked: false, blocked: false,
  local_blocked: false, they_blocked: false, soft_deleted: false, local_soft_deleted: false, reported: false,
  when_created: db.users[id]?.when_created || 0, unlinked_star_sku: '', outfit: db.users[id] ? outfitOf(db.users[id]) : {},
  rank: { social: 0, is_shepherd: false, is_beginner: false }
})
const friendList = id => friendsOf(id).filter(x => db.users[x]).map(friendOf)

function loginResponse (u, device) {
  const key = randomBytes(32).toString('hex'), dev = device || randomUUID()
  u.key = sha(key)
  const token = randomBytes(16).toString('hex') // client wants exactly 32 hex chars
  for (const [t, id] of sessions) if (id === u.id) sessions.delete(t)
  sessions.set(token, u.id)
  save()
  const created = u.when_created || nowSec(), years = Math.max(0, Math.floor((nowSec() - created) / 31536000))
  return { status: 200, body: {
    when_created: created,
    previous_anniversary: years ? created + years * 31536000 : 0,
    next_anniversary: created + (years + 1) * 31536000,
    authinfo: { user: u.id, device: dev, key },
    session: token, resource_list: RESOURCES, external_links: [], player_badge_type: -1 } }
}

// The client parses `sig` with sscanf("%2hhx" x 32) and sends those 32 bytes as the UDP join token, so it must be 64 hex chars.
const udpToken = u => hmac(`udp:${u.id}:${u.pass}:${u.key}`)
const uuidFrom = s => { const h = hmac(s); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}` }

async function room (ctx, withMove) {
  const { host, port } = UDP_ADDR
  const ip = isIP(host) ? host : (await lookup(host, { family: 4 })).address // the client needs an IP literal
  const ts = nowSec(), target = uuidFrom(`${ip}:${port}`)
  const sig = udpToken(ctx.user), signature = hmac(`move:${ctx.user.id}:${ts}:${target}`)
  const move = { target_id: target, players: [], public_ip: ip, port, client_version: Number(ctx.body.client_version) || 0, level: 0, level_hash: 0,
    client_changelist: 0, event_id: Number.isSafeInteger(ctx.body.event_id) ? ctx.body.event_id : -1,
    sig, move_ts: ts, platform_filter: 0 }
  const base = { uri: isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}`, move_ts: ts, signature, sig, ps_only: false, platform_filter: 0 }
  // find_previous_or_empty reads the top-level fields (0x1ad65c4); the other join routes read move_to_game / move_to_prev_game.
  return withMove ? { ...base, move_to_game: move, move_to_prev_game: move } : base
}

// Friend invites (QR / code flow), in memory: token -> {owner, nickname}
const invites = new Map()
const INVITE_RESULT = { ok: 'success', own: 'own_invite', already: 'already_friends', missing: 'invalid' }

const ok = body => ({ body: { result: 'success', ...body } })
const raw = body => ({ body })
const ROUTES = {
  '/account/get_latest_build_version': () => raw({ ...DEFAULTS.latest_build_version }),
  '/account/get_vars': () => raw({ vars: DEFAULTS.vars }),
  '/account/get_motd': () => raw({ ...DEFAULTS.motd, motd_timestamp: nowSec() }),
  '/account/device_capabilities/lookup': () => raw({ device_capabilities: null }),
  '/account/support/has_reply': () => raw({ result: 'ok', has_reply: false }),
  '/starwatch/auth/api/v1/auth': ctx => {
    const t = Date.now()
    return raw({ mqtt: { clientId: '', username: '', password: '', brokerUrl: '' }, settings: { enableEventPublishing: false, blockedEvents: [] },
      acls: { publish: [], subscribe: [] }, ownerId: '', isJwt: false, expiresSeconds: 86400, starwatchSessionId: ctx.token || '',
      serverTime: { requestStartMillis: t, requestEndMillis: t } })
  },
  '/service/auth/api/v1/token': ctx => raw({ host: 'live.sky.resources.cdn.thatgamecompany.com', prefix: '', status: 'OK', token: ctx.token }),
  '/account/get_blocked_friends': () => raw({ set_blocked_friends: {} }),
  '/account/get_outfit': ctx => raw(ctx.user.outfit ? { result: 'ok', set_outfit: flatOutfit(ctx.user.outfit) } : { result: 'should_sync' }),
  '/account/set_outfit': ctx => {
    const o = ctx.body.outfit ?? ctx.body.set_outfit
    if (o && typeof o === 'object' && !Array.isArray(o) && JSON.stringify(o).length < 20000) { ctx.user.outfit = o; save() }
    return raw(ctx.user.outfit ? { result: 'ok', set_outfit: flatOutfit(ctx.user.outfit) } : { result: 'should_sync' })
  },
  '/account/userdata': ctx => {
    const b = ctx.body, time = Number.isFinite(b.time) ? b.time : 0, version = Number.isFinite(b.version) ? b.version : 3
    if (time > 0) {
      if (typeof b.data !== 'string' || b.data.length > 60000) return { status: 400, body: { error: 'bad_request' } }
      try {
        const data = JSON.parse(Buffer.from(b.data, 'base64').toString('utf8').replace(/\0+$/, ''))
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
        ctx.user.userdata = { time, version, data: encodeData(data) }
        save()
      } catch { return { status: 400, body: { error: 'bad_request' } } }
    }
    const u = ctx.user.userdata
    return raw({ userdata: { time: u.time, version: u.version, data: u.data } })
  },
  '/account/get_rank': () => raw({ set_rank: { social: 0, is_shepherd: false, is_beginner: false } }),
  '/account/get_currency': () => raw({ currency: currencyOf() }),
  '/account/add_currency': () => raw({ currency: currencyOf() }), // currency changes are ignored
  '/account/get_forge_rates': ctx => raw({ forge_rates: forgeRates(ctx.user) }),
  '/account/ack_forge_rate_reset': ctx => {
    const cur = typeof ctx.body.currency === 'string' ? ctx.body.currency : ''
    if (DEFAULTS.forge_rates.some(r => r.source_type === cur)) { ctx.user.forge_acks[cur] = true; save() }
    return raw({ result: 'ok', update_forge_rates: forgeRates(ctx.user).filter(r => r.source_type === cur) })
  },
  '/account/get_achievement_stats': ctx => raw({ achievement_stats: ctx.user.achievement_stats || [] }),
  '/account/set_achievement_stats': ctx => {
    const list = ctx.user.achievement_stats ||= [], now = nowSec(), input = Array.isArray(ctx.body.achievement_stats) ? ctx.body.achievement_stats : []
    let changed = false
    for (const item of input.slice(0, 500)) {
      const type = typeof item?.type === 'string' ? item.type.slice(0, 128) : '', value = item?.value
      if (!type || typeof value !== 'number' || !Number.isFinite(value)) continue
      const e = list.find(x => x.type === type)
      if (e) { e.value = value; e.update = now; changed = true }
      else if (list.length < 1000) { list.push({ type, value, update: now }); changed = true }
    }
    if (changed) save()
    return raw({ achievement_stats: list })
  },
  '/account/get_relationship_abilities': () => raw({ relationship_defs: [] }),
  '/account/get_event_schedule': () => { const t = nowSec(); return raw({ event_schedule: { server_time: t, valid_until: t + 1800, base_time: 1587366000, events: [] } }) },
  '/account/get_account_world_quests': () => raw({ set_world_quests: [] }),
  '/account/iaplist': () => raw({ iap_list: [], purchased_non_consumables: [], unfulfilled_purchases: [], commerce_gift_count: 0 }),
  '/account/get_unlocks': () => raw({ unlocks: UNLOCKS, unlocks_total_count: UNLOCKS.length }),
  '/account/get_spirit_shops': () => raw({ spirit_shops: [], spirit_shops_version: 433153, spirit_shops_total_count: 0 }),
  '/account/get_collectibles': () => raw({ collectibles: DEFAULTS.collectibles }),
  '/account/wing_buffs/get': () => raw({ result: 'ok', wing_buffs: WING_BUFFS }),
  '/account/get_app_badge_number': () => raw({ set_app_badge_number: 0 }),
  '/account/buff/get_buff_defs': () => raw({ get_buff_defs: [] }),
  '/account/buff/get_buffs1': () => raw({ get_buffs: [], get_buffs_sign: DEFAULTS.buffs_sign }),
  '/account/get_checkpoints': () => raw({ checkpoints: [] }),
  '/service/status/api/v1/get_unlocks': ctx => raw({ status_unlocks: ctx.user.status_unlocks, status_unlocks_total_count: ctx.user.status_unlocks.length }),
  '/service/status/api/v1/add_unlock': ctx => {
    const name = typeof ctx.body.name === 'string' ? ctx.body.name.trim().slice(0, 128) : '', ack = ctx.body.ack === true
    if (!name) return { status: 400, body: { error: 'bad_request' } }
    const list = ctx.user.status_unlocks ||= []
    let item = list.find(x => x.name === name)
    if (!item) {
      if (list.length >= 1000) return { status: 400, body: { error: 'too_many' } }
      list.push(item = { name, type: 'level', ack, unlocked_at: nowSec() }); save()
    } else if (item.ack !== ack) { item.ack = ack; save() }
    return raw({ result: 'ok', update_status_unlocks: [{ name, type: 'level', ack, unlocked_at: 0 }] })
  },
  '/service/status/api/v1/get_player_profile': () => raw({ personality_type: 0 }),
  '/account/get_event_currency_defs': () => raw({ event_currency_defs: [] }),
  '/service/infraction/api/v1/get_infractions_status_decorated': () => raw({ status: 'OK', access_status: null }),
  '/service/message/api/v2/get_all': () => raw({ status: 'OK', messages: [] }),
  '/service/message/api/v1/get': () => raw({ status: 'OK', update_messages: [] }),
  '/service/message/api/v1/mark_received': ctx => {
    const t = nowSec(), ids = Array.isArray(ctx.body.messages) ? ctx.body.messages.slice(0, 256) : []
    return raw({ status: 'OK', messages: ids.filter(m => m && typeof m.id === 'string').map(m => ({ payload: { headers: { id: m.id, received_at: t } } })) })
  },
  '/service/message/api/v1/mark_seen': ctx => {
    const t = nowSec(), ids = Array.isArray(ctx.body.messages) ? ctx.body.messages.slice(0, 256) : []
    return raw({ status: 'OK', messages: ids.filter(m => m && typeof m.id === 'string').map(m => ({ payload: { headers: { id: m.id, seen_at: t } } })) })
  },
  '/account/get_friends': ctx => { const f = friendList(ctx.user.id); return raw({ set_friends: f.length ? f : null }) },
  '/account/get_friend_statues': () => raw({ set_friend_statues: [], constellation_friend_pages: [] }),
  '/account/get_online_friends': ctx => raw({ online_friends: friendsOf(ctx.user.id).filter(f => db.users[f] && [...sessions.values()].includes(f)).map(friend_id => ({ friend_id })) }),
  '/account/get_surveys': () => raw({ surveys: DEFAULTS.surveys }),
  '/account/get_invites': ctx => raw({ invites: [...invites].filter(([, v]) => v.owner === ctx.user.id).map(([token_id, v]) => ({ token_id, invite_nickname: v.nickname })) }),
  '/account/create_invite': ctx => {
    const mine = [...invites].filter(([, v]) => v.owner === ctx.user.id); if (mine.length >= 10) invites.delete(mine[0][0]) // at most 10 open invites per user
    const t = randomBytes(8).toString('hex')
    invites.set(t, { owner: ctx.user.id, nickname: String(ctx.body.invite_nickname || ctx.user.name) })
    return ok({ invite_token_id: t, token_id: t, invite_result: INVITE_RESULT.ok })
  },
  '/account/delete_invite': ctx => { const t = ctx.body.token_id || ctx.body.invite_token_id; if (invites.get(t)?.owner === ctx.user.id) invites.delete(t); return ok({ invite_result: INVITE_RESULT.ok }) },
  '/account/check_invite': ctx => ok({ invite_result: invites.has(ctx.body.token_id || ctx.body.invite_token_id) ? INVITE_RESULT.ok : INVITE_RESULT.missing }),
  '/account/accept_invite': ctx => {
    const t = ctx.body.token_id || ctx.body.invite_token_id, inv = invites.get(t), me = ctx.user.id
    const r = !inv || !db.users[inv.owner] ? 'missing' : inv.owner === me ? 'own' : areFriends(me, inv.owner) ? 'already' : 'ok'
    if (r === 'ok') { db.friends.push(pair(me, inv.owner)); invites.delete(t); save() }
    const f = friendList(me)
    return ok({ invite_result: INVITE_RESULT[r], invite_accepted: r === 'ok', invite_token_id: t || '', invite_friend_id: inv?.owner || '', update_friends: f, set_friend_count: f.length })
  },
  // Must be an outer array containing one (possibly empty) inner array: the client's get_shop parser
  // reads the outer array's first element without checking its count, so [] crashes with a null dereference.
  '/account/get_shop': () => raw({ get_shop: [[]] }),
  '/account/get_pending_messages': () => raw({ set_sent_messages: [], set_recvd_messages: [] }),
  '/account/consumable/get_consumable_defs': () => raw({ get_consumable_defs: [] }),
  '/account/consumable/get_consumables1': () => raw({ get_consumables: [] }),
  '/account/lootboxes/get': () => raw({ get_lootboxes: [] }),
  '/account/get_generic_shops': () => raw({ generic_shop_defs: [] }),
  '/account/get_external_friends': () => raw({ external_account_friends: [] }),
  '/account/serendipity/get': () => raw({ serendipity_matches: [] }),
  '/account/star/get': () => raw({ get_star_tag_defs: [], star_tag_links: [] }),
  '/service/relationship/api/v1/free_gifts/get_pending': () => raw({ set_sent_free_gifts: [], set_recvd_free_gifts: [] }),
  '/account/get_map_defs': () => raw({ get_map_defs: [] }),
  '/account/get_video_defs': () => raw({ video_defs: [], video_schedule: [] }),
  '/account/get_radiance_spawn_defs': () => raw({ radiance_spawn_defs: [] }),
  '/account/set_device_token': () => raw({}),
  '/account/get_level_pickups': ctx => raw({ level: Number.isSafeInteger(ctx.body.level) ? ctx.body.level : 0, pickups: [], global_pickups: [], pickup_emitters: [] }),
  '/account/find_previous_or_empty': async ctx => raw(await room(ctx, false)),
  '/account/join_random_game': async ctx => raw(await room(ctx, true)),
  '/account/join_previous_game': async ctx => raw(await room(ctx, true)),
  '/account/join_friend_game': async ctx => raw(await room(ctx, true)),
  '/account/serendipity/join': async ctx => raw(await room(ctx, true)),
  '/account/star/join': async ctx => raw(await room(ctx, true)),
  '/account/remote_config/upload': () => raw({ result: 'ok' }),
  '/account/quest/get_quest_defs': () => raw({ get_quest_defs: [] }),
  '/account/trust/get_trust_group_defs': () => raw({ get_trust_group_defs: DEFAULTS.trust_group_defs }),
  '/account/get_reward_rotation_defs': () => raw({ get_reward_rotation_defs: [] }),
  '/service/relationship/api/v1/get_all_friend_gist': () => raw({ result: 'success', friends: [] }),
  '/service/relationship/api/v1/get_follower_count': () => raw({ count: 0 }),
  '/account/set_joinable': ctx => raw({ joinable: Boolean(ctx.body.joinable) }),
  '/service/quest/api/v1/get_quest_schedule': () => raw({ quest_schedule: DEFAULTS.quest_schedule }),
  '/service/quest/api/v1/get_player_quests': () => raw({ active: [], canceled: [], collected: [], failed: [], inactive: [], succeeded: [], suspended: [] }),
  '/service/quest/api/v1/check_for_previous_completion': ctx => {
    const names = (Array.isArray(ctx.body.quest_names) ? ctx.body.quest_names : []).filter(x => typeof x === 'string').slice(0, 2000)
    return raw({ results: names.map(quest_name => ({ quest_name, previously_completed: false, completed_today: false })) })
  },
  '/account/trust/get_trust_activity_defs': () => raw({ get_trust_activity_defs: [] }),
  '/service/quest/api/v1/get_player_quests_by_name': () => raw({ results: {} }),
  '/account/trust/get_trust_tier_defs': () => raw({ get_trust_tier_defs: [] }),
  '/service/trust/api/v1/get': ctx => {
    const t = new Date().toISOString(), npcs = (Array.isArray(ctx.body.npcs) ? ctx.body.npcs : []).filter(x => typeof x === 'string').slice(0, 500)
    return raw({ npcs: npcs.map(target_npc => ({ target_npc, xp: 0, tier: 1, created_at: t, updated_at: t })), players: [] })
  },
  '/account/get_player_info': ctx => ok({ user: ctx.user.id, id: ctx.user.id, alias: ctx.user.name }),
  '/account/auth/delete': () => ok({}) // accounts are managed from the admin console only
}
const PUBLIC = new Set(['/account/auth/login', '/account/auth/create', '/account/auth/oauth_signin', '/account/auth/oauth_redirect', '/account/auth/sky_signin',
  '/account/get_vars', '/account/get_motd', '/account/get_latest_build_version', '/account/device_capabilities/lookup',
  '/starwatch/auth/api/v1/otp/create', '/starwatch/auth/api/v1/otp/revoke'])

// Accounts are invitation-only and created in the admin console. Never let the client create or resume a Local guest account.
ROUTES['/account/auth/create'] = () => ({ status: 403, body: { result: 'invalid' } })
ROUTES['/account/auth/login'] = ctx => {
  const b = ctx.body
  if (b.type !== LOGIN_TYPE && b.type !== 12 && b.type !== '12') return { status: 403, body: { result: 'invalid' } }
  const t = verify(b.external_credentials?.signature, 'login'), u = t && db.users[t.uid]
  if (!u) return { status: 401, body: { result: 'invalid' } }
  return loginResponse(u, /^[0-9a-f-]{36}$/i.test(b.device) ? b.device : '')
}
ROUTES['/account/auth/oauth_signin'] = () => ({ html: loginPage('') })
ROUTES['/account/auth/sky_signin'] = ctx => {
  const u = login(ctx.body.username || '', ctx.body.password, ctx.ip)
  if (!u) return { status: 401, html: loginPage('账号或密码不正确（连续错误 5 次将锁定 15 分钟）') }
  return { status: 302, headers: { location: `/account/auth/oauth_redirect?type=${LOGIN_TYPE}&code=${sign({ uid: u.id, use: 'code' }, 120)}` }, body: {} }
}
ROUTES['/account/auth/oauth_redirect'] = ctx => { // the client reads this JSON: id, alias, token
  const c = verify(ctx.query.code, 'code'), u = c && db.users[c.uid]
  return u ? { body: { id: u.id, alias: u.name, token: sign({ uid: u.id, use: 'login' }, 600) } } : { status: 401, body: { error: 'invalid_code' } }
}

// Admin console: HTTP Basic auth, one HTML page, JSON API.
const ADMIN_PW = env.SKY_ADMIN_PASSWORD || randomBytes(9).toString('base64url') // random at each start unless set
if (ADMIN_PW.length < 10) throw new Error('SKY_ADMIN_PASSWORD must be at least 10 characters')
const okPw = p => typeof p === 'string' && p.length >= 8 && p.length <= MAX_PW
const view = () => ({
  users: Object.values(db.users).map(u => ({ id: u.id, name: u.name, online: [...sessions.values()].includes(u.id) })),
  friends: db.friends.map(p => p.split('|'))
})
let kick = () => {} // replaced once the room is up; disconnects a player by uuid
// Cut off a user completely: device key (and with it the UDP token), web sessions and any live room connection.
const revoke = id => { if (db.users[id]) delete db.users[id].key; for (const [t, i] of sessions) if (i === id) sessions.delete(t); kick(id) }
const ADMIN = {
  'GET /admin/api/state': () => view(),
  'POST /admin/api/user': b => {
    if (typeof b.name !== 'string' || !/^[\w.-]{3,32}$/.test(b.name) || !okPw(b.password)) throw new Error('用户名 3-32 位字母数字_.-；密码 8-128 位')
    if (Object.values(db.users).some(u => u.name.toLowerCase() === b.name.toLowerCase())) throw new Error('用户名已存在')
    const id = randomUUID(); db.users[id] = { id, name: b.name, pass: hashPw(b.password), when_created: nowSec() }; ensureUser(db.users[id])
  },
  'POST /admin/api/password': b => { if (!db.users[b.id] || !okPw(b.password)) throw new Error('参数错误（密码 8-128 位）'); db.users[b.id].pass = hashPw(b.password); revoke(b.id) },
  'DELETE /admin/api/user': b => { revoke(b.id); delete db.users[b.id]; db.friends = db.friends.filter(p => !p.split('|').includes(b.id)) },
  'POST /admin/api/friend': b => { if (typeof b.a !== 'string' || typeof b.b !== 'string' || b.a === b.b || !db.users[b.a] || !db.users[b.b]) throw new Error('参数错误'); if (!areFriends(b.a, b.b)) db.friends.push(pair(b.a, b.b)) },
  'DELETE /admin/api/friend': b => { db.friends = db.friends.filter(p => p !== pair(b.a, b.b)) }
}

const send = (res, status, body, type = 'application/json', headers = {}) => { res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...headers }); res.end(type === 'application/json' ? JSON.stringify(body) : body) }
const MAX_BODY_BYTES = 64 * 1024
const readBody = req => new Promise(resolve => {
  let raw = '', size = 0, tooLarge = false
  req.setEncoding('utf8')
  req.on('data', c => {
    if (tooLarge) return
    size += Buffer.byteLength(c)
    if (size > MAX_BODY_BYTES) { tooLarge = true; raw = ''; return }
    raw += c
  })
  req.on('end', () => {
    if (tooLarge) return resolve(null)
    try { resolve(String(req.headers['content-type']).includes('urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || '{}') ?? {}) } catch { resolve({}) }
  })
  req.on('error', () => resolve(tooLarge ? null : {}))
})

// A request target such as `//` makes `new URL(target, base)` throw, and that exception used to escape the handler and take the
// whole process down (remote, unauthenticated). Origin-form targets are resolved against a fixed fake origin instead, so the
// first path segment can never be read as a host.
const parseUrl = target => {
  try { return new URL(String(target).startsWith('/') ? 'http://x' + target : target, 'http://x') } catch { return null }
}

async function handle (req, res) {
  const url = parseUrl(req.url)
  if (!url) return send(res, 400, { error: 'bad_request' })
  const path = url.pathname, ip = clientIp(req)
  try {
    if (path === '/healthz') return send(res, 200, { ok: true })
    if (path === '/account/auth/sky_logo.png') return send(res, 200, LOGO, 'image/png')
    if (path.startsWith('/admin')) {
      const [, pw = ''] = Buffer.from((req.headers.authorization || '').slice(6), 'base64').toString().split(/:(.*)/s)
      const key = 'a:' + ip
      if (locked(key)) return send(res, 429, 'too many failures, try later', 'text/plain')
      if (!eq(pw, ADMIN_PW)) { if (pw) strike(key, 10); return send(res, 401, 'login required', 'text/plain', { 'www-authenticate': 'Basic realm="sky admin"' }) }
      bad.delete(key)
      if (path === '/admin') return send(res, 200, adminPage, 'text/html')
      const fn = ADMIN[`${req.method} ${path}`]
      if (!fn) return send(res, 404, { error: 'not_found' })
      if (req.method !== 'GET' && String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') return send(res, 415, { error: 'json_only' }) // cross-site forms cannot send this content type
      try { const body = req.method === 'GET' ? {} : await readBody(req); if (body === null) return send(res, 413, { error: 'body_too_large' }); const out = fn(body); if (req.method !== 'GET') save(); return send(res, 200, out ?? { ok: true }) } catch (e) { return send(res, 400, { error: e.message }) }
    }
    const body = req.method === 'GET' ? {} : await readBody(req)
    if (body === null) return send(res, 413, { error: 'body_too_large' })
    const h = req.headers, bearer = (h.authorization || '').startsWith('Bearer ') ? h.authorization.slice(7) : ''
    const token = h['x-session-token'] || h.session || bearer || body.session || ''
    const user = db.users[sessions.get(token)]
    const known = ROUTES[path]
    if (!known && !/^\/(account|service|starwatch)\//.test(path)) return send(res, 404, { error: 'unknown_endpoint' })
    if (!PUBLIC.has(path) && !user) return send(res, 401, { error: 'unauthorized' })
    // Endpoints the client knows but this server does not implement: get_* returns an empty list, anything else plain success.
    const last = path.split('/').pop()
    const out = known ? await known({ body, query: Object.fromEntries(url.searchParams), user, token, ip }) : ok(last.startsWith('get') ? { [last]: [] } : {})
    if (out.html) return send(res, out.status || 200, out.html, 'text/html')
    return send(res, out.status || 200, out.body ?? {}, 'application/json', out.headers)
  } catch (e) { console.error(path, e); if (res.headersSent) res.destroy(); else send(res, 500, { error: 'internal_error' }) }
}

const tls = env.SKY_TLS_CERT && env.SKY_TLS_KEY && { cert: readFileSync(env.SKY_TLS_CERT), key: readFileSync(env.SKY_TLS_KEY) }
const server = tls ? createHttps(tls, handle) : createServer(handle)
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 }) // /account/ws only keeps the client connected and answers pings
server.on('upgrade', (req, sock, head) => {
  sock.on('error', () => {}) // Node drops its own socket error handler on upgrade; an ECONNRESET here must not crash the process
  const ip = clientIp(req)
  if (parseUrl(req.url)?.pathname !== '/account/ws' || wss.clients.size >= 64 || [...wss.clients].filter(w => w.ip === ip).length >= 8) return sock.destroy()
  wss.handleUpgrade(req, sock, head, ws => { ws.ip = ip; ws.alive = true; ws.on('error', () => {}).on('pong', () => { ws.alive = true }).on('message', d => { try { if (JSON.parse(d).type === 'ping') ws.send('{"type":"pong"}') } catch {} }) })
})
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping() } } }, 30_000).unref()

// Compare real file paths: the old `argv[1] === new URL(import.meta.url).pathname` is false when the path contains a space or
// other percent-encoded character (or on Windows), and the server then silently did nothing.
const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()
if (isMain) {
  ;({ kick } = await startRoom({ port: Number(env.SKY_UDP_PORT) || 19133, allow: (id, tok) => Object.hasOwn(db.users, id) && eq(tok.toString('hex'), udpToken(db.users[id])) }))
  const port = Number(env.SKY_PORT) || 29133
  server.listen(port, () => console.log(`account+console on :${port}  admin password: ${env.SKY_ADMIN_PASSWORD ? '(from SKY_ADMIN_PASSWORD)' : ADMIN_PW}  advertised room: ${UDP_URI}`))
}
export { server }
