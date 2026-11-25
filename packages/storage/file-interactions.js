const entrySelector = '[data-file-entry]'
const editingSelector = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), ' +
  '[role="textbox"], [role="menu"], [role="menuitem"], [role="dialog"], [role="alertdialog"]'
const controlSelector = 'button, a, [role="button"], [role="link"]'

export function createFileClipboard() {
  let snapshot = null
  const listeners = new Set()

  return Object.freeze({
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    write(operation) {
      if (operation === snapshot) return
      snapshot = operation ? Object.freeze({ ...operation, entries: Object.freeze([...operation.entries]) }) : null
      for (const listener of listeners) listener()
    },
  })
}

function fileTarget(event) {
  const target = event.target
  if (!(target instanceof event.currentTarget.ownerDocument.defaultView.Element) ||
      !event.currentTarget.contains(target) || target.closest(editingSelector)) return
  const entry = target.closest(entrySelector)
  const control = target.closest(controlSelector)
  if (control && control !== entry) return
  return { entry }
}

function textIsSelected(event) {
  const selection = event.currentTarget.ownerDocument.getSelection()
  return selection && !selection.isCollapsed
}

export function createFileInteractions(React) {
  const { useEffect, useRef, useState, useSyncExternalStore } = React

  return function useFileInteractions({ rows, folderKey, clipboard, scope, compact = false, busy = false, handlePasteEvent = false,
    selectionMode = false, canCopy, canMove, canTrash, onOpen, onPreview, onPaste, accepts, openOnTouch }) {
    const [view, setView] = useState(null)
    const [highlight, setHighlight] = useState(null)
    const drag = useRef(null)
    const touch = useRef(null)
    const transferring = useRef(false)
    const snapshot = useSyncExternalStore(clipboard.subscribe, clipboard.getSnapshot, clipboard.getSnapshot)
    const current = view?.scope === scope && view?.folderKey === folderKey ? view : null
    const entries = new Map(rows.map(row => [row.id, row]))
    const selected = new Set(current?.ids.filter(id => entries.has(id)))
    const focusId = entries.has(current?.focusId) ? current.focusId : rows[0]?.id
    const selectedRows = rows.filter(entry => selected.has(entry.id))
    const permissions = { copy: canCopy, move: canMove, trash: canTrash }
    const canUseSelected = {
      copy: selectedRows.length > 0 && typeof canCopy === 'function' && selectedRows.every(canCopy),
      move: selectedRows.length > 0 && typeof canMove === 'function' && selectedRows.every(canMove),
      trash: selectedRows.length > 0 && typeof canTrash === 'function' && selectedRows.every(canTrash),
    }
    const clipboardEntry = snapshot?.scope === scope ? snapshot : null

    useEffect(() => {
      setView(previous => previous?.scope === scope && previous?.folderKey === folderKey ? previous : null)
      drag.current = null
      setHighlight(null)
    }, [scope, folderKey])

    function setSelection(ids, anchorId, nextFocusId) {
      setView({ scope, folderKey, ids, anchorId, focusId: nextFocusId })
    }

    function clearSelection() {
      if (selected.size > 0) setSelection([], undefined, focusId)
    }

    function selectAll() {
      if (!busy && rows.length > 0) setSelection(rows.map(entry => entry.id), focusId, focusId)
    }

    function select(entry, { range = false, toggle = false } = {}) {
      const anchorId = entries.has(current?.anchorId) ? current.anchorId : focusId
      if (range && entries.has(anchorId)) {
        const first = rows.findIndex(row => row.id === anchorId)
        const last = rows.findIndex(row => row.id === entry.id)
        const ids = rows.slice(Math.min(first, last), Math.max(first, last) + 1).map(row => row.id)
        setSelection(toggle ? [...new Set([...selected, ...ids])] : ids, anchorId, entry.id)
      } else if (toggle) {
        const ids = new Set(selected)
        if (ids.has(entry.id)) ids.delete(entry.id)
        else ids.add(entry.id)
        setSelection([...ids], entry.id, entry.id)
      } else {
        setSelection([entry.id], entry.id, entry.id)
      }
    }

    function operationFor(mode, entry) {
      if (busy) return null
      if (entry && !selected.has(entry.id)) {
        const row = entries.get(entry.id)
        return row && permissions[mode]?.(row) ? { mode, entries: [row], scope, folderKey } : null
      }
      return canUseSelected[mode] ? { mode, entries: selectedRows, scope, folderKey } : null
    }

    function copyOrCut(mode, entry) {
      const operation = operationFor(mode, entry)
      if (!operation) return false
      clipboard.write(operation)
      return true
    }

    function allowsTransfer(operation, destination) {
      return !busy && ['copy', 'move'].includes(operation?.mode) && typeof onPaste === 'function' && Boolean(operation?.entries.length) &&
        (!destination || destination.kind === 'directory' && !operation.entries.some(entry => entry.id === destination.id)) &&
        (accepts ? accepts(operation, destination) : operation.scope === scope)
    }

    const canPaste = allowsTransfer(snapshot, null)

    async function transfer(operation, destination, clipboardOperation = false) {
      if (transferring.current || !allowsTransfer(operation, destination)) return false
      transferring.current = true
      try {
        const success = await onPaste(operation, destination) === true
        if (success && clipboardOperation && operation.mode === 'move' && clipboard.getSnapshot() === operation) {
          clipboard.write(null)
        }
        return success
      } finally {
        transferring.current = false
      }
    }

    function paste(destination = null) {
      return transfer(clipboard.getSnapshot(), destination, true)
    }

    function entryProps(entry) {
      const isSelected = selected.has(entry.id)
      return {
        'data-file-entry': entry.id,
        'data-file-selected': isSelected ? 'true' : undefined,
        'data-file-drop-target': highlight?.scope === scope && highlight?.folderKey === folderKey &&
          highlight.id === entry.id ? 'true' : undefined,
        'aria-selected': isSelected,
        tabIndex: focusId === entry.id ? 0 : -1,
        draggable: !compact && Boolean(operationFor('move', entry) || operationFor('trash', entry) || operationFor('copy', entry)),
        onFocus(event) {
          if (event.target === event.currentTarget && focusId !== entry.id) {
            setSelection([...selected], current?.anchorId, entry.id)
          }
        },
        onPointerDown(event) {
          touch.current = event.pointerType === 'touch' && event.isPrimary !== false ? entry.id : null
        },
        onPointerCancel() { touch.current = null },
        onClick(event) {
          if (busy || event.defaultPrevented || event.button !== 0 || !fileTarget(event) || textIsSelected(event)) return
          const touched = event.nativeEvent?.pointerType === 'touch' || touch.current === entry.id
          touch.current = null
          select(entry, { range: event.shiftKey, toggle: selectionMode || event.metaKey || event.ctrlKey })
          if (!selectionMode && event.detail > 0 &&
              ((entry.kind === 'directory' && compact) || (touched && openOnTouch?.(entry))) &&
              !event.shiftKey && !event.metaKey && !event.ctrlKey) {
            onOpen?.(entry)
          }
        },
        onDoubleClick(event) {
          if ((!compact || openOnTouch?.(entry)) && !selectionMode && !busy && !event.defaultPrevented && event.button === 0 && !event.shiftKey && !event.metaKey && !event.ctrlKey &&
              fileTarget(event) && !textIsSelected(event)) onOpen?.(entry)
        },
        onContextMenu(event) {
          if (!busy && !isSelected && fileTarget(event) && !textIsSelected(event)) select(entry)
        },
        onDragStart(event) {
          const preferCopy = event.altKey || event.ctrlKey
          const operation = preferCopy
            ? operationFor('copy', entry)
            : operationFor('move', entry) || operationFor('trash', entry) || operationFor('copy', entry)
          if (compact || !operation || !fileTarget(event)) {
            event.preventDefault()
            return
          }
          if (!isSelected) select(entry)
          drag.current = operation
          event.dataTransfer.effectAllowed = operation.mode === 'trash' ? 'move' :
            operation.mode === 'move' && operationFor('copy', entry) ? 'copyMove' : operation.mode
          event.dataTransfer.setData('application/x-cordiss-file-selection', 'internal')
        },
        onDragOver(event) {
          const operation = drag.current
          if (!operation || operation.folderKey !== folderKey || operation.scope !== scope || !allowsTransfer(operation, entry)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = operation.mode
          setHighlight(previous => previous?.scope === scope && previous.folderKey === folderKey && previous.id === entry.id
            ? previous : { scope, folderKey, id: entry.id })
        },
        onDragLeave(event) {
          if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget)) {
            setHighlight(previous => previous?.id === entry.id ? null : previous)
          }
        },
        onDrop(event) {
          const operation = drag.current
          if (!operation || operation.folderKey !== folderKey || operation.scope !== scope || !allowsTransfer(operation, entry)) return
          event.preventDefault()
          drag.current = null
          setHighlight(null)
          void transfer(operation, entry).catch(() => {})
        },
        onDragEnd() {
          drag.current = null
          setHighlight(null)
        },
      }
    }

    const canvasProps = {
      tabIndex: 0,
      onClick(event) {
        const target = fileTarget(event)
        if (!busy && !event.defaultPrevented && target && !target.entry && !event.shiftKey && !event.ctrlKey && !event.metaKey && !textIsSelected(event)) {
          clearSelection()
        }
      },
      onKeyDown(event) {
        if (busy || event.defaultPrevented || event.isComposing || event.altKey || textIsSelected(event)) return
        const target = fileTarget(event)
        if (!target) return
        const key = event.key.toLowerCase()
        if (event.metaKey || event.ctrlKey) {
          switch (key) {
            case 'a':
              if (rows.length === 0) return
              selectAll()
              break
            case 'c':
              if (!copyOrCut('copy')) return
              break
            case 'x':
              if (!copyOrCut('move')) return
              break
            case 'v':
              if (handlePasteEvent || !canPaste) return
              void paste().catch(() => {})
              break
            default:
              return
          }
          event.preventDefault()
          return
        }
        if (key === 'escape' && selected.size > 0) {
          event.preventDefault()
          clearSelection()
          return
        }
        if (!selectionMode && (key === ' ' || key === 'spacebar') && selectedRows.length === 1 && onPreview) {
          event.preventDefault()
          if (!event.repeat) onPreview(selectedRows[0])
          return
        }
        const sourceId = target.entry?.getAttribute('data-file-entry')
        const source = rows.find(row => String(row.id) === sourceId)
        if (key === 'enter' && source && (selectionMode || onOpen)) {
          event.preventDefault()
          if (selectionMode) select(source, { toggle: true })
          else onOpen(source)
          return
        }
        if (!['arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key) || rows.length === 0) return
        const step = key === 'arrowup' || key === 'arrowleft' ? -1 : 1
        const index = source ? rows.indexOf(source) + step : step > 0 ? 0 : rows.length - 1
        const next = rows[Math.max(0, Math.min(index, rows.length - 1))]
        event.preventDefault()
        const elements = event.currentTarget.querySelectorAll(entrySelector)
        Array.from(elements).find(element => element.getAttribute('data-file-entry') === String(next.id))?.focus()
        select(next, { range: event.shiftKey })
      },
    }

    return {
      entryProps, canvasProps, selected, clearSelection, selectAll, canPaste, paste, clipboardEntry,
      readDrag: () => drag.current,
      copy: entry => copyOrCut('copy', entry),
      cut: entry => copyOrCut('move', entry),
      canCopySelection: entry => Boolean(operationFor('copy', entry)),
      canCutSelection: entry => Boolean(operationFor('move', entry)),
    }
  }
}
