import type { Locator } from 'playwright-core'

/** Opens one service's page in Settings, from whichever page is showing. */
export async function openService(settings: Locator, name: RegExp, list = '生成服务') {
  await settings.getByRole('navigation').getByRole('button', { name: list, exact: true }).click()
  await settings.locator('[data-service]').filter({ hasText: new RegExp(name.source.replace('^', '')) }).first().click()
}
