import { useCallback, useEffect, useRef, useState } from 'react'

const loading = Object.freeze({ phase: 'loading' })
const unavailable = Object.freeze({ phase: 'unavailable' })
const debounce = 100
const deadline = 5_000
const defaultInterval = 30_000

function fingerprint(value) {
  return JSON.stringify(value, (_key, nested) => {
    if (!nested || Object.getPrototypeOf(nested) !== Object.prototype) return nested
    return Object.fromEntries(Object.keys(nested).sort().map(key => [key, nested[key]]))
  })
}

export function useRevalidatedResource(read, interval = defaultInterval, { keepLastValue = false, timeoutMs = deadline, allowOffline = false, cancelOnHidden = false, trackFetching = false, timeoutCode, offlineCode } = {}) {
  const [snapshot, setSnapshot] = useState(null)
  const [activity, setActivity] = useState(null)
  const currentRefresh = useRef(null)
  const refresh = useCallback(() => { currentRefresh.current?.() }, [])

  useEffect(() => {
    if (typeof read !== 'function') {
      setSnapshot(null)
      return
    }

    let flight
    let scheduled
    let followUp = false
    let lastValue
    let lastRevision
    const visible = () => (allowOffline || navigator.onLine !== false) && !document.hidden
    const pollingPeriod = Number.isSafeInteger(interval) && interval > 0 && interval <= 2_147_483_647
      ? interval
      : defaultInterval

    function publish(state, revision) {
      setSnapshot(previous => previous?.read === read && previous.state.phase === state.phase &&
        previous.state.code === state.code && previous.revision === revision
        ? previous
        : { read, state, revision })
    }

    function fetching(value) {
      if (!trackFetching) return
      setActivity(previous => previous?.read === read && previous.value === value ? previous : { read, value })
    }

    function clearScheduled() {
      clearTimeout(scheduled)
      scheduled = undefined
    }

    function abortFlight() {
      if (!flight) return
      const { controller, timeout } = flight
      flight = undefined
      clearTimeout(timeout)
      controller.abort()
      fetching(false)
    }

    function settle(current, state, revision) {
      if (flight !== current) return
      clearTimeout(current.timeout)
      flight = undefined
      fetching(false)
      publish(state, revision)
      if (followUp) {
        followUp = false
        schedule()
      }
    }

    function failure(error) {
      if (error?.status === 401 || error?.status === 403) {
        lastValue = undefined
        lastRevision = undefined
      }
      return lastValue === undefined && !error?.code
        ? unavailable
        : { phase: 'unavailable', code: error?.code, value: lastValue }
    }

    async function load(force = false) {
      if (!visible()) return
      if (flight) {
        followUp ||= force
        return
      }

      clearScheduled()
      const controller = new AbortController()
      const current = { controller, timeout: setTimeout(() => {
        settle(current, failure(timeoutCode ? { code: timeoutCode } : undefined), lastRevision)
        controller.abort()
      }, timeoutMs) }
      flight = current
      fetching(true)
      try {
        const value = await read(controller.signal)
        if (flight !== current) return
        const revision = fingerprint(value)
        if (keepLastValue) {
          lastValue = value
          lastRevision = revision
        }
        settle(current, { phase: 'ready', value }, revision)
      } catch (error) {
        if (flight === current) {
          const next = failure(error)
          settle(current, next, lastRevision)
        }
      }
    }

    function schedule() {
      if (scheduled !== undefined || flight || !visible()) return
      scheduled = setTimeout(() => {
        scheduled = undefined
        void load()
      }, debounce)
    }

    function disconnect() {
      clearScheduled()
      abortFlight()
      followUp = false
      publish(failure(offlineCode ? { code: offlineCode } : undefined), lastRevision)
    }

    function offline() {
      disconnect()
      if (allowOffline) schedule()
    }

    function visibility() {
      if (document.hidden && cancelOnHidden) {
        clearScheduled()
        abortFlight()
        followUp = false
      } else schedule()
    }

    currentRefresh.current = () => { void load(true) }
    const timer = setInterval(schedule, pollingPeriod)
    window.addEventListener('focus', schedule)
    window.addEventListener('online', schedule)
    window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', visibility)
    if (navigator.onLine === false && !allowOffline) disconnect()
    else schedule()

    return () => {
      currentRefresh.current = null
      clearInterval(timer)
      clearScheduled()
      abortFlight()
      window.removeEventListener('focus', schedule)
      window.removeEventListener('online', schedule)
      window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [read, interval, keepLastValue, timeoutMs, allowOffline, cancelOnHidden, trackFetching, timeoutCode, offlineCode])

  return { state: snapshot && snapshot.read === read ? snapshot.state : loading, refresh,
    isFetching: trackFetching && activity?.read === read && activity.value === true }
}
