import 'reflect-metadata'
import { createPrivateKey, webcrypto } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BasicConstraintsExtension, ExtendedKeyUsageExtension, KeyUsageFlags, KeyUsagesExtension,
  SubjectAlternativeNameExtension, X509CertificateGenerator,
} from '@peculiar/x509'

// Creates a new identity for one managed process generation.
export async function createManagedIdentity(directory, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid proxy port')
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const certificate = await X509CertificateGenerator.createSelfSigned({
    keys, name: 'CN=127.0.0.1', signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    notBefore: new Date(Date.now() - 24 * 60 * 60_000), notAfter: new Date(Date.now() + 10 * 365 * 24 * 60 * 60_000),
    extensions: [new BasicConstraintsExtension(false), new SubjectAlternativeNameExtension([{ type: 'ip', value: '127.0.0.1' }]),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature), new ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1'])],
  }, webcrypto)
  const certificatePem = certificate.toString('pem')
  const privateDer = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey))
  let secretDirectory
  try {
    const privatePem = createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' })
    secretDirectory = await mkdtemp(join(directory, '.proxy-tls-'))
    await chmod(secretDirectory, 0o700)
    const certificatePath = join(secretDirectory, 'certificate.pem'), privateKeyPath = join(secretDirectory, 'private-key.pem')
    await writeFile(certificatePath, certificatePem, { flag: 'wx', mode: 0o600 })
    await writeFile(privateKeyPath, privatePem, { flag: 'wx', mode: 0o600 })
    let disposed = false
    return { certificate: certificatePem, certificatePath, privateKeyPath,
      async removePrivateKey() { await rm(privateKeyPath, { force: true }) },
      async dispose() {
        if (disposed) return
        await rm(secretDirectory, { recursive: true, force: true })
        disposed = true
      } }
  } catch (error) {
    if (secretDirectory) await rm(secretDirectory, { recursive: true, force: true }).catch(() => {})
    throw error
  } finally { privateDer.fill(0) }
}
