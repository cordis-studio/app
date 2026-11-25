const key = 'cordiss.storage.file-view'

export function readFileViewPreference() {
  try {
    return localStorage.getItem(key) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

export function saveFileViewPreference(view) {
  try {
    localStorage.setItem(key, view === 'list' ? 'list' : 'grid')
  } catch {
    // The current browser view can still change.
  }
}
