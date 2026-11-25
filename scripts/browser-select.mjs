export async function chooseSelect(select, value) {
  if (await select.evaluate(element => element.tagName === 'SELECT')) return select.selectOption(value)
  await select.click()
  const options = select.page().getByRole('option')
  if (typeof value === 'object') return options.getByText(value.label, { exact: true }).click()
  for (const option of await options.all()) {
    if (await option.getAttribute('data-option-value') === value) return option.click()
  }
  return options.getByText(value, { exact: true }).click()
}

export async function selectValue(select) {
  return await select.evaluate(element => element.tagName === 'SELECT' ? element.value : element.getAttribute('data-value'))
}
