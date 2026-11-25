import React, { useRef } from 'react'
import { Download, Upload } from 'lucide-react'
import { useTranslation } from '../i18n.js'
import { Button, ConfirmAction, ResourceTable } from '../shared-ui.jsx'

const units = ['B', 'KiB', 'MiB', 'GiB']

function formattedSize(value, formatNumber) {
  if (!Number.isFinite(value) || value < 0) return '—'
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${formatNumber(value, { maximumFractionDigits: 1 })} ${units[unit]}`
}

export function FilePanel({ files, pending, onUpload, onDownload, onDelete, onOpen }) {
  const input = useRef(null)
  const { t, formatNumber } = useTranslation()

  return (
    <div className="cordiss-ui-stack">
      {onUpload && (
        <div>
          <input
            ref={input}
            type="file"
            hidden
            onChange={event => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) onUpload(file)
            }}
          />
          <Button type="button" variant="outline" onClick={() => input.current?.click()} disabled={pending}>
            <Upload aria-hidden="true" />{t('files.upload')}
          </Button>
        </div>
      )}
      <ResourceTable
        rows={files}
        rowKey={file => file.id}
        pending={pending}
        emptyLabel={t('files.empty')}
        columns={[
          {
            id: 'name', header: t('files.name'),
            render: file => file.kind === 'directory' && onOpen
              ? <Button type="button" variant="link" onClick={() => onOpen(file)}>{file.name}</Button>
              : file.name,
          },
          { id: 'size', header: t('files.size'), render: file => formattedSize(file.size, formatNumber) },
          {
            id: 'actions', header: t('management.actions'),
            render: file => (
              <>
                {onDownload && file.kind !== 'directory' && (
                  <Button type="button" variant="ghost" size="icon" aria-label={t('files.download')} disabled={pending} onClick={() => onDownload(file)}>
                    <Download aria-hidden="true" />
                  </Button>
                )}
                {onDelete && !pending && (
                  <ConfirmAction
                    label={t('files.delete')}
                    confirmLabel={t('files.delete')}
                    cancelLabel={t('management.cancel')}
                    detail={t('files.deletePrompt')}
                    onConfirm={() => onDelete(file)}
                  />
                )}
              </>
            ),
          },
        ]}
      />
    </div>
  )
}
