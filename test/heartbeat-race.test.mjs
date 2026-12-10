// Execute the shipped heartbeat with explicit memory-only Vue, client, clock
// and visibility capabilities. No SDK, browser, endpoint or wallet is started.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {createContext, SourceTextModule, SyntheticModule} from 'node:vm'

const source = readFileSync(new URL('../src/core/chain.ts', import.meta.url), 'utf8')
const alpha = 'http://alpha.invalid/rpc', beta = 'http://beta.invalid/rpc'
const settle = async () => {for (let i = 0; i < 12; i++) await Promise.resolve()}
const hashAt = number => '0x' + BigInt(number).toString(16).padStart(64, '0')

async function fixture(options = {}) {
  const requests = [], clients = [], watches = [], timers = [], events = new Map()
  const prefs = {refresh: options.refresh ?? 15}
  const endpoint = {rpc: alpha, chainId: 1, health: 'ok'}, document = {hidden: false,
    addEventListener(name, callback) {if (!events.has(name)) events.set(name, []); events.get(name).push(callback)}}
  let clock = 1000, onClient = null, throwClient = false
  const context = createContext({Date: {now: () => clock}, document,
    clearTimeout(id) {if (timers[id]) timers[id].cancelled = true},
    window: {setTimeout(callback, milliseconds) {const id = timers.length; timers.push({id, callback, milliseconds, cancelled: false, fired: false}); return id}}})
  const request = (kind, params, client) => {
    let resolve, reject
    const promise = new Promise((yes, no) => {resolve = yes; reject = no})
    requests.push({kind, params, client, resolve, reject}); return promise
  }
  const dependencies = {
    vue: {reactive: value => value, watch: (get, callback, options) => watches.push({get, callback, options})},
    './prefs': {prefs},
    './endpoint': {endpoint, reachable: {get value() {return endpoint.health === 'ok'}}},
    '@zvm/web/evm': {publicClient(chainId) {
      const client = {chainId, rpc: endpoint.rpc}; clients.push(client)
      if (onClient) onClient()
      if (throwClient) {throwClient = false; throw new Error('Memory client creation failed')}
      return {getBlock: params => request('block', params, client)}
    }},
  }
  const module = new SourceTextModule(stripTypeScriptTypes(source, {mode: 'strip'}) + '\nexport {poll};', {context})
  await module.link(name => {
    const values = dependencies[name]; assert.ok(values, 'Only declared heartbeat capabilities may be linked: ' + name)
    return new SyntheticModule(Object.keys(values), function() {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value)
    }, {context})
  })
  await module.evaluate({timeout: 5000})
  const api = module.namespace
  const block = async (index, number, timestamp = BigInt(number) * 15n, fee = 2n, hash = hashAt(number)) => {
    assert.equal(requests[index].kind, 'block')
    requests[index].resolve({number: BigInt(number), timestamp: BigInt(timestamp), baseFeePerGas: fee, hash, parentHash: hashAt(Math.max(0, number - 1))})
    await settle()
  }
  return {api, endpoint, document, requests, clients, watches, timers, events, block,
    activeTimers() {return timers.filter(row => !row.cancelled && !row.fired)},
    fire(row) {row.fired = true; return row.callback()},
    preference(value) {const old = prefs.refresh; prefs.refresh = value; if (old !== value) return watches[0].callback(value, old)},
    change(values) {
      const snapshot = get => {const value = get(); return Array.isArray(value) ? Array.from(value) : value}
      const before = watches.map(row => snapshot(row.get)); Object.assign(endpoint, values)
      return watches.map((row, index) => {
        const next = snapshot(row.get), old = before[index]
        const changed = Array.isArray(next) ? next.length !== old.length || next.some((value, i) => !Object.is(value, old[i])) : !Object.is(next, old)
        if (changed) return row.callback(next, old)
      }).filter(value => value !== undefined)
    },
    time(value) {clock = value}, reenter(callback) {onClient = callback}, failClient() {throwClient = true},
    async reject(index, value = new Error('Memory read failed')) {requests[index].reject(value); await settle()},
    visible(hidden) {document.hidden = hidden; for (const callback of events.get('visibilitychange') ?? []) callback()},
    async tip(number, timestamp = BigInt(number) * 15n, fee = 2n, hash = hashAt(number)) {
      const start = requests.length, pending = api.poll(); assert.equal(requests.length, start + 1)
      await block(start, number, timestamp, fee, hash); await pending
    },
  }
}

test('the current heartbeat publishes a complete latest header from one captured client request', async () => {
  const f = await fixture(), seen = []; f.api.onBlock(head => seen.push({...head})); f.time(3000); await f.tip(12, 180, 7n)
  assert.deepEqual({...f.requests[0].params}, {blockTag: 'latest', includeTransactions: false})
  assert.equal(f.clients.length, 1); assert.deepEqual(f.clients[0], {chainId: 1, rpc: alpha})
  assert.deepEqual({...f.api.chain}, {chainId: 1, head: 12, timestamp: 180, baseFee: 7n, interval: 15, landedAt: 3000, error: null})
  assert.deepEqual(seen, [{number: 12, hash: hashAt(12), parentHash: hashAt(11)}])
})
test('an unchanged hash clears the old read error and does not notify block listeners', async () => {
  const f = await fixture(), seen = []; f.api.onBlock(head => seen.push(head.number)); await f.tip(12)
  f.api.chain.error = 'Earlier error'; await f.tip(12)
  assert.equal(f.requests.length, 2); assert.equal(f.api.chain.head, 12); assert.equal(f.api.chain.error, null); assert.deepEqual(seen, [12])
})
test('a replacement at the same height emits its new hash and updates block time and base fee', async () => {
  const f = await fixture(), seen = []; f.api.onBlock(head => seen.push(head.hash))
  await f.tip(12); await f.tip(12, 181, 9n, hashAt(1200)); await f.tip(12, 181, 9n, hashAt(1200))
  assert.deepEqual(seen, [hashAt(12), hashAt(1200)])
  assert.equal(f.api.chain.head, 12); assert.equal(f.api.chain.timestamp, 181); assert.equal(f.api.chain.baseFee, 9n)
  assert.equal(f.api.chain.interval, 15)
})
test('repeated timer or focus polls share one complete current read', async () => {
  const f = await fixture(), pending = f.api.poll()
  for (let i = 0; i < 100; i++) assert.equal(f.api.poll(), pending)
  assert.equal(f.requests.length, 1); await f.block(0, 12); await pending
  await f.tip(12); assert.equal(f.requests.length, 2)
})
test('client creation cannot reenter the same heartbeat and start a duplicate read', async () => {
  const f = await fixture(); f.reenter(() => f.api.poll()); const pending = f.api.poll()
  assert.equal(f.clients.length, 1); assert.equal(f.requests.length, 1)
  await f.block(0, 12); await pending
})
test('a late old-endpoint block cannot replace a newer accepted block', async () => {
  const f = await fixture(), seen = []; f.api.onBlock(head => seen.push(head.number)); const old = f.api.poll()
  const [next] = f.change({rpc: beta, chainId: 2}); await f.block(1, 20, 300, 9n); await next
  await f.block(0, 10, 150, 1n); await old
  assert.equal(f.requests.length, 2); assert.equal(f.api.chain.chainId, 2)
  assert.equal(f.api.chain.head, 20); assert.equal(f.api.chain.timestamp, 300); assert.equal(f.api.chain.baseFee, 9n); assert.deepEqual(seen, [20])
})
test('an old block failure cannot overwrite the new endpoint success', async () => {
  const f = await fixture(), old = f.api.poll()
  const [next] = f.change({rpc: beta, chainId: 2}); await f.block(1, 20); await next; await f.reject(0); await old
  assert.equal(f.api.chain.error, null); assert.equal(f.api.chain.head, 20)
})
test('an old finally cannot release a newer pending read', async () => {
  const f = await fixture(), old = f.api.poll(); const [next] = f.change({rpc: beta, chainId: 2})
  await f.block(0, 10); await old; assert.equal(f.api.poll(), next); assert.equal(f.requests.length, 2)
  await f.block(1, 20); await next
})
test('an A-to-B-to-A endpoint change still refuses both older generations', async () => {
  const f = await fixture(), old = f.api.poll(); const [middle] = f.change({rpc: beta, chainId: 2}); const [last] = f.change({rpc: alpha, chainId: 1})
  await f.block(2, 30); await last
  await f.block(1, 20); await middle; await f.block(0, 10); await old
  assert.equal(f.api.chain.head, 30); assert.equal(f.api.chain.chainId, 1); assert.equal(f.requests.length, 3)
})
test('health loss clears metadata and invalidates a pending header before recovery', async () => {
  const f = await fixture(), old = f.api.poll(); f.change({health: 'checking'})
  assert.equal(f.api.chain.chainId, null); assert.equal(f.api.chain.head, null); assert.equal(f.api.chain.timestamp, null); assert.equal(f.api.chain.baseFee, null)
  await f.block(0, 10); await old; assert.equal(f.requests.length, 1)
  const [next] = f.change({health: 'ok'}); await f.block(1, 20); await next; assert.equal(f.api.chain.head, 20)
})
test('health loss also refuses a block that was already pending', async () => {
  const f = await fixture(), old = f.api.poll(); f.change({health: 'error'})
  await f.block(0, 10); await old; assert.equal(f.api.chain.head, null); assert.equal(f.api.chain.chainId, null)
})
test('a same-chain RPC change clears the old chain identity and cadence synchronously', async () => {
  const f = await fixture(); await f.tip(1, 10); await f.tip(2, 20); assert.equal(f.api.chain.interval, 13.5)
  f.time(4000); const [next] = f.change({rpc: beta})
  assert.equal(f.api.chain.chainId, null); assert.equal(f.api.chain.head, null); assert.equal(f.api.chain.interval, 15); assert.equal(f.api.chain.landedAt, 4000)
  await f.block(2, 100, 3000); await next; assert.equal(f.api.chain.interval, 15)
  assert.equal(f.watches.at(-1).options.flush, 'sync'); assert.deepEqual(Array.from(f.watches.at(-1).get()), [beta, 1, 'ok'])
})
test('a chain-id change at the same RPC invalidates the old client', async () => {
  const f = await fixture(), old = f.api.poll(); const [next] = f.change({chainId: 2})
  assert.deepEqual(f.clients[1], {chainId: 2, rpc: alpha}); await f.block(1, 20); await next; await f.block(0, 10); await old
  assert.equal(f.api.chain.chainId, 2); assert.equal(f.api.chain.head, 20)
})
test('becoming hidden refuses pending block publication until a fresh visible poll', async () => {
  const f = await fixture(); f.api.startChainPolling(); f.visible(true); await f.block(0, 10)
  assert.equal(f.api.chain.head, null); f.visible(false); await f.block(1, 20); assert.equal(f.api.chain.head, 20)
})
test('an initial block read failure stays visible and a later successful read recovers', async () => {
  const f = await fixture(), pending = f.api.poll(); await f.reject(0, {shortMessage: 'Initial block unavailable'}); await pending
  assert.equal(f.api.chain.error, 'Initial block unavailable'); await f.tip(10); assert.equal(f.api.chain.error, null)
})
test('a current block failure preserves the previous block until a successful retry', async () => {
  const f = await fixture(); await f.tip(10); const pending = f.api.poll(); await f.reject(1, new Error('Current block unavailable')); await pending
  assert.equal(f.api.chain.head, 10); assert.equal(f.api.chain.error, 'Current block unavailable'); await f.tip(11); assert.equal(f.api.chain.head, 11)
})
test('a client construction failure releases the read slot for the next poll', async () => {
  const f = await fixture(); f.failClient(); await f.api.poll(); assert.equal(f.requests.length, 0); assert.equal(f.api.chain.error, 'Memory client creation failed')
  await f.tip(10); assert.equal(f.api.chain.error, null)
})
test('the initial genesis height zero is read once and then deduplicated', async () => {
  const f = await fixture(), seen = []; f.api.onBlock(head => seen.push(head.number)); await f.tip(0, 0, 0n)
  assert.equal(f.api.chain.head, 0); assert.equal(f.api.chain.timestamp, 0); assert.equal(f.api.chain.baseFee, 0n); assert.deepEqual(seen, [0])
  const next = f.api.poll(); await f.block(1, 0); await next; assert.equal(f.requests.length, 2)
})
test('a newly read lower canonical height remains observable after a rollback', async () => {
  const f = await fixture(), seen = []; f.api.onBlock(head => seen.push(head.number)); await f.tip(12); await f.tip(10)
  assert.equal(f.api.chain.head, 10); assert.equal(f.api.chain.timestamp, 150); assert.deepEqual(seen, [12, 10])
})
test('detaching a block listener prevents subsequent notifications', async () => {
  const f = await fixture(), seen = []; const off = f.api.onBlock(head => seen.push(head.number)); await f.tip(10); off(); await f.tip(11)
  assert.deepEqual(seen, [10])
})

test('a hidden document starts no reads or timers and visible restoration reads immediately', async () => {
  const f = await fixture(); f.document.hidden = true; f.api.startChainPolling(); await settle()
  assert.equal(f.requests.length, 0); assert.equal(f.activeTimers().length, 0)
  f.visible(false); await f.block(0, 10); assert.equal(f.api.chain.head, 10)
  assert.equal(f.activeTimers()[0].milliseconds, 15_000)
})
test('polling starts once even when the timeout capability returns zero', async () => {
  const f = await fixture(); f.api.startChainPolling(); f.api.startChainPolling()
  assert.equal(f.requests.length, 1); assert.equal(f.events.get('visibilitychange').length, 1)
  await f.block(0, 10); assert.equal(f.activeTimers().length, 1); assert.equal(f.activeTimers()[0].id, 0)
})
test('cadence preserves the original exponential weighting and per-block gap', async () => {
  const f = await fixture(); await f.tip(12, 180); await f.tip(16, 300); assert.equal(f.api.chain.interval, 19.5)
  await f.tip(20, 380); assert.equal(f.api.chain.interval, 19.65)
  await f.tip(21, 500); assert.equal(f.api.chain.interval, 19.65)
  await f.tip(22, 499); assert.equal(f.api.chain.interval, 19.65)
})
test('normal preferences preserve the fifteen-second minimum, explicit periods and pause', async () => {
  for (const [refresh, expected] of [[15, 15_000], [1, 15_000], [30, 30_000], [60, 60_000], [0, null]]) {
    const f = await fixture({refresh}); f.api.startChainPolling(); await f.block(0, 10)
    assert.equal(f.activeTimers().length, expected === null ? 0 : 1)
    if (expected !== null) assert.equal(f.activeTimers()[0].milliseconds, expected)
  }
})
test('gallery override keeps ten seconds and clearing it restores the selected preference', async () => {
  const f = await fixture({refresh: 60}); f.api.setBeat(10); await f.block(0, 10)
  assert.equal(f.activeTimers()[0].milliseconds, 10_000)
  f.api.setBeat(null); await f.block(1, 10); assert.equal(f.activeTimers().length, 1)
  assert.equal(f.activeTimers()[0].milliseconds, 60_000); assert.ok(f.timers[0].cancelled)
})
test('an override survives a paused preference and null restores the pause', async () => {
  const f = await fixture({refresh: 0}); f.api.setBeat(10); await f.block(0, 10)
  assert.equal(f.activeTimers()[0].milliseconds, 10_000)
  f.api.setBeat(null); await f.block(1, 10); assert.equal(f.activeTimers().length, 0)
})
test('preference changes coalesce the current read and arm only the latest period', async () => {
  const f = await fixture(); const pending = f.api.refreshNow(); f.preference(60); f.preference(30)
  assert.equal(f.requests.length, 1); await f.block(0, 10); await pending
  assert.equal(f.activeTimers().length, 1); assert.equal(f.activeTimers()[0].milliseconds, 30_000)
})
test('an obsolete read completion cannot cancel or rearm the newer timer', async () => {
  const f = await fixture(); const old = f.api.refreshNow(); f.change({rpc: beta, chainId: 2})
  await f.block(1, 20); const timer = f.activeTimers()[0]
  await f.block(0, 10); await old; assert.equal(f.activeTimers().length, 1); assert.equal(f.activeTimers()[0], timer); assert.equal(timer.cancelled, false)
})
test('a queued obsolete timer callback starts no read after a newer refresh', async () => {
  const f = await fixture(); f.api.startChainPolling(); await f.block(0, 10)
  const timer = f.activeTimers()[0]; const pending = f.api.refreshNow(); await timer.callback()
  assert.equal(f.requests.length, 2); await f.block(1, 10); await pending; assert.equal(f.activeTimers().length, 1)
})
test('an owned timer polls once and rearms after the complete block read', async () => {
  const f = await fixture(); f.api.startChainPolling(); await f.block(0, 10)
  const fired = f.fire(f.activeTimers()[0]); assert.equal(f.activeTimers().length, 0)
  assert.equal(f.requests.length, 2); await f.block(1, 11); await fired
  assert.equal(f.activeTimers().length, 1); assert.equal(f.activeTimers()[0].milliseconds, 15_000)
})
test('hide and immediate restore invalidates the old read and keeps one visible timer', async () => {
  const f = await fixture(); f.api.startChainPolling(); const old = f.api.poll(); f.visible(true); f.visible(false)
  const current = f.api.poll(); await f.block(0, 10); await old; assert.equal(f.api.chain.head, null)
  await f.block(1, 20); await current; assert.equal(f.api.chain.head, 20); assert.equal(f.activeTimers().length, 1)
})
test('listener reentry after a context change refuses the old notification for later listeners', async () => {
  const f = await fixture(), seen = []; f.api.onBlock(head => {if (head.number === 12) f.change({rpc: beta, chainId: 2})})
  f.api.onBlock(head => seen.push(head.number)); await f.tip(12); assert.deepEqual(seen, [])
  await f.block(1, 20); assert.deepEqual(seen, [20])
})
test('synchronous client construction cannot duplicate startup or its timer', async () => {
  const f = await fixture(); f.reenter(() => f.api.startChainPolling()); f.api.startChainPolling()
  assert.equal(f.requests.length, 1); await f.block(0, 12)
  assert.equal(f.activeTimers().length, 1); assert.equal(f.events.get('visibilitychange').length, 1)
})
test('a lower canonical height never changes cadence using a forward timestamp gap', async () => {
  const f = await fixture(); await f.tip(12, 180); await f.tip(10, 190)
  assert.equal(f.api.chain.head, 10); assert.equal(f.api.chain.timestamp, 190); assert.equal(f.api.chain.interval, 15)
})
