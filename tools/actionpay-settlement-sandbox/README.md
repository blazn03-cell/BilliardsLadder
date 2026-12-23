# ActionPay + Hood Roll: settlement sandbox

**Implemented and locally tested, but NOT integrated or deployed. No real money.**

This original, dependency-free server-side component models shared test balances,
match agreements, stake reservations, settlement, cancellation and reconciliation.
It does not replace Hood Roll, ActionPay's existing checkout, or an actual payment
provider. Nothing imports it into the existing application. No existing route,
database, dependency, checkout or deployment configuration is changed.

## Run

Tested with **Node 22.16.0** on Linux. Uses the built-in `node:sqlite` module;
that runtime reports SQLite as experimental. No `npm install` is required.
Run from the repository root (or the root of the supplied ZIP):

```sh
node --test tools/actionpay-settlement-sandbox/ledger.test.mjs
node tools/actionpay-settlement-sandbox/demo.mjs
```

The 50 tests passed locally, including four independent-worker concurrency tests.
This is NOT a whole-application test result, hosted CI result, penetration test,
security certification or proof that a live payment works. Rerun on the selected
maintained Node runtime before adopting this component.

The demo starts two fixture players at 20 credits, reserves 2 each, settles 4 to
one winner, retries the same result and reconciles 22 + 18 = 40. Fixtures are not
real authentication or a real game result. There is no HTTP listener, external
connection, wallet signing, customer data, blockchain transaction or live charge.

## Implemented

- SQLite-backed balances and append-only journal entries. File-backed balances and
  operation receipts survive reopening the database. No currency or floating-point
  calculation: only whole, non-purchasable, non-redeemable TEST_CREDIT units.
- Atomic write transactions with a writer lock. Available and held credits remain
  separate. A player cannot reserve the same available credits twice in tested races.
- Immutable terms hashed with SHA-256: players, stake, rules and expiry. Each seated
  player must accept the exact same hash. New rules require cancellation and a new
  match ID. Two to six players and split payouts are supported; no operator fee.
- Idempotency receipts: identical request retries return the original saved receipt;
  a reused key with changed parameters is rejected. Natural match/result constraints
  also prevent another payout when a caller retries with a new request key.
- Server-result settlement: only participants can receive the exact reserved pot;
  no payout can exceed or fall short of it. One result ID cannot settle two matches.
- Cancellation and expired-match refund of reservations. Settlement and cancellation
  cannot both win a tested race. Terminal records are not reversed by editing history.
- Reconciliation compares each operation, wallet, outstanding reservation and issued
  test-credit total. SQL triggers prevent ordinary journal UPDATE/DELETE; a database
  administrator can bypass triggers, so this is not tamper-proof storage.
- A server integration seam separates player balance/acceptance from internal
  settlement and obtains identity/results through required callbacks.
- Explicit rejection of live mode, real-money flags and assets other than TEST_CREDIT.
  Deposit and withdrawal methods always throw `CASH_DISABLED`.

## Boundaries that must not be mistaken for completed work

**The full Hood Roll source is not in this change.** Its existing project uses
ChatGPT Sites. The connected repository contains a separate client-side ActionPay
sandbox connector under `client/src/lib/actionpay`. That connector validates receipt
format only and must never be used to credit funds or authorize settlement.

`SandboxLedger` trusts its server-side caller. `createSandboxBridge` is an adapter
boundary, NOT an identity provider, verification vendor, service-authentication
system or public API. Its `resolveSession` and `readFinalResult` callbacks must be
implemented against the host's actual trusted records. Never return a browser's
JSON body as a session or final result. Never expose the internal settlement,
faucet or cancellation methods as unauthenticated player endpoints.

The SQLite backend is for isolated local development on one persistent filesystem.
**Do not deploy it to an ephemeral/serverless filesystem or assume its balances
are shared across deployment instances.** The actual hosting environment needs a
reviewed durable transactional database adapter and deployment-specific testing.
No existing app balance is migrated automatically.

No live single sign-on, browser UI wiring, network authorization, production database,
provider deposit/withdrawal integration, payment webhook, chargeback handling,
identity/age/location verification, responsible-play enforcement, live monitoring,
backup/restore exercise, or independent security audit has been implemented here.
Hood Roll's dice rules, randomness and real-camera verification are not modified or
certified. A receipt's sandbox flag is a restriction, not payment verification.

## Integration sequence (engineering work still required)

1. Make the existing Hood Roll source available; inspect its actual auth, room,
   match-finalization, ActionPay and persistence code. Preserve the working game and
   the existing practice membership flow. Do not replace the project with this module.
2. Select one durable identity for ActionPay and Hood Roll. Implement real server
   session resolution and service authorization. Never accept a payer ID or final
   result merely because it appeared in a browser request. Include CSRF protection,
   rate limits and per-user authorization in any hosted routes.
3. Map the game's immutable match rules to `createMatch`; show players all significant
   terms before `player.accept`. Use stable per-request IDs and retain them on retries.
   Hold credits on acceptance and block game start until every participant accepted.
4. Build a trusted final-result reader against the game's actual server record.
   Check the match ID, terms hash, assigned participants and final status. Generate
   a unique result ID. Call `internal.settle` only through that trusted server path.
5. Drive displayed balances from current server queries. Idempotency receipts are
   historical snapshots: an old acceptance receipt may predate a later cancellation.
   Never treat a saved receipt as the current match status or available balance.
6. Persist events and reservations in the selected deployment database. Implement a
   scheduled expiry-refund worker using `expiredMatchIds`, independent reconciliation,
   alerts, dispute handling, administrator controls, backups and recovery tests.
7. Test both clients, refresh/reconnect, simultaneous requests, stale rules, network
   failures, forged results and service outages in a private staging environment.
   Keep practice membership purchases separate from match stakes and cash accounting.
8. Real-money support is a separate architecture and approval process, not a mode flag.
   Do not convert issued test credits to withdrawable balances or accept a cash deposit
   into this module. Keep every real-money capability absent until that work is approved.

## Owner / external decisions before any cash launch

Determine the operating entity, exact game, operator fee, intended player jurisdictions
and who would hold customer funds. Have qualified gaming/payments counsel establish
whether this particular model can lawfully operate in each location and under what
licenses/partnerships. Obtain explicit underwriting approval for the exact dice-wagering
and wallet flow; approval for an ordinary shop or software subscription is not that.
Complete the provider's corporate/identity checks, agreements and any required bank
setup directly in its verified portal. Do not send private keys, seed phrases, identity
documents or production secrets through repository issues or chat.

After those decisions, engineering must still implement provider-specific verification,
refunds/disputes, withdrawals, customer-fund reconciliation, access controls and the
required player-protection controls. Independent security testing and a staged release
remain necessary. No legal determination or payment-provider approval is implied here.

## References

- Node SQLite API: https://nodejs.org/api/sqlite.html
- OWASP transaction authorization: https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html
- OWASP gateway integration: https://cheatsheetseries.owasp.org/cheatsheets/Third_Party_Payment_Gateway_Integration_Cheat_Sheet.html
- Texas Penal Code Chapter 47: https://tcss.legis.texas.gov/resources/PE/htm/PE.47.htm
- FinCEN funds-transmission analysis: https://www.fincen.gov/resources/statutes-regulations/administrative-rulings/whether-company-provides-online-real-time

These references do not constitute approval for ActionPay or Hood Roll.
