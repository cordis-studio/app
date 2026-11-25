import React from 'react'
import { ChevronRight, ClipboardPaste, Download, FolderOpen, FolderPlus, Info, LayoutGrid, List, Scissors, Search, Trash2, Upload } from 'lucide-react'
import { createFileCollection } from '@personal-platform/storage/file-collection'
import { createFileContextMenu } from '@personal-platform/storage/file-context-menu'
import { createFileClipboard, createFileInteractions } from '@personal-platform/storage/file-interactions'
import { getFileIcon } from '@personal-platform/storage/file-icons'
import { fileIcons } from '../../../web/src/file-icons.js'
import * as ui from '../../../web/src/shared-ui.jsx'

const fileUI = Object.freeze({
  FileCollection: createFileCollection(React, ui.ResourceTable),
  useFileInteractions: createFileInteractions(React),
  ...createFileContextMenu(React, ui),
  createFileClipboard,
  getFileIcon,
  icons: { ...fileIcons, ChevronRight, ClipboardPaste, Download, FolderOpen, FolderPlus, Info, LayoutGrid, List, Scissors, Search, Trash2, Upload },
})

export const sharedUI = Object.freeze({ version: 1, ...ui, fileUI, Feedback: ui.StatusMessage })
