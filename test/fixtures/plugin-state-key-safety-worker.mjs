import { openPluginState } from '../../src/plugin-state.js'

const [, , directory, id] = process.argv
const state = await openPluginState(directory)
try {
  state.forPlugin(id).update(value => { value.ready = true })
} finally {
  state.close()
}
