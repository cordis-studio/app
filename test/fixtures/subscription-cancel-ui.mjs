import React from 'react'
import { createRoot } from 'react-dom/client'
import { defaultSubscriptionMode, useSubscriptionCancellation } from '../../plugins/model-services/subscription-cancel.js'

const calls = []
const request = async (path, options) => { calls.push({ path, method: options.method }); return { ok: true } }
let root
function Probe({ sourceId, session, status }) {
  useSubscriptionCancellation(React, sourceId, session, status, request)
  return React.createElement('span', { id: 'mounted' }, status)
}
function render(props) { root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, props))) }
window.fixture = {
  calls,
  mode: defaultSubscriptionMode,
  mount(props) { root = createRoot(document.getElementById('root')); render(props) },
  change: render,
  unmount() { if (root) { root.unmount(); root = null } },
}
