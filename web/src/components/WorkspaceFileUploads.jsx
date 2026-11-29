import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Upload } from 'lucide-react'
import { createFileUploads, fileUploadLabels } from '@personal-platform/storage/file-upload'
import * as ui from '../shared-ui.jsx'
import { useTranslation } from '../i18n.js'
import { requestPlugin } from '../platform-client.js'

const { useFileUploads, UploadDialog } = createFileUploads(React, ui, { Upload })
export default function WorkspaceFileUploads({ bridge, principal, onUpdated }) {
  const { locale } = useTranslation()
  const [error, setError] = useState(null)
  const checking = useRef(null)
  const permissions = principal.permissions ?? []
  const writable = permissions.includes('storage:access') && (permissions.includes('storage:write') ||
    permissions.includes(`storage:write:user:${principal.id}`))
  const uploads = useFileUploads({
    onSettled() {
      bridge.current.page?.refresh()
      onUpdated?.()
    },
  })

  useEffect(() => () => checking.current?.abort(), [])
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(null), 4_000)
    return () => clearTimeout(timer)
  }, [error])

  useLayoutEffect(() => {
    function canDrop(_event, target) {
      return writable && !uploads.busy && !checking.current && target?.kind === 'folder' && 'copy'
    }

    async function start(files, target, trigger) {
      const pending = Array.from(files ?? [])
      if (!pending.length || !canDrop(null, target)) return false
      setError(null)
      const { locationId, parentId } = target
      const controller = new AbortController()
      checking.current = controller
      try {
        let hostFileLimit
        if (locationId) {
          const listing = await requestPlugin('host-files', 'listing', {
            parameters: { location: locationId, parentId: parentId ?? undefined },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
          })
          if (!listing.capabilities?.upload) {
            setError('uploadForbidden')
            return false
          }
          const limit = listing.capabilities.maxUploadBytes
          hostFileLimit = listing.capabilities.uploadSizeLimitKind === 'protocol' ? undefined :
            Number.isSafeInteger(limit) && limit >= 0 ? limit : 16 * 1024 * 1024
        }
        if (controller.signal.aborted) return false
        const base = locationId ? '/v1/plugins/host-files/upload' : `/v1/plugins/storage/user/${encodeURIComponent(principal.id)}/files`
        return uploads.start(pending, {
          maxFileBytes: locationId ? hostFileLimit : undefined,
          urlFor(file) {
            const query = new URLSearchParams({ name: file.name })
            if (parentId != null) query.set('parentId', parentId)
            if (locationId) query.set('location', locationId)
            return base + '?' + query
          },
        }, trigger)
      } catch {
        if (!controller.signal.aborted) setError('uploadFailed')
        return false
      } finally {
        checking.current = null
      }
    }

    const handler = {
      canDrop,
      start,
      drop(event, target) {
        return start(event.dataTransfer.files, target, event.currentTarget)
      },
    }
    bridge.current.upload = handler
    return () => {
      if (bridge.current.upload === handler) bridge.current.upload = null
    }
  })

  const labels = fileUploadLabels(locale)
  return <>
    {error && <ui.Notification kind="error">{labels[error]}</ui.Notification>}
    <UploadDialog uploads={uploads} labels={labels} />
  </>
}
