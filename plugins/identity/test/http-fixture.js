import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { createIdentityRoutes, createRequestAuthenticator } from '../src/http.js'

const prefix = '/v1/plugins/identity/'

// Exercises the plugin boundary over actual Node HTTP. The integrated host is
// responsible for body bounds, content type, routing, and lifecycle checks.
export async function startIdentityHttpFixture(t, setupStore) {
  let authenticate
  let routes = []

  function send(response, { status, headers, body }) {
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    response.end(JSON.stringify(body))
  }

  async function handle(request, response) {
    const path = request.url.split('?', 1)[0]
    const route = routes.find(route => route.method === request.method && prefix + route.path === path)
    if (!route) return send(response, { status: 404, body: { error: 'not_found' } })

    let input
    if (route.body === 'json') {
      try {
        input = JSON.parse(await text(request))
      } catch {
        return send(response, { status: 400, body: { error: 'invalid_json' } })
      }
    }

    const principal = route.access.authenticate === 'optional' ? authenticate(request) : null
    send(response, await route.handle({ request, principal, input }))
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, { status: 500, body: { error: 'internal_error' } })
      else response.destroy()
    })
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  }))

  const { address, port } = server.address()
  const origin = `http://${address}:${port}`
  const store = await setupStore({ origin })
  // Tests that issue sessions directly model a login from this fixture origin.
  const login = store.login
  store.login = input => login({ ...input, sessionOrigin: origin })
  authenticate = createRequestAuthenticator(store, { origin, allowLegacyLoopbackOrigin: true })
  routes = createIdentityRoutes(store, { origin, allowLegacyLoopbackOrigin: true })
  return { store, origin, request: (path, options) => fetch(origin + prefix + path, options) }
}
