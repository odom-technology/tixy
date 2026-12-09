/** Real wallet/cap regressions against an explicitly selected disposable local database. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { GameRewardContext } from '../src/server/arcade/rewards/types';

const databaseUrl = process.env.DAILY_TICKET_CAP_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('DAILY_TICKET_CAP_TEST_DATABASE_URL is required.');
const target = new URL(databaseUrl);
if (
  !['postgres:', 'postgresql:'].includes(target.protocol)
  || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
  || !target.pathname.endsWith('_daily_cap_test')
) {
  throw new Error('Daily cap tests require a loopback disposable database ending _daily_cap_test.');
}
assert.equal(globalThis.__arcadePgPool, undefined, 'Run this verifier in a separate process.');
process.env.DATABASE_URL = databaseUrl;
const pool = new Pool({ connectionString: databaseUrl, max: 8, connectionTimeoutMillis: 3000, query_timeout: 10000 });
globalThis.__arcadePgPool = pool;
const { GAME_DAILY_TICKET_CAP, GAME_DAILY_CREDIT_CAP, MAX_GAME_RUN_CREDITS } = await import('../src/features/arcade/lib/rewards');
const { FEATURED_CAP_BONUS, getFeaturedGameType } = await import('../src/server/arcade/featured-game');
const { awardGameRunCredits, getDailyGameCreditsProgress, getWalletForUser } = await import('../src/server/arcade/rewards/wallet');

const now = new Date();
const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const run = randomUUID().slice(0, 8);
const users = ['existing', 'boundary', 'dedup', 'featured'].map((name) => `daily-cap-qa-${run}-${name}`);
const poolWin: GameRewardContext = { gameType: '8-ball', result: 'win', vsBot: true, botDifficulty: 'hard' };
const chessWin: GameRewardContext = { gameType: 'chess', result: 'win', vsBot: false };
const contexts: GameRewardContext[] = [
  { gameType: 'snake', score: 1_000_000 },
  { gameType: 'flappy-bird', score: 1_000_000 },
  { gameType: 'stack', score: 1_000_000 },
  { gameType: 'skee-ball', score: 1_000_000 },
  { gameType: 'high-striker', score: 1_000_000 },
  { gameType: 'tin-duck', score: 1_000_000 },
  { gameType: 'ticket-stop', score: 1_000_000 },
  { gameType: 'ricochet', score: 1_000_000 },
  { gameType: 'ring-toss', score: 1_000_000 },
];
const featured = contexts.find((context) => context.gameType === getFeaturedGameType(dateKey));
assert(featured, 'The featured rotation needs a supported reward context in this verifier.');

async function seedEarnings(userId: string, amount: number, game = '8-ball') {
  await pool.query(`INSERT INTO game_daily_earnings (user_id,game_type,date_key,earned_credits)
    VALUES ($1,$2,$3,$4) ON CONFLICT (user_id,game_type,date_key)
    DO UPDATE SET earned_credits=excluded.earned_credits`, [userId, game, dateKey, amount]);
}

async function gameReward(userId: string, source: string, context = poolWin) {
  return awardGameRunCredits({ userId, sourceId: `daily-cap-qa:${run}:${source}`, context });
}

async function ledgerTotal(userId: string) {
  return Number((await pool.query<{ total: string }>(
    `SELECT COALESCE(sum(amount),0)::text AS total FROM currency_ledger
     WHERE user_id=$1 AND currency_type='credits'`, [userId],
  )).rows[0].total);
}

async function rewardLedger(userId: string) {
  return (await pool.query<{ count: string; total: string }>(
    `SELECT count(*)::text AS count, COALESCE(sum(amount),0)::text AS total
     FROM currency_ledger WHERE user_id=$1 AND source_type='game_reward'`, [userId],
  )).rows[0];
}

try {
  assert.equal(GAME_DAILY_TICKET_CAP, 900);
  assert.equal(GAME_DAILY_CREDIT_CAP, 900);
  assert.equal(MAX_GAME_RUN_CREDITS, 75, 'The per-run reward curve was not raised with the daily cap.');
  assert.equal(FEATURED_CAP_BONUS, 75, 'Featured-game extra headroom stays at 75.');
  for (const [index, userId] of users.entries()) {
    await pool.query(`INSERT INTO arcade_accounts
      (id,email,email_normalized,username,username_normalized,created_at,updated_at)
      VALUES ($1,$2,$2,$3,$3,$4,$4)`, [userId, `${userId}@example.invalid`, `capqa_${run}_${index}`, now.getTime()]);
    await getWalletForUser(userId);
  }

  await seedEarnings(users[0], 200);
  await seedEarnings(users[0], 100, 'chess');
  const existing = await getDailyGameCreditsProgress(users[0], dateKey);
  assert.equal(existing.earned, 300);
  assert.equal(existing.cap, 900);
  assert.equal(existing.remaining, 600, 'Already-earned tickets must not reset when the cap grows.');
  const poolAward = await gameReward(users[0], 'above-old-cap-pool');
  const chessAward = await gameReward(users[0], 'above-old-cap-chess', chessWin);
  assert.equal(poolAward.awardedTickets, 72);
  assert.equal(chessAward.awardedTickets, 120);
  assert.equal((await getDailyGameCreditsProgress(users[0], dateKey)).earned, 492);
  console.log('ok: existing 300-ticket earnings retain history and gain 600 headroom shared across games');

  await seedEarnings(users[1], 599);
  await seedEarnings(users[1], 300, 'chess');
  const beforeBoundary = (await getWalletForUser(users[1])).credits;
  const ledgerBeforeBoundary = await ledgerTotal(users[1]);
  const burst = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    gameReward(users[1], `boundary-${index}`, index % 2 ? poolWin : chessWin)));
  assert.equal(burst.reduce((sum, result) => sum + result.awardedTickets, 0), 1);
  assert.equal((await getDailyGameCreditsProgress(users[1], dateKey)).earned, 900);
  // Account XP may legitimately pay separate level rewards above the game cap.
  assert.equal((await getWalletForUser(users[1])).credits - beforeBoundary, (await ledgerTotal(users[1])) - ledgerBeforeBoundary);
  assert.equal((await rewardLedger(users[1])).total, '1');
  assert.equal((await gameReward(users[1], 'after-cap')).awardedTickets, 0);
  console.log('ok: concurrent awards at 899 stop exactly at the shared 900-ticket cap');

  const beforeDedup = (await getWalletForUser(users[2])).credits;
  const ledgerBeforeDedup = await ledgerTotal(users[2]);
  const repeats = await Promise.all(Array.from({ length: 6 }, () => gameReward(users[2], 'same-run')));
  assert.equal(repeats.reduce((sum, result) => sum + result.awardedTickets, 0), 72);
  assert.equal((await getWalletForUser(users[2])).credits - beforeDedup, (await ledgerTotal(users[2])) - ledgerBeforeDedup);
  assert.equal((await getDailyGameCreditsProgress(users[2], dateKey)).earned, 72);
  assert.deepEqual(await rewardLedger(users[2]), { count: '1', total: '72' });
  assert.equal((await gameReward(users[2], 'same-run')).awardedTickets, 0);
  console.log('ok: repeated and concurrent submissions of one run pay exactly once');

  await seedEarnings(users[3], 900);
  assert.equal((await gameReward(users[3], 'ordinary-at-cap')).awardedTickets, 0);
  assert.equal((await gameReward(users[3], 'featured-headroom', featured)).awardedTickets, 75);
  assert.equal((await gameReward(users[3], 'featured-exhausted', featured)).awardedTickets, 0);
  const featuredProgress = await getDailyGameCreditsProgress(users[3], dateKey);
  assert.equal(featuredProgress.earned, 975);
  assert.equal(featuredProgress.cap, 900);
  assert.equal(featuredProgress.remaining, 0);
  assert.equal((await rewardLedger(users[3])).total, '75');
  console.log('ok: featured games retain only 75 extra tickets, with an effective daily ceiling of 975');
} finally {
  // Reward XP/season jobs are awaited by the award function. Remove only this
  // run's synthetic identities, including ancillary reward rows without FKs.
  await pool.query('DELETE FROM arcade_accounts WHERE id = ANY($1)', [users]);
  const tables = (await pool.query<{ table_name: string }>(
    `SELECT DISTINCT c.table_name FROM information_schema.columns c
     JOIN information_schema.tables t ON t.table_schema=c.table_schema AND t.table_name=c.table_name
     WHERE c.table_schema='public' AND c.column_name='user_id' AND t.table_type='BASE TABLE'`,
  )).rows;
  for (const { table_name: table } of tables) {
    await pool.query(`DELETE FROM "${table.replaceAll('"', '""')}" WHERE user_id = ANY($1)`, [users]);
  }
  await pool.end();
}
