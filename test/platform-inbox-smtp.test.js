import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:tls'
import { promisify } from 'node:util'
import test from 'node:test'
import nodemailer from 'nodemailer'
import { openPluginState } from '../src/plugin-state.js'
import { openPlatformInbox } from '../src/platform-inbox.js'

test('critical messages reach an opted-in recipient through an actual TLS SMTP transport', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-smtp-fixture-'))
  const keyPath = join(directory, 'key.pem'), certificatePath = join(directory, 'cert.pem')
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certificatePath, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'])
  const key = await readFile(keyPath), certificate = await readFile(certificatePath)
  const received = []
  const server = createServer({ key, cert: certificate }, socket => {
    let buffer = '', body = false
    socket.setEncoding('utf8')
    socket.write('220 localhost fixture\r\n')
    socket.on('data', chunk => {
      buffer += chunk
      while (true) {
        if (body) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end < 0) return
          received.push(buffer.slice(0, end)); buffer = buffer.slice(end + 5); body = false
          socket.write('250 accepted\r\n'); continue
        }
        const end = buffer.indexOf('\r\n')
        if (end < 0) return
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2)
        if (/^EHLO /i.test(line)) socket.write('250-localhost\r\n250-AUTH PLAIN\r\n250 PIPELINING\r\n')
        else if (/^AUTH PLAIN /i.test(line)) socket.write('235 authenticated\r\n')
        else if (/^(MAIL FROM|RCPT TO):/i.test(line)) socket.write('250 accepted\r\n')
        else if (/^DATA$/i.test(line)) { body = true; socket.write('354 send message\r\n') }
        else if (/^QUIT$/i.test(line)) socket.end('221 bye\r\n')
        else socket.write('250 ok\r\n')
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const state = await openPluginState(directory)
  const id = '11111111-1111-4111-8111-111111111111'
  const inbox = await openPlatformInbox({ dataDirectory: directory, state: state.forPlugin('platform-inbox'),
    canReceive: candidate => candidate === id,
    transportFactory: options => nodemailer.createTransport({ ...options, tls: { ca: certificate, servername: 'localhost' } }) })
  t.after(async () => { inbox.close(); state.close(); await new Promise(resolve => server.close(resolve));
    await rm(directory, { force: true, recursive: true }) })
  inbox.savePreferences({ id }, { email: 'recipient@example.test', enabled: true })
  inbox.saveMailSettings({ smtp: { enabled: true, host: '127.0.0.1', port: server.address().port, secure: true,
    from: 'sender@example.test', username: 'fixture', password: 'fixture-secret' },
  memory: { enabled: false, threshold: 90, seconds: 60, cooldownMinutes: 60 } })
  inbox.forPlugin('fixture').send({ userId: id, title: 'Fixture alert', body: 'Synthetic SMTP body', priority: 'critical' })
  await inbox.flush()
  assert.equal(received.length, 1)
  assert.match(received[0], /Synthetic SMTP body/)
  assert.equal(inbox.list({ id, permissions: [] }).messages[0].mailState, 'sent')
})
