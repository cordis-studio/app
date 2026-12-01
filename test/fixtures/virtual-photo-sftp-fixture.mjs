import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import ssh2 from 'ssh2'
const { Server, utils } = ssh2
const { OPEN_MODE, STATUS_CODE } = utils.sftp

function attributes(mode, size = 0, mtime = 1000) { return { mode, size, uid: 1000, gid: 1000, atime: 1000, mtime } }
function validPair() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const pair = utils.generateKeyPairSync('ed25519')
    const parsed = utils.parseKey(pair.public), privateKey = utils.parseKey(pair.private)
    if (!(parsed instanceof Error) && !(privateKey instanceof Error) && typeof parsed?.getPublicSSH === 'function' &&
        typeof privateKey?.getPublicSSH === 'function' && parsed.getPublicSSH().equals(privateKey.getPublicSSH())) return pair
  }
  throw new Error('synthetic_key_generation_failed')
}

export async function fixture() {
  const host = validPair()
  const identity = validPair()
  let pub = utils.parseKey(identity.public)
  const hostPublic = utils.parseKey(host.public).getPublicSSH()
  const fingerprint = 'SHA256:' + createHash('sha256').update(hostPublic).digest('base64').replace(/=+$/, '')
  const bytes = Buffer.from('synthetic-only-content')
  const files = new Map([
    ['/', { mode: constants.S_IFDIR | 0o755 }],
    ['/data', { mode: constants.S_IFDIR | 0o755 }],
    ['/data/file.txt', { mode: constants.S_IFREG | 0o644, bytes }],
    ['/outside', { mode: constants.S_IFDIR | 0o755 }],
    ['/outside/private.png', { mode: constants.S_IFREG | 0o644, bytes: Buffer.from('synthetic') }],
    ['/data/escape', { mode: constants.S_IFLNK | 0o777, target: '/outside' }],
    ['/alias', { mode: constants.S_IFLNK | 0o777, target: '/data' }],
    ['/pipe', { mode: constants.S_IFIFO | 0o600 }],
  ])
  let authCount = 0, openCount = 0, readCount = 0, readMode = 'normal', redirectRoot = false, connectionId=0
  const reads=[], liveClients=new Set()
  const resolve = path => {
    if (redirectRoot && (path === '/data' || path.startsWith('/data/'))) return '/outside' + path.slice(5)
    if (path === '/data/escape' || path.startsWith('/data/escape/')) return '/outside' + path.slice(12)
    return path === '/alias' ? '/data' : path.startsWith('/alias/') ? '/data/' + path.slice(7) : path
  }
  const info = (path, follow) => files.get(follow ? resolve(path) : path)
  const server = new Server({ hostKeys: [host.private] }, client => {
    const connection=++connectionId
    liveClients.add(client);client.once('close',()=>liveClients.delete(client))
    client.on('error', () => {})
    client.on('authentication', context => {
      authCount++
      if (context.method !== 'publickey' || context.username !== 'fixture' || context.key.algo !== pub.type ||
          !context.key.data.equals(pub.getPublicSSH()) ||
          context.signature && pub.verify(context.blob, context.signature, context.hashAlgo) !== true) return context.reject()
      context.accept()
    })
    client.on('ready', () => {
      client.on('tcpip', (_accept, reject) => reject())
      client.on('session', accept => {
        const session = accept()
        session.on('shell', (_accept, reject) => reject())
        session.on('exec', (_accept, reject) => reject())
        session.on('pty', (_accept, reject) => reject())
        session.on('sftp', acceptSftp => {
          const sftp = acceptSftp(), handles = new Map()
          let next = 0
          const newHandle = state => { const id = next++, value = Buffer.alloc(4); value.writeUInt32BE(id); handles.set(id, state); return value }
          const stateFor = value => value.length === 4 ? handles.get(value.readUInt32BE()) : undefined
          const metadata = (id, path, follow) => {
            const row = info(path, follow)
            if (!row) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            sftp.attrs(id, attributes(row.mode, row.bytes?.length ?? 0, row.mtime ?? 1000))
          }
          sftp.on('LSTAT', (id, path) => metadata(id, path, false))
          sftp.on('REALPATH', (id, path) => {
            const target = resolve(path), row = files.get(target)
            if (!row) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            sftp.name(id, [{ filename: target, longname: target, attrs: attributes(row.mode, row.bytes?.length ?? 0) }])
          })
          sftp.on('STAT', (id, path) => {
            if (path === '/fixture-drop') return client._sock.destroy()
            if (path === '/fixture-stall') return
            metadata(id, path, true)
          })
          sftp.on('OPENDIR', (id, path) => {
            const target = resolve(path), row = files.get(target)
            if (!row || (row.mode & constants.S_IFMT) !== constants.S_IFDIR) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            sftp.handle(id, newHandle({ target, directory: true, sent: false }))
          })
          sftp.on('READDIR', (id, handle) => {
            const state = stateFor(handle)
            if (!state?.directory) return sftp.status(id, STATUS_CODE.FAILURE)
            if (state.sent) return sftp.status(id, STATUS_CODE.EOF)
            state.sent = true
            const prefix = state.target === '/' ? '/' : state.target + '/'
            const entries = [...files].filter(([name]) => name.startsWith(prefix) && name !== state.target && !name.slice(prefix.length).includes('/'))
              .map(([name, row]) => ({ filename: name.slice(prefix.length), longname: name.slice(prefix.length), attrs: attributes(row.mode, row.bytes?.length ?? 0) }))
            sftp.name(id, entries)
          })
          sftp.on('OPEN', (id, path, flags) => {
            const row = info(path, true)
            if (!row || (row.mode & constants.S_IFMT) !== constants.S_IFREG) return sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
            if (flags !== OPEN_MODE.READ) return sftp.status(id, STATUS_CODE.PERMISSION_DENIED)
            openCount++; sftp.handle(id, newHandle({ row }))
          })
          sftp.on('FSTAT', (id, handle) => {
            const state = stateFor(handle)
            if (!state?.row) return sftp.status(id, STATUS_CODE.FAILURE)
            sftp.attrs(id, attributes(state.row.mode, state.row.bytes.length))
          })
          sftp.on('READ', (id, handle, offset, length) => {
            const state = stateFor(handle)
            if (!state?.row) return sftp.status(id, STATUS_CODE.FAILURE)
            readCount++
            reads.push({connection,handle:handle.readUInt32BE(),offset,length})
            if (readMode === 'drop') return client._sock.destroy()
            if (readMode === 'stall') return
            if (offset >= state.row.bytes.length) return sftp.status(id, STATUS_CODE.EOF)
            const chunk = state.row.bytes.subarray(offset, Math.min(offset + length, state.row.bytes.length))
            if (readMode === 'slow') return setTimeout(() => { if (!client._sock.destroyed) sftp.data(id, chunk) }, 5)
            sftp.data(id, chunk)
          })
          sftp.on('CLOSE', (id, handle) => {
            if (handle.length === 4) handles.delete(handle.readUInt32BE())
            sftp.status(id, STATUS_CODE.OK)
          })
          for (const name of ['REMOVE', 'RENAME', 'MKDIR', 'RMDIR', 'SETSTAT', 'FSETSTAT', 'SYMLINK']) {
            sftp.on(name, id => sftp.status(id, STATUS_CODE.PERMISSION_DENIED))
          }
        })
      })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, source: { host: '127.0.0.1', port: server.address().port, username: 'fixture', fingerprint, privateKey: identity.private },
    bytes, setPublicKey(value) { pub = utils.parseKey(value) }, setReadMode(value) { readMode = value },
    setFileBytes(value) { files.get('/data/file.txt').bytes = value },
    addFile(name,contents) { files.set('/data/'+name,{mode:constants.S_IFREG|0o644,bytes:contents}) },
    redirectPhotoRoot() { redirectRoot = true },
    addPhotos(count, contents) {
      files.set('/data/nested', { mode: constants.S_IFDIR | 0o755 })
      files.set('/data/nested/child.png', { mode: constants.S_IFREG | 0o644, bytes: contents })
      for (let i = 0; i < count; i++) files.set('/data/synthetic-' + String(i).padStart(4, '0') + '.png',
        { mode: constants.S_IFREG | 0o644, bytes: contents })
    },
    addFixtureGrandchild(contents) {
      files.set('/data/nested/deeper', { mode: constants.S_IFDIR | 0o755 })
      files.set('/data/nested/deeper/grandchild.png', { mode: constants.S_IFREG | 0o644, bytes: contents })
    },
    addTestPhoto(name, contents) {
      if (!/^fixture-[a-z0-9.-]+$/i.test(name)) throw new Error('invalid_synthetic_name')
      files.set('/data/' + name, { mode: constants.S_IFREG | 0o644, bytes: contents })
    },
    addTestDirectory(name) {
      if (!/^fixture-[a-z0-9.-]+$/i.test(name)) throw new Error('invalid_synthetic_name')
      files.set('/data/' + name, { mode: constants.S_IFDIR | 0o755 })
      files.get('/data').mtime = (files.get('/data').mtime ?? 1000) + 1
    },
    removeTestDirectory(name) {
      if (!/^fixture-[a-z0-9.-]+$/i.test(name)) throw new Error('invalid_synthetic_name')
      files.delete('/data/' + name)
      files.get('/data').mtime = (files.get('/data').mtime ?? 1000) + 1
    },
    addNestedTestPhoto(name, contents) {
      if (!/^fixture-[a-z0-9.-]+$/i.test(name)) throw new Error('invalid_synthetic_name')
      if (!files.has('/data/nested')) files.set('/data/nested', { mode: constants.S_IFDIR | 0o755 })
      files.set('/data/nested/' + name, { mode: constants.S_IFREG | 0o644, bytes: contents })
      files.get('/data/nested').mtime = (files.get('/data/nested').mtime ?? 1000) + 1
    },
    removeNestedTestPhoto(name) {
      if (!/^fixture-[a-z0-9.-]+$/i.test(name)) throw new Error('invalid_synthetic_name')
      files.delete('/data/nested/' + name)
      files.get('/data/nested').mtime = (files.get('/data/nested').mtime ?? 1000) + 1
    },
    populate(count) { for (let i = 0; i < count; i++) files.set('/entry-' + String(i).padStart(4, '0'),
      { mode: constants.S_IFREG | 0o644, bytes: Buffer.from('x') }) },
    counts: () => ({ authCount, openCount, readCount, liveClients:liveClients.size }), reads:()=>[...reads] }
}
