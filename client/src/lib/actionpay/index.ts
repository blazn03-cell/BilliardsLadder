/** ActionLadder • ActionPay sandbox. No wallet, transfers or background requests. */
export type ActionPayAsset = 'BTC' | 'ETH' | 'USDC'
export type ActionPaySource = 'actionladder' | 'hood-roll'
export type SandboxStatus = 'created' | 'completed' | 'refunded' | 'cancelled' | 'expired'

export interface SandboxReceipt {
  readonly id: string
  readonly mode: 'sandbox'
  readonly realMoney: false
  readonly asset: ActionPayAsset
  readonly network: 'bitcoin-testnet4' | 'ethereum-sepolia'
  readonly atomic: string
  readonly amount: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly status: SandboxStatus
  readonly source: ActionPaySource
}

export interface ExpectedSandboxReceipt {
  asset: ActionPayAsset
  /** Defaults to the parent site. Pass 'hood-roll' only for a Hood Roll test. */
  source?: ActionPaySource
  id?: string
  atomic?: string
}

function isAsset(value: unknown): value is ActionPayAsset {
  return value === 'BTC' || value === 'ETH' || value === 'USDC'
}

/** Pure function, also usable in server-rendered pages. */
export function actionPayUrl(asset: ActionPayAsset): string {
  if (!isAsset(asset)) throw new TypeError('Select BTC, ETH or USDC for the test checkout.')
  return 'https://hood-roll.ihustle84.chatgpt.site/actionpay?src=actionladder&asset=' + asset
}

function label(asset: ActionPayAsset): string {
  return 'Open ActionPay · ' + asset + ' test checkout'
}

/** Create a plain link. The host chooses where to render it. */
export function actionPayLink(asset: ActionPayAsset): HTMLAnchorElement {
  const url = actionPayUrl(asset)
  const link = document.createElement('a')
  link.href = url
  link.rel = 'noopener noreferrer'
  link.target = '_blank'
  link.textContent = label(asset)
  return link
}

/** Optional button for a toolbar or controls inside a form. */
export function actionPayButton(asset: ActionPayAsset): HTMLButtonElement {
  const url = actionPayUrl(asset)
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = label(asset)
  button.addEventListener('click', () => {
    window.open(url, '_blank', 'noopener,noreferrer')
  })
  return button
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digits = /^[0-9]{1,78}$/
function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 0 && value <= 8_640_000_000_000_000
}

function matchingAmount(asset: ActionPayAsset, amount: string, atomic: string): boolean {
  if (amount.length > 98 || !digits.test(atomic) || !/^[0-9]+(?:\.[0-9]+)?$/.test(amount)) return false
  const places = asset === 'BTC' ? 8 : asset === 'ETH' ? 18 : 6
  const [whole, fraction = ''] = amount.split('.')
  if (fraction.length > places) return false
  // Compare decimal strings exactly, including values beyond Number.MAX_SAFE_INTEGER.
  const units = whole + fraction.padEnd(places, '0')
  return units.replace(/^0+/, '') === atomic.replace(/^0+/, '')
}

/**
 * Local format and consistency check for copied test data only.
 * The result is untrusted, even when its status says 'completed'.
 * Never use it to credit a balance, grant access or confirm a transaction.
 */
export function readSandboxReceipt(
  input: unknown,
  expected: ExpectedSandboxReceipt
): SandboxReceipt | null {
  if (!expected || !isAsset(expected.asset)) return null
  if (typeof input === 'string') {
    if (input.length > 8192) return null
    try { input = JSON.parse(input) } catch { return null }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const { id, mode, realMoney, asset, network, atomic, amount, createdAt, updatedAt, status, source } =
    input as Record<string, unknown>
  if (mode !== 'sandbox' || realMoney !== false || !isAsset(asset) || asset !== expected.asset) return null
  if ((source !== 'actionladder' && source !== 'hood-roll') ||
      source !== (expected.source ?? 'actionladder')) return null
  if (typeof id !== 'string' || !uuid.test(id) || (expected.id !== undefined && id !== expected.id)) return null
  if (network !== 'bitcoin-testnet4' && network !== 'ethereum-sepolia') return null
  if ((asset === 'BTC') !== (network === 'bitcoin-testnet4')) return null
  if (typeof atomic !== 'string' || typeof amount !== 'string' ||
      !matchingAmount(asset, amount, atomic) || (expected.atomic !== undefined && atomic !== expected.atomic)) return null
  if (!isTime(createdAt) || !isTime(updatedAt) || updatedAt < createdAt) return null
  if (status !== 'created' && status !== 'completed' && status !== 'refunded' &&
      status !== 'cancelled' && status !== 'expired') return null
  return Object.freeze({ id, mode, realMoney, asset, network, atomic, amount, createdAt, updatedAt, status, source })
}
