import { createElement as h, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createSharedUi } from '../../shared/create-ui.mjs'

const { SchemaForm } = createSharedUi({ Button: ({ variant, ...props }) => h('button', props) })
const schema = {
  type: 'object',
  required: ['active', 'emptyGroups'],
  properties: {
    username: { type: 'string', title: '用户名', autoComplete: 'username', readOnly: true },
    password: { type: 'string', title: '新密码', format: 'password', autoComplete: 'new-password' },
    groups: {
      type: 'array', title: '用户组', description: '选择要加入的用户组',
      items: { type: 'string', enum: ['writers', 'legacy'] },
      optionLabels: ['编辑成员', '旧成员组'], optionDisabled: [false, true],
    },
    emptyGroups: { type: 'array', title: '附加用户组', items: { enum: ['staff'] }, optionLabels: ['职员'] },
    levels: { type: 'array', title: '访问等级', items: { enum: [2, false] }, optionLabels: ['等级二', '停用'] },
    active: { type: 'boolean', title: '启用' },
    attempts: { type: 'integer', title: '次数' },
    minimumInteger: { type: 'integer', title: '受限整数', minimum: 1.5 },
    shortText: { type: 'string', title: '简短文本', maxLength: 2 },
  },
}

function Fixture() {
  const [value, onChange] = useState({ username: 'fixture-user', groups: ['legacy'], attempts: 3 })
  const [submitted, setSubmitted] = useState(undefined)
  const [pending, setPending] = useState(false)
  const [canceled, setCanceled] = useState(0)
  return h('main', null,
    h('button', { type: 'button', onClick: () => setPending(current => !current) }, '切换等待'),
    h(SchemaForm, {
      schema, value, onChange, onSubmit: setSubmitted, submitLabel: '保存', pending,
      onCancel: () => setCanceled(current => current + 1), cancelLabel: '取消',
    }),
    h('output', { 'aria-label': '取消次数' }, canceled),
    h('output', { 'aria-label': '提交数据' }, JSON.stringify(submitted)),
  )
}

createRoot(document.getElementById('root')).render(h(Fixture))
