import { consumeGoogleEgressLaunch, normalizeGoogleGatewayDnsTcp } from './google-egress.js'
import { createSftpPolicyFileVerifier } from './sftp-policy-file.js'
import { readReleaseManagedPlugins } from './release-managed-plugins.js'

try {
  const googleGatewayDnsTcp = normalizeGoogleGatewayDnsTcp(process.env.CORDISS_GOOGLE_GATEWAY_DNS_TCP)
  delete process.env.CORDISS_GOOGLE_GATEWAY_DNS_TCP
  const googleEgress = consumeGoogleEgressLaunch(process.env)
  const fishMcpEgress = process.env.CORDISS_FISH_MCP_EGRESS
  delete process.env.CORDISS_FISH_MCP_EGRESS
  if (fishMcpEgress !== undefined && (fishMcpEgress !== '1' || !googleEgress.internalEgress ||
      googleEgress.serviceEgressPolicy?.googleApi?.resolution !== 'gateway-v1')) throw new Error('Invalid Fish MCP egress configuration')
  const releaseManagedPlugins = googleEgress.internalEgress ? await readReleaseManagedPlugins() : undefined
  const [{ startApplication }, { readConfiguration }] = await Promise.all([import('./application.js'), import('./configuration.js')])
  const config = await readConfiguration()
  if (config.proxyDnsSocket && !process.env.CORDISS_PROXY_DNS_SOCKET) process.env.CORDISS_PROXY_DNS_SOCKET = config.proxyDnsSocket
  const sftpPolicyPath = process.env.CORDISS_SFTP_POLICY_PATH
  const verifySftpPolicy = sftpPolicyPath ? createSftpPolicyFileVerifier(sftpPolicyPath) : undefined
  const { address, close } = await startApplication(config, { ...googleEgress, googleGatewayDnsTcp,
    ...(fishMcpEgress === '1' && { fishMcpEgress: true }),
    ...(verifySftpPolicy && { verifySftpPolicy }), ...(releaseManagedPlugins && { releaseManagedPlugins }) })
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
