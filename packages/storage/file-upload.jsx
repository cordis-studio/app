import './file-upload.css'

const confirmationBytes = 32 * 1024 * 1024
const uploadEndpoint = /^\/v1\/plugins\/(?:storage\/user\/[a-z0-9._~-]+\/files|host-files\/upload)$/i
const defaults = {
  upload: '上传文件',
  close: '关闭',
  uploadConfirmOne: '{name} 的大小为 {size}，是否上传？',
  uploadConfirmMany: '已选 {count} 个文件，共 {size}，是否上传？',
  uploadProgress: '上传进度',
  uploadCancel: '取消上传',
  uploadFinished: '已完成',
  uploadFileDone: '已上传',
  uploadWaiting: '等待上传',
  uploadSending: '上传中',
  uploadCancelled: '已取消',
  uploadTooLarge: '此位置每个文件最多支持 {limit}。',
  uploadFailed: '上传失败',
  uploadConflict: '同名文件已存在。',
  uploadQuota: '存储空间不足。',
  uploadForbidden: '没有权限上传到此位置。',
  uploadOutcomeUncertain: '上传结果尚未确认，请刷新目录核对后再操作。',
  uploadPublishedCleanupUnconfirmed: '文件已保存，但临时文件清理状态未确认。',
  uploadCleanupUnconfirmed: '上传未完成，临时文件清理状态未确认。',
}

const english = {
  upload: 'Upload files',
  close: 'Close',
  uploadConfirmOne: '{name} is {size}. Upload this file?',
  uploadConfirmMany: 'Upload {count} files totaling {size}?',
  uploadProgress: 'Upload progress',
  uploadCancel: 'Cancel upload',
  uploadFinished: 'Complete',
  uploadFileDone: 'Uploaded',
  uploadWaiting: 'Waiting',
  uploadSending: 'Uploading',
  uploadCancelled: 'Cancelled',
  uploadTooLarge: 'This location supports files up to {limit}.',
  uploadFailed: 'Upload failed.',
  uploadConflict: 'A file with this name already exists.',
  uploadQuota: 'There is not enough storage space.',
  uploadForbidden: 'You do not have permission to upload to this location.',
  uploadOutcomeUncertain: 'The upload result is unconfirmed. Refresh the folder and check before continuing.',
  uploadPublishedCleanupUnconfirmed: 'The file was saved, but temporary file cleanup is unconfirmed.',
  uploadCleanupUnconfirmed: 'The upload did not complete, and temporary file cleanup is unconfirmed.',
}

export function fileUploadLabels(locale) {
  return locale === 'en' ? english : defaults
}

function byteText(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit += 1
  }
  return bytes.toLocaleString(document.documentElement.lang || undefined, { maximumFractionDigits: 1 }) + ' ' + units[unit]
}

function uploadUrl(value) {
  const url = new URL(value, window.location.origin)
  if (url.origin !== window.location.origin || url.username || url.password || url.hash || !uploadEndpoint.test(url.pathname)) {
    throw new TypeError('Upload must target a same-origin CordisS file endpoint')
  }
  return url.href
}

function sendFile(file, url, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.responseType = 'json'
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.setRequestHeader('X-Upload-Size', String(file.size))

    const abort = () => xhr.abort()
    function finish(deliver, value) {
      signal.removeEventListener('abort', abort)
      deliver(value)
    }

    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    xhr.upload.onprogress = event => onProgress(Math.min(file.size, event.loaded))
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.responseURL === url) finish(resolve, xhr.response)
      else finish(reject, { status: xhr.status, code: xhr.response?.error })
    }
    xhr.onerror = () => finish(reject, new Error('upload_network_failure'))
    xhr.onabort = () => finish(reject, signal.reason)
    try {
      xhr.send(file)
    } catch (error) {
      finish(reject, error)
    }
  })
}

function failureKey(error) {
  if (error?.code === 'outcome_uncertain') return 'uploadOutcomeUncertain'
  if (error?.code === 'published_cleanup_unconfirmed') return 'uploadPublishedCleanupUnconfirmed'
  if (error?.code === 'cleanup_unconfirmed') return 'uploadCleanupUnconfirmed'
  if (error?.code === 'conflict' || error?.code === 'already_exists' || error?.status === 409) return 'uploadConflict'
  if (error?.code === 'quota_exceeded' || error?.status === 507) return 'uploadQuota'
  if (error?.status === 401 || error?.status === 403) return 'uploadForbidden'
  return 'uploadFailed'
}

function formatLabel(labels, key, values = {}) {
  return (labels?.[key] ?? defaults[key]).replace(/\{([a-z]+)\}/g, (placeholder, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder)
}

const itemLabel = {
  queued: 'uploadWaiting',
  uploading: 'uploadSending',
  done: 'uploadFileDone',
  failed: 'uploadFailed',
  cancelled: 'uploadCancelled',
}

export function createFileUploads(React, ui, icons = {}) {
  const { createElement: h, useEffect, useRef, useState } = React
  const { Button, Dialog, DialogPanel } = ui

  function useFileUploads({ onSettled } = {}) {
    const [batch, setBatch] = useState(null)
    const current = useRef(null)
    const returnTo = useRef(null)
    const onSettledRef = useRef(onSettled)
    onSettledRef.current = onSettled

    useEffect(() => () => {
      const job = current.current
      current.current = null
      job?.controller.abort()
    }, [])

    function publish(job) {
      if (current.current !== job) return
      setBatch({
        phase: job.phase, total: job.total, size: job.size, limit: job.limit,
        cancelling: job.controller.signal.aborted,
        files: job.files.map(({ file, ...entry }) => ({ ...entry, name: file.name, size: file.size })),
      })
    }

    async function run(job) {
      const { signal } = job.controller
      job.phase = 'uploading'
      publish(job)
      for (const entry of job.files) {
        if (entry.status !== 'queued') continue
        if (signal.aborted) {
          entry.status = 'cancelled'
          continue
        }

        entry.status = 'uploading'
        publish(job)
        try {
          await sendFile(entry.file, entry.url, signal, count => {
            entry.loaded = count
            publish(job)
          })
          entry.loaded = entry.file.size
          entry.status = 'done'
        } catch (error) {
          entry.status = signal.aborted ? 'cancelled' : 'failed'
          if (!signal.aborted) entry.message = failureKey(error)
        }
        publish(job)
      }
      job.phase = 'finished'
      publish(job)
      if (current.current === job) {
        onSettledRef.current?.({
          uploaded: job.files.filter(file => file.status === 'done').length,
          cancelled: signal.aborted,
        })
      }
    }

    function start(files, { urlFor, maxFileBytes } = {}, trigger) {
      if (current.current || typeof urlFor !== 'function') return false
      const selected = Array.from(files ?? []).filter(file =>
        file instanceof Blob && typeof file.name === 'string' && Boolean(file.name))
      if (!selected.length) return false
      const controller = new AbortController()
      let total = 0
      let size = 0
      let accepted = 0
      const entries = selected.map(file => {
        const entry = { file, loaded: 0, status: 'queued' }
        size += file.size
        if (maxFileBytes !== undefined && file.size > maxFileBytes) {
          return { ...entry, status: 'failed', message: 'uploadTooLarge' }
        }
        try {
          entry.url = uploadUrl(urlFor(file))
        } catch {
          return { ...entry, status: 'failed', message: 'uploadFailed' }
        }
        total += file.size
        accepted++
        return entry
      })

      returnTo.current = trigger ?? document.activeElement
      const phase = accepted === 0 ? 'finished' : total >= confirmationBytes ? 'confirm' : 'uploading'
      const job = { files: entries, total, size, limit: maxFileBytes, controller, phase }
      current.current = job
      if (phase === 'uploading') void run(job)
      else publish(job)
      return true
    }

    function close() {
      if (current.current?.phase === 'uploading') return
      current.current = null
      setBatch(null)
    }

    function cancel() {
      const job = current.current
      if (!job) return
      if (job.phase !== 'uploading') {
        close()
        return
      }
      job.controller.abort()
      publish(job)
    }

    return {
      batch, start, close, cancel,
      busy: batch !== null,
      confirm() {
        const job = current.current
        if (job?.phase === 'confirm') void run(job)
      },
      restoreFocus(event) {
        event.preventDefault()
        const target = returnTo.current
        if (target?.isConnected && target !== document.body) target.focus({ preventScroll: true })
      },
    }
  }

  function UploadDialog({ uploads, labels }) {
    const { batch, close, cancel, confirm, restoreFocus } = uploads
    const label = (key, values) => formatLabel(labels, key, values)
    const confirming = batch?.phase === 'confirm'
    const uploading = batch?.phase === 'uploading'
    const hasErrors = batch?.files.some(file => file.status === 'failed')
    const complete = batch?.phase === 'finished' && !hasErrors && !batch.cancelling
    const { Upload } = icons
    const description = confirming ? label(batch.files.length === 1 ? 'uploadConfirmOne' : 'uploadConfirmMany', {
      name: batch.files[0].name, count: batch.files.length, size: byteText(batch.size),
    }) : undefined
    const transferred = batch?.files.reduce((bytes, file) => bytes + file.loaded, 0) ?? 0
    const footer = confirming ? h(React.Fragment, null,
      h(Button, { type: 'button', variant: 'outline', onClick: cancel }, label('uploadCancel')),
      h(Button, { type: 'button', onClick: confirm }, label('upload')),
    ) : uploading ? h(Button, { type: 'button', variant: 'outline', disabled: batch.cancelling, onClick: cancel }, label('uploadCancel')) : null

    return h(Dialog, { open: Boolean(batch), onOpenChange: open => { if (!open) close() } },
      h(DialogPanel, {
        title: label('upload'), icon: Upload && h(Upload, { 'aria-hidden': true }),
        description, footer, side: 'center', mobile: (batch?.files.length ?? 0) >= 4 ? 'fullscreen' : 'dialog',
        closeLabel: label('close'), closeDisabled: uploading, closeOnBackdrop: !uploading, onCloseAutoFocus: restoreFocus,
      },
        batch && h('div', { className: 'storage-upload' },
          !confirming && h('div', { className: 'storage-upload-summary' },
            h('progress', { 'aria-label': label('uploadProgress'),
              value: batch.total ? transferred : complete ? 1 : 0, max: batch.total || 1 }),
            h('p', null, byteText(transferred) + ' / ' + byteText(batch.total)),
          ),
          h('ul', { className: 'storage-upload-files' }, batch.files.map((file, index) =>
            h('li', { key: index, 'data-status': file.status },
              h('strong', { title: file.name }, file.name),
              h('span', null, file.loaded > 0 && file.loaded < file.size
                ? byteText(file.loaded) + ' / ' + byteText(file.size) : byteText(file.size)),
              h('small', { ...(file.status === 'failed' && { role: 'status' }) }, label(file.message ?? itemLabel[file.status], {
                limit: file.message === 'uploadTooLarge' ? byteText(batch.limit) : undefined,
              })),
            ),
          )),
          complete && h('p', { role: 'status', className: 'storage-upload-done' }, label('uploadFinished')),
        ),
      ),
    )
  }

  return { useFileUploads, UploadDialog }
}
