import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

export async function browserBinary() {
  if (process.env.VAULT_TEST_CHROME) {
    await access(process.env.VAULT_TEST_CHROME)
    return process.env.VAULT_TEST_CHROME
  }
  const candidates = process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ] : ['/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser']
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {}
  }
}

export async function until(read, description, timeout = 8_000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await read()
    if (value) return value
    await pause(25)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

export async function launchChrome(binary, profilePath, cleanup) {
  const args = [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profilePath}`,
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--disable-background-networking',
    '--disable-component-update', '--disable-extensions', '--password-store=basic', '--use-mock-keychain',
    '--window-size=1200,800', 'about:blank',
  ]
  const processHandle = spawn(binary, args, { stdio: 'ignore' })
  const exited = once(processHandle, 'exit')
  cleanup(async () => {
    processHandle.kill()
    await exited.catch(() => {})
  })
  const portPath = join(profilePath, 'DevToolsActivePort')
  const port = await Promise.race([
    exited.then(() => { throw new Error('Chromium exited before the test session started') }),
    until(async () => {
      try {
        return Number((await readFile(portPath, 'utf8')).split('\n', 1)[0])
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }, 'the isolated Chromium debugging port', 12_000),
  ])

  const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json())
  const socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('Cannot connect to Chromium')), { once: true })
  })

  const pending = new Map()
  const listeners = new Map()
  let nextId = 1
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.method) {
      listeners.get(message.method)?.(message.params)
      return
    }
    const call = pending.get(message.id)
    if (!call) return
    pending.delete(message.id)
    if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`))
    else call.resolve(message.result)
  })
  socket.addEventListener('close', () => {
    for (const call of pending.values()) call.reject(new Error('Chromium disconnected'))
    pending.clear()
  })
  cleanup(() => socket.close())

  function send(method, params = {}) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Chromium disconnected')
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { method, resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async function evaluate(callback, ...args) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `(${callback.toString()})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
    })
    if (exceptionDetails) throw new Error(`Browser evaluation failed: ${exceptionDetails.text}`)
    return result.value
  }

  return { send, evaluate, on(method, listener) { listeners.set(method, listener) } }
}
