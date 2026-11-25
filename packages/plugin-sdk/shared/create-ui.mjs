import { createElement as h, Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

// Identity avatars are local, bounded PNG data URLs. Reject other sources at
// the display boundary so an untrusted value cannot trigger a network request.
function isIdentityAvatar(value) {
  const prefix = 'data:image/png;base64,'
  const maxBytes = 256 * 1024
  if (typeof value !== 'string' || !value.startsWith(prefix) ||
      value.length > prefix.length + Math.ceil(maxBytes / 3) * 4 ||
      typeof globalThis.atob !== 'function' || typeof globalThis.btoa !== 'function') return false
  const encoded = value.slice(prefix.length)
  try {
    const bytes = globalThis.atob(encoded)
    if (bytes.length < 45 || bytes.length > maxBytes || globalThis.btoa(bytes) !== encoded) return false
    const signature = [137, 80, 78, 71, 13, 10, 26, 10]
    const ending = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]
    if (!signature.every((value, index) => bytes.charCodeAt(index) === value) ||
        bytes.charCodeAt(8) !== 0 || bytes.charCodeAt(9) !== 0 || bytes.charCodeAt(10) !== 0 || bytes.charCodeAt(11) !== 13 ||
        bytes.slice(12, 16) !== 'IHDR' || !ending.every((value, index) => bytes.charCodeAt(bytes.length - 12 + index) === value)) return false
    const dimension = offset => (((bytes.charCodeAt(offset) * 256 + bytes.charCodeAt(offset + 1)) * 256 +
      bytes.charCodeAt(offset + 2)) * 256 + bytes.charCodeAt(offset + 3))
    const width = dimension(16), height = dimension(20)
    return width > 0 && width <= 256 && height > 0 && height <= 256
  } catch { return false }
}

export function createSharedUi({ Button, Input = 'input', Select = 'select', Dialog, DialogPanel, DialogTrigger, FieldHelp }) {
  if (!Button) throw new TypeError('The host must provide its shared Button')

  function Avatar({ src, name, kind = 'user', status, className, ...props }) {
    const [failed, setFailed] = useState(false)
    const validSource = useMemo(() => isIdentityAvatar(src), [src])
    useBrowserLayoutEffect(() => { setFailed(false) }, [src])
    const safeName = typeof name === 'string' ? name.trim() : ''
    const subjectKind = kind === 'service' ? 'service' : 'user'
    const label = typeof status?.label === 'string' ? status.label.trim() : ''
    const tone = ['neutral', 'success', 'warning', 'error'].includes(status?.tone) ? status.tone : 'neutral'
    const nameAndStatus = [safeName, label].filter(Boolean).join(', ')
    const hidden = props['aria-hidden'] === true || props['aria-hidden'] === 'true'
    const accessible = hidden ? {} : nameAndStatus || props['aria-label'] ? {
      role: props.role ?? 'img', 'aria-label': props['aria-label'] ?? nameAndStatus,
    } : props.role ? {} : { 'aria-hidden': true }
    const symbol = subjectKind === 'service'
      ? h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
      h('rect', { x: 4, y: 7, width: 16, height: 13, rx: 3 }), h('path', { d: 'M12 3v4M8 12h.01M16 12h.01M8 16h8' }))
      : safeName ? Array.from(safeName)[0]?.toLocaleUpperCase()
        : h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
          strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
        h('circle', { cx: 12, cy: 8, r: 4 }), h('path', { d: 'M4.5 21v-1a7.5 7.5 0 0 1 15 0v1' }))
    return h('span', { ...props, ...accessible, className: ['cordiss-ui-avatar', className].filter(Boolean).join(' '),
      'data-kind': subjectKind, title: props.title ?? (label || undefined) },
    validSource && !failed
      ? h('img', { className: 'cordiss-ui-avatar__image', src, alt: '', draggable: false, onError: () => setFailed(true) })
      : h('span', { className: 'cordiss-ui-avatar__fallback', 'aria-hidden': true }, symbol),
    label && h('span', { className: 'cordiss-ui-avatar__status', 'data-tone': tone, 'aria-hidden': true }))
  }

  function ResourceTable({ rows, rowKey, columns, filter, pagination, pending, emptyLabel }) {
    return h('div', { className: 'cordiss-ui-stack', 'aria-busy': Boolean(pending) },
      filter && h('label', { className: 'cordiss-ui-field' },
        filter.label,
        h(Input, { type: 'search', value: filter.value, onChange: event => filter.onChange(event.target.value) })),
      h('div', { className: 'cordiss-ui-table-scroll' },
        h('table', { className: 'cordiss-ui-table' },
          h('thead', null, h('tr', null, columns.map(column =>
            h('th', { key: column.id, scope: 'col' }, column.header)))),
          h('tbody', null, rows.map(row =>
            h('tr', { key: rowKey(row) }, columns.map(column =>
              h('td', { key: column.id }, column.render(row)))))))),
      !pending && rows.length === 0 && h(StatusMessage, { kind: 'info' }, emptyLabel),
      pagination && h('div', { className: 'cordiss-ui-actions' },
        h(Button, {
          type: 'button', variant: 'outline', disabled: pending || pagination.page <= 1,
          onClick: () => pagination.onPageChange(pagination.page - 1),
        }, pagination.previousLabel),
        h(Button, {
          type: 'button', variant: 'outline', disabled: pending ||
            pagination.page * pagination.pageSize >= pagination.total,
          onClick: () => pagination.onPageChange(pagination.page + 1),
        }, pagination.nextLabel)))
  }

  function SchemaForm({
    id, schema, value, onChange, onSubmit, submitLabel, onCancel, cancelLabel, pending, error, fieldIcons,
    hideDefaultActions = false,
  }) {
    const fields = Object.entries(schema.properties)
    const prefix = useId()
    const required = new Set(schema.required)
    function update(name, fieldValue) {
      const next = { ...value }
      if (fieldValue === undefined) delete next[name]
      else Object.defineProperty(next, name, { value: fieldValue, enumerable: true, configurable: true, writable: true })
      onChange(next)
    }

    return h('form', {
      id,
      className: 'cordiss-ui-stack',
      onSubmit: event => {
        event.preventDefault()
        if (pending) return
        const next = { ...value }
        for (const [name, field] of fields) {
          if (!required.has(name) || Object.hasOwn(next, name)) continue
          let initial
          if (field.type === 'array') initial = []
          else if (field.type === 'boolean' && !field.enum) initial = false
          if (initial !== undefined) Object.defineProperty(next, name, { value: initial, enumerable: true, configurable: true, writable: true })
        }
        onSubmit(next)
      },
    }, h('fieldset', { className: 'cordiss-ui-fieldset cordiss-ui-stack', disabled: pending },
      fields.map(([name, field], index) => {
        const id = prefix + '-' + index
        const describedBy = field.description ? id + '-description' : undefined
        const accessible = { id, name, 'aria-describedby': describedBy }
        const description = field.description && h('small', { id: describedBy, ...(FieldHelp && { className: 'sr-only' }) }, field.description)
        const help = field.description && FieldHelp ? h(FieldHelp, { description: field.description }) : null
        const fieldValue = Object.hasOwn(value, name) ? value[name] : undefined
        const icon = fieldIcons && Object.hasOwn(fieldIcons, name) && fieldIcons[name]
        const title = icon ? h('span', { className: 'cordiss-ui-field-heading' },
          h('span', { 'aria-hidden': true }, icon), field.title ?? name) : field.title ?? name
        if (field.type === 'array') {
          const selected = Array.isArray(fieldValue) ? fieldValue : []
          return h('fieldset', {
            className: 'cordiss-ui-fieldset cordiss-ui-field', key: name,
            'aria-describedby': describedBy, disabled: field.readOnly,
          }, h('legend', null, title, help),
          description,
          field.items.enum.map((item, optionIndex) => h('label', { key: optionIndex },
            h('input', {
              type: 'checkbox', name, checked: selected.includes(item), disabled: field.optionDisabled?.[optionIndex],
              onChange: event => update(name, event.currentTarget.checked
                ? [...selected, item] : selected.filter(value => value !== item)),
            }), ' ', field.optionLabels?.[optionIndex] ?? String(item))))
        }
        let control
        if (field.enum) {
          const selected = field.enum.indexOf(fieldValue)
          const mandatory = required.has(name)
          control = h(Select, {
            ...accessible, value: selected < 0 ? '' : String(selected), required: mandatory, disabled: field.readOnly,
            onChange: event => update(name, event.target.value === '' ? undefined : field.enum[Number(event.target.value)]),
          }, h('option', { value: '', disabled: mandatory, hidden: mandatory }, field.placeholder || ''),
          ...field.enum.map((item, index) => h('option', { key: index, value: String(index), disabled: field.optionDisabled?.[index] },
            field.optionLabels?.[index] ?? String(item))))
        } else if (field.type === 'boolean') {
          control = h('input', {
            ...accessible, type: 'checkbox', checked: fieldValue === true, disabled: field.readOnly,
            onChange: event => update(name, event.target.checked),
          })
        } else if (field.type === 'number' || field.type === 'integer') {
          const integer = field.type === 'integer'
          control = h(Input, {
            ...accessible, type: 'number', value: fieldValue ?? '', required: required.has(name), readOnly: field.readOnly,
            min: integer && field.minimum !== undefined ? Math.ceil(field.minimum) : field.minimum,
            max: integer && field.maximum !== undefined ? Math.floor(field.maximum) : field.maximum,
            step: integer ? 1 : 'any',
            onChange: event => update(name, Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : undefined),
          })
        } else {
          const password = field.format === 'password'
          // JSON Schema measures Unicode code points. Native minlength/maxlength
          // use UTF-16 units and can discard otherwise valid characters.
          const pattern = field.minLength !== undefined || field.maxLength !== undefined
            ? String.raw`[\s\S]{${field.minLength ?? 0},${field.maxLength ?? ''}}` : undefined
          control = h(Input, {
            ...accessible, value: fieldValue ?? '', required: required.has(name),
            type: password ? 'password' : 'text', autoComplete: field.autoComplete, readOnly: field.readOnly,
            pattern, placeholder: field.placeholder,
            onChange: event => update(name, password && event.target.value === '' ? undefined : event.target.value),
          })
        }
        return h('div', { className: 'cordiss-ui-field', key: name },
          h('div', { className: 'cordiss-ui-field-heading-row' }, h('label', { htmlFor: id }, title), help),
          control, description)
      }),
      error && h(StatusMessage, { kind: 'error' }, error),
      !hideDefaultActions && h('div', { className: 'cordiss-ui-actions' },
        onCancel && cancelLabel && h(Button, { type: 'button', variant: 'outline', onClick: () => onCancel() }, cancelLabel),
        h(Button, { type: 'submit' }, submitLabel))))
  }

  function TaskProgress({ label, completed, total, detail }) {
    const id = useId()
    const known = Number.isFinite(total) && total > 0 && Number.isFinite(completed)
    return h('div', { className: 'cordiss-ui-field' },
      h('label', { htmlFor: id }, label),
      h('progress', {
        className: 'cordiss-ui-progress', id,
        max: known ? total : undefined,
        value: known ? Math.max(0, Math.min(completed, total)) : undefined,
      }),
      detail && h('small', null, detail))
  }

  function StoragePicker({ label, items, selectedId, onSelect, onOpen, openLabel, onUp, upLabel, emptyLabel }) {
    return h('fieldset', { className: 'cordiss-ui-fieldset cordiss-ui-stack' },
      h('legend', null, label),
      onUp && h('div', null, h(Button, { type: 'button', variant: 'outline', onClick: onUp }, upLabel)),
      items.length ? h('ul', { className: 'cordiss-ui-list' },
        items.map(item => h('li', { key: item.id, className: 'cordiss-ui-actions' },
          h(Button, {
            type: 'button', variant: selectedId === item.id ? 'secondary' : 'ghost',
            'aria-pressed': selectedId === item.id, disabled: item.disabled, onClick: () => onSelect(item.id),
          }, item.name),
          item.kind === 'directory' && onOpen && h(Button, {
            type: 'button', variant: 'outline', disabled: item.disabled, onClick: () => onOpen(item.id),
          }, openLabel)))) : h(StatusMessage, { kind: 'info' }, emptyLabel))
  }

  function StatusMessage({ kind, children }) {
    return h('div', { className: 'cordiss-ui-status', 'data-kind': kind, role: kind === 'error' ? 'alert' : 'status' }, children)
  }

  function ConfirmAction({
    label, triggerIcon, triggerIconOnly = false, confirmLabel, cancelLabel, closeLabel, detail,
    onConfirm, pending, error, triggerVariant, confirmVariant,
  }) {
    const ref = useRef(null)
    const id = useId()
    const [open, setOpen] = useState(false)
    const [busy, setBusy] = useState(false)
    const waiting = busy || pending
    const sharedDialog = Boolean(Dialog && DialogPanel && DialogTrigger)
    const close = () => sharedDialog ? setOpen(false) : ref.current?.close()
    useEffect(() => {
      const dialog = ref.current
      return () => dialog?.close()
    }, [])
    const iconOnly = triggerIconOnly && Boolean(triggerIcon)
    const trigger = h(Button, {
      type: 'button', variant: triggerVariant, disabled: pending,
      ...(iconOnly && { size: 'icon', title: label, 'aria-label': label }),
      onClick: sharedDialog ? undefined : () => ref.current.showModal(),
    }, triggerIcon, iconOnly ? null : label)
    const actions = h(Fragment, null,
      h(Button, { type: 'button', variant: 'outline', disabled: waiting, onClick: close }, cancelLabel),
      h(Button, {
        type: 'button', variant: confirmVariant, disabled: waiting,
        onClick: async () => {
          setBusy(true)
          try {
            if (await onConfirm() !== false) close()
          } finally {
            setBusy(false)
          }
        },
      }, confirmLabel))
    const feedback = error ? h(StatusMessage, { kind: 'error' }, error) : null
    if (sharedDialog) {
      const closeName = closeLabel ?? (typeof document !== 'undefined' &&
        document.documentElement.lang.startsWith('zh') ? '关闭' : 'Close')
      return h(Dialog, { open, onOpenChange: next => { if (next || !waiting) setOpen(next) } },
        h(DialogTrigger, { asChild: true }, trigger),
        h(DialogPanel, {
          title: confirmLabel, icon: triggerIcon, description: detail, closeLabel: closeName,
          closeDisabled: waiting, footer: actions,
        }, feedback))
    }
    return h(Fragment, null, trigger,
      h('dialog', {
        ref, className: 'cordiss-ui-dialog', 'aria-labelledby': id,
        onCancel: event => { if (waiting) event.preventDefault() },
      }, h('div', { className: 'cordiss-ui-stack' },
        h('strong', { id }, confirmLabel),
        detail,
        feedback,
        h('div', { className: 'cordiss-ui-actions' }, actions))))
  }

  return Object.freeze({ Avatar, ResourceTable, SchemaForm, TaskProgress, StoragePicker, StatusMessage, ConfirmAction })
}
