import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, Layers, Trash2 } from 'lucide-react'
import { useRevalidatedResource } from '../use-revalidated-resource.js'

const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
const containerStates = new Set(['running', 'created', 'exited', 'paused', 'restarting', 'dead', 'removing'])
const removalBlocks = new Set([
  'image_cleanup_disabled', 'image_not_approved', 'image_multiple_tags', 'image_in_use', 'image_usage_unavailable',
])

function imageSize(bytes, locale, t) {
  if (!Number.isFinite(bytes) || bytes < 0) return t('value.missing')
  const index = bytes === 0 ? 0 : Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10))
  return t('value.bytes', {
    count: (bytes / 1024 ** index).toLocaleString(locale, { maximumFractionDigits: 1 }),
    unit: units[index],
  })
}

function ImageFields({ image, locale, t, Button }) {
  const [feedback, setFeedback] = useState(null)
  const created = new Date(image.createdAt * 1000)
  const missing = t('value.missing')
  const fields = [
    ['field.size', imageSize(image.sizeBytes, locale, t)],
    ['detail.createdAt', Number.isFinite(image.createdAt) && !Number.isNaN(created.getTime())
      ? created.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : missing],
    ...(image.os ? [['image.os', image.os]] : []),
    ...(image.architecture ? [['field.architecture', image.architecture]] : []),
  ]
  const references = [
    ['image.id', 'image.copyId', [image.id]],
    ['image.tags', 'image.copyTag', image.tags],
    ['image.digests', 'image.copyDigest', image.digests],
  ]

  async function copy(value, label) {
    try {
      await navigator.clipboard.writeText(value)
      setFeedback({ value, label, ok: true })
    } catch {
      setFeedback({ value, label, ok: false })
    }
  }

  return <>
    <dl className="docker-container-detail">
      {fields.map(([key, value]) => <div key={key}><dt>{t(key)}</dt><dd>{value}</dd></div>)}
    </dl>
    <dl className="docker-image-references">
      {references.map(([key, copyKey, values]) => <div key={key}>
        <dt>{t(key)}</dt>
        <dd>{values.length ? <ul role="list">
          {values.map(value => <li key={value}>
            <code>{value}</code>
            <Button type="button" size="icon" variant="ghost" title={t(copyKey, { value })}
              aria-label={t(copyKey, { value })} onClick={() => void copy(value, t(key))}>
              {feedback?.ok && feedback.value === value ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            </Button>
          </li>)}
        </ul> : <span>{missing}</span>}</dd>
      </div>)}
    </dl>
    <span className="docker-image-copy-feedback" role="status">{feedback && t(feedback.ok ? 'image.copied' : 'image.copyFailed', { label: feedback.label })}</span>
  </>
}

export default function DockerImagePanel({
  row, source, request, canManage, locale, t, ui, labels, mutation, status, onClose, onInspectContainer,
}) {
  const { Button, ConfirmAction, Dialog, DialogPanel, StatusMessage } = ui
  const opener = useRef(source)
  const submitted = useRef(false)
  const read = useCallback(signal => request('image-detail', { id: row.id }, { signal }), [request, row.id])
  const { state, refresh } = useRevalidatedResource(read, undefined, { keepLastValue: true, timeoutCode: 'engine_timeout' })
  const image = state.value?.image
  const operationKey = JSON.stringify(['remove-image', row.id])
  const ownOperation = submitted.current && mutation.operation?.key === operationKey ? mutation.operation : null
  const phase = ownOperation?.phase
  const deleting = mutation.busy && Boolean(ownOperation)
  const usageIncomplete = image?.usageComplete === false || image?.removeBlocked === 'image_usage_unavailable'
  const reason = removalBlocks.has(image?.removeBlocked) && image.removeBlocked !== 'image_usage_unavailable'
    ? t(`error.${image.removeBlocked}`) : undefined

  useEffect(() => {
    if (phase === 'succeeded') onClose()
    if (phase === 'failed' || phase === 'taskUnavailable' || phase === 'interrupted') refresh()
  }, [phase, refresh, onClose])

  const footer = canManage && state.phase === 'ready' && image?.canRemove === true
    ? <ConfirmAction label={t('image.remove')} triggerVariant="outline"
        triggerIcon={<Trash2 aria-hidden="true" />} confirmVariant="destructive"
        confirmLabel={t('image.confirmRemove')} cancelLabel={labels.cancel} closeLabel={labels.close}
        detail={t('image.removePrompt', { reference: image.tags[0] ?? image.id })}
        pending={mutation.busy}
        error={phase === 'requestError' ? labels.errors[ownOperation.error?.code] ?? labels.unavailable : undefined}
        onConfirm={() => {
          submitted.current = true
          return mutation.submit('remove-image', { id: row.id }, {
            key: operationKey, label: t('image.remove'), inline: true,
          })
        }} />
    : undefined

  return <Dialog open onOpenChange={open => { if (!open && !deleting) onClose() }}>
    <DialogPanel title={row.reference} icon={<Layers aria-hidden="true" />} closeLabel={labels.close}
      description={t('image.details')} side="right" mobile="fullscreen"
      footer={footer} closeDisabled={deleting}
      onCloseAutoFocus={event => {
        event.preventDefault()
        if (opener.current?.isConnected) opener.current.focus()
      }}>
      <div className="docker-image-panel">
        {ownOperation && status}
        {state.phase === 'loading' && <StatusMessage kind="info">{labels.loading}</StatusMessage>}
        {state.phase === 'unavailable' && <div className="docker-container-feedback">
          <StatusMessage kind="error">{labels.errors[state.code] ?? labels.unavailable}</StatusMessage>
          <Button type="button" variant="outline" size="sm" onClick={refresh}>{t('connection.retry')}</Button>
        </div>}
        {state.phase === 'ready' && image && <>
          <ImageFields {...{ image, locale, t, Button }} />
          <section className="docker-image-usage" aria-label={t('image.usage')}>
            <h3>{t('image.usage')}</h3>
            {image.containers.length
              ? <ul role="list">{image.containers.map(container => (
                  <li key={container.id}>
                    <Button type="button" variant="link" className="management-inspect" onClick={() => onInspectContainer(container)}>
                      {container.name}
                    </Button>
                    <span className="management-state" data-engine-state={container.state}>
                      {t(containerStates.has(container.state) ? `state.${container.state}` : 'state.unknown')}
                    </span>
                  </li>
                ))}</ul>
              : !usageIncomplete && <p>{t('image.unused')}</p>}
            {usageIncomplete && <StatusMessage kind="info">{t('error.image_usage_unavailable')}</StatusMessage>}
          </section>
          {reason && <StatusMessage kind="info">{reason}</StatusMessage>}
        </>}
      </div>
    </DialogPanel>
  </Dialog>
}
