import React, { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { CircleAlert, Clock3, FileText, Flag, Inbox as InboxIcon, LoaderCircle, Mail, MailOpen, Send, Type } from 'lucide-react'
import { Button, Select } from '../shared-ui.jsx'
import { requestSystem } from '../platform-client.js'
import { useRevalidatedResource } from '../use-revalidated-resource.js'
import { useTranslation } from '../i18n.js'
import { Notification } from './Notification.jsx'
import './inbox.css'

export function useInbox(ownerId) {
  const read = useCallback(signal => ownerId && requestSystem('inbox', { signal }), [ownerId])
  const { state, refresh } = useRevalidatedResource(ownerId ? read : null, 15_000, { keepLastValue: true })

  async function mark(id) {
    try {
      await requestSystem('inbox/read', { method: 'POST', input: { id } })
    } finally {
      refresh()
    }
  }

  return { state, refresh, mark }
}

function InboxState({ icon: Icon, children, error }) {
  return <div className="inbox-state" role={error ? 'alert' : 'status'}>
    <Icon size={24} strokeWidth={1.6} aria-hidden="true" />
    <span>{children}</span>
  </div>
}

function Announcement({ refresh, onPublished }) {
  const { t } = useTranslation()
  const priorityId = useId()
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [priority, setPriority] = useState('info')
  const [deliverAt, setDeliverAt] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const submission = useRef(null)

  useLayoutEffect(() => () => { submission.current = null }, [])

  async function submit(event) {
    event.preventDefault()
    if (submission.current) return
    const request = Symbol()
    submission.current = request
    setPending(true)
    setError(false)
    try {
      await requestSystem('inbox/announcements', {
        method: 'POST',
        input: { title, body, priority, ...(deliverAt && { deliverAt: new Date(deliverAt).getTime() }) },
      })
      refresh()
      if (submission.current === request) onPublished()
    } catch {
      if (submission.current === request) setError(true)
    } finally {
      if (submission.current === request) {
        submission.current = null
        setPending(false)
      }
    }
  }

  return <form className="inbox-form" aria-label={t('inbox.announce')} onSubmit={submit}>
    <div className="inbox-form-scroll">
      <fieldset disabled={pending}>
        <div className="inbox-form-fields">
          <label>
            <span><Type aria-hidden="true" />{t('inbox.subject')}</span>
            <input required maxLength={160} value={title} onChange={event => setTitle(event.currentTarget.value)} />
          </label>
          <label className="inbox-form-body">
            <span><FileText aria-hidden="true" />{t('inbox.body')}</span>
            <textarea required maxLength={4000} rows={5} value={body} onChange={event => setBody(event.currentTarget.value)} />
          </label>
          <div className="inbox-form-delivery">
            <div className="inbox-form-field">
              <label htmlFor={priorityId}><Flag aria-hidden="true" />{t('inbox.priority')}</label>
              <Select id={priorityId} icon={Flag} value={priority} onValueChange={setPriority} disabled={pending}>
                {['info', 'warning', 'critical'].map(value => <option key={value} value={value}>{t(`inbox.${value}`)}</option>)}
              </Select>
            </div>
            <label>
              <span><Clock3 aria-hidden="true" />{t('inbox.deliverAt')}</span>
              <input type="datetime-local" value={deliverAt} onChange={event => setDeliverAt(event.currentTarget.value)} />
            </label>
          </div>
          {priority === 'critical' && <p className="inbox-form-hint">{t('inbox.criticalHint')}</p>}
        </div>
      </fieldset>
    </div>
    <div className="inbox-form-actions">
      <Button type="submit" disabled={pending}><Send aria-hidden="true" />{t('inbox.send')}</Button>
    </div>
    {error && <Notification kind="error">{t('status.unavailable')}</Notification>}
  </form>
}

const mailLabels = {
  sent: 'inbox.mailSent',
  cancelled: 'inbox.mailCancelled',
  uncertain: 'inbox.mailUncertain',
  failed: 'inbox.mailUncertain',
}

function MessageList({ messages, mark }) {
  const { t, formatDateTime } = useTranslation()
  const [error, setError] = useState(false)

  async function read(id) {
    setError(false)
    try {
      await mark(id)
    } catch {
      setError(true)
    }
  }

  return <>
    <ul className="inbox-list">
      {messages.map(message => {
        const Icon = message.read ? MailOpen : Mail
        const delivery = new Date(message.deliverAt)
        return <li key={message.id}>
          <button type="button" className="inbox-message" data-unread={!message.read || undefined}
            aria-disabled={message.read || undefined} onClick={message.read ? undefined : () => void read(message.id)}>
            <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
            <span className="inbox-message-copy">
              <span className="inbox-message-title">
                {message.title}
                {!message.read && <span className="sr-only">{t('inbox.unread')}</span>}
              </span>
              <span className="inbox-message-body">{message.body}</span>
              <span className="inbox-message-meta">
                <time dateTime={delivery.toISOString()}>{formatDateTime(delivery, { dateStyle: 'short', timeStyle: 'short' })}</time>
                {message.mailState && <span>{t(mailLabels[message.mailState] ?? 'inbox.mailQueued')}</span>}
              </span>
            </span>
          </button>
        </li>
      })}
    </ul>
    {error && <Notification kind="error">{t('status.unavailable')}</Notification>}
  </>
}

export default function InboxPage({ page, inbox, onPublished }) {
  const { t } = useTranslation()
  const { state, refresh, mark } = inbox
  const data = state.value
  const unavailable = <InboxState icon={CircleAlert} error>{t('status.unavailable')}</InboxState>

  let content
  if (state.phase === 'loading') {
    content = <InboxState icon={LoaderCircle}>{t('status.loading')}</InboxState>
  } else if (page === 'compose') {
    content = data?.canManage ? <Announcement refresh={refresh} onPublished={onPublished} /> : unavailable
  } else if (data?.messages.length) {
    content = <>
      <MessageList messages={data.messages} mark={mark} />
      {state.phase === 'unavailable' && <Notification kind="error" placement="top">{t('status.unavailable')}</Notification>}
    </>
  } else {
    content = state.phase === 'unavailable' ? unavailable : <InboxState icon={InboxIcon}>{t('inbox.empty')}</InboxState>
  }

  return <div className="inbox-page" data-page={page}>{content}</div>
}
