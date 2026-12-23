import { SandboxLedger, createSandboxBridge } from './ledger.mjs';

// Offline fixture only. These are NOT live sessions or a real dice result.
const ledger = new SandboxLedger();
try {
  for (const userId of ['alice', 'bob']) {
    ledger.createWallet(userId, `wallet:${userId}:demo`);
    ledger.grantTestCredits(userId, 20, `grant:${userId}:demo`);
  }
  const match = ledger.createMatch({
    id: 'demo-match', players: ['alice', 'bob'], stake: 2,
    rules: { game: 'cee-lo', preset: 'classic', winTarget: 2, version: 1, camera: false },
    expiresAt: Date.now() + 60_000,
  }, 'create:demo-match').match;
  const bridge = createSandboxBridge({
    ledger,
    // Replace both fixtures with trusted SERVER adapters before integration.
    resolveSession: async context => context.fixtureSession,
    readFinalResult: async id => ({
      status: 'final', matchId: id, termsHash: match.termsHash, resultId: 'demo-result',
      payouts: [{ userId: 'alice', credits: 4 }],
    }),
  });
  const balances = () => ['alice', 'bob'].map(id => ledger.wallet(id));
  console.log('OFFLINE SANDBOX ONLY. TEST_CREDIT cannot be purchased or redeemed.');
  console.log('1. Starting balances:', JSON.stringify(balances()));
  for (const userId of ['alice', 'bob']) {
    await bridge.player.accept({ fixtureSession: { userId } }, {
      matchId: match.id, termsHash: match.termsHash, requestId: `accept-${userId}`,
    });
  }
  console.log('2. Stakes reserved:', JSON.stringify(balances()));
  await bridge.internal.settle(match.id, 'settle-demo');
  await bridge.internal.settle(match.id, 'settle-demo'); // Intentional retry.
  console.log('3. Settled; duplicate ignored:', JSON.stringify(balances()));
  console.log('4. Reconciliation:', JSON.stringify(ledger.audit()));
} finally { ledger.close(); }
