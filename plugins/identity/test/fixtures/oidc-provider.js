import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'

const keyId = 'cordiss-loopback-signing-key'
export const testClientId = 'cordiss-loopback-client'
export const testClientSecret = 'cordiss-loopback-test-secret'
const callbackPath = '/v1/plugins/identity/sso/callback'
const pkceShape = /^[A-Za-z0-9_-]{43}$/

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(body))
}

function jwt(claims, key) {
  const b64 = payload => Buffer.from(JSON.stringify(payload)).toString('base64url')
  const data = b64({ alg: 'RS256', kid: keyId, typ: 'JWT' }) + '.' + b64(claims)
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')
}

export async function startTestProvider({ hostname = '127.0.0.1', interactive = false } = {}) {
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error('Loopback test provider only')
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  const flows = new Map()
  const codes = new Map()
  let issuer
  let subject = 'fixture-provider-user'
  let alterClaims
  let badSignature = false
  let successfulExchanges = 0

  function finish(response, parameters, denied = false) {
    const redirect = new URL(parameters.get('redirect_uri'))
    const redirectUri = redirect.href
    redirect.searchParams.set('state', parameters.get('state'))
    redirect.searchParams.set('iss', issuer)
    if (denied) {
      redirect.searchParams.set('error', 'access_denied')
      return response.writeHead(303, { Location: redirect.href, 'Cache-Control': 'no-store' }).end()
    }
    const code = randomBytes(24).toString('base64url')
    codes.set(code, {
      redirect: redirectUri,
      nonce: parameters.get('nonce'),
      challenge: parameters.get('code_challenge'),
      subject,
    })
    redirect.searchParams.set('code', code)
    response.writeHead(303, { Location: redirect.href, 'Cache-Control': 'no-store' }).end()
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, issuer)
      if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
        return json(response, 200, {
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/jwks',
          scopes_supported: ['openid'],
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        })
      }
      if (request.method === 'GET' && url.pathname === '/jwks') {
        return json(response, 200, { keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: keyId }] })
      }
      if (request.method === 'GET' && url.pathname === '/authorize') {
        const parameters = url.searchParams
        const redirect = new URL(parameters.get('redirect_uri'))
        if (parameters.get('client_id') !== testClientId || parameters.get('scope') !== 'openid' ||
            parameters.get('response_type') !== 'code' || parameters.get('code_challenge_method') !== 'S256' ||
            !pkceShape.test(parameters.get('code_challenge')) ||
            !pkceShape.test(parameters.get('nonce')) || !pkceShape.test(parameters.get('state')) ||
            !['127.0.0.1', 'localhost'].includes(redirect.hostname) || redirect.pathname !== callbackPath) {
          return json(response, 400, { error: 'invalid_request' })
        }
        if (!interactive) return finish(response, parameters)
        const flow = randomBytes(24).toString('base64url')
        flows.set(flow, parameters)
        const body = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Local test provider</title>' +
          '<main><h1>Local test provider</h1><form method="POST" action="/approve">' +
          '<input type="hidden" name="flow" value="' + flow + '">' +
          '<button type="submit" name="decision" value="approve">Authorize test account</button>' +
          '<button type="submit" name="decision" value="deny">Cancel test authorization</button>' +
          '</form></main></html>'
        return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(body)
      }
      if (request.method === 'POST' && ['/approve', '/token'].includes(url.pathname)) {
        let body = ''
        for await (const chunk of request) {
          body += chunk
          if (body.length > 8192) return json(response, 413, { error: 'invalid_request' })
        }
        const parameters = new URLSearchParams(body)
        if (url.pathname === '/approve') {
          const flow = parameters.get('flow')
          const authorization = flows.get(flow)
          if (!authorization) return json(response, 400, { error: 'invalid_request' })
          flows.delete(flow)
          return finish(response, authorization, parameters.get('decision') !== 'approve')
        }
        const code = parameters.get('code')
        const grant = codes.get(code)
        codes.delete(code)
        const authorization = request.headers.authorization
        const encodedCredentials = authorization?.startsWith('Basic ')
          ? Buffer.from(authorization.slice(6), 'base64').toString().split(':')
          : []
        const decoded = encodedCredentials.map(part => decodeURIComponent(part.replaceAll('+', ' ')))
        const identified =
          (decoded.length === 2 && decoded[0] === testClientId && decoded[1] === testClientSecret) ||
          (authorization === undefined && parameters.get('client_id') === testClientId &&
           (!parameters.has('client_secret') || parameters.get('client_secret') === testClientSecret))
        const verifier = parameters.get('code_verifier')
        if (!identified || !grant || !pkceShape.test(verifier) ||
            parameters.get('grant_type') !== 'authorization_code' || parameters.get('redirect_uri') !== grant.redirect ||
            createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) {
          return json(response, 400, { error: 'invalid_grant' })
        }
        successfulExchanges += 1
        const now = Math.floor(Date.now() / 1000)
        const claims = {
          iss: issuer, aud: testClientId, sub: grant.subject, nonce: grant.nonce,
          iat: now, exp: now + 120, auth_time: now,
        }
        alterClaims?.(claims)
        return json(response, 200, {
          access_token: randomBytes(24).toString('base64url'), token_type: 'Bearer', expires_in: 120,
          id_token: jwt(claims, badSignature ? wrongKey : privateKey),
        })
      }
      json(response, 404, { error: 'not_found' })
    } catch {
      json(response, 400, { error: 'invalid_request' })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  issuer = 'http://' + hostname + ':' + server.address().port
  return {
    issuer,
    exchanges: () => successfulExchanges,
    setSubject(value) { subject = value },
    changeClaims(mutator) { alterClaims = mutator },
    useWrongSignature(value) { badSignature = value },
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}
