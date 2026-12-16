import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.SKY_DATA = join(mkdtempSync(join(tmpdir(), 'sky-')), 'data.json')
process.env.SKY_ADMIN_PASSWORD = 'adminpassword'
process.env.SKY_TRUST_PROXY = '1'
const { server } = await import('../server.js')
await new Promise(r => server.listen(0, r))
const base = `http://127.0.0.1:${server.address().port}`
const call = (path, { method = 'POST', body, headers = {} } = {}) =>
  fetch(base + path, { method, redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, headers: r.headers, json: await r.json().catch(() => null) }))
const admin = (method, p, body) => call('/admin/api/' + p, { method, body, headers: { authorization: 'Basic ' + Buffer.from('a:adminpassword').toString('base64') } })

async function webLogin (name, password) { // what the client WebView + auth/login do
  const form = await fetch(base + '/account/auth/sky_signin', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: name, password }) })
  if (form.status !== 302) return null
  const red = await call(form.headers.get('location'), { method: 'GET' })
  const r = await call('/account/auth/login', { body: { type: 'Steam', external_credentials: { signature: red.json.token }, device: crypto.randomUUID() } })
  return r.json && { ...r.json, id: red.json.id, headers: r.headers }
}

const RESOURCES = ['device_capabilities', 'userdata', 'set_friends', 'set_friend_statues', 'online_friends', 'set_rank', 'currency', 'forge_rates',
  'motd', 'outfit_defs', 'achievements', 'achievement_stats', 'relationship_defs', 'questionnaires', 'event_schedule', 'set_world_quests', 'iap_list', 'invite_list',
  'unlocks', 'get_shop', 'spirit_shops', 'collectibles', 'wing_buffs', 'gift_messages', 'set_app_badge_number', 'get_consumable_defs', 'get_consumables',
  'get_buff_defs', 'get_buffs', 'get_lootboxes', 'checkpoints', 'generic_shop_defs', 'external_account_friends', 'serendipity_matches', 'get_star_tag_defs',
  'status_unlocks', 'free_gifts', 'get_map_defs', 'achievement_defs', 'achievement_stats_tracking', 'event_currency_defs', 'infractions', 'get_user_profile',
  'emote_sequences', 'video_defs', 'radiance_spawn_defs', 'messages']
const STATUS_UNLOCKS = ['OnboardedInMainstreet', 'OnboardedInStorySpace', 'MainstreetFinishedOnboarding', 'FinishedIntro', 'PlayedFlyingIntro', 'LearnedResume',
  'DayStatueForm', 'SunsetStatueForm', 'DuskStatueForm', 'NightStatueForm', 'RainStatueForm', 'StormStatueForm',
  'XXDepositingQueueddawn', 'XXDepositingQueuedprairie', 'XXDepositingQueuedrain', 'XXDepositingQueuedsunset', 'XXDepositingQueueddusk', 'XXDepositingQueuednight']
const decodeUserdata = data => JSON.parse(Buffer.from(data, 'base64').toString('utf8'))

test('admin needs password; client create and Local guest login are refused', async () => {
  assert.equal((await call('/admin/api/state', { method: 'GET' })).status, 401)
  assert.equal((await call('/account/auth/password_register', { body: { username: 'x', password: 'secret12' } })).status, 401)
  const badCreate = { type: 'Local', device_name: 'x', device_key: 'x', sig: 'x' }
  for (const body of [{}, badCreate, { type: 'Steam' }]) {
    const r = await call('/account/auth/create', { body })
    assert.equal(r.status, 403); assert.equal(r.json.result, 'invalid')
  }
  for (const body of [{ type: 'Local' }, { type: 'Local', user: 'x', key: '00' }, { type: 'Google', external_credentials: { signature: 'x' } }]) {
    const r = await call('/account/auth/login', { body })
    assert.equal(r.status, 403); assert.equal(r.json.result, 'invalid')
  }
  assert.equal((await call('/account/auth/login', { body: { type: 'Steam', external_credentials: { signature: 'bad.token' } } })).status, 401)
  assert.equal((await call('/account/auth/oauth_redirect?type=Steam&code=bad', { method: 'GET' })).status, 401)
})

test('console creates users, login response, fixed values, outfit, unlocks, friends and invites', async () => {
  for (const n of ['alice', 'bob', 'carol']) assert.equal((await admin('POST', 'user', { name: n, password: 'secret12' })).status, 200)
  const { users } = (await admin('GET', 'state')).json
  const id = n => users.find(u => u.name === n).id
  assert.equal(await webLogin('alice', 'wrong'), null)
  const a = await webLogin('alice', 'secret12')
  await webLogin('bob', 'secret12') // bob must be online for the friends list checks below
  // Official 0.35.6 auth/login shape: session is in the body, never a header; no result/access_token/server_ts.
  assert.equal(a.session.length, 32); assert.match(a.session, /^[0-9a-f]{32}$/)
  assert.equal(a.headers.get('x-session-token'), null)
  assert.equal(a.result, undefined); assert.equal(a.access_token, undefined); assert.equal(a.server_ts, undefined)
  assert.equal(a.when_created > 0, true); assert.equal(a.previous_anniversary, 0); assert.equal(a.next_anniversary, a.when_created + 31536000)
  assert.deepEqual(a.authinfo, { user: a.id, device: a.authinfo.device, key: a.authinfo.key })
  assert.match(a.authinfo.key, /^[0-9a-f]{64}$/)
  assert.deepEqual(a.resource_list, RESOURCES)
  assert.deepEqual(a.external_links, []); assert.equal(a.player_badge_type, -1)
  const as = { 'x-session-token': a.session }

  assert.deepEqual((await call('/account/get_friends', { headers: as })).json, { set_friends: null })
  assert.deepEqual((await call('/account/get_friend_statues', { headers: as })).json, { set_friend_statues: [], constellation_friend_pages: [] })

  await admin('POST', 'friend', { a: id('alice'), b: id('bob') })
  const fr = (await call('/account/get_friends', { headers: as })).json
  assert.equal(fr.friends, undefined)
  assert.deepEqual(fr.set_friends.map(f => f.friend_id), [id('bob')])
  assert.equal(fr.set_friends[0].nickname, 'bob'); assert.equal(fr.set_friends[0].rank.is_beginner, false)
  assert.equal(fr.set_friends[0].outfit.wing_count, 299)
  const online = (await call('/account/get_online_friends', { headers: as })).json
  assert.deepEqual(online.online_friends, [{ friend_id: id('bob') }])

  // currency is always 9999 candles / 520 hearts / 920 ascended candles (prestige) and never saved
  await call('/account/add_currency', { headers: as, body: { currency_type: 'candles', amount: 99 } })
  assert.deepEqual((await call('/account/get_currency', { headers: as })).json, { currency: { candles: 9999, heart: 520, prestige: 920 } })
  assert.equal((await call('/account/get_rank', { headers: as })).json.set_rank.is_beginner, false)

  // get_outfit starts as should_sync; requests use `outfit` (legacy `set_outfit` accepted); response uses `set_outfit`.
  assert.deepEqual((await call('/account/get_outfit', { headers: as })).json, { result: 'should_sync' })
  const sent = { body: { id: 3691343236, tex: 0, pat: 0, mask: 0, dye: '(none,none)' }, wing: { id: 2245279351, tex: 0, pat: 0, mask: 0, dye: '(none,none)' },
    hat: { id: 7, tex: 0, pat: 0, mask: 0, dye: '(none,none)' }, toolbelt: [2035109393], toolbeltSlot: 0, height: 0.5, scale: 1, voice: 2, attitude: 0, seed: 3, refreshversion: 4 }
  const set = (await call('/account/set_outfit', { headers: as, body: { outfit: sent } })).json
  assert.equal(set.result, 'ok'); assert.equal(set.outfit, undefined)
  assert.equal(set.set_outfit.body.id, 3691343236); assert.equal(set.set_outfit.wing.id, 2245279351)
  assert.deepEqual(set.set_outfit.hat, { id: 7 }); assert.deepEqual(set.set_outfit.prop, { id: 0 }); assert.deepEqual(set.set_outfit.arms, { id: 0 })
  assert.equal(set.set_outfit.refreshVersion, 4); assert.equal(set.set_outfit.voice, 2); assert.equal(set.set_outfit.seed, 3)
  assert.equal(set.set_outfit.height, 0.5); assert.equal(set.set_outfit.attitude, '0'); assert.equal(set.set_outfit.wing_count, 299)
  const got = (await call('/account/get_outfit', { headers: as })).json
  assert.equal(got.result, 'ok'); assert.deepEqual(got.set_outfit.wing, { id: 2245279351 }); assert.equal(got.set_outfit.wing_count, 299)
  const legacy = (await call('/account/set_outfit', { headers: as, body: { set_outfit: { wing: { id: 9 } } } })).json
  assert.equal(legacy.result, 'ok'); assert.equal(legacy.set_outfit.wing.id, 9)

  // every outfit/constellation item is unlocked; the captured response has no unlocks_version
  const un = (await call('/account/get_unlocks', { headers: as })).json
  assert.equal(un.unlocks_version, undefined)
  assert.equal(un.unlocks.length, JSON.parse(readFileSync(new URL('../unlocks.json', import.meta.url))).length)
  assert.equal(un.unlocks_total_count, un.unlocks.length)
  assert.ok(un.unlocks.some(x => x.name === 'CharSkyKid_Body_Ghost' && x.ack === true))
  // a fresh login still shows the fixed defaults
  const a2 = await webLogin('alice', 'secret12')
  assert.deepEqual((await call('/account/get_currency', { headers: { 'x-session-token': a2.session } })).json.currency, { candles: 9999, heart: 520, prestige: 920 })

  // Local login is refused even with the key issued by a real web login (no guest/resume bypass)
  const local = await call('/account/auth/login', { body: { type: 'Local', user: a2.authinfo.user, device: a2.authinfo.device, key: a2.authinfo.key } })
  assert.equal(local.status, 403); assert.equal(local.json.result, 'invalid')

  // invite flow: carol invites, alice accepts
  const c = await webLogin('carol', 'secret12'), cs = { 'x-session-token': c.session }
  const tok = (await call('/account/create_invite', { headers: cs, body: {} })).json.invite_token_id
  const acc = (await call('/account/accept_invite', { headers: { 'x-session-token': (await webLogin('alice', 'secret12')).session }, body: { token_id: tok } })).json
  assert.equal(acc.invite_accepted, true); assert.equal(acc.invite_friend_id, id('carol'))
  assert.equal(acc.update_friends.length, 2); assert.equal(acc.set_friend_count, 2)
  assert.equal((await admin('GET', 'state')).json.friends.length, 2)
  // console removes the friendship / user
  await admin('DELETE', 'friend', { a: id('alice'), b: id('carol') })
  assert.equal((await admin('GET', 'state')).json.friends.length, 1)
  await admin('DELETE', 'user', { id: id('bob') })
  assert.equal((await admin('GET', 'state')).json.friends.length, 0)
})

test('default old account: CandleSpace (Home) default, all maps, persisted userdata/status unlocks/stats', async () => {
  assert.equal((await admin('POST', 'user', { name: 'olduser', password: 'secret12' })).status, 200)
  const { users } = (await admin('GET', 'state')).json
  const uid = users.find(u => u.name === 'olduser').id
  const login = await webLogin('olduser', 'secret12'), as = { 'x-session-token': login.session }
  assert.equal(login.id, uid)

  // default status unlocks: onboarding finished + all six realm portals, no version field
  const su = (await call('/service/status/api/v1/get_unlocks', { headers: as })).json
  assert.equal(su.status_unlocks_version, undefined)
  assert.equal(su.status_unlocks_total_count, STATUS_UNLOCKS.length)
  const names = su.status_unlocks.map(x => x.name)
  for (const n of STATUS_UNLOCKS) assert.ok(names.includes(n), n)
  assert.ok(su.status_unlocks.every(x => x.type === 'level' && x.ack === true && x.unlocked_at > 0))
  // add_unlock writes a server timestamp (response echoes 0) and repeated names update instead of duplicating
  const added = (await call('/service/status/api/v1/add_unlock', { headers: as, body: { name: 'first_loaded_TestLevel', ack: false } })).json
  assert.deepEqual(added, { result: 'ok', update_status_unlocks: [{ name: 'first_loaded_TestLevel', type: 'level', ack: false, unlocked_at: 0 }] })
  const su2 = (await call('/service/status/api/v1/get_unlocks', { headers: as })).json
  assert.equal(su2.status_unlocks_total_count, STATUS_UNLOCKS.length + 1)
  const item = su2.status_unlocks.find(x => x.name === 'first_loaded_TestLevel')
  assert.equal(item.ack, false); assert.equal(item.type, 'level'); assert.ok(item.unlocked_at > 0)
  await call('/service/status/api/v1/add_unlock', { headers: as, body: { name: 'first_loaded_TestLevel', ack: true } })
  const su3 = (await call('/service/status/api/v1/get_unlocks', { headers: as })).json
  assert.equal(su3.status_unlocks_total_count, STATUS_UNLOCKS.length + 1)
  assert.equal(su3.status_unlocks.filter(x => x.name === 'first_loaded_TestLevel').length, 1)
  assert.equal(su3.status_unlocks.find(x => x.name === 'first_loaded_TestLevel').ack, true)
  assert.equal(su3.status_unlocks.find(x => x.name === 'first_loaded_TestLevel').unlocked_at, item.unlocked_at)
  assert.equal((await call('/service/status/api/v1/add_unlock', { headers: as, body: { name: '' } })).status, 400)

  // first userdata call (time=0) returns the server preset old-account data with time>0 (client ignores data when time<=local)
  const ud0 = (await call('/account/userdata', { headers: as, body: { time: 0, version: 3, data: 'ignored' } })).json.userdata
  assert.ok(Number.isInteger(ud0.time) && ud0.time > 0); assert.equal(ud0.version, 3); assert.equal(Buffer.from(ud0.data, 'base64').toString().endsWith('\0'), false)
  const raw0 = Buffer.from(ud0.data, 'base64').toString('utf8')
  const d0 = JSON.parse(raw0)
  assert.equal(raw0, JSON.stringify(Object.fromEntries(Object.keys(d0).sort().map(k => [k, d0[k]]))))
  assert.equal(d0.misc.preferredHomeLevel, 1); assert.equal(d0.misc.submitTutorialEvents, true)
  assert.equal(d0.tutorial.lastTeleportHomeTime, 2187878272); assert.equal(d0.tutorial.lastJoinRandomGameTime, 2187878272)
  assert.equal(d0.menu.emote_groups[0].name, 'Favorites'); assert.deepEqual(d0.menu.emote_groups[0].emotes[0], { id: 2253933824, level: 1, type: 1 })
  assert.deepEqual(d0.achievements.daily_quests_activated, [false, false, false, false])

  // time>0 accepts client data (with trailing NUL), stores/returns time/version, canonicalizes keys, and accepts an equal-time update
  const enc = obj => Buffer.from(JSON.stringify(obj) + '\0').toString('base64')
  const ud1 = (await call('/account/userdata', { headers: as, body: { time: 1797484244, version: 3, data: enc({ b: { z: 2, y: 3 }, a: 1 }) } })).json.userdata
  assert.equal(ud1.time, 1797484244); assert.equal(ud1.version, 3)
  assert.deepEqual(decodeUserdata(ud1.data), { a: 1, b: { y: 3, z: 2 } })
  const raw1 = Buffer.from(ud1.data, 'base64').toString('utf8')
  assert.ok(raw1.startsWith('{"a":1,"b":{"y":3,"z":2}}'))
  const ud2 = (await call('/account/userdata', { headers: as, body: { time: 1797484244, version: 3, data: enc({ elder_item_ids: [1, 2], misc: { preferredHomeLevel: 1 } }) } })).json.userdata
  assert.equal(ud2.time, 1797484244); assert.equal(ud2.version, 3)
  const back = (await call('/account/userdata', { headers: as, body: { time: 0, version: 3, data: ud0.data } })).json.userdata
  assert.equal(back.time, ud2.time); assert.equal(back.version, ud2.version)
  assert.deepEqual(decodeUserdata(back.data), { elder_item_ids: [1, 2], misc: { preferredHomeLevel: 1 } })
  assert.equal((await call('/account/userdata', { headers: as, body: { time: 10, version: 3, data: '!!!' } })).status, 400)
  assert.equal((await call('/account/userdata', { headers: as, body: { time: 10, version: 3, data: enc([1, 2]) } })).status, 400)

  // achievement stats: initial empty, set merges by type and stamps update, persisted on get
  assert.deepEqual((await call('/account/get_achievement_stats', { headers: as })).json, { achievement_stats: [] })
  const st1 = (await call('/account/set_achievement_stats', { headers: as, body: { achievement_stats: [{ type: 'cape_change_count', value: 1 }, { type: 'highest_flight_altitude', value: 14.5 }] } })).json.achievement_stats
  assert.deepEqual(st1.map(x => [x.type, x.value]), [['cape_change_count', 1], ['highest_flight_altitude', 14.5]])
  assert.ok(st1.every(x => Number.isInteger(x.update) && x.update > 0))
  const st2 = (await call('/account/set_achievement_stats', { headers: as, body: { achievement_stats: [{ type: 'highest_flight_altitude', value: 15.25 }, { type: 'fly_continuously_1_minute_count', value: 1 }] } })).json.achievement_stats
  assert.equal(st2.length, 3); assert.equal(st2.find(x => x.type === 'highest_flight_altitude').value, 15.25)
  const stg = (await call('/account/get_achievement_stats', { headers: as })).json.achievement_stats
  assert.equal(stg.length, 3); assert.equal(stg.find(x => x.type === 'highest_flight_altitude').value, 15.25)

  // forge rates: 9 entries, ack only wax and persist
  const fr = (await call('/account/get_forge_rates', { headers: as })).json.forge_rates
  assert.equal(fr.length, 9); assert.equal(fr[0].source_type, 'wax'); assert.equal(fr[0].reset_acknowledged, false)
  const ack = (await call('/account/ack_forge_rate_reset', { headers: as, body: { currency: 'wax' } })).json
  assert.equal(ack.result, 'ok'); assert.equal(ack.update_forge_rates.length, 1); assert.equal(ack.update_forge_rates[0].reset_acknowledged, true)
  const fr2 = (await call('/account/get_forge_rates', { headers: as })).json.forge_rates
  assert.equal(fr2.find(x => x.source_type === 'wax').reset_acknowledged, true)
  assert.equal(fr2.filter(x => x.reset_acknowledged).length, 1)
})

test('captured service and static shapes', async () => {
  const login = await webLogin('olduser', 'secret12'), as = { 'x-session-token': login.session }
  assert.equal((await call('/account/get_latest_build_version', { method: 'GET' })).json.latest_build_version, 433304)
  const vars = (await call('/account/get_vars', { method: 'GET' })).json.vars
  assert.equal(typeof vars, 'object'); assert.equal(vars.chat_server_enabled, 1)
  const motd = (await call('/account/get_motd', { method: 'GET' })).json
  assert.equal(motd.motd_version, 433304); assert.ok(Array.isArray(motd.motd_buttons)); assert.ok(motd.motd_timestamp > 0)
  assert.deepEqual((await call('/account/device_capabilities/lookup', { headers: as })).json, { device_capabilities: null })
  assert.deepEqual((await call('/account/support/has_reply', { headers: as })).json, { result: 'ok', has_reply: false })
  assert.deepEqual((await call('/account/get_blocked_friends', { headers: as })).json, { set_blocked_friends: {} })
  const token = (await call('/service/auth/api/v1/token', { headers: as })).json
  assert.equal(token.host, 'live.sky.resources.cdn.thatgamecompany.com'); assert.equal(token.prefix, ''); assert.equal(token.status, 'OK'); assert.equal(token.token, login.session)
  const watch = (await call('/starwatch/auth/api/v1/auth', { headers: as })).json
  assert.equal(watch.starwatchSessionId, login.session); assert.equal(watch.isJwt, false); assert.ok(watch.mqtt && watch.settings && watch.acls && watch.serverTime)
  assert.deepEqual((await call('/account/get_collectibles', { headers: as })).json.collectibles.map(x => x.id), ['flame', 'home', 'normal', 'presence', 'sit', 'skykid'])
  const wb = (await call('/account/wing_buffs/get', { headers: as })).json
  assert.equal(wb.result, 'ok'); assert.equal(wb.wing_buffs.length, 299)
  assert.equal(new Set(wb.wing_buffs.map(x => x.name)).size, 299)
  assert.ok(wb.wing_buffs.every(x => typeof x.name === 'string' && !x.name.startsWith('s_') && x.collected === true && x.deposited === false && x.last_conversion === 0 && x.deposit_id === 0))
  assert.deepEqual(Object.keys(wb.wing_buffs[0]).sort(), ['collected', 'deposit_id', 'deposited', 'last_conversion', 'name'])
  assert.deepEqual((await call('/account/get_app_badge_number', { headers: as })).json, { set_app_badge_number: 0 })
  assert.deepEqual((await call('/account/buff/get_buff_defs', { headers: as })).json, { get_buff_defs: [] })
  const buffs = (await call('/account/buff/get_buffs1', { headers: as })).json
  assert.deepEqual(buffs.get_buffs, []); assert.match(buffs.get_buffs_sign, /^[0-9a-f]{64}$/)
  assert.deepEqual((await call('/account/get_checkpoints', { headers: as })).json, { checkpoints: [] })
  assert.deepEqual((await call('/account/get_surveys', { headers: as })).json.surveys[0].id, 'season_32_end')
  assert.deepEqual((await call('/account/get_invites', { headers: as })).json, { invites: [] })
  assert.deepEqual((await call('/account/get_shop', { headers: as })).json, { get_shop: [[]] })
  assert.deepEqual((await call('/account/get_pending_messages', { headers: as })).json, { set_sent_messages: [], set_recvd_messages: [] })
  assert.deepEqual((await call('/account/consumable/get_consumables1', { headers: as })).json, { get_consumables: [] })
  assert.deepEqual((await call('/account/lootboxes/get', { headers: as })).json, { get_lootboxes: [] })
  assert.deepEqual((await call('/account/get_generic_shops', { headers: as })).json, { generic_shop_defs: [] })
  assert.deepEqual((await call('/account/get_external_friends', { headers: as })).json, { external_account_friends: [] })
  assert.deepEqual((await call('/account/serendipity/get', { headers: as })).json, { serendipity_matches: [] })
  assert.deepEqual((await call('/account/star/get', { headers: as })).json, { get_star_tag_defs: [], star_tag_links: [] })
  assert.deepEqual((await call('/service/relationship/api/v1/free_gifts/get_pending', { headers: as })).json, { set_sent_free_gifts: [], set_recvd_free_gifts: [] })
  assert.deepEqual((await call('/account/get_map_defs', { headers: as })).json, { get_map_defs: [] })
  assert.deepEqual((await call('/account/get_video_defs', { headers: as })).json, { video_defs: [], video_schedule: [] })
  assert.deepEqual((await call('/account/get_radiance_spawn_defs', { headers: as })).json, { radiance_spawn_defs: [] })
  assert.deepEqual((await call('/account/set_device_token', { headers: as, body: {} })).json, {})
  assert.deepEqual((await call('/account/remote_config/upload', { headers: as, body: {} })).json, { result: 'ok' })
  assert.deepEqual((await call('/account/set_joinable', { headers: as, body: { joinable: true } })).json, { joinable: true })
  assert.deepEqual((await call('/account/set_joinable', { headers: as, body: { joinable: false } })).json, { joinable: false })
  assert.deepEqual((await call('/account/get_relationship_abilities', { headers: as })).json, { relationship_defs: [] })
  const ev = (await call('/account/get_event_schedule', { headers: as })).json.event_schedule
  assert.equal(typeof ev.server_time, 'number'); assert.equal(ev.base_time, 1587366000); assert.ok(ev.valid_until > ev.server_time); assert.deepEqual(ev.events, [])
  assert.deepEqual((await call('/account/get_account_world_quests', { headers: as })).json, { set_world_quests: [] })
  const iap = (await call('/account/iaplist', { headers: as })).json
  assert.deepEqual(iap, { iap_list: [], purchased_non_consumables: [], unfulfilled_purchases: [], commerce_gift_count: 0 })
  const shops = (await call('/account/get_spirit_shops', { headers: as })).json
  assert.equal(shops.spirit_shops_version, 433153); assert.equal(shops.spirit_shops_total_count, 0); assert.deepEqual(shops.spirit_shops, [])
  assert.deepEqual((await call('/account/get_event_currency_defs', { headers: as })).json, { event_currency_defs: [] })
  const infr = (await call('/service/infraction/api/v1/get_infractions_status_decorated', { headers: as })).json
  assert.deepEqual(infr, { status: 'OK', access_status: null })
  assert.deepEqual((await call('/service/status/api/v1/get_player_profile', { headers: as })).json, { personality_type: 0 })
  assert.deepEqual((await call('/account/quest/get_quest_defs', { headers: as })).json, { get_quest_defs: [] })
  assert.deepEqual((await call('/account/trust/get_trust_activity_defs', { headers: as })).json, { get_trust_activity_defs: [] })
  assert.deepEqual((await call('/account/trust/get_trust_tier_defs', { headers: as })).json, { get_trust_tier_defs: [] })
  assert.equal((await call('/account/trust/get_trust_group_defs', { headers: as })).json.get_trust_group_defs.length, 9)
  assert.deepEqual((await call('/account/get_reward_rotation_defs', { headers: as })).json, { get_reward_rotation_defs: [] })
  assert.deepEqual((await call('/service/relationship/api/v1/get_all_friend_gist', { headers: as })).json, { result: 'success', friends: [] })
  assert.deepEqual((await call('/service/relationship/api/v1/get_follower_count', { headers: as })).json, { count: 0 })
  const pQuest = (await call('/service/quest/api/v1/get_player_quests', { headers: as })).json
  assert.deepEqual(pQuest, { active: [], canceled: [], collected: [], failed: [], inactive: [], succeeded: [], suspended: [] })
  assert.equal((await call('/service/quest/api/v1/get_quest_schedule', { headers: as })).json.quest_schedule.length, 8)
  const prev = (await call('/service/quest/api/v1/check_for_previous_completion', { headers: as, body: { quest_names: ['a', 'b'] } })).json
  assert.deepEqual(prev.results, [{ quest_name: 'a', previously_completed: false, completed_today: false }, { quest_name: 'b', previously_completed: false, completed_today: false }])
  assert.deepEqual((await call('/service/quest/api/v1/get_player_quests_by_name', { headers: as, body: {} })).json, { results: {} })
  const trust = (await call('/service/trust/api/v1/get', { headers: as, body: { npcs: ['questap20'] } })).json
  assert.equal(trust.players.length, 0); assert.equal(trust.npcs.length, 1)
  assert.deepEqual(Object.keys(trust.npcs[0]).sort(), ['created_at', 'target_npc', 'tier', 'updated_at', 'xp'])
  assert.deepEqual(trust.npcs[0].target_npc, 'questap20'); assert.equal(trust.npcs[0].tier, 1); assert.equal(trust.npcs[0].xp, 0)
  const msgs = (await call('/service/message/api/v2/get_all', { headers: as })).json
  assert.deepEqual(msgs, { status: 'OK', messages: [] })
  assert.deepEqual((await call('/service/message/api/v1/get', { headers: as, body: {} })).json, { status: 'OK', update_messages: [] })
  const recv = (await call('/service/message/api/v1/mark_received', { headers: as, body: { messages: [{ id: 'abc' }] } })).json
  assert.equal(recv.status, 'OK'); assert.equal(recv.messages[0].payload.headers.id, 'abc'); assert.ok(recv.messages[0].payload.headers.received_at > 0)
  const seen = (await call('/service/message/api/v1/mark_seen', { headers: as, body: { messages: [{ id: 'abc' }] } })).json
  assert.equal(seen.status, 'OK'); assert.equal(seen.messages[0].payload.headers.id, 'abc'); assert.ok(seen.messages[0].payload.headers.seen_at > 0)
  const pick = (await call('/account/get_level_pickups', { headers: as, body: { level: 1509719447 } })).json
  assert.equal(pick.level, 1509719447); assert.deepEqual(pick.pickups, []); assert.deepEqual(pick.global_pickups, []); assert.ok(Array.isArray(pick.pickup_emitters))
})

test('room hand-off and unknown endpoints', async () => {
  const s = (await webLogin('alice', 'secret12')).session
  const handoff = (await call('/account/join_random_game', { headers: { 'x-session-token': s }, body: {} })).json
  const r = handoff.move_to_game
  assert.equal(r.public_ip, '127.0.0.1'); assert.equal(r.port, 19133)
  assert.equal(handoff.uri, '127.0.0.1:19133')
  assert.equal(handoff.sig, r.sig); assert.equal(handoff.move_to_prev_game.sig, r.sig)
  assert.match(r.sig, /^[0-9a-f]{64}$/) // the client sscanf's 32 bytes from it and sends them as the UDP join token
  assert.match(handoff.signature, /^[0-9a-f]{64}$/); assert.equal(handoff.ps_only, false)
  const prev = (await call('/account/find_previous_or_empty', { headers: { 'x-session-token': s }, body: {} })).json
  assert.equal(prev.uri, '127.0.0.1:19133'); assert.equal(typeof prev.move_ts, 'number'); assert.equal(prev.platform_filter, 0)
  assert.equal(prev.ps_only, false); assert.match(prev.sig, /^[0-9a-f]{64}$/); assert.match(prev.signature, /^[0-9a-f]{64}$/)
  assert.equal(prev.move_to_game, undefined)
  assert.deepEqual((await call('/account/get_shop', { headers: { 'x-session-token': s } })).json.get_shop, [[]])
  assert.equal((await call('/nope', { method: 'GET' })).status, 404)
})

test('password change / delete revoke sessions and the udp token', async () => {
  await admin('POST', 'user', { name: 'erin', password: 'secret12' })
  const e = await webLogin('erin', 'secret12'), es = { 'x-session-token': e.session }
  const sig = async h => (await call('/account/join_random_game', { headers: h, body: {} })).json.move_to_game.sig
  const sig1 = await sig(es)
  assert.equal(await sig(es), sig1) // stable while logged in
  await admin('POST', 'password', { id: e.id, password: 'another-secret' })
  assert.equal((await call('/account/get_currency', { headers: es })).status, 401)
  assert.equal((await call('/account/auth/login', { body: { type: 'Local', user: e.authinfo.user, key: e.authinfo.key } })).status, 403)
  assert.equal((await admin('POST', 'password', { id: e.id, password: 'x'.repeat(129) })).status, 400)
  const e2 = await webLogin('erin', 'another-secret')
  assert.notEqual(await sig({ 'x-session-token': e2.session }), sig1)
})

test('console ids cannot reach Object.prototype', async () => {
  assert.equal((await admin('POST', 'password', { id: 'constructor', password: 'secret12' })).status, 400)
  assert.equal((await admin('POST', 'friend', { a: '__proto__', b: 'constructor' })).status, 400)
})

test('admin rejects non-JSON posts; lockout ignores name case', async () => {
  const auth = { authorization: 'Basic ' + Buffer.from('a:adminpassword').toString('base64') }
  assert.equal((await call('/admin/api/user', { headers: { ...auth, 'content-type': 'text/plain' }, body: { name: 'evil', password: 'secret12' } })).status, 415)
  await admin('POST', 'user', { name: 'Dave', password: 'secret12' })
  for (const n of ['dave', 'DAVE', 'Dave', 'dAve', 'daVe']) assert.equal(await webLogin(n, 'bad'), null)
  assert.equal(await webLogin('dave', 'secret12'), null) // locked even with the right password
})

test('admin brute force is locked out', async () => {
  const bad = { authorization: 'Basic ' + Buffer.from('a:wrong-password').toString('base64') }
  for (let i = 0; i < 10; i++) assert.equal((await call('/admin/api/state', { method: 'GET', headers: bad })).status, 401)
  assert.equal((await admin('GET', 'state')).status, 429) // locked even with the right password
})
test('one address cannot burn unlimited scrypt on guesses', async () => {
  for (let i = 0; i < 30; i++) await webLogin('nobody' + i, 'whatever')
  assert.equal(await webLogin('alice', 'secret12'), null)
})
test('a malformed request target cannot crash the server', async () => {
  const { connect } = await import('node:net')
  const raw = target => new Promise(resolve => {
    const s = connect(server.address().port, '127.0.0.1', () => s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`))
    let out = ''
    s.on('data', d => { out += d }).on('close', () => resolve(out.split('\r\n')[0])).on('error', () => resolve('error'))
  })
  assert.match(await raw('//'), / (400|404) /)
  assert.match(await raw('//x/y'), / (400|404) /)
  assert.equal((await call('/healthz', { method: 'GET' })).status, 200) // still alive
})

test('with SKY_TRUST_PROXY the lockout follows the forwarded address, not the proxy', async () => {
  const attempt = (ip, password) => fetch(base + '/account/auth/sky_signin', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': `6.6.6.6, ${ip}` }, // only the last entry is trusted
    body: new URLSearchParams({ username: 'alice', password }) }).then(r => r.status)
  for (let i = 0; i < 5; i++) assert.equal(await attempt('203.0.113.9', 'wrong'), 401)
  assert.equal(await attempt('203.0.113.9', 'secret12'), 401) // that address is locked ...
  assert.equal(await attempt('203.0.113.10', 'secret12'), 302) // ... a different client behind the same proxy is not
})

test('console rejects non-string user names', async () => {
  // own forwarded address: the earlier brute-force test left 127.0.0.1 locked out of the console
  const headers = { authorization: 'Basic ' + Buffer.from('a:adminpassword').toString('base64'), 'x-forwarded-for': '203.0.113.50' }
  assert.equal((await call('/admin/api/user', { headers, body: { name: ['mallory'], password: 'secret12' } })).status, 400)
  assert.equal((await call('/admin/api/friend', { headers, body: { a: ['x'], b: 'x' } })).status, 400)
  assert.ok(!(await call('/admin/api/state', { method: 'GET', headers })).json.users.some(u => u.name === 'mallory'))
})
test.after(() => { server.close(); setTimeout(() => process.exit(0), 50) })
