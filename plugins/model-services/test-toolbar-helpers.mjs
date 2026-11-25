import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function testWebRootOption() {
  const root = process.env.CORDISS_TOOLBAR_TEST_WEB_ROOT
  return root ? {webRoot:pathToFileURL(resolve(root)+'/')} : {}
}

export async function toolbarSearchControl(page, label) {
  const button = page.getByRole('button', {name:label, exact:true})
  const input = page.getByRole('searchbox', {name:label, exact:true})
  await button.or(input).first().waitFor()
  return await button.count() ? button : input
}

export async function fillToolbarSearch(page, label, value) {
  const control = await toolbarSearchControl(page, label)
  const input = page.getByRole('searchbox', {name:label, exact:true})
  if (!(await input.isVisible())) await control.click()
  await input.fill(value)
  if (await control.evaluate(node => node.tagName === 'BUTTON')) {
    await input.press('Enter')
    await input.waitFor({state:'hidden'})
    await page.waitForFunction(element => document.activeElement === element, await control.elementHandle())
  }
}
