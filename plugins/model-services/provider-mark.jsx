import { providerBrand, providerBrands } from './provider-brand.js'
import { Cpu, Server } from './icons.jsx'

// Bundled at build time; displaying a provider never fetches its website.
const icons = import.meta.glob('./brand-assets/*.{svg,png}', { eager: true, query: '?url', import: 'default' })

export function ProviderMark({ source }) {
  const brand = source?.localInventory && source.localProvider === 'ollama' ? 'ollama' : providerBrand(source)
  const mark = brand && providerBrands[brand]
  const icon = mark && icons['./brand-assets/' + mark.icon]
  const Fallback = source?.localInventory ? Cpu : Server
  return icon
    ? <span className="gateway-item-icon gateway-brand-icon" role="img" aria-label={mark.label} data-provider-brand={brand}>
        <img src={icon} alt="" width="24" height="24" decoding="async" />
      </span>
    : <span className="gateway-item-icon" aria-hidden="true"><Fallback size={19} /></span>
}
