import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { isPublicProxyAddress } from './proxy-source.js'
import { queryRealDns } from './real-dns.js'

const activeLimit = 2
const waitingLimit = 8
const imageActiveLimit = 1
const imageWaitingLimit = 5
const lookupBudget = 5_000
const quotaKey = Symbol.for('@personal-platform/proxy-services/native-dns-v2')
const quota = globalThis[quotaKey] ??= { running: 0 }
const waiting = quota.waiting ??= []
quota.imageRunning ??= 0
const imageWaiting = quota.imageWaiting ??= []
const fakeIPv4 = new BlockList()
fakeIPv4.addSubnet('198.18.0.0', 15)

// The file egress policy excludes these additional ranges. Keep the
// gateway standalone and compare the combined policy with both in tests.
const fileOnlyIPv4 = new BlockList()
for (const address of ['192.31.196.0', '192.52.193.0', '192.175.48.0']) fileOnlyIPv4.addSubnet(address, 24)
const fileOnlyIPv6 = new BlockList()
fileOnlyIPv6.addSubnet('2620:4f:8000::', 48, 'ipv6')
fileOnlyIPv6.addSubnet('3ffe::', 16, 'ipv6')

export function allowedAddress(answer) {
  const address = answer?.address
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== answer.family ||
      !isPublicProxyAddress(address)) return false
  return answer.family === 4 ? !fileOnlyIPv4.check(address) : !fileOnlyIPv6.check(address, 'ipv6')
}

function acquireSlot(signal) {
  signal.throwIfAborted()
  if (quota.running < activeLimit && !waiting.length) {
    quota.running++
    return
  }
  if (waiting.length >= waitingLimit) throw new Error('gateway_dns_saturated')
  return new Promise((resolve, reject) => {
    const waiter = {
      start() {
        signal.removeEventListener('abort', cancel)
        quota.running++
        resolve()
      },
    }
    function cancel() {
      const index = waiting.indexOf(waiter)
      if (index !== -1) waiting.splice(index, 1)
      reject(signal.reason)
    }
    waiting.push(waiter)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

function releaseSlot() {
  quota.running--
  waiting.shift()?.start()
}

function acquireImage(signal) {
  signal.throwIfAborted()
  if (quota.imageRunning < imageActiveLimit && !imageWaiting.length) {
    quota.imageRunning++
    return
  }
  if (imageWaiting.length >= imageWaitingLimit) throw new Error('gateway_dns_saturated')
  return new Promise((resolve, reject) => {
    const waiter = {
      start() {
        signal.removeEventListener('abort', cancel)
        quota.imageRunning++
        resolve()
      },
    }
    function cancel() {
      const index = imageWaiting.indexOf(waiter)
      if (index !== -1) imageWaiting.splice(index, 1)
      reject(signal.reason)
    }
    imageWaiting.push(waiter)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

function releaseImage() {
  quota.imageRunning--
  imageWaiting.shift()?.start()
}

async function resolveAddress(host, signal, rawLookup, { socketPath, token, statSocket }) {
  signal.throwIfAborted()
  let answers
  try {
    answers = await rawLookup(host, { all: true })
  } catch {
    answers = []
  }
  signal.throwIfAborted()
  const fakeOnly = Array.isArray(answers) && answers.every(answer =>
    answer?.family === 4 && isIP(answer.address) === 4 && fakeIPv4.check(answer.address))
  if (socketPath && fakeOnly) {
    answers = await queryRealDns(socketPath, host, signal, token, { complete: true, statSocket })
    signal.throwIfAborted()
  }
  if (!Array.isArray(answers) || !answers.length || !answers.every(allowedAddress)) {
    throw new Error('gateway_dns_address_denied')
  }
  return answers[0].address
}

export async function resolveGatewayAddress(host, signal, rawLookup = lookup, {
  socketPath = process.env.CORDISS_PROXY_DNS_SOCKET, token = process.env.CORDISS_PROXY_DNS_TOKEN ?? '', statSocket,
  admission = 'standard', timeoutMs = lookupBudget,
} = {}) {
  if (!['standard', 'image'].includes(admission)) throw new Error('invalid_gateway_dns_admission')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  deadline.throwIfAborted()
  if (admission === 'image') {
    const pendingImage = acquireImage(deadline)
    if (pendingImage) await pendingImage
  }
  try { await acquireSlot(deadline) }
  catch (error) { if (admission === 'image') releaseImage(); throw error }

  // Cancellation ends the caller's wait. Keep the admission slot until
  // getaddrinfo, lstat and any Unix HTTP sockets have finished their work.
  const work = resolveAddress(host, deadline, rawLookup, { socketPath, token, statSocket }).finally(() => {
    releaseSlot()
    if (admission === 'image') releaseImage()
  })
  let cancel
  const canceled = new Promise((_, reject) => {
    cancel = () => reject(deadline.reason)
    if (deadline.aborted) cancel()
    else deadline.addEventListener('abort', cancel, { once: true })
  })
  try {
    const address = await Promise.race([work, canceled])
    deadline.throwIfAborted()
    return address
  } finally {
    deadline.removeEventListener('abort', cancel)
  }
}

// Image-only joiners are admitted before they can attach to a flight.  The
// accounting is global across bundles; the flight maps below are local to a
// gateway instance.  An abandoned native lookup keeps one admission until the
// real operation settles, even after every caller has stopped waiting.
const imageFlightKey = Symbol.for('@personal-platform/proxy-services/image-singleflight-v1')
const imageFlightQuota = globalThis[imageFlightKey] ??= { participants: 0, abandoned: 0 }
const singleflightImageHosts = new Set(['lh3.googleusercontent.com', 'lh4.googleusercontent.com',
  'lh5.googleusercontent.com', 'lh6.googleusercontent.com'])
const imageFlightBudget = 8_000

function imageFlightWork(host, signal, rawLookup, options, physicalDone) {
  // Every waiter owns its own eight-second deadline. The shared operation
  // ends only when all waiters leave; native work can outlive cancellation.
  const deadline = signal
  let imageAcquired = false, globalAcquired = false
  const work = (async () => {
    deadline.throwIfAborted()
    const pending = acquireImage(deadline)
    if (pending) await pending
    imageAcquired = true
    await acquireSlot(deadline)
    globalAcquired = true
    return resolveAddress(host, deadline, rawLookup, options)
  })().finally(() => {
    if (globalAcquired) releaseSlot()
    if (imageAcquired) releaseImage()
    physicalDone()
  })
  let cancel
  const canceled = new Promise((_, reject) => {
    cancel = () => reject(deadline.reason)
    if (deadline.aborted) cancel()
    else deadline.addEventListener('abort', cancel, { once: true })
  })
  return Promise.race([work, canceled]).finally(() => deadline.removeEventListener('abort', cancel))
}

export function createImageResolutionCoordinator() {
  // A coordinator belongs to one gateway instance.  Within it, only callers
  // with identical resolver inputs may share a host's in-progress operation.
  const flights = new Map()
  function remove(flight) {
    const list = flights.get(flight.host)
    if (!list) return
    const i = list.indexOf(flight)
    if (i !== -1) list.splice(i, 1)
    if (!list.length) flights.delete(flight.host)
  }
  function settle(flight, error, value) {
    if (flight.closed) return
    flight.closed = true
    remove(flight)
    for (const waiter of [...flight.waiters]) waiter.finish(error, value)
  }
  return function resolveImage(host, signal, rawLookup = lookup, {
    socketPath = process.env.CORDISS_PROXY_DNS_SOCKET, token = process.env.CORDISS_PROXY_DNS_TOKEN ?? '', statSocket,
  } = {}) {
    if (!singleflightImageHosts.has(host)) return Promise.reject(new Error('invalid_gateway_image_host'))
    const expiresAt = performance.now() + imageFlightBudget
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(imageFlightBudget)])
    const deadlineFailure = () => deadline.aborted ? (deadline.reason || new DOMException('Image DNS canceled', 'AbortError')) : performance.now() >= expiresAt
      ? new DOMException('Image DNS deadline exceeded', 'TimeoutError') : undefined
    const initialFailure = deadlineFailure()
    if (initialFailure) return Promise.reject(initialFailure)
    const sameResolver = item => item.rawLookup === rawLookup && item.socketPath === socketPath &&
      item.token === token && item.statSocket === statSocket
    // A blocked event loop can postpone timer callbacks. Retire only expired
    // waiters on matching flights before deciding whether a new caller may join.
    for (const item of [...(flights.get(host) ?? [])]) {
      if (!item.closed && !item.physical && sameResolver(item)) {
        for (const waiter of [...item.waiters]) waiter.expireIfNeeded()
      }
    }
    if (imageFlightQuota.participants + imageFlightQuota.abandoned >= 1 + imageWaitingLimit) {
      return Promise.reject(new Error('gateway_dns_saturated'))
    }
    imageFlightQuota.participants++
    const admissionFailure = deadlineFailure()
    if (admissionFailure) { imageFlightQuota.participants--; return Promise.reject(admissionFailure) }
    let flight = flights.get(host)?.find(item => !item.closed && !item.physical && sameResolver(item))
    if (!flight) {
      flight = { host, rawLookup, socketPath, token, statSocket, waiters: new Set(), controller: new AbortController(),
        closed: false, physical: false, abandoned: false }
      const list = flights.get(host) ?? []
      list.push(flight); flights.set(host, list)
      const current = flight
      imageFlightWork(host, current.controller.signal, rawLookup, { socketPath, token, statSocket }, () => {
        current.physical = true
        if (current.abandoned) { current.abandoned = false; imageFlightQuota.abandoned-- }
      }).then(value => settle(current, null, value), error => settle(current, error))
    }
    const current = flight
    return new Promise((resolve, reject) => {
      const waiter = {
        expireIfNeeded() {
          const reason = deadlineFailure()
          if (reason) waiter.finish(reason)
        },
        finish(error, value) {
          if (!current.waiters.delete(waiter)) return
          const finalError = deadlineFailure() ?? error
          deadline.removeEventListener('abort', cancel)
          imageFlightQuota.participants--
          if (!current.waiters.size && !current.physical) {
            if (!current.abandoned) { current.abandoned = true; imageFlightQuota.abandoned++ }
            current.closed = true
            remove(current)
            current.controller.abort()
          }
          if (finalError) reject(finalError)
          else resolve(value)
        },
      }
      function cancel() { waiter.finish(deadline.reason) }
      current.waiters.add(waiter)
      const pendingFailure = deadlineFailure()
      if (pendingFailure) waiter.finish(pendingFailure)
      else deadline.addEventListener('abort', cancel, { once: true })
    })
  }
}
