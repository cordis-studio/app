import { createElement as h, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createSharedUi } from '../../shared/create-ui.mjs'
import '../../shared/ui.css'

const { Avatar } = createSharedUi({ Button: props => h('button', props) })
const good = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgUGj4DwACZAGgLoXfCgAAAABJRU5ErkJggg=='
const bytes = atob(good.slice('data:image/png;base64,'.length))
const broken = 'data:image/png;base64,' + btoa(bytes.slice(0, 33) + bytes.slice(-12))

function Fixture() {
  const [source, setSource] = useState(broken)
  return h('main', null,
    h('div', { id: 'valid' }, h(Avatar, { src: good, name: '用户甲', status: { label: '已启用', tone: 'success' }, 'data-enabled': 'true' })),
    h('div', { id: 'name' }, h(Avatar, { name: 'alice', status: { label: '已停用', tone: 'neutral' } })),
    h('div', { id: 'service' }, h(Avatar, { name: 'service-account', kind: 'service' })),
    h('div', { id: 'empty' }, h(Avatar, { name: '' })),
    h('div', { id: 'external' }, h(Avatar, { src: 'https://avatar-private.example.invalid/a.png', name: 'External' })),
    h('div', { id: 'script' }, h(Avatar, { src: 'javascript:alert(1)', name: 'Script' })),
    h('div', { id: 'invalid' }, h(Avatar, { src: 'data:image/png;base64,AAAA', name: 'Invalid' })),
    h('div', { id: 'loading-error' }, h(Avatar, { src: source, name: 'Broken', 'aria-hidden': true })),
    h('button', { type: 'button', onClick: () => setSource(null) }, 'clear'),
    h('button', { type: 'button', onClick: () => setSource(good) }, 'restore'),
    h('button', { type: 'button', onClick: () => setSource(broken) }, 'break'),
  )
}
createRoot(document.getElementById('root')).render(h(Fixture))
