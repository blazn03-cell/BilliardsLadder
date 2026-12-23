import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { SandboxLedger, createSandboxBridge } from './ledger.mjs';

let seq = 0;
const key = (label = 'request') => `${label}:${++seq}:sandbox`;
const expectCode = (fn, code) => assert.throws(fn, e => e.code === code);
function setup(t, file = false) {
  const directory = mkdtempSync(join(tmpdir(), 'actionpay-test-'));
  const filename = file ? join(directory, 'sandbox.sqlite') : ':memory:';
  let clock = 1000;
  const ledger = new SandboxLedger({ filename, now: () => clock });
  t.after(() => { try { ledger.close(); } catch {} rmSync(directory, { recursive: true, force: true }); });
  for (const id of ['alice', 'bob', 'carol']) {
    ledger.createWallet(id, key('wallet'));
    ledger.grantTestCredits(id, 20, key('grant'));
  }
  const create = (id = 'match1', stake = 2, players = ['alice', 'bob'], expiresAt = 5000) => ledger.createMatch({
    id, players, stake, rules: { game: 'cee-lo', preset: 'classic', wins: 2, version: 1, camera: false }, expiresAt
  }, key('create')).match;
  const accept = (m, id, requestKey = key('accept')) => ledger.acceptTerms(id, m.id, m.termsHash, requestKey);
  const active = (id = 'match1', stake = 2, players = ['alice', 'bob']) => {
    const m = create(id, stake, players);
    players.forEach(p => accept(m, p));
    return m;
  };
  const result = (m, winner = 'alice', resultId = 'result1') => ({
    matchId: m.id, termsHash: m.termsHash, resultId,
    payouts: [{ userId: winner, credits: m.terms.stake * m.terms.players.length }]
  });
  return { ledger, filename, directory, create, accept, active, result, setTime: value => { clock = value; } };
}
async function race(filename, jobs) {
  const gate = new SharedArrayBuffer(4);
  const control = new Int32Array(gate);
  const moduleUrl = new URL('./ledger.mjs', import.meta.url).href;
  const workers = [];
  const results = [];
  const ready = [];
  for (const job of jobs) {
    const worker = new Worker(`
      const { parentPort, workerData: d } = require('node:worker_threads');
      import(d.moduleUrl).then(({SandboxLedger}) => {
        let ledger;
        try {
          ledger = new SandboxLedger({filename:d.filename, now:()=>1000});
          parentPort.postMessage({ready:true});
          Atomics.wait(new Int32Array(d.gate),0,0);
          try { parentPort.postMessage({ok:true,result:ledger[d.job.method](...d.job.args)}); }
          catch(e) { parentPort.postMessage({ok:false,code:e.code||e.message}); }
        } catch(e) { parentPort.postMessage({startupError:e.message}); }
        finally { if(ledger) ledger.close(); }
      }).catch(e => { throw e; });
    `, { eval: true, workerData: { filename, moduleUrl, gate, job } });
    workers.push(worker);
    ready.push(new Promise((resolve, reject) => {
      worker.on('message', m => { if (m.ready) resolve(); if (m.startupError) reject(new Error(m.startupError)); });
      worker.once('error', reject);
    }));
    results.push(new Promise((resolve, reject) => {
      worker.on('message', m => { if ('ok' in m) resolve(m); if (m.startupError) reject(new Error(m.startupError)); });
      worker.once('error', reject);
    }));
  }
  try {
    await Promise.all(ready);
    Atomics.store(control, 0, 1); Atomics.notify(control, 0, jobs.length);
    return await Promise.all(results);
  } finally { await Promise.all(workers.map(w => w.terminate())); }
}

test('live mode is rejected before opening a database', () => expectCode(() => new SandboxLedger({ mode: 'live' }), 'CASH_DISABLED'));
test('real-money flag is rejected', () => expectCode(() => new SandboxLedger({ realMoney: true }), 'CASH_DISABLED'));
test('USD, USDC and cryptocurrency units cannot be selected', () => {
  for (const asset of ['USD', 'USDC', 'ETH', 'BTC']) expectCode(() => new SandboxLedger({ asset }), 'CASH_DISABLED');
});
test('cash deposit and withdrawal methods are disabled', t => {
  const { ledger } = setup(t); expectCode(() => ledger.deposit(10), 'CASH_DISABLED'); expectCode(() => ledger.withdraw(10), 'CASH_DISABLED');
});
test('new wallet starts at zero with sandbox flags', t => {
  const { ledger } = setup(t); const r = ledger.createWallet('dave', key());
  assert.equal(r.wallet.available, 0); assert.equal(r.realMoney, false); assert.equal(r.asset, 'TEST_CREDIT');
});
test('test grants reconcile to balanced journal entries', t => {
  const { ledger } = setup(t); assert.deepEqual(ledger.audit().errors, []); assert.equal(ledger.audit().issuedCredits, 60);
});
test('a repeated faucet request does not issue additional credits', t => {
  const { ledger } = setup(t); const k = key(); const a = ledger.grantTestCredits('alice', 3, k);
  assert.deepEqual(ledger.grantTestCredits('alice', 3, k), a); assert.equal(ledger.wallet('alice').available, 23);
});
test('same request key with different contents is rejected', t => {
  const { ledger } = setup(t); const k = key(); ledger.grantTestCredits('alice', 3, k);
  expectCode(() => ledger.grantTestCredits('alice', 4, k), 'IDEMPOTENCY_CONFLICT'); assert.equal(ledger.wallet('alice').available, 23);
});
test('creating a wallet twice never resets its balance', t => {
  const { ledger } = setup(t); ledger.createWallet('alice', key()); assert.equal(ledger.wallet('alice').available, 20);
});
test('acceptance reserves exactly two credits from twenty', t => {
  const f = setup(t); f.accept(f.create(), 'alice'); assert.equal(f.ledger.wallet('alice').available, 18); assert.equal(f.ledger.wallet('alice').held, 2);
});
test('match becomes active only after every player accepts', t => {
  const f = setup(t); const m = f.create(); f.accept(m, 'alice'); assert.equal(f.ledger.match(m.id).status, 'confirming');
  f.accept(m, 'bob'); assert.equal(f.ledger.match(m.id).status, 'active');
});
test('acceptance retries using the same or a new key cannot double-reserve', t => {
  const f = setup(t); const m = f.create(); const k = key(); const first = f.accept(m, 'alice', k);
  assert.deepEqual(f.accept(m, 'alice', k), first); f.accept(m, 'alice'); assert.equal(f.ledger.wallet('alice').held, 2);
});
test('stale terms are rejected without a debit', t => {
  const f = setup(t); const m = f.create(); expectCode(() => f.ledger.acceptTerms('alice', m.id, '0'.repeat(64), key()), 'STALE_TERMS');
  assert.equal(f.ledger.wallet('alice').available, 20);
});
test('spectators cannot reserve a stake', t => {
  const f = setup(t); expectCode(() => f.accept(f.create(), 'carol'), 'NOT_A_PLAYER');
});
test('the same available credits cannot be reserved in two matches', t => {
  const f = setup(t); f.accept(f.create('match1', 15), 'alice');
  expectCode(() => f.accept(f.create('match2', 15), 'alice'), 'INSUFFICIENT_CREDITS');
  assert.equal(f.ledger.wallet('alice').available, 5); assert.equal(f.ledger.audit().ok, true);
});
test('a failed reservation rolls back and can be retried after a test grant', t => {
  const f = setup(t); const m = f.create('match1', 30); const k = key();
  expectCode(() => f.accept(m, 'alice', k), 'INSUFFICIENT_CREDITS');
  f.ledger.grantTestCredits('alice', 10, key()); f.accept(m, 'alice', k); assert.equal(f.ledger.wallet('alice').held, 30);
});
test('settlement cannot precede unanimous acceptance', t => {
  const f = setup(t); const m = f.create(); f.accept(m, 'alice');
  expectCode(() => f.ledger.settleVerifiedResult(f.result(m), key()), 'MATCH_NOT_ACTIVE');
});
test('partial-match cancellation returns only accepted stakes', t => {
  const f = setup(t); const m = f.create(); f.accept(m, 'alice'); f.ledger.cancelMatch(m.id, 'host_cancelled', key());
  assert.equal(f.ledger.wallet('alice').available, 20); assert.equal(f.ledger.wallet('bob').available, 20); assert.equal(f.ledger.audit().ok, true);
});
test('winner receives the four-credit pot once, with total credits conserved', t => {
  const f = setup(t); const m = f.active(); f.ledger.settleVerifiedResult(f.result(m), key());
  assert.equal(f.ledger.wallet('alice').available, 22); assert.equal(f.ledger.wallet('bob').available, 18);
  assert.equal(f.ledger.wallet('alice').held, 0); assert.equal(f.ledger.audit().totalCredits, 60); assert.equal(f.ledger.audit().ok, true);
});
test('settlement retries using the same or a new key cannot double-pay', t => {
  const f = setup(t); const m = f.active(); const r = f.result(m); const k = key(); const first = f.ledger.settleVerifiedResult(r, k);
  assert.deepEqual(f.ledger.settleVerifiedResult(r, k), first); f.ledger.settleVerifiedResult(r, key()); assert.equal(f.ledger.wallet('alice').available, 22);
});
test('a conflicting second winner is rejected', t => {
  const f = setup(t); const m = f.active(); f.ledger.settleVerifiedResult(f.result(m), key());
  expectCode(() => f.ledger.settleVerifiedResult(f.result(m, 'bob'), key()), 'RESULT_CONFLICT');
});
test('payouts must match the reserved pot exactly', t => {
  const f = setup(t); const m = f.active(); const r = f.result(m); r.payouts[0].credits = 5;
  expectCode(() => f.ledger.settleVerifiedResult(r, key()), 'POT_MISMATCH'); assert.equal(f.ledger.wallet('alice').held, 2);
});
test('payout cannot be redirected to a spectator', t => {
  const f = setup(t); const m = f.active(); expectCode(() => f.ledger.settleVerifiedResult(f.result(m, 'carol'), key()), 'PAYOUT_TO_NONPLAYER');
});
test('negative, fractional, string and unsafe integer amounts are rejected', t => {
  const { ledger } = setup(t); for (const amount of [-1, 0, 1.1, '2', NaN, Infinity, Number.MAX_SAFE_INTEGER])
    expectCode(() => ledger.grantTestCredits('alice', amount, key()), 'INVALID_AMOUNT');
});
test('expired terms cannot be accepted', t => {
  const f = setup(t); const m = f.create(); f.setTime(5000); expectCode(() => f.accept(m, 'alice'), 'MATCH_EXPIRED');
});
test('expired-match cleanup releases holds exactly once', t => {
  const f = setup(t); const m = f.active(); f.setTime(5000); assert.deepEqual(f.ledger.expiredMatchIds(), [m.id]);
  f.ledger.cancelMatch(m.id, 'expired', key(), { onlyIfExpired: true }); f.ledger.cancelMatch(m.id, 'expired', key(), { onlyIfExpired: true });
  assert.equal(f.ledger.wallet('alice').available, 20); assert.deepEqual(f.ledger.expiredMatchIds(), []); assert.equal(f.ledger.audit().ok, true);
});
test('expiry cleanup cannot run early', t => {
  const f = setup(t); const m = f.active(); expectCode(() => f.ledger.cancelMatch(m.id, 'expired', key(), { onlyIfExpired: true }), 'NOT_EXPIRED');
});
test('expired active matches cannot be settled', t => {
  const f = setup(t); const m = f.active(); f.setTime(5000); expectCode(() => f.ledger.settleVerifiedResult(f.result(m), key()), 'MATCH_EXPIRED');
});
test('a settled match cannot also be cancelled', t => {
  const f = setup(t); const m = f.active(); f.ledger.settleVerifiedResult(f.result(m), key());
  expectCode(() => f.ledger.cancelMatch(m.id, 'cancel', key()), 'MATCH_ALREADY_SETTLED');
});
test('a cancelled match cannot also be settled', t => {
  const f = setup(t); const m = f.active(); f.ledger.cancelMatch(m.id, 'cancel', key());
  expectCode(() => f.ledger.settleVerifiedResult(f.result(m), key()), 'MATCH_NOT_ACTIVE');
});
test('a six-player match supports split team payouts without creating credits', t => {
  const f = setup(t); for (const p of ['dave', 'eve', 'frank']) { f.ledger.createWallet(p, key()); f.ledger.grantTestCredits(p, 20, key()); }
  const m = f.active('circle', 2, ['alice', 'bob', 'carol', 'dave', 'eve', 'frank']);
  f.ledger.settleVerifiedResult({ ...f.result(m), payouts: [{ userId: 'alice', credits: 4 }, { userId: 'carol', credits: 4 }, { userId: 'eve', credits: 4 }] }, key());
  assert.equal(f.ledger.wallet('alice').available, 22); assert.equal(f.ledger.wallet('bob').available, 18); assert.equal(f.ledger.audit().totalCredits, 120);
});
test('one result identifier cannot settle two matches', t => {
  const f = setup(t); const a = f.active('match1'); const b = f.active('match2'); f.ledger.settleVerifiedResult(f.result(a), key());
  expectCode(() => f.ledger.settleVerifiedResult(f.result(b), key()), 'RESULT_REUSED'); assert.equal(f.ledger.audit().ok, true);
});
test('changing an existing match rule requires a new match identifier', t => {
  const f = setup(t); const m = f.create(); expectCode(() => f.ledger.createMatch({ ...m.terms, rules: { wins: 3 } }, key()), 'MATCH_TERMS_CONFLICT');
});
test('reordered equivalent terms have the same digest', t => {
  const f = setup(t); const m = f.create(); const again = f.ledger.createMatch({ ...m.terms, players: ['bob', 'alice'], rules: { version: 1, camera: false, wins: 2, preset: 'classic', game: 'cee-lo' } }, key());
  assert.equal(again.match.termsHash, m.termsHash);
});
test('duplicate or missing participants and invalid deadlines are rejected', t => {
  const f = setup(t); expectCode(() => f.create('bad', 2, ['alice', 'alice']), 'INVALID_PLAYERS');
  expectCode(() => f.create('bad', 2, ['alice']), 'INVALID_PLAYERS'); expectCode(() => f.create('bad', 2, ['alice', 'bob'], 999), 'INVALID_DEADLINE');
});
test('persistent balances and idempotency survive reopening the database', t => {
  const f = setup(t, true); const m = f.active(); const k = key(); const r = f.result(m); f.ledger.settleVerifiedResult(r, k); f.ledger.close();
  const reopened = new SandboxLedger({ filename: f.filename, now: () => 1000 });
  try { reopened.settleVerifiedResult(r, k); assert.equal(reopened.wallet('alice').available, 22); assert.equal(reopened.audit().ok, true); }
  finally { reopened.close(); }
});
test('concurrent reservations cannot spend the same last credits twice', { timeout: 15000 }, async t => {
  const f = setup(t, true); const a = f.create('match1', 15); const b = f.create('match2', 15);
  const rows = await race(f.filename, [a, b].map(m => ({ method: 'acceptTerms', args: ['alice', m.id, m.termsHash, key()] })));
  assert.equal(rows.filter(x => x.ok).length, 1); assert.equal(rows.find(x => !x.ok).code, 'INSUFFICIENT_CREDITS');
  assert.equal(f.ledger.wallet('alice').available, 5); assert.equal(f.ledger.audit().ok, true);
});
test('concurrent duplicate acceptance debits once', { timeout: 15000 }, async t => {
  const f = setup(t, true); const m = f.create(); const k = key();
  const rows = await race(f.filename, [1, 2].map(() => ({ method: 'acceptTerms', args: ['alice', m.id, m.termsHash, k] })));
  assert.equal(rows.filter(x => x.ok).length, 2); assert.equal(f.ledger.wallet('alice').held, 2); assert.equal(f.ledger.audit().ok, true);
});
test('concurrent conflicting results cannot both pay', { timeout: 15000 }, async t => {
  const f = setup(t, true); const m = f.active();
  const rows = await race(f.filename, ['alice', 'bob'].map(p => ({ method: 'settleVerifiedResult', args: [f.result(m, p), key()] })));
  assert.equal(rows.filter(x => x.ok).length, 1); assert.equal(rows.find(x => !x.ok).code, 'RESULT_CONFLICT'); assert.equal(f.ledger.audit().ok, true);
});
test('a cancellation racing settlement has exactly one terminal effect', { timeout: 15000 }, async t => {
  const f = setup(t, true); const m = f.active();
  const rows = await race(f.filename, [{ method: 'settleVerifiedResult', args: [f.result(m), key()] }, { method: 'cancelMatch', args: [m.id, 'cancel', key()] }]);
  assert.equal(rows.filter(x => x.ok).length, 1); assert.equal(f.ledger.audit().ok, true); assert.equal(f.ledger.wallet('alice').held, 0);
});
test('bridge requires authenticated server session', async t => {
  const f = setup(t); const bridge = createSandboxBridge({ ledger: f.ledger, resolveSession: async () => null, readFinalResult: async () => null });
  await assert.rejects(() => bridge.player.wallet({}), e => e.code === 'UNAUTHENTICATED');
});
test('bridge derives user identity from session, not body fields', async t => {
  const f = setup(t); const m = f.create(); const bridge = createSandboxBridge({ ledger: f.ledger, resolveSession: async () => ({ userId: 'alice' }), readFinalResult: async () => null });
  const body = { matchId: m.id, termsHash: m.termsHash, requestId: 'request1' };
  await assert.rejects(() => bridge.player.accept({}, { ...body, userId: 'bob' }), e => e.code === 'INVALID_PLAYER_REQUEST');
  await bridge.player.accept({}, body); assert.equal(f.ledger.wallet('alice').held, 2); assert.equal(f.ledger.wallet('bob').held, 0);
});
test('bridge refuses missing or non-final authoritative results', async t => {
  const f = setup(t); const m = f.active(); const bridge = createSandboxBridge({ ledger: f.ledger, resolveSession: async () => null, readFinalResult: async () => ({ ...f.result(m), status: 'pending' }) });
  await assert.rejects(() => bridge.internal.settle(m.id, 'request1'), e => e.code === 'NO_FINAL_SERVER_RESULT');
});
test('bridge refuses a result belonging to another match', async t => {
  const f = setup(t); const m = f.active(); const bridge = createSandboxBridge({ ledger: f.ledger, resolveSession: async () => null, readFinalResult: async () => ({ ...f.result(m), matchId: 'other', status: 'final' }) });
  await assert.rejects(() => bridge.internal.settle(m.id, 'request1'), e => e.code === 'NO_FINAL_SERVER_RESULT');
});
test('bridge settles from its server adapter without consuming a client receipt', async t => {
  const f = setup(t); const m = f.active(); const bridge = createSandboxBridge({ ledger: f.ledger, resolveSession: async () => null, readFinalResult: async () => ({ ...f.result(m), status: 'final' }) });
  await bridge.internal.settle(m.id, 'request1'); assert.equal(f.ledger.wallet('alice').available, 22); assert.equal(typeof bridge.player.settle, 'undefined');
});
test('bridge fails closed when required adapters are absent', t => {
  const f = setup(t); expectCode(() => createSandboxBridge({ ledger: f.ledger }), 'MISSING_SERVER_ADAPTERS');
});
test('journal rejects SQL update and delete operations', t => {
  const f = setup(t, true); const db = new DatabaseSync(f.filename);
  try { assert.throws(() => db.exec('DELETE FROM journal'), /append-only/); assert.throws(() => db.exec('UPDATE journal SET delta=1'), /append-only/); }
  finally { db.close(); }
});
test('reconciliation detects direct balance corruption', t => {
  const f = setup(t, true); const db = new DatabaseSync(f.filename); db.exec("UPDATE wallets SET available=19 WHERE id='alice'"); db.close();
  assert.equal(f.ledger.audit().ok, false); assert.ok(f.ledger.audit().errors.includes('balance:alice:available'));
});
test('an unrelated database is rejected without changing its tables', t => {
  const f = setup(t); const file = join(f.directory, 'unrelated.sqlite'); let db = new DatabaseSync(file); db.exec('CREATE TABLE important(id INTEGER); INSERT INTO important VALUES (42)'); db.close();
  expectCode(() => new SandboxLedger({ filename: file }), 'WRONG_DATABASE'); db = new DatabaseSync(file);
  try { assert.equal(db.prepare('SELECT id FROM important').get().id, 42); assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n, 1); }
  finally { db.close(); }
});
test('history contains reservations and payouts without modifying the journal', t => {
  const f = setup(t); const m = f.active(); f.ledger.settleVerifiedResult(f.result(m), key()); const history = f.ledger.history('alice');
  assert.deepEqual(history.map(x => x.delta), [20, -2, 2, -2, 4]); assert.equal(f.ledger.audit().ok, true);
});
