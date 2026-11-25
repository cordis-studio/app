import { startApplication } from './application.js'
import { readConfiguration } from './configuration.js'

try {
  const config = await readConfiguration()
  if (config.proxyDnsSocket && !process.env.CORDISS_PROXY_DNS_SOCKET) process.env.CORDISS_PROXY_DNS_SOCKET = config.proxyDnsSocket
  const { address, close } = await startApplication(config)
  const stop = () => close().catch(() => {
    console.error('CordisS shutdown failed')
    process.exitCode = 1
  })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.log(`CordisS listening at ${config.origin ?? `http://${address.address}:${address.port}`}`)
} catch (error) {
  console.error(`CordisS startup failed: ${error.message}`)
  process.exitCode = 1
}
