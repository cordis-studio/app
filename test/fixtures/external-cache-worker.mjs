import { openCacheSafety } from '../../plugins/external-storage/cache-safety.js'
import { openPluginState } from '../../src/plugin-state.js'

const database = await openPluginState(process.argv[2]), base = database.forPlugin('external-storage')
let writesFail = process.argv[3] === 'fail-start', readsFail = false
let written = false
const store = { read: () => { if (readsFail) throw new Error('injected_read_failure'); return base.read() },
  update: fn => { if (writesFail) throw new Error('injected_write_failure'); return base.update(fn) } }
const safety = openCacheSafety(store)
process.send({ ready: true, mayRestore: safety.mayRestore, epoch: safety.epoch('fixture') })
process.on('message', async message => {
  try {
    let value
    switch (message.command) {
      case 'epoch': value = safety.epoch('fixture'); break
      case 'read': value = safety.read('fixture', (root, epoch) => {
        const snapshot = root.syntheticSnapshot
        return (safety.mayRestore || written) && JSON.stringify(snapshot?.epoch) === JSON.stringify(epoch) ? snapshot.value : null
      }); break
      case 'save': {
        const epoch = safety.epoch('fixture')
        value = safety.update('fixture', epoch, root => { root.syntheticSnapshot = { epoch, value: message.value }; return true })
        written = true
        break
      }
      case 'invalidate': value = safety.invalidate('fixture', root => { delete root.syntheticSnapshot }, true); break
      case 'fail-writes': writesFail = true; value = true; break
      case 'fail-reads': readsFail = true; value = true; break
      case 'close': safety.close(); database.close(); process.send({ seq: message.seq, value: true }, () => process.exit(0)); return
      default: throw new Error('invalid_fixture_command')
    }
    process.send({ seq: message.seq, value: value ?? null })
  } catch (error) { process.send({ seq: message.seq, error: error.code ?? error.message }) }
})
