const themes = new Set(['blue', 'green', 'purple', 'pink', 'gray', 'sand'])
const fonts = new Set(['system', 'sans', 'serif', 'mono'])
const sizes = new Set(['small', 'normal', 'large', 'extra-large'])

export function defaultAppearance() {
  return { theme: 'blue', font: 'system', fontSize: 'normal', locale: null, hiddenNavigation: [], pinnedNavigation: [], navigationOrder: [],
    listOpen: true, listWidth: 228, tableDensity: 'standard', fileQuickOrder: [], fileLocationOrder: [], filePinnedOrder: [] }
}

export function normalizeAppearance(value) {
  const input = value && typeof value === 'object' ? value : {}
  const list = (key, limit = 200) => Array.isArray(input[key]) ? input[key].filter(item => typeof item === 'string').slice(0, limit) : []
  return { theme: themes.has(input.theme) ? input.theme : 'blue', font: fonts.has(input.font) ? input.font : 'system',
    fontSize: sizes.has(input.fontSize) ? input.fontSize : 'normal',
    locale: ['zh-CN', 'en'].includes(input.locale) ? input.locale : null,
    hiddenNavigation: list('hiddenNavigation'), pinnedNavigation: list('pinnedNavigation'), navigationOrder: list('navigationOrder'),
    fileQuickOrder: list('fileQuickOrder'), fileLocationOrder: list('fileLocationOrder'), filePinnedOrder: list('filePinnedOrder', Infinity),
    listOpen: typeof input.listOpen === 'boolean' ? input.listOpen : true,
    listWidth: Number.isInteger(input.listWidth) && input.listWidth >= 176 && input.listWidth <= 360 ? input.listWidth : 228,
    tableDensity: input.tableDensity === 'compact' ? 'compact' : 'standard' }
}

export function applyAppearance(value) {
  const appearance = normalizeAppearance(value)
  Object.assign(document.documentElement.dataset, { theme: appearance.theme, font: appearance.font,
    fontSize: appearance.fontSize, tableDensity: appearance.tableDensity })
  const color = getComputedStyle(document.documentElement).getPropertyValue('--background').trim()
  if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color)
}

// A signed-out page starts from a neutral default; account state is applied only after authentication.
export function initializeTheme() { applyAppearance(defaultAppearance()) }
