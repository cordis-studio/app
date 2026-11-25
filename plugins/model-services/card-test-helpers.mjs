import assert from 'node:assert/strict'

export async function verifyCompactCard(card) {
  const geometry = await card.evaluate(node => {
    const rect = element => {
      const box = element?.getBoundingClientRect()
      return box && { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height }
    }
    const icon = node.querySelector('.gateway-upstream-header .gateway-item-icon')
    const title = node.querySelector('.gateway-upstream-title > strong')
    const titleGroup = node.querySelector('.gateway-upstream-title')
    const header = node.querySelector('.gateway-upstream-header')
    const content = node.querySelector('.gateway-upstream-content')
    const actions = [...node.querySelectorAll('.gateway-card-actions button')].map(rect)
    const style = icon && getComputedStyle(icon)
    const actionStyle = node.querySelector('.gateway-card-actions') && getComputedStyle(node.querySelector('.gateway-card-actions'))
    return { card: rect(node), icon: rect(icon), title: rect(title), titleGroup: rect(titleGroup), header: rect(header), content: rect(content), actions,
      coarse: matchMedia('(any-pointer: coarse)').matches, iconBackground: style?.backgroundColor, iconBorder: style?.borderWidth,
      actionOpacity: actionStyle?.opacity, actionPointerEvents: actionStyle?.pointerEvents }
  })
  assert(geometry.icon && geometry.title && geometry.header && geometry.content, 'Card has a header, icon, title and content')
  const center = box => box.y + box.height / 2
  assert(Math.abs(center(geometry.icon) - center(geometry.title)) <= 2, 'Icon and title share a vertical center')
  assert(geometry.icon.right <= geometry.title.x + 1, 'Title follows the icon')
  assert(geometry.content.y >= geometry.header.bottom - 1, 'Summary begins below the header')
  assert.equal(geometry.iconBackground, 'rgba(0, 0, 0, 0)', 'Icon has no background')
  assert.equal(geometry.iconBorder, '0px', 'Icon has no border')
  if (geometry.coarse && geometry.actions.length) {
    assert.equal(geometry.actionOpacity, '1', 'Touch actions stay visible')
    assert.equal(geometry.actionPointerEvents, 'auto', 'Touch actions remain interactive')
  }
  for (const action of geometry.actions) {
    assert(Math.abs(center(geometry.icon) - center(action)) <= 2, 'Header actions share the icon and title center')
    assert(action.x >= geometry.titleGroup.right - 1 && action.right <= geometry.card.right + 1, 'Actions remain at the top right without covering the title')
    if (geometry.coarse) assert(action.width >= 43.99 && action.height >= 43.99, 'Touch actions meet the target size')
  }
}

export async function verifyLineTabs(page) {
  const info = await page.evaluate(() => {
    const list = document.querySelector('.gateway-resource-page [role="tablist"]')
    const first = list?.querySelector('[role="tab"]'), icon = first?.querySelector('svg')
    const headerIcon = document.querySelector('header.app-header .workspace-breadcrumb-item svg')
    const rect = node => {
      const box = node?.getBoundingClientRect()
      return box && { x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height }
    }
    const clipping = []
    for (let node = first?.parentElement; node && node !== document.body; node = node.parentElement) {
      const css = getComputedStyle(node)
      if (!/(hidden|clip|auto|scroll)/.test(css.overflowX + css.overflowY)) continue
      const box = node.getBoundingClientRect()
      clipping.push({ name: node.className, x: box.x, y: box.y, right: box.right, bottom: box.bottom })
    }
    const css = first && getComputedStyle(first)
    const textNode = [...(first?.childNodes ?? [])].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())
    const range = document.createRange()
    if (textNode) range.selectNodeContents(textNode)
    const textRect = textNode ? range.getBoundingClientRect() : null
    return { tab: rect(first), icon: rect(icon), headerIcon: rect(headerIcon), list: rect(list),
      text: textRect && { y: textRect.y, height: textRect.height },
      hasBack: Boolean(document.querySelector('header.app-header .workspace-breadcrumbs[data-has-back]')),
      content: rect(document.querySelector('.gateway-resource-page')), compact: matchMedia('(max-width: 45rem)').matches, clipping,
      paddingLeft: Number.parseFloat(css?.paddingLeft ?? '0') }
  })
  assert(info.tab && info.icon && info.headerIcon && info.list, 'Tabs and host icon are present')
  assert(info.paddingLeft > 0, 'The shared tab keeps its normal left padding')
  assert(info.tab.height >= 43.99, 'Tabs retain the shared touch height')
  if (info.text) assert(Math.abs(info.icon.y + info.icon.height / 2 - (info.text.y + info.text.height / 2)) <= 2,
    'Tab icon and label are vertically aligned')
  const alignment = info.compact || info.hasBack ? info.content?.x : info.headerIcon.x
  assert(alignment !== undefined && Math.abs(info.icon.x - alignment) <= 2,
    'First tab icon aligns with the workspace content: ' + JSON.stringify(info))
  for (const clip of info.clipping) assert(
    info.tab.x >= clip.x - 1 && info.tab.y >= clip.y - 1 && info.tab.right <= clip.right + 1 && info.tab.bottom <= clip.bottom + 1,
    'The tab must not be clipped by ' + String(clip.name))
}
