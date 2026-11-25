import { defineBrowserPlugin, useBrowserI18n } from '@cordiss/plugin-sdk/browser'
import { useEffect, useRef, useState } from '@cordiss/plugin-sdk/react'
import { Button, StatusMessage, TaskProgress } from '@cordiss/plugin-sdk/ui'
import { checksumFile, normalizeExpectedChecksum } from './checksum.js'
import './style.css'

const maxFiles = 20
const bytesUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
const messages = {
  'zh-CN': {
    title: '文件校验', choose: '选择文件', cancel: '取消计算', clear: '清空结果', drop: '拖入文件开始校验',
    privacy: '仅在当前浏览器读取文件，可粘贴来源提供的 SHA-256 摘要进行比对。',
    limited: '每批最多处理 20 个文件。', queued: '等待计算', reading: '计算 SHA-256', failed: '读取文件失败。',
    cancelled: '已取消', copy: '复制 SHA-256', copied: '已复制摘要。', copyFailed: '无法写入剪贴板，请手动复制摘要。',
    expected: '预期 SHA-256', match: '摘要一致', mismatch: '摘要不一致', invalid: '请输入 64 位十六进制 SHA-256。',
  },
  en: {
    title: 'File checksum', choose: 'Choose files', cancel: 'Cancel checks', clear: 'Clear results', drop: 'Drop files to check',
    privacy: 'Files are read in this browser. Paste the source’s SHA-256 digest to compare it.',
    limited: 'Up to 20 files per batch.', queued: 'Queued', reading: 'Calculating SHA-256', failed: 'The file could not be read.',
    cancelled: 'Cancelled', copy: 'Copy SHA-256', copied: 'Digest copied.', copyFailed: 'Clipboard unavailable. Copy the digest manually.',
    expected: 'Expected SHA-256', match: 'Digest matches', mismatch: 'Digest differs', invalid: 'Enter a 64-character hexadecimal SHA-256 digest.',
  },
}

function HashIcon({ size = 24 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" aria-hidden="true"><path d="M5 9h15M4 15h15M11 4 7.5 20M17 4l-3.5 16" /></svg>
}

function CopyIcon({ size = 18 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 7V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-2M4 9h12v11H4z" /></svg>
}

function Checksums({ scope }) {
  const { t, formatNumber } = useBrowserI18n(scope)
  const [rows, setRows] = useState([])
  const [running, setRunning] = useState(false)
  const [extra, setExtra] = useState(false)
  const [notice, setNotice] = useState(null)
  const [dragging, setDragging] = useState(false)
  const picker = useRef(null)
  const active = useRef(null)
  const dragDepth = useRef(0)

  useEffect(() => () => { active.current?.abort(); active.current = null }, [])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 4_000)
    return () => clearTimeout(timer)
  }, [notice])

  function bytes(size) {
    const scale = size ? Math.min(bytesUnits.length - 1, Math.floor(Math.log2(size) / 10)) : 0
    return formatNumber(size / 1024 ** scale, { maximumFractionDigits: 1 }) + ' ' + bytesUnits[scale]
  }

  function update(id, fields) {
    setRows(current => current.map(row => row.id === id ? { ...row, ...fields } : row))
  }

  async function run(files) {
    if (active.current || !files?.length) return
    const items = Array.from(files).slice(0, maxFiles)
    const controller = new AbortController()
    const { signal } = controller
    active.current = controller
    setRunning(true)
    setExtra(files.length > items.length)
    setNotice(null)
    setRows(items.map(({ name, size }, id) => ({ id, name, size, state: 'queued', read: 0, expected: '' })))
    try {
      for (const [id, file] of items.entries()) {
        signal.throwIfAborted()
        update(id, { state: 'reading' })
        let published = -Infinity
        try {
          const digest = await checksumFile(file, {
            signal,
            onProgress(read) {
              const now = performance.now()
              if (now - published >= 80) { published = now; update(id, { read }) }
            },
          })
          if (active.current === controller) update(id, { state: 'done', digest, read: file.size })
        } catch (error) {
          if (signal.aborted) throw error
          if (active.current === controller) update(id, { state: 'failed' })
        }
      }
    } catch {
      if (active.current === controller) setRows(current => current.map(row =>
        row.state === 'reading' || row.state === 'queued' ? { ...row, state: 'cancelled' } : row))
    } finally {
      if (active.current === controller) {
        active.current = null
        setRunning(false)
      }
    }
  }

  async function copy(digest) {
    try {
      await navigator.clipboard.writeText(digest)
      setNotice({ key: 'copied', kind: 'info' })
    } catch {
      setNotice({ key: 'copyFailed', kind: 'error' })
    }
  }

  function acceptDrag(event) {
    if (!event.dataTransfer.types.includes('Files')) return false
    event.preventDefault()
    event.dataTransfer.dropEffect = running ? 'none' : 'copy'
    return true
  }

  return <section className="file-checksum-page" aria-label={t('title')} data-dragging={dragging}
    onDragOver={acceptDrag} onDragEnter={event => {
      if (acceptDrag(event)) { dragDepth.current++; if (!running) setDragging(true) }
    }} onDragLeave={() => { if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false) } }}
    onDrop={event => {
      if (!acceptDrag(event)) return
      dragDepth.current = 0
      setDragging(false)
      void run(event.dataTransfer.files)
    }}>
    <div className="file-checksum-toolbar">
      <Button type="button" disabled={running} onClick={() => picker.current?.click()}><HashIcon size={17} />{t('choose')}</Button>
      <input hidden ref={picker} type="file" multiple aria-label={t('choose')} onChange={event => {
        void run(event.currentTarget.files)
        event.currentTarget.value = ''
      }} />
      {running ? <Button type="button" variant="outline" onClick={() => active.current?.abort()}>{t('cancel')}</Button> :
        rows.length > 0 && <Button type="button" variant="ghost" onClick={() => {
          setRows([]); setExtra(false); setNotice(null)
        }}>{t('clear')}</Button>}
    </div>
    <p className="file-checksum-privacy">{t('privacy')}</p>
    {rows.length === 0 && <div className="file-checksum-empty"><HashIcon size={28} /><strong>{t('drop')}</strong></div>}
    {extra && <StatusMessage kind="info">{t('limited')}</StatusMessage>}
    {notice && <StatusMessage kind={notice.kind}>{t(notice.key)}</StatusMessage>}
    {rows.length > 0 && <ul className="file-checksum-results" role="list">
      {rows.map(row => {
        const expected = normalizeExpectedChecksum(row.expected)
        const verdict = row.expected.trim() ? !expected ? 'invalid' : expected === row.digest ? 'match' : 'mismatch' : null
        return <li className="file-checksum-card" key={row.id}>
          <header><HashIcon size={17} /><strong>{row.name}</strong><small>{bytes(row.size)}</small></header>
          {row.state === 'reading' && <TaskProgress label={t('reading')} completed={row.read} total={row.size || undefined} />}
          {row.state === 'queued' && <small>{t('queued')}</small>}
          {row.state === 'failed' && <StatusMessage kind="error">{t('failed')}</StatusMessage>}
          {row.state === 'cancelled' && <small>{t('cancelled')}</small>}
          {row.digest && <>
            <div className="file-checksum-digest"><code>{row.digest}</code>
              <Button type="button" size="icon" variant="ghost" title={t('copy')} aria-label={t('copy')} onClick={() => void copy(row.digest)}>
                <CopyIcon /></Button></div>
            <label className="file-checksum-expected">{t('expected')}
              <input type="text" inputMode="text" autoComplete="off" autoCapitalize="off" spellCheck={false}
                value={row.expected} maxLength={96} onChange={event => update(row.id, { expected: event.currentTarget.value })} />
            </label>
            {verdict && <p role="status" className="file-checksum-verdict" data-verdict={verdict}>{t(verdict)}</p>}
          </>}
        </li>
      })}
    </ul>}
  </section>
}

export default defineBrowserPlugin({
  name: 'file-checksum',
  inject: ['platformBrowser', 'platformI18n'],
  messages,
  apply(ctx) {
    const scope = ctx.platformI18n.scope()
    const title = { key: 'title', fallback: messages['zh-CN'].title }
    ctx.platformBrowser.route({ id: 'main', path: '', title, icon: HashIcon, permissions: ['storage:access'],
      component: () => <Checksums scope={scope} /> })
    ctx.platformBrowser.menu({ id: 'main', route: 'main', label: title, icon: HashIcon })
  },
})
