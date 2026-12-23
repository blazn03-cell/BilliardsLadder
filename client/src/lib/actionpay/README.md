# ActionLadder · ActionPay sandbox

The ActionLadder footer opens a public test checkout with private practice balances. The application runs at [ActionPay](https://hood-roll.ihustle84.chatgpt.site/actionpay?src=actionladder&asset=USDC) and shares a test service with Hood Roll. It has no third-party dependencies. The sandbox simulates the flow without moving funds. It requires no wallet, banking details, or keys.

## Opening the sandbox

The client lives in `client/src/lib/actionpay/index.ts`. A React page can render the link directly.

```tsx
import { actionPayUrl } from '@/lib/actionpay'

export function ActionPayDemo() {
  return (
    <a href={actionPayUrl('USDC')} target="_blank" rel="noopener noreferrer">
      Open ActionPay · USDC test checkout
    </a>
  )
}
```

The URL always points to `https://hood-roll.ihustle84.chatgpt.site/actionpay` with `src=actionladder` and one of `asset=BTC`, `asset=ETH`, or `asset=USDC`. The link requires access to that site. It carries no player identifier or amount.

For plain browser pages, mount a link or button after the host element exists.

```ts
import { actionPayLink, actionPayButton } from './actionpay'

document.querySelector('#demo')?.append(actionPayLink('BTC'))
document.querySelector('#toolbar')?.append(actionPayButton('ETH'))
```

The button opens a new tab on click. Prefer the link when popup blocking is a concern. Neither helper embeds the checkout or listens for messages.

## Inspect a test receipt locally

Pass a copied JSON string or parsed JSON object. When testing against an existing fixture, supply its expected ID and base units from the fixture.

```ts
import { readSandboxReceipt } from './actionpay'

const receipt = readSandboxReceipt(copiedJson, {
  asset: 'USDC',
  id: expectedTestId,
  atomic: '1250000', // 1.25 simulated USDC
})
const message = receipt
  ? 'Sandbox record · ' + receipt.status + ' · unverified'
  : 'Unexpected sandbox record'
```

The helper checks the sandbox flags, UUID, source, status, timestamps, test network, and exact agreement between decimal and base units. BTC uses Bitcoin Testnet4 with 8 decimals. ETH and USDC use Ethereum Sepolia with 18 and 6 decimals respectively. The expected source defaults to `actionladder`. Supply `source: 'hood-roll'` only to inspect a Hood Roll fixture. The optional `id` and `atomic` checks compare exact strings.

**Every client-provided receipt can be fabricated or reused.** Even a matching record marked `completed` proves nothing about a transaction. Never use this helper to grant access, credit an account, settle a wager or fulfill an order. It makes no network calls and cannot authenticate the issuer, establish ownership or check the latest status.
