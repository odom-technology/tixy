/** Real Postgres regressions. Requires an explicitly selected, migrated disposable database. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';

const databaseUrl = process.env.POOL_TOURNAMENT_TEST_DATABASE_URL;
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith('_pool_tournament_test')) {
  throw new Error('POOL_TOURNAMENT_TEST_DATABASE_URL must name a disposable database ending _pool_tournament_test.');
}
assert.equal(globalThis.__arcadePgPool, undefined, 'Run this verifier in a separate process.');
process.env.DATABASE_URL = databaseUrl;
// A one-slot shared pool catches guards that hold its only connection while
// waiting for seeding helpers to acquire another. Every acquisition is bounded.
const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 3000, query_timeout: 5000 });
globalThis.__arcadePgPool = pool;
const {
  createTournament, registerForTournament, startTournament, startTournamentRound,
  getTournamentBracket, getTournament, finishTournamentFromFinal, overrideTournamentMatchResult,
} = await import('../src/server/arcade/pool-tournament');
const run = randomUUID().slice(0, 8);
const users = [`pool-admin-qa-${run}-a`, `pool-admin-qa-${run}-b`];
const ids: string[] = [];

async function fixture(bettingEnabled = true, concurrentStart = false) {
  const tournament = await createTournament({ name: `Pool admin QA ${run}`, format: 'bo1', hasLosersBracket: false,
    bettingEnabled, createdBy: users[0], createdByName: 'QA A' });
  ids.push(tournament.id);
  for (const [index, user] of users.entries()) await registerForTournament(tournament.id, user, `QA ${index}`);
  if (concurrentStart) {
    const starts = await Promise.allSettled(Array.from({ length: 6 }, () => startTournament(tournament.id)));
    assert.equal(starts.filter((result) => result.status === 'fulfilled').length, 1, 'Concurrent initial starts generate one bracket.');
    assert.equal(Number((await pool.query('SELECT count(*) FROM pool_tournament_matches WHERE tournament_id=$1',[tournament.id])).rows[0].count),1);
  } else {
    await startTournament(tournament.id);
  }
  const bracket = await getTournamentBracket(tournament.id);
  return { id: tournament.id, match: bracket.winners[0][0] };
}

try {
  for (const [index, user] of users.entries()) {
    await pool.query(`INSERT INTO arcade_accounts
      (id, email, email_normalized, username, username_normalized, created_at, updated_at)
      VALUES ($1, $2, $2, $3, $3, $4, $4)`, [user, `${user}@example.test`, `poolqa_${run}_${index}`, Date.now()]);
  }

  const oneSlot = await fixture();
  assert.equal((await getTournament(oneSlot.id))?.status, 'active');
  console.log('ok: initial start completes with only one shared pool connection');

  const concurrent = await fixture(true, true);
  console.log('ok: concurrent initial starts generate exactly one bracket');
  assert.equal(concurrent.match.status, 'pending', 'Betting-enabled R1 must wait for the organizer.');
  assert.equal(Number((await pool.query('SELECT count(*) FROM pool_matches WHERE tournament_match_id = $1',[concurrent.match.id])).rows[0].count),0);
  const results = await Promise.all(Array.from({ length: 6 }, () => startTournamentRound(concurrent.id, 1)));
  assert.equal(results.reduce((sum, r) => sum + r.activated, 0), 1, 'Concurrent round starts activate a slot once.');
  const games = (await pool.query('SELECT id, status, player2_id FROM pool_matches WHERE tournament_match_id = $1', [concurrent.match.id])).rows;
  assert.equal(games.length, 1, 'Exactly one real pool game is created.');
  assert.equal(games[0].status, 'active');
  assert.ok(users.includes(games[0].player2_id));
  const active = (await getTournamentBracket(concurrent.id)).winners[0][0];
  assert.deepEqual(active.seriesMatchIds, [games[0].id]);
  assert.equal(active.status, 'active');
  assert.deepEqual(await startTournamentRound(concurrent.id, 1), { activated: 0 });
  let readyNotifications = 0;
  for (let attempt=0; attempt<100; attempt++) {
    readyNotifications=Number((await pool.query('SELECT count(*) FROM arcade_notifications WHERE href=$1',[`/8-ball/${games[0].id}`])).rows[0].count);
    if (readyNotifications===2) break;
    await new Promise((resolve)=>setTimeout(resolve,10));
  }
  assert.equal(readyNotifications,2,'Only the winning request notifies each player once.');
  console.log('ok: concurrent/retried starts create and seat exactly one linked game');

  const automatic = await fixture(false);
  assert.equal(automatic.match.status, 'active', 'Non-betting R1 still starts automatically.');
  assert.equal(Number((await pool.query('SELECT count(*) FROM pool_matches WHERE tournament_match_id=$1',[automatic.match.id])).rows[0].count),1);
  console.log('ok: betting-enabled R1 waits; non-betting R1 still starts automatically');

  const rollback = await fixture();
  const constraint = `pool_round_qa_${run}`;
  assert.match(rollback.match.id, /^[a-f0-9-]+$/);
  await pool.query(`ALTER TABLE pool_matches ADD CONSTRAINT ${constraint} CHECK (tournament_match_id <> '${rollback.match.id}') NOT VALID`);
  try {
    await assert.rejects(startTournamentRound(rollback.id, 1));
  } finally {
    await pool.query(`ALTER TABLE pool_matches DROP CONSTRAINT ${constraint}`);
  }
  assert.equal((await getTournamentBracket(rollback.id)).winners[0][0].status, 'pending');
  assert.equal(Number((await pool.query('SELECT count(*) FROM pool_matches WHERE tournament_match_id = $1', [rollback.match.id])).rows[0].count), 0);
  assert.deepEqual(await startTournamentRound(rollback.id, 1), { activated: 1 });
  console.log('ok: failed game creation rolls back slot claim and leaves no orphan; retry succeeds');

  await assert.rejects(overrideTournamentMatchResult({ tournamentId: rollback.id, tournamentMatchId: concurrent.match.id,
    winnerId: users[0], modUserId: users[0], reason: 'wrong tournament' }), /not found in this tournament/);
  assert.equal((await getTournamentBracket(concurrent.id)).winners[0][0].status, 'active');
  console.log('ok: an override cannot mutate a match from another tournament');

  await assert.rejects(finishTournamentFromFinal(concurrent.id), /final is not complete/);
  assert.equal((await getTournament(concurrent.id))?.status, 'active');
  const liveFinal = (await getTournamentBracket(concurrent.id)).winners[0][0];
  await pool.query(`UPDATE pool_tournament_matches SET status = 'completed', winner_id = $1, loser_id = $2, completed_at = $3 WHERE id = $4`,
    [liveFinal.player1Id, liveFinal.player2Id, Date.now(), liveFinal.id]);
  await assert.rejects(finishTournamentFromFinal(concurrent.id), /Games or wagers are still unresolved/);
  await pool.query(`UPDATE pool_matches SET status = 'completed', winner_id = $1, completed_at = $2 WHERE id = $3`, [liveFinal.player1Id, Date.now(), games[0].id]);
  const wagerId = randomUUID();
  await pool.query(`INSERT INTO pool_tournament_wagers
    (id,tournament_id,tournament_match_id,user_id,user_name,backed_player_id,amount,status,created_at)
    VALUES ($1,$2,$3,$4,'QA',$4,10,'active',$5)`, [wagerId,concurrent.id,liveFinal.id,users[0],Date.now()]);
  await assert.rejects(finishTournamentFromFinal(concurrent.id), /Games or wagers are still unresolved/);
  await pool.query(`UPDATE pool_tournament_wagers SET status = 'refunded' WHERE id = $1`, [wagerId]);
  const finished = await finishTournamentFromFinal(concurrent.id);
  assert.equal(finished.winnerId, liveFinal.player1Id);
  assert.equal((await getTournament(concurrent.id))?.status, 'completed');
  console.log('ok: completion requires a decisive final and no live games or unresolved wagers');

  const doubles = await createTournament({ name: `Pool double QA ${run}`, format: 'bo1', hasLosersBracket: true,
    createdBy: users[0], createdByName: 'QA A' });
  ids.push(doubles.id);
  for (const [index,user] of users.entries()) await registerForTournament(doubles.id,user,`QA ${index}`);
  // Controlled repair fixture: losers champion wins set one, so reset must finish.
  await pool.query(`UPDATE pool_tournaments SET status = 'active', total_rounds = 2 WHERE id = $1`,[doubles.id]);
  const gf1=randomUUID(),gf2=randomUUID();
  for (const [index,id] of [gf1,gf2].entries()) {
    await pool.query(`INSERT INTO pool_tournament_matches
      (id,tournament_id,bracket,round,position,player1_id,player2_id,player1_name,player2_name,is_bye,status,winner_id,created_at,completed_at)
      VALUES ($1,$2,'grand_final',$3,1,$4,$5,'QA 0','QA 1',false,$6,$7,$8,$9)`,
      [id,doubles.id,index+1,users[0],users[1],index===0?'completed':'pending',index===0?users[1]:null,Date.now(),index===0?Date.now():null]);
  }
  await assert.rejects(finishTournamentFromFinal(doubles.id), /final is not complete/);
  await pool.query(`UPDATE pool_tournament_matches SET status='completed',winner_id=$1,completed_at=$2 WHERE id=$3`,[users[0],Date.now(),gf2]);
  assert.equal((await finishTournamentFromFinal(doubles.id)).winnerId,users[0]);
  console.log('ok: double-elimination completion requires a reset after the losers champion wins set one');
} finally {
  // Let the existing post-commit notification jobs finish before FK cleanup.
  await new Promise((resolve) => setTimeout(resolve, 150));
  await pool.query('DELETE FROM pool_matches WHERE tournament_match_id IN (SELECT id FROM pool_tournament_matches WHERE tournament_id = ANY($1))',[ids]);
  for (const table of ['pool_tournament_wagers','pool_tournament_matches','pool_tournament_participants']) await pool.query(`DELETE FROM ${table} WHERE tournament_id = ANY($1)`,[ids]);
  await pool.query('DELETE FROM pool_tournaments WHERE id = ANY($1)',[ids]);
  await pool.query('DELETE FROM pool_elo WHERE user_id = ANY($1)',[users]);
  await pool.query('DELETE FROM arcade_accounts WHERE id = ANY($1)',[users]);
  await pool.end();
}
