/** 探测宿主进程里的 fetch 行为：用插件自己的 baseUrl 与真实端口。 */
import { createMarketClient, baseUrl, setMarketPort } from 'file:///D:/deepseek/project/更新插件/lib/test/market.js'

console.log('before setMarketPort, baseUrl =', baseUrl())
setMarketPort(25979)
console.log('after setMarketPort, baseUrl =', baseUrl())

const client = createMarketClient()
try {
  const data = await client.fetchNotifications()
  const updates = data?.updates ?? {}
  console.log('fetch OK, 条目数:', Object.keys(updates).length)
} catch (error) {
  console.log('fetch FAIL:', error.message, '| cause:', error.cause?.message ?? 'n/a')
}
