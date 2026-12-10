// The canvas as the chain has it, kept in this tab.
//
// Loading binds all chunk reads to the same canonical block hash. Once the
// snapshot is accepted, later events extend it in chain order. A replacement
// of the accepted block takes a new snapshot and discards its old attribution.
//
// After that, every block's events are applied as the block lands (chain.ts
// beats once per momentum), and whoever listens is told what arrived, so the
// page can mark it.
//
// Who painted each pixel is not in the contract's state, only in its events,
// so it is known for pixels painted since the history window began (a day, or
// the deployment, whichever is later) and unknown before.
//
// The pixel arrays are deliberately not reactive: a million entries behind a
// proxy would make every read a trap. `board` is the small reactive summary.

import {reactive, shallowRef, watch} from 'vue'
import {decodeFunctionResult, encodeFunctionData, keccak256, toBytes, type Address, type Hex} from 'viem'
import {MOZAIC_ABI} from './abi'
import {endpoint, ready} from './endpoint'
import {onBlock, type BlockReference} from './chain'
import {decodePixels, PER_SLOT, type Px} from './codec'

/** About a day of momentums at the measured fifteen seconds each. */
export const HISTORY_BLOCKS = 5760
const LOG_SPAN = 5000
const MAX_LOG_SPLITS = 16
const SLOTS_PER_CALL = 10_000

const PAINTED_TOPIC = keccak256(toBytes('Painted(address,uint256,bytes)'))
/** The router's: who a paint through it is for, logged just before the canvas's Painted. */
const PAINTED_BY_TOPIC = keccak256(toBytes('PaintedBy(address,address,uint256)'))
/** The owner cleared the canvas: from this block on, everything is white. */
const CLEARED_TOPIC = keccak256(toBytes('Cleared(uint256)'))

/** What the logs are read from: the canvas, and its router when it has one. */

export interface Paint {
  tx: Hex
  painter: Address
  count: number
  block: number
  /** The bounding box of what it painted, for locating it on the canvas. */
  x0: number
  y0: number
  x1: number
  y1: number
}

export const board = reactive({
  status: 'idle' as 'idle' | 'loading' | 'ready' | 'error',
  /** 0..1 while the snapshot loads. */
  progress: 0,
  error: null as string | null,
  width: 0,
  height: 0,
  /** Every event up to and including this block has been applied. */
  syncedTo: 0,
  syncError: false,
  /** The first block of the history window, once it has loaded. */
  historyFrom: null as number | null,
  historyLoading: false,
  historyError: false,
  painted: null as bigint | null,
  /** The block the canvas was last cleared in, when a clear is in what this page has read. */
  clearedAt: null as number | null,
  /** What the contract holds: every paint's payment not yet withdrawn. */
  balance: null as bigint | null,
})

/** Paints in the history window and since, oldest first. */
export const paints = shallowRef<Paint[]>([])

// --- the pixels -----------------------------------------------------------------

export let W = 0
export let H = 0
let rgba = new Uint8ClampedArray(0)
let image: ImageData | null = null
/** The canvas at one pixel per pixel, which the view scales. */
export const surface = document.createElement('canvas')
const sctx = surface.getContext('2d', {willReadFrequently: false})!

/** Per pixel: 1 + index into `painterList`, or 0 when unknown. */
let painterOf = new Uint32Array(0)
let blockOf = new Uint32Array(0)
const painterList: Address[] = []
const painterIds = new Map<string, number>()

/**
 * A pixel's colour. Blank is white, as the contract has it: a pixel never
 * painted and one painted white are the same zero in storage. The page draws
 * blank as see-through, over the checkerboard, so a blank canvas reads as
 * empty rather than as white paint (the owner's call, 2026-09-29).
 */
export function colorAt(index: number): number {
  const o = index * 4
  return rgba[o + 3] === 0 ? 0xffffff : (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2]
}

/** Who last painted a pixel and in which block, when it was in the window. */
export function whoPainted(index: number): {painter: Address; block: number} | null {
  const id = painterOf[index]
  return id ? {painter: painterList[id - 1], block: blockOf[index]} : null
}

/** A storage slot holds ten white pixels, so it is zero on chain. */
export function slotBlank(slot: number): boolean {
  for (let k = 0; k < PER_SLOT; k++) if (colorAt(slot * PER_SLOT + k) !== 0xffffff) return false
  return true
}

function allocate(w: number, h: number) {
  W = w
  H = h
  // Transparent throughout: a canvas before any paint is blank.
  rgba = new Uint8ClampedArray(w * h * 4)
  image = new ImageData(rgba, w, h)
  surface.width = w
  surface.height = h
  sctx.putImageData(image, 0, 0)
  painterOf = new Uint32Array(w * h)
  blockOf = new Uint32Array(w * h)
  painterList.length = 0
  painterIds.clear()
}

let dirty: {x0: number; y0: number; x1: number; y1: number} | null = null

/**
 * The owner cleared the canvas in `block`. Live, every pixel goes white at
 * once, as it did on chain. Either way, nobody painted what is there before
 * that block any more, so those painters are forgotten; a paint later than
 * the clear, already applied by the live sync, keeps its painter.
 */
function cleared(block: number, pixels: boolean, owns: () => boolean) {
  if (board.clearedAt === null || block > board.clearedAt) board.clearedAt = block
  if (!owns()) return
  if (pixels) {
    rgba.fill(0)
    dirty = {x0: 0, y0: 0, x1: W - 1, y1: H - 1}
  }
  for (let i = 0; i < blockOf.length; i++) {
    if (blockOf[i] <= block) {
      painterOf[i] = 0
      blockOf[i] = 0
    }
  }
}

function writePixel(pixels: Uint8ClampedArray, index: number, rgb: number) {
  const o = index * 4
  pixels[o] = rgb >> 16
  pixels[o + 1] = (rgb >> 8) & 0xff
  pixels[o + 2] = rgb & 0xff
  pixels[o + 3] = rgb === 0xffffff ? 0 : 255
}

function set(index: number, rgb: number) {
  writePixel(rgba, index, rgb)
  const x = index % W
  const y = (index - x) / W
  if (!dirty) dirty = {x0: x, y0: y, x1: x, y1: y}
  else {
    if (x < dirty.x0) dirty.x0 = x
    if (x > dirty.x1) dirty.x1 = x
    if (y < dirty.y0) dirty.y0 = y
    if (y > dirty.y1) dirty.y1 = y
  }
}

function flush(owns: () => boolean) {
  if (!dirty || !image) return
  const d = dirty
  dirty = null
  sctx.putImageData(image, 0, 0, d.x0, d.y0, d.x1 - d.x0 + 1, d.y1 - d.y0 + 1)
  for (const fn of changed) {
    if (!owns()) return
    fn()
  }
}

// --- who wants to know ----------------------------------------------------------

const changed = new Set<() => void>()
const arrivals = new Set<(p: Paint[]) => void>()
const attributionChanged = new Set<() => void>()

/** Called whenever pixels changed, for a redraw. */
export function onChanged(fn: () => void): () => void {
  changed.add(fn)
  return () => changed.delete(fn)
}

/** Called with paints that arrived live, after the page loaded. */
export function onArrived(fn: (p: Paint[]) => void): () => void {
  arrivals.add(fn)
  return () => arrivals.delete(fn)
}

/** History can change a pixel's attribution without changing its colour. */
export function onAttributionChanged(fn: () => void): () => void {
  attributionChanged.add(fn)
  return () => attributionChanged.delete(fn)
}

function notifyAttribution(owns: () => boolean) {
  for (const fn of attributionChanged) {
    if (!owns()) return
    fn()
  }
}

// --- reading the chain ----------------------------------------------------------

interface BoardContext {
  generation: number
  rpc: string
  chainId: number
  address: Address
  canvas: NonNullable<typeof endpoint.canvas>
  deployBlock: number | null
}

let generation = 0
let logGeneration = 0
let historyGeneration = 0
let active: BoardContext | null = null
let loading: {context: BoardContext; promise: Promise<void>} | null = null
let syncing: {context: BoardContext; epoch: number; promise: Promise<void>; again: boolean} | null = null
let totalsReading: {context: BoardContext; promise: Promise<void>} | null = null
let knownHead: {context: BoardContext; head: BlockReference} | null = null
let acceptedHead: BlockReference | null = null
let totalsAt = 0

function current(context: BoardContext): boolean {
  return active === context && generation === context.generation && ready.value &&
    endpoint.rpc === context.rpc && endpoint.chainId === context.chainId &&
    endpoint.contract === context.address && endpoint.canvas === context.canvas
}

function requireCurrent(owns: () => boolean) {
  if (!owns()) throw new Error('Board context changed')
}

function logScope(context: BoardContext) {
  const router = endpoint.router, epoch = logGeneration
  return {epoch, addresses: [context.address, ...(router ? [router] : [])],
    owns: () => current(context) && logGeneration === epoch && endpoint.router === router}
}

function invalidate(): number {
  const selected = ++generation
  logGeneration++
  historyGeneration++
  active = null
  loading = syncing = totalsReading = null
  knownHead = null
  acceptedHead = null
  totalsAt = 0
  const owns = () => generation === selected && active === null
  for (const [key, value] of Object.entries({progress: 0, error: null, width: 0, height: 0,
    syncedTo: 0, syncError: false, historyFrom: null, historyLoading: false, historyError: false,
    painted: null, clearedAt: null, balance: null})) {
    if (!owns()) return selected
    Object.assign(board, {[key]: value})
  }
  if (!owns()) return selected
  paints.value = []
  if (!owns()) return selected
  // Keep layer dimensions and draft storage untouched while the node is unavailable.
  rgba.fill(0)
  painterOf.fill(0)
  blockOf.fill(0)
  painterList.length = 0
  painterIds.clear()
  dirty = null
  if (image) sctx.putImageData(image, 0, 0)
  if (owns()) board.status = 'idle'
  return selected
}

let nextId = 1

class BoardRpcError extends Error {}

/**
 * One JSON-RPC call, never batched: the snapshot's answers are up to a
 * megabyte each, and batching ten of them would hold the first back until the
 * last arrived, which is exactly what the progressive load is there to avoid.
 */
async function rpc<T = any>(context: BoardContext, method: string, params: unknown[], timeoutMs = 60_000, owns = () => current(context)): Promise<T> {
  requireCurrent(owns)
  const res = await fetch(context.rpc, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: nextId++, method, params}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  requireCurrent(owns)
  if (!res.ok) throw new Error(`${method}: ${res.status} ${res.statusText}`)
  const body = await res.json()
  requireCurrent(owns)
  if (body.error) throw new BoardRpcError(body.error.message ?? `${method} failed`)
  return body.result as T
}

async function blockAt(context: BoardContext, number: number, owns: () => boolean): Promise<BlockReference | null> {
  const block = await rpc<{number: Hex; hash: Hex; parentHash: Hex} | null>(
    context, 'eth_getBlockByNumber', [`0x${number.toString(16)}`, false], 60_000, owns,
  )
  if (block === null) return null
  const hash = /^0x[\da-f]{64}$/i
  if (!block || Number(block.number) !== number || !hash.test(block.hash) || !hash.test(block.parentHash)) {
    throw new Error('The selected node returned an incomplete block header')
  }
  return {number, hash: block.hash, parentHash: block.parentHash}
}

async function readHead(context: BoardContext, owns: () => boolean): Promise<BlockReference> {
  const value = await rpc<Hex>(context, 'eth_blockNumber', [], 60_000, owns)
  const number = /^0x[\da-f]+$/i.test(value) ? Number(value) : NaN
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('The selected node did not return a block number')
  const block = await blockAt(context, number, owns)
  if (!block) throw new Error('The selected node did not return its head block')
  return block
}

async function isCanonical(context: BoardContext, block: BlockReference, owns: () => boolean): Promise<boolean> {
  return (await blockAt(context, block.number, owns))?.hash === block.hash
}

function replaces(head: BlockReference, accepted: BlockReference): boolean {
  if (head.number === accepted.number) return head.hash !== accepted.hash
  return head.number < accepted.number || (head.number === accepted.number + 1 && head.parentHash !== accepted.hash)
}

interface RawLog {
  blockNumber: Hex
  blockHash: Hex
  transactionHash: Hex
  topics: Hex[]
  data: Hex
}

function checkLogAnchor(raw: RawLog[], head: BlockReference) {
  if (raw.some(log => Number(log.blockNumber) === head.number && log.blockHash !== head.hash)) {
    throw new Error('Board logs came from a different block')
  }
}

/**
 * Painted and PaintedBy logs in [from, to], in one query for both contracts,
 * so a paint and the name it was painted in arrive together and in order.
 * Split when the node refuses a range as too big.
 */
async function logs(context: BoardContext, address: Address[], from: number, to: number, owns: () => boolean, budget: {splits: number}): Promise<RawLog[]> {
  requireCurrent(owns)
  try {
    const result = await rpc<RawLog[]>(context, 'eth_getLogs', [
      {address, topics: [[PAINTED_TOPIC, PAINTED_BY_TOPIC, CLEARED_TOPIC]], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`},
    ], 60_000, owns)
    if (!Array.isArray(result)) throw new Error('Board log result is missing')
    return result
  } catch (err) {
    requireCurrent(owns)
    // Match explicit range or result limits. RPC error codes also cover rate limits.
    if (from === to || budget.splits === 0 || !(err instanceof BoardRpcError) ||
        !/^(?:(?:block )?range (?:is )?too large\b|exceed maximum block range:\s*\d+\b|query returned more than \d+ results\b|log response size exceeded\b)/i.test(err.message)) throw err
    budget.splits--
    const mid = from + Math.floor((to - from) / 2)
    return [...(await logs(context, address, from, mid, owns, budget)), ...(await logs(context, address, mid + 1, to, owns, budget))]
  }
}

async function logsChunked(context: BoardContext, address: Address[], from: number, to: number, owns: () => boolean): Promise<RawLog[]> {
  const out: RawLog[] = []
  const budget = {splits: MAX_LOG_SPLITS}
  for (let a = from; a <= to; a += LOG_SPAN) {
    const range = await logs(context, address, a, Math.min(to, a + LOG_SPAN - 1), owns, budget)
    for (const entry of range) out.push(entry)
  }
  return out
}

/**
 * Applies Painted logs in chain order; `pixels` false records who and when
 * only. A paint through the router is credited to the artist its PaintedBy
 * named, which for a paint session is the wallet that funded the session:
 * the canvas itself only ever sees the router.
 */
function apply(raw: RawLog[], pixels: boolean, owns: () => boolean): Paint[] {
  const out: Paint[] = []
  const buf: Px[] = []
  const artistOf = new Map<string, Address>()
  for (const l of raw) {
    if (!owns()) return out
    if (l.topics[0] === PAINTED_BY_TOPIC) {
      artistOf.set(l.transactionHash, `0x${l.topics[1].slice(26)}` as Address)
      continue
    }
    if (l.topics[0] === CLEARED_TOPIC) {
      cleared(parseInt(l.blockNumber, 16), pixels, owns)
      continue
    }
    const sender = `0x${l.topics[1].slice(26)}` as Address
    const painter = artistOf.get(l.transactionHash) ?? sender
    const data = l.data.slice(2)
    // (uint256 count, bytes pixels): the bytes' length is the third word.
    const len = parseInt(data.slice(128, 192), 16)
    buf.length = 0
    decodePixels(data.slice(192, 192 + len * 2), buf)
    let id = painterIds.get(painter.toLowerCase())
    if (!id) {
      painterList.push(painter)
      id = painterList.length
      painterIds.set(painter.toLowerCase(), id)
    }
    const block = parseInt(l.blockNumber, 16)
    let x0 = W, y0 = H, x1 = 0, y1 = 0
    for (const p of buf) {
      if (p.index >= W * H) continue
      if (pixels) set(p.index, p.rgb)
      // The history window loads after the live sync has started, so a
      // pixel may already carry a newer painter than the event being read.
      if (blockOf[p.index] <= block) {
        painterOf[p.index] = id
        blockOf[p.index] = block
      }
      const x = p.index % W
      const y = (p.index - x) / W
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
    out.push({tx: l.transactionHash, painter, count: buf.length, block, x0, y0, x1, y1})
  }
  return out
}

function applyChunk(result: Hex, pixels: Uint8ClampedArray) {
  const hex = decodeFunctionResult({abi: MOZAIC_ABI, functionName: 'chunk', data: result}) as Hex
  // 36 bytes an entry: slot (4), then the slot's 32-byte value, in which pixel
  // k is bits 24k..24k+23 counted from the right, stored XOR 0xFFFFFF.
  for (let o = 2; o + 72 <= hex.length; o += 72) {
    const slot = parseInt(hex.slice(o, o + 8), 16)
    const value = hex.slice(o + 8, o + 72)
    for (let k = 0; k < PER_SLOT; k++) {
      const end = 64 - k * 6
      writePixel(pixels, slot * PER_SLOT + k, parseInt(value.slice(end - 6, end), 16) ^ 0xffffff)
    }
  }
}

/** Loads the canvas from scratch; only the current pending snapshot is shared. */
export function load(head?: BlockReference): Promise<void> {
  if (loading && current(loading.context)) return loading.promise
  const canvas = endpoint.canvas, address = endpoint.contract, chainId = endpoint.chainId, rpc = endpoint.rpc
  const selected = invalidate()
  if (!ready.value || !canvas || !address || chainId === null || generation !== selected ||
    endpoint.rpc !== rpc || endpoint.canvas !== canvas || endpoint.contract !== address || endpoint.chainId !== chainId) return Promise.resolve()
  const context: BoardContext = {generation: selected, rpc, chainId, address, canvas, deployBlock: endpoint.deployBlock}
  active = context
  let accept!: () => void
  let decline!: (reason: unknown) => void
  const completed = new Promise<void>((resolve, reject) => {accept = resolve; decline = reject})
  const promise = completed.finally(() => {
    if (loading?.promise === promise) loading = null
  })
  loading = {context, promise}
  void snapshot(context, head).then(accept, decline)
  return promise
}

async function snapshot(context: BoardContext, hinted?: BlockReference) {
  const owns = () => current(context), canvas = context.canvas
  let reading = true
  const stillReading = () => reading && owns()
  try {
    board.status = 'loading'
    if (!owns()) return
    board.width = canvas.width
    if (!owns()) return
    board.height = canvas.height
    if (!owns()) return
    allocate(canvas.width, canvas.height)
    if (!owns()) return
    for (const fn of changed) {
      if (!owns()) return
      fn()
    }
    const head = hinted ?? await readHead(context, owns)
    if (!owns()) return
    const pixels = new Uint8ClampedArray(rgba.length)
    const selector = {blockHash: head.hash, requireCanonical: true}
    const slots = (canvas.width * canvas.height) / PER_SLOT
    const starts: number[] = []
    for (let s = 0; s < slots; s += SLOTS_PER_CALL) starts.push(s)
    let done = 0
    const queue = [...starts]
    // Keep progress visible while the three workers fill a private snapshot.
    await Promise.all(Array.from({length: 3}, async () => {
      for (let start = queue.shift(); start !== undefined; start = queue.shift()) {
        if (!stillReading()) return
        const data = encodeFunctionData({abi: MOZAIC_ABI, functionName: 'chunk', args: [BigInt(start), BigInt(SLOTS_PER_CALL)]})
        const result = await rpc<Hex>(context, 'eth_call', [{to: context.address, data}, selector], 60_000, stillReading)
        if (!stillReading()) return
        applyChunk(result, pixels)
        board.progress = ++done / starts.length
      }
    }))
    if (!await isCanonical(context, head, owns)) throw new Error('The canvas snapshot block changed')
    if (!owns()) return
    rgba.set(pixels)
    sctx.putImageData(image!, 0, 0)
    acceptedHead = head
    board.syncedTo = head.number
    if (!owns()) return
    board.status = 'ready'
    if (!owns()) return
    for (const fn of changed) {
      if (!owns()) return
      fn()
    }
    if (!owns()) return
    void refreshTotals(true)
    void sync()
    void loadHistory(context, head)
  } catch {
    reading = false
    if (!owns()) return
    board.status = 'error'
    if (owns()) board.error = 'The selected node could not provide a canonical canvas snapshot.'
  }
}

async function loadHistory(context: BoardContext, head: BlockReference) {
  const selected = ++historyGeneration, scope = logScope(context)
  const owns = () => scope.owns() && historyGeneration === selected
  if (!owns()) return
  board.historyLoading = true
  try {
    if (!owns()) return
    const from = Math.max(context.deployBlock ?? 0, head.number - HISTORY_BLOCKS, 0)
    const raw = await logsChunked(context, scope.addresses, from, head.number, owns)
    checkLogAnchor(raw, head)
    if (!await isCanonical(context, head, owns)) {
      if (owns()) void sync()
      throw new Error('The recent activity block changed')
    }
    if (!owns()) return
    // History changes attribution only; newer live pixels and painters survive.
    const older = apply(raw, false, owns)
    if (!owns()) return
    paints.value = [...older, ...paints.value.filter((p) => p.block > head.number)]
    if (!owns()) return
    board.historyFrom = from
    if (!owns()) return
    board.historyError = false
    if (!owns()) return
    board.historyLoading = false
    notifyAttribution(owns)
  } catch {
    if (owns()) board.historyError = true
  } finally {
    if (owns()) board.historyLoading = false
  }
}

export function retryHistory() {
  const context = active
  if (context && current(context) && acceptedHead && board.status === 'ready' && board.historyError && !board.historyLoading) {
    void loadHistory(context, acceptedHead)
  }
}

/** Apply every event through the beat's head; hints belong to this board only. */
export function sync(head?: BlockReference): Promise<void> {
  const context = active
  if (!context || !current(context)) return Promise.resolve()
  if (head) {
    if (board.status === 'error' || (acceptedHead && replaces(head, acceptedHead))) return load(head)
    knownHead = {context, head}
  }
  if (board.status !== 'ready') return Promise.resolve()
  const scope = logScope(context)
  if (syncing?.context === context && syncing.epoch === scope.epoch) {
    syncing.again = true
    return syncing.promise
  }
  let accept!: () => void
  let decline!: (reason: unknown) => void
  const completed = new Promise<void>((resolve, reject) => {accept = resolve; decline = reject})
  const promise = completed.finally(() => {
    if (syncing?.promise === promise) syncing = null
  })
  const owner = {context, epoch: scope.epoch, promise, again: false}
  syncing = owner
  const run = async () => {
    do {
      owner.again = false
      if (!scope.owns() || board.status !== 'ready') return
      try {
        const hinted = knownHead?.context === context ? knownHead.head : null
        knownHead = null
        const target = hinted ?? await readHead(context, scope.owns)
        const accepted = acceptedHead
        if (!scope.owns() || !accepted) return
        if (replaces(target, accepted)) {
          await load(target)
          return
        }
        if (target.number === accepted.number) {
          board.syncError = false
          continue
        }
        const raw = await logsChunked(context, scope.addresses, accepted.number + 1, target.number, scope.owns)
        checkLogAnchor(raw, target)
        // A direct child identifies its parent. A skipped range also needs a
        // current check of the previously accepted block.
        const [targetCurrent, acceptedCurrent] = await Promise.all([
          isCanonical(context, target, scope.owns),
          target.number === accepted.number + 1 || isCanonical(context, accepted, scope.owns),
        ])
        if (!scope.owns()) return
        if (!targetCurrent) throw new Error('The board update block changed')
        if (!acceptedCurrent) {
          await load(target)
          return
        }
        if (!scope.owns()) return
        const arrived = apply(raw, true, scope.owns)
        if (!scope.owns()) return
        // Pixel listeners inspect the matching transaction as well as colour.
        if (arrived.length) paints.value = [...paints.value, ...arrived]
        if (!scope.owns()) return
        flush(scope.owns)
        if (!scope.owns()) return
        acceptedHead = target
        board.syncedTo = target.number
        if (!scope.owns()) return
        board.syncError = false
        if (!scope.owns()) return
        if (arrived.length) {
          for (const fn of arrivals) {
            if (!scope.owns()) return
            fn(arrived)
          }
        }
      } catch {
        if (scope.owns()) board.syncError = true
      }
    } while (owner.again && scope.owns())
  }
  void run().then(accept, decline)
  return promise
}

/** One current counter read, at most once a minute except the snapshot refresh. */
function refreshTotals(force = false): Promise<void> {
  const context = active
  if (!context || !current(context) || board.status !== 'ready') return Promise.resolve()
  if (totalsReading?.context === context) return totalsReading.promise
  if (!force && Date.now() - totalsAt < 60_000) return Promise.resolve()
  totalsAt = Date.now()
  let accept!: () => void
  const completed = new Promise<void>(resolve => {accept = resolve})
  const promise = completed.finally(() => {
    if (totalsReading?.promise === promise) totalsReading = null
  })
  totalsReading = {context, promise}
  const read = async () => {
    try {
      const [painted, balance] = await Promise.all([
        rpc<Hex>(context, 'eth_call', [{to: context.address, data: encodeFunctionData({abi: MOZAIC_ABI, functionName: 'painted'})}, 'latest']),
        rpc<Hex>(context, 'eth_getBalance', [context.address, 'latest']),
      ])
      if (!current(context)) return
      board.painted = BigInt(painted)
      if (current(context)) board.balance = BigInt(balance)
    } catch {
      /* totals are decoration; the original minute cooldown still applies */
    }
  }
  void read().then(accept)
  return promise
}

onBlock((head) => {
  void sync(head)
  void refreshTotals()
})

watch(
  () => [ready.value, endpoint.rpc, endpoint.chainId, endpoint.contract, endpoint.canvas] as const,
  () => {void load()},
  {flush: 'sync'},
)

// Router discovery can finish after the snapshot starts. Refresh attribution
// and pending log reads without resetting the snapshot or a person's draft.
watch(() => endpoint.router, () => {
  logGeneration++
  historyGeneration++
  syncing = null
  const context = active
  if (!context || !current(context) || !acceptedHead || board.status !== 'ready') return
  void sync()
  void loadHistory(context, acceptedHead)
}, {flush: 'sync'})

/** The canvas, or a part of it, as a PNG. */
export function exportPng(x = 0, y = 0, w = W, h = H): Promise<Blob | null> {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  c.getContext('2d')!.drawImage(surface, x, y, w, h, 0, 0, w, h)
  return new Promise((resolve) => c.toBlob(resolve, 'image/png'))
}
