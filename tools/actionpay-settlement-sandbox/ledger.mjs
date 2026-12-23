/**
 * ActionPay / Hood Roll settlement sandbox.
 * ONLY non-purchasable, non-redeemable TEST_CREDIT. No network or payment rails.
 * Server-only module. All callers are trusted; authenticate outside this class.
 * Node 22.16+ (node:sqlite). Local durable storage, not a serverless datastore.
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const LIMIT = 1_000_000_000_000;
const MAX_STAKE = 1_000_000_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9:_-]{7,127}$/;
const META = Object.freeze({ mode: 'sandbox', realMoney: false, asset: 'TEST_CREDIT' });

export class LedgerError extends Error {
  constructor(code) { super(code); this.name = 'LedgerError'; this.code = code; }
}
const fail = code => { throw new LedgerError(code); };
const ident = value => {
  if (typeof value !== 'string' || !ID.test(value)) fail('INVALID_ID');
  return value;
};
const amount = (value, zero = false, max = MAX_STAKE) => {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1) || value > max)
    fail('INVALID_AMOUNT');
  return value;
};
function canonical(value, depth = 0) {
  if (depth > 12) fail('INVALID_JSON');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(x => canonical(x, depth + 1)).join(',') + ']';
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k], depth + 1)).join(',') + '}';
  fail('INVALID_JSON');
}
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));

export class SandboxLedger {
  #db;
  #clock;
  constructor({ filename = ':memory:', mode = 'sandbox', realMoney = false, asset = 'TEST_CREDIT', now = Date.now } = {}) {
    if (mode !== 'sandbox' || realMoney !== false || asset !== 'TEST_CREDIT') fail('CASH_DISABLED');
    if (typeof filename !== 'string' || !filename || typeof now !== 'function') fail('INVALID_CONFIG');
    this.#clock = now;
    this.#db = new DatabaseSync(filename);
    try {
      this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      // Refuse an unrelated database. Never apply this schema to a production DB.
      const tables = this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      if (tables.length && !tables.some(x => x.name === 'actionpay_sandbox_meta')) fail('WRONG_DATABASE');
      if (tables.length) {
        const meta = this.#db.prepare("SELECT value FROM actionpay_sandbox_meta WHERE key='identity'").get();
        if (meta?.value !== 'actionpay-test-credit-v1') fail('WRONG_DATABASE');
      }
      this.#db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS actionpay_sandbox_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT OR IGNORE INTO actionpay_sandbox_meta VALUES ('identity','actionpay-test-credit-v1');
        CREATE TABLE IF NOT EXISTS wallets (
          id TEXT PRIMARY KEY,
          available INTEGER NOT NULL DEFAULT 0 CHECK (available BETWEEN 0 AND ${LIMIT}),
          held INTEGER NOT NULL DEFAULT 0 CHECK (held BETWEEN 0 AND ${LIMIT})
        ) STRICT;
        CREATE TABLE IF NOT EXISTS matches (
          id TEXT PRIMARY KEY, terms TEXT NOT NULL, terms_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('confirming','active','settled','cancelled')),
          result_id TEXT UNIQUE, terminal TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS seats (
          match_id TEXT NOT NULL REFERENCES matches(id),
          user_id TEXT NOT NULL REFERENCES wallets(id),
          stake INTEGER NOT NULL CHECK (stake BETWEEN 1 AND ${MAX_STAKE}),
          accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0,1)),
          PRIMARY KEY (match_id,user_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS operations (
          key TEXT PRIMARY KEY, request TEXT NOT NULL, receipt TEXT,
          created_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS journal (
          id INTEGER PRIMARY KEY, operation_key TEXT NOT NULL REFERENCES operations(key),
          account TEXT NOT NULL, bucket TEXT NOT NULL CHECK (bucket IN ('available','held')),
          delta INTEGER NOT NULL CHECK (delta != 0), created_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS journal_account ON journal(account, id);
        CREATE TRIGGER IF NOT EXISTS journal_no_update BEFORE UPDATE ON journal
          BEGIN SELECT RAISE(ABORT,'journal is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS journal_no_delete BEFORE DELETE ON journal
          BEGIN SELECT RAISE(ABORT,'journal is append-only'); END;
      `);
    } catch (error) { this.#db.close(); throw error; }
  }
  close() { this.#db.close(); }
  #time() {
    const time = this.#clock();
    if (!Number.isSafeInteger(time) || time < 0) fail('INVALID_CLOCK');
    return time;
  }
  #run(key, request, apply) {
    if (typeof key !== 'string' || !KEY.test(key)) fail('INVALID_REQUEST_KEY');
    const encoded = canonical(request);
    if (encoded.length > 32768) fail('REQUEST_TOO_LARGE');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.#db.prepare('SELECT request,receipt FROM operations WHERE key=?').get(key);
      if (previous) {
        if (previous.request !== encoded) fail('IDEMPOTENCY_CONFLICT');
        if (!previous.receipt) fail('INCOMPLETE_OPERATION');
        this.#db.exec('COMMIT');
        return JSON.parse(previous.receipt);
      }
      const time = this.#time();
      this.#db.prepare('INSERT INTO operations(key,request,created_at) VALUES (?,?,?)').run(key, encoded, time);
      const data = apply(key, time);
      const sum = this.#db.prepare('SELECT COALESCE(SUM(delta),0) AS total FROM journal WHERE operation_key=?').get(key).total;
      if (sum !== 0) fail('UNBALANCED_OPERATION');
      const receipt = { ...META, operation: key, ...data };
      this.#db.prepare('UPDATE operations SET receipt=? WHERE key=?').run(JSON.stringify(receipt), key);
      this.#db.exec('COMMIT');
      return clone(receipt);
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  #entry(key, time, account, bucket, delta) {
    if (delta === 0) return;
    if (!Number.isSafeInteger(delta)) fail('INVALID_AMOUNT');
    if (account !== 'system:issuance') {
      const wallet = this.wallet(account);
      const next = wallet[bucket] + delta;
      if (next < 0) fail('INSUFFICIENT_CREDITS');
      if (!Number.isSafeInteger(next) || next > LIMIT) fail('BALANCE_LIMIT');
      this.#db.prepare(`UPDATE wallets SET ${bucket}=? WHERE id=?`).run(next, account);
    }
    this.#db.prepare('INSERT INTO journal(operation_key,account,bucket,delta,created_at) VALUES (?,?,?,?,?)')
      .run(key, account, bucket, delta, time);
  }
  #match(id) {
    const row = this.#db.prepare('SELECT * FROM matches WHERE id=?').get(ident(id));
    if (!row) fail('MATCH_NOT_FOUND');
    return row;
  }
  wallet(userId) {
    const row = this.#db.prepare('SELECT * FROM wallets WHERE id=?').get(ident(userId));
    if (!row) fail('WALLET_NOT_FOUND');
    return { ...META, userId: row.id, available: row.available, held: row.held };
  }
  match(id) {
    const row = this.#match(id);
    return {
      ...META, id: row.id, terms: JSON.parse(row.terms), termsHash: row.terms_hash,
      status: row.status, expiresAt: row.expires_at,
      seats: this.#db.prepare('SELECT user_id AS userId,stake,accepted FROM seats WHERE match_id=? ORDER BY user_id').all(id)
        .map(x => ({ ...x, accepted: x.accepted === 1 })),
      terminal: row.terminal ? JSON.parse(row.terminal) : null
    };
  }
  history(userId) {
    this.wallet(userId);
    return this.#db.prepare('SELECT operation_key AS operation,bucket,delta,created_at AS createdAt FROM journal WHERE account=? ORDER BY id').all(userId);
  }
  createWallet(userId, key) {
    ident(userId);
    return this.#run(key, { type: 'wallet', userId }, () => {
      this.#db.prepare('INSERT OR IGNORE INTO wallets(id) VALUES (?)').run(userId);
      return { wallet: this.wallet(userId) };
    });
  }
  /** Operator-only test faucet. Never expose to players; not a deposit method. */
  grantTestCredits(userId, credits, key) {
    ident(userId); amount(credits);
    return this.#run(key, { type: 'test-grant', userId, credits }, (k, t) => {
      this.#entry(k, t, 'system:issuance', 'available', -credits);
      this.#entry(k, t, userId, 'available', credits);
      return { wallet: this.wallet(userId) };
    });
  }
  /** Immutable terms: cancel and create a new match to change any agreed rule. */
  createMatch({ id, players, stake, rules, expiresAt }, key) {
    ident(id); amount(stake);
    if (!Array.isArray(players) || players.length < 2 || players.length > 6) fail('INVALID_PLAYERS');
    players = players.map(ident).sort();
    if (new Set(players).size !== players.length) fail('INVALID_PLAYERS');
    if (!rules || Object.getPrototypeOf(rules) !== Object.prototype || Object.keys(rules).length === 0) fail('INVALID_RULES');
    const ruleText = canonical(rules);
    if (ruleText.length > 8192) fail('INVALID_RULES');
    if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) fail('INVALID_DEADLINE');
    const terms = { id, players, stake, rules: JSON.parse(ruleText), expiresAt, asset: META.asset };
    const hash = digest(terms);
    return this.#run(key, { type: 'create-match', terms }, (_k, time) => {
      const prior = this.#db.prepare('SELECT terms_hash FROM matches WHERE id=?').get(id);
      if (prior) {
        if (prior.terms_hash !== hash) fail('MATCH_TERMS_CONFLICT');
        return { match: this.match(id) };
      }
      if (expiresAt <= time || expiresAt - time > 86_400_000) fail('INVALID_DEADLINE');
      players.forEach(userId => this.wallet(userId));
      this.#db.prepare("INSERT INTO matches(id,terms,terms_hash,expires_at,status,created_at,updated_at) VALUES (?,?,?,?,'confirming',?,?)")
        .run(id, canonical(terms), hash, expiresAt, time, time);
      const insert = this.#db.prepare('INSERT INTO seats(match_id,user_id,stake) VALUES (?,?,?)');
      players.forEach(userId => insert.run(id, userId, stake));
      return { match: this.match(id) };
    });
  }
  /** userId MUST come from an authenticated server session, not the request body. */
  acceptTerms(userId, matchId, termsHash, key) {
    ident(userId); ident(matchId);
    if (typeof termsHash !== 'string' || !/^[0-9a-f]{64}$/.test(termsHash)) fail('INVALID_TERMS_HASH');
    return this.#run(key, { type: 'accept', userId, matchId, termsHash }, (k, time) => {
      const match = this.#match(matchId);
      if (match.terms_hash !== termsHash) fail('STALE_TERMS');
      const seat = this.#db.prepare('SELECT * FROM seats WHERE match_id=? AND user_id=?').get(matchId, userId);
      if (!seat) fail('NOT_A_PLAYER');
      if (!['confirming', 'active'].includes(match.status)) fail('MATCH_CLOSED');
      if (time >= match.expires_at) fail('MATCH_EXPIRED');
      if (!seat.accepted) {
        this.#entry(k, time, userId, 'available', -seat.stake);
        this.#entry(k, time, userId, 'held', seat.stake);
        this.#db.prepare('UPDATE seats SET accepted=1 WHERE match_id=? AND user_id=?').run(matchId, userId);
        const remaining = this.#db.prepare('SELECT COUNT(*) AS n FROM seats WHERE match_id=? AND accepted=0').get(matchId).n;
        this.#db.prepare('UPDATE matches SET status=?,updated_at=? WHERE id=?').run(remaining ? 'confirming' : 'active', time, matchId);
      }
      return { match: this.match(matchId), wallet: this.wallet(userId) };
    });
  }
  /** Trusted game-service only; this method does not authenticate game results. */
  settleVerifiedResult({ matchId, termsHash, resultId, payouts }, key) {
    ident(matchId); ident(resultId);
    if (typeof termsHash !== 'string' || !/^[0-9a-f]{64}$/.test(termsHash)) fail('INVALID_TERMS_HASH');
    if (!Array.isArray(payouts) || payouts.length < 1 || payouts.length > 6) fail('INVALID_PAYOUTS');
    payouts = payouts.map(p => ({ userId: ident(p?.userId), credits: amount(p?.credits, true, 6 * MAX_STAKE) }))
      .sort((a, b) => a.userId.localeCompare(b.userId));
    if (new Set(payouts.map(p => p.userId)).size !== payouts.length) fail('INVALID_PAYOUTS');
    const result = { matchId, termsHash, resultId, payouts };
    return this.#run(key, { type: 'settle', ...result }, (k, time) => {
      const match = this.#match(matchId);
      if (match.terms_hash !== termsHash) fail('STALE_TERMS');
      if (match.status === 'settled') {
        if (match.terminal !== canonical(result)) fail('RESULT_CONFLICT');
        return { match: this.match(matchId) };
      }
      if (match.status !== 'active') fail('MATCH_NOT_ACTIVE');
      if (time >= match.expires_at) fail('MATCH_EXPIRED');
      const seats = this.#db.prepare('SELECT * FROM seats WHERE match_id=? ORDER BY user_id').all(matchId);
      if (seats.some(s => !s.accepted)) fail('MISSING_ACCEPTANCE');
      if (payouts.some(p => !seats.some(s => s.user_id === p.userId))) fail('PAYOUT_TO_NONPLAYER');
      const pot = seats.reduce((sum, s) => sum + s.stake, 0);
      if (payouts.reduce((sum, p) => sum + p.credits, 0) !== pot) fail('POT_MISMATCH');
      if (this.#db.prepare('SELECT id FROM matches WHERE result_id=?').get(resultId)) fail('RESULT_REUSED');
      seats.forEach(s => this.#entry(k, time, s.user_id, 'held', -s.stake));
      payouts.forEach(p => this.#entry(k, time, p.userId, 'available', p.credits));
      this.#db.prepare("UPDATE matches SET status='settled',result_id=?,terminal=?,updated_at=? WHERE id=?")
        .run(resultId, canonical(result), time, matchId);
      return { match: this.match(matchId) };
    });
  }
  /** Trusted operator/game service only. Refunds reservations, not real payments. */
  cancelMatch(matchId, reason, key, { onlyIfExpired = false } = {}) {
    ident(matchId); ident(reason);
    if (typeof onlyIfExpired !== 'boolean') fail('INVALID_CONFIG');
    const terminal = { matchId, reason, onlyIfExpired };
    return this.#run(key, { type: 'cancel', ...terminal }, (k, time) => {
      const match = this.#match(matchId);
      if (match.status === 'cancelled') {
        if (match.terminal !== canonical(terminal)) fail('CANCELLATION_CONFLICT');
        return { match: this.match(matchId) };
      }
      if (match.status === 'settled') fail('MATCH_ALREADY_SETTLED');
      if (onlyIfExpired && time < match.expires_at) fail('NOT_EXPIRED');
      const seats = this.#db.prepare('SELECT * FROM seats WHERE match_id=? AND accepted=1').all(matchId);
      seats.forEach(s => {
        this.#entry(k, time, s.user_id, 'held', -s.stake);
        this.#entry(k, time, s.user_id, 'available', s.stake);
      });
      this.#db.prepare("UPDATE matches SET status='cancelled',terminal=?,updated_at=? WHERE id=?")
        .run(canonical(terminal), time, matchId);
      return { match: this.match(matchId) };
    });
  }
  expiredMatchIds() {
    return this.#db.prepare("SELECT id FROM matches WHERE status IN ('confirming','active') AND expires_at<=? ORDER BY id").all(this.#time()).map(x => x.id);
  }
  deposit() { fail('CASH_DISABLED'); }
  withdraw() { fail('CASH_DISABLED'); }
  /** Internal consistency check, not an independent security/funds audit. */
  audit() {
    this.#db.exec('BEGIN');
    try {
      const errors = [];
      for (const row of this.#db.prepare('SELECT key FROM operations WHERE receipt IS NULL').all()) errors.push('incomplete:' + row.key);
      for (const row of this.#db.prepare('SELECT operation_key FROM journal GROUP BY operation_key HAVING SUM(delta)!=0').all()) errors.push('unbalanced:' + row.operation_key);
      for (const row of this.#db.prepare("SELECT DISTINCT account FROM journal WHERE account!='system:issuance' AND account NOT IN (SELECT id FROM wallets)").all()) errors.push('unknown:' + row.account);
      for (const w of this.#db.prepare('SELECT * FROM wallets').all()) {
        for (const bucket of ['available', 'held']) {
          const derived = this.#db.prepare('SELECT COALESCE(SUM(delta),0) AS total FROM journal WHERE account=? AND bucket=?').get(w.id, bucket).total;
          if (derived !== w[bucket]) errors.push('balance:' + w.id + ':' + bucket);
        }
        const expected = this.#db.prepare("SELECT COALESCE(SUM(s.stake),0) AS total FROM seats s JOIN matches m ON m.id=s.match_id WHERE s.user_id=? AND s.accepted=1 AND m.status IN ('confirming','active')").get(w.id).total;
        if (expected !== w.held) errors.push('hold:' + w.id);
      }
      for (const m of this.#db.prepare("SELECT id FROM matches WHERE status='active'").all()) {
        if (this.#db.prepare('SELECT COUNT(*) AS n FROM seats WHERE match_id=? AND accepted=0').get(m.id).n) errors.push('acceptance:' + m.id);
      }
      const total = this.#db.prepare('SELECT COALESCE(SUM(available+held),0) AS total FROM wallets').get().total;
      const issued = -this.#db.prepare("SELECT COALESCE(SUM(delta),0) AS total FROM journal WHERE account='system:issuance'").get().total;
      if (total !== issued) errors.push('issuance');
      this.#db.exec('COMMIT');
      return { ...META, ok: errors.length === 0, errors, totalCredits: total, issuedCredits: issued };
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
}

/**
 * Integration seam, NOT an identity provider or network endpoint.
 * Supply real server-session and authoritative match-record adapters in the host.
 * Keep `internal` functions inaccessible to browser requests.
 */
export function createSandboxBridge({ ledger, resolveSession, readFinalResult }) {
  if (!(ledger instanceof SandboxLedger) || typeof resolveSession !== 'function' || typeof readFinalResult !== 'function') fail('MISSING_SERVER_ADAPTERS');
  async function actor(context) {
    const session = await resolveSession(context);
    if (!session?.userId) fail('UNAUTHENTICATED');
    return ident(session.userId);
  }
  const player = Object.freeze({
    async wallet(context) { return ledger.wallet(await actor(context)); },
    async accept(context, body) {
      if (!body || Object.keys(body).sort().join(',') !== 'matchId,requestId,termsHash') fail('INVALID_PLAYER_REQUEST');
      const userId = await actor(context);
      ident(body.requestId);
      const key = 'accept:' + digest({ userId, requestId: body.requestId });
      return ledger.acceptTerms(userId, body.matchId, body.termsHash, key);
    }
  });
  const internal = Object.freeze({
    async settle(matchId, requestId) {
      ident(matchId); ident(requestId);
      const result = await readFinalResult(matchId);
      if (!result || result.status !== 'final' || result.matchId !== matchId) fail('NO_FINAL_SERVER_RESULT');
      return ledger.settleVerifiedResult({ matchId, termsHash: result.termsHash, resultId: result.resultId, payouts: result.payouts },
        'settle:' + digest({ matchId, requestId }));
    }
  });
  return Object.freeze({ player, internal });
}
