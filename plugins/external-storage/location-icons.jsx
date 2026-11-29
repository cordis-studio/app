import React from 'react'
import { Cloud, HardDrive } from 'lucide-react'

// Google Drive glyph: Simple Icons, CC0-1.0, pinned source:
// https://github.com/simple-icons/simple-icons/blob/c01109118e134e061c9bdf2e1a7f814117f1f032/icons/googledrive.svg
// https://github.com/simple-icons/simple-icons/blob/c01109118e134e061c9bdf2e1a7f814117f1f032/LICENSE.md
export function GoogleDriveLocationIcon({ size = 24, ...props }) {
  return <svg {...props} width={size} height={size} viewBox="0 0 24 24" fill="currentColor"
    aria-hidden="true" focusable="false" data-cloud-provider="google-drive">
    <path d="M12.01 1.485c-2.082 0-3.754.02-3.743.047.01.02 1.708 3.001 3.774 6.62l3.76 6.574h3.76c2.081 0 3.753-.02 3.742-.047-.005-.02-1.708-3.001-3.775-6.62l-3.76-6.574zm-4.76 1.73a789.828 789.861 0 0 0-3.63 6.319L0 15.868l1.89 3.298 1.885 3.297 3.62-6.335 3.618-6.33-1.88-3.287C8.1 4.704 7.255 3.22 7.25 3.214zm2.259 12.653-.203.348c-.114.198-.96 1.672-1.88 3.287a423.93 423.948 0 0 1-1.698 2.97c-.01.026 3.24.042 7.222.042h7.244l1.796-3.157c.992-1.734 1.85-3.23 1.906-3.323l.104-.167h-7.249z" />
  </svg>
}

// Project-drawn dual-cloud glyph; it reserves a visual mapping, not an adapter.
export function OneDriveLocationIcon({ size = 24, ...props }) {
  return <svg {...props} width={size} height={size} viewBox="0 0 24 24" fill="currentColor"
    aria-hidden="true" focusable="false" data-cloud-provider="onedrive">
    <path opacity=".62" d="M2.1 13.2c0-2.1 1.7-3.8 3.8-3.8.3 0 .6 0 .9.1A5.6 5.6 0 0 1 17 8.2a4.8 4.8 0 0 0-4.4 3.2 4.6 4.6 0 0 0-5.1 4.5c0 .5.1 1 .2 1.4H6a3.9 3.9 0 0 1-3.9-4.1Z" />
    <path d="M7.8 16.1a3.9 3.9 0 0 1 4-3.9h.5a4.5 4.5 0 0 1 8.4-.9 3.5 3.5 0 0 1 0 7H11a3.2 3.2 0 0 1-3.2-2.2Z" />
  </svg>
}

// Do not infer provider identity from labels or URLs. Unknown providers remain generic.
export function locationIcon(type) {
  if (type === 'google-drive') return GoogleDriveLocationIcon
  if (type === 'sftp') return HardDrive
  if (type === 'onedrive' || type === 'one-drive') return OneDriveLocationIcon
  return Cloud
}
