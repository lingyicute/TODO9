import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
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
  return r.json && { ...r.json, id: red.json.id }
}

test('admin needs password; no self-registration', async () => {
  assert.equal((await call('/admin/api/state', { method: 'GET' })).status, 401)
  assert.equal((await call('/account/auth/password_register', { body: { username: 'x', password: 'secret12' } })).status, 401)
  assert.equal((await call('/account/auth/create', { body: {} })).status, 401)
})

test('console creates users, login, fixed candles/wings, friends', async () => {
  for (const n of ['alice', 'bob', 'carol']) assert.equal((await admin('POST', 'user', { name: n, password: 'secret12' })).status, 200)
  const { users } = (await admin('GET', 'state')).json
  const id = n => users.find(u => u.name === n).id
  assert.equal(await webLogin('alice', 'wrong'), null)
  const a = await webLogin('alice', 'secret12')
  await webLogin('bob', 'secret12') // bob must be online for the friends list checks below
  assert.equal(a.result, 'success'); assert.match(a.session, /^[0-9a-f]{32}$/); assert.equal(a.access_token, a.session)
  const as = { 'x-session-token': a.session }
  assert.equal((await call('/account/get_friends', { headers: as })).json.friends.length, 0)

  await admin('POST', 'friend', { a: id('alice'), b: id('bob') })
  const fr = (await call('/account/get_friends', { headers: as })).json
  assert.deepEqual(fr.friends.map(f => f.friend_id), [id('bob')])
  assert.equal(fr.friends[0].nickname, 'bob')
  assert.equal((await call('/account/get_online_friends', { headers: as })).json.online_friends.length, 1)

  // candles are always 520 and never saved; wings always 299
  await call('/account/add_currency', { headers: as, body: { currency_type: 'candles', amount: 99 } })
  assert.equal((await call('/account/get_currency', { headers: as })).json.currency.candles, 520)
  await call('/account/set_outfit', { headers: as, body: { set_outfit: { wing_count: 3, hat: { id: 5 } } } })
  const o = (await call('/account/get_outfit', { headers: as })).json.outfit
  assert.equal(o.wing_count, 299); assert.equal(o.hat.id, 5)
  // every outfit is unlocked: {name, ack} entries, names = OutfitDefs names
  const un = (await call('/account/get_unlocks', { headers: as })).json
  assert.ok(un.unlocks.some(x => x.name === 'CharSkyKid_Body_Ghost' && x.ack === true)); assert.equal(un.unlocks_total_count, un.unlocks.length)
  // a fresh login still shows 520
  const a2 = await webLogin('alice', 'secret12')
  assert.equal((await call('/account/get_currency', { headers: { 'x-session-token': a2.session } })).json.currency.candles, 520)

  // returning device (type Local + issued key) works, wrong key does not
  assert.equal((await call('/account/auth/login', { body: { type: 'Local', user: a2.authinfo.user, key: a2.authinfo.key } })).json.result, 'success')
  assert.equal((await call('/account/auth/login', { body: { type: 'Local', user: a2.authinfo.user, key: '00'.repeat(32) } })).status, 401)

  // invite flow: carol invites, alice accepts
  const c = await webLogin('carol', 'secret12'), cs = { 'x-session-token': c.session }
  const tok = (await call('/account/create_invite', { headers: cs, body: {} })).json.invite_token_id
  const acc = (await call('/account/accept_invite', { headers: { 'x-session-token': (await webLogin('alice', 'secret12')).session }, body: { token_id: tok } })).json
  assert.equal(acc.invite_accepted, true); assert.equal(acc.invite_friend_id, id('carol'))
  assert.equal((await admin('GET', 'state')).json.friends.length, 2)
  // console removes the friendship / user
  await admin('DELETE', 'friend', { a: id('alice'), b: id('carol') })
  assert.equal((await admin('GET', 'state')).json.friends.length, 1)
  await admin('DELETE', 'user', { id: id('bob') })
  assert.equal((await admin('GET', 'state')).json.friends.length, 0)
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

test('room hand-off and unknown endpoints', async () => {
  const s = (await webLogin('alice', 'secret12')).session
  const handoff = (await call('/account/join_random_game', { headers: { 'x-session-token': s }, body: {} })).json
  const r = handoff.move_to_game
  assert.equal(r.public_ip, '127.0.0.1'); assert.equal(r.port, 19133)
  assert.equal(handoff.uri, '127.0.0.1:19133')
  assert.equal(handoff.sig, r.sig)
  assert.match(r.sig, /^[0-9a-f]{64}$/) // the client sscanf's 32 bytes from it and sends them as the UDP join token
  const prev = (await call('/account/find_previous_or_empty', { headers: { 'x-session-token': s }, body: {} })).json
  assert.equal(prev.uri, '127.0.0.1:19133'); assert.equal(typeof prev.move_ts, 'number'); assert.equal(prev.platform_filter, 0)
  assert.deepEqual((await call('/account/get_shop', { headers: { 'x-session-token': s } })).json.get_shop, [])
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
  assert.equal((await call('/account/auth/login', { body: { type: 'Local', user: e.authinfo.user, key: e.authinfo.key } })).status, 401)
  assert.equal((await admin('POST', 'password', { id: e.id, password: 'x'.repeat(129) })).status, 400)
  const e2 = await webLogin('erin', 'another-secret')
  assert.notEqual(await sig({ 'x-session-token': e2.session }), sig1)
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
