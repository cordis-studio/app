import React from 'react'
import {
  Database, Download, File, FileArchive, FileCode2, FileImage, FileJson2, FileKey2, FileMusic, FileSpreadsheet,
  FileText, FileType2, FileVideoCamera, Folder, FolderDown, Image, Languages, Link2, ListTree, Music2, Package, Presentation, SlidersHorizontal, Terminal, Video,
} from 'lucide-react'

// Draw the same corner mark for every special folder. Knock out only the
// strokes underneath the mark, so it remains legible without a circular fill.
function folderWithBadge(Badge, category) {
  return function FolderCategory({ size = 24, color = 'currentColor', strokeWidth = 1.75, ...props }) {
    const maskId = 'folder-badge-' + React.useId().replace(/[^A-Za-z0-9_-]/g, '')
    const badgeBox = { x: 13.2, y: 13.2, width: 9.6, height: 9.6,
      style: { width: '40%', height: '40%', overflow: 'visible' } }
    return React.createElement('svg', { ...props, 'data-folder-badge': category, width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: color, strokeWidth },
      React.createElement('defs', null,
        React.createElement('mask', { id: maskId, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 24, height: 24 },
          React.createElement('rect', { x: 0, y: 0, width: 24, height: 24, fill: 'white', stroke: 'none' }),
          React.createElement(Badge, { ...badgeBox, color: 'black', stroke: 'black', strokeWidth: 7, fill: 'none', 'aria-hidden': true }))),
      React.createElement(Folder, { x: 0, y: 0, width: 24, height: 24, style: { width: '100%', height: '100%' },
        mask: `url(#${maskId})`, strokeWidth, fill: 'var(--selected)', 'aria-hidden': true }),
      React.createElement(Badge, { ...badgeBox, 'data-folder-mark': category, strokeWidth: 2.5, fill: 'none', 'aria-hidden': true }))
  }
}
const FolderPictures = folderWithBadge(Image, 'pictures')
const FolderVideos = folderWithBadge(Video, 'videos')
const FolderDocuments = folderWithBadge(FileText, 'documents')
const FolderMusic = folderWithBadge(Music2, 'music')
const FolderDownloads = folderWithBadge(Download, 'downloads')
const FolderLinked = folderWithBadge(Link2, 'link')

export const fileIcons = Object.freeze({
  Database, File, FileArchive, FileCode2, FileImage, FileJson2, FileKey2, FileMusic, FileSpreadsheet,
  FileText, FileType2, FileVideoCamera, Folder, FolderDown, Languages, ListTree, Package, Presentation, SlidersHorizontal, Terminal,
  FolderPictures, FolderVideos, FolderDocuments, FolderMusic, FolderDownloads, FolderLinked,
})
