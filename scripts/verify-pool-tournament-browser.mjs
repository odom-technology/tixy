#!/usr/bin/env node
/**
 * Pool tournament browser regressions against an isolated, migrated local app.
 *
 * QA_BASE_URL=http://127.0.0.1:3108 \
 * QA_POOL_ADMIN_PASSWORD=<synthetic local password> \
 * node scripts/verify-pool-tournament-browser.mjs
 *
 * Configure ARCADE_ADMIN_EMAILS=pool-admin@example.invalid on that local app.
 * The database must be disposable and have no active tournaments. This script
 * creates synthetic accounts and removes only the tournaments it creates.
 * Optional QA_SCREENSHOTS=1 writes screenshots under output/playwright/.
 * Never point it at a shared database or a loopback proxy to production.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const rawBase = process.env.QA_BASE_URL;
assert(rawBase, 'QA_BASE_URL must identify the isolated local test app.');
const base = new URL(rawBase);
assert(
  ['http:', 'https:'].includes(base.protocol)
    && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    && !base.username && !base.password && !base.search && !base.hash
    && base.pathname === '/',
  'QA_BASE_URL must be a loopback HTTP(S) origin without credentials, path, query, or fragment.',
);
const adminEmail = process.env.QA_POOL_ADMIN_EMAIL ?? 'pool-admin@example.invalid';
assert(adminEmail.endsWith('@example.invalid'), 'Use an example.invalid synthetic admin account.');
const adminPassword = process.env.QA_POOL_ADMIN_PASSWORD;
assert(adminPassword, 'QA_POOL_ADMIN_PASSWORD is required for the synthetic local admin.');
const endpoint = '/api/games/8-ball/tournament';
const suffix = randomBytes(5).toString('hex');
const screenshots = process.env.QA_SCREENSHOTS === '1';
const tournamentIds = new Set();
const pageFailures = [];
const browser = await chromium.launch();
let admin;
let adminPage;
let checks = 0;

function pass(message) {
  checks += 1;
  console.log(`ok ${message}`);
}

function observe(page, label) {
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(60_000);
  page.on('pageerror', () => pageFailures.push(`${label}: uncaught browser error`));
  page.on('console', (message) => {
    if (/hydrat\w*.*(didn't match|did not match|mismatch|failed|error while)/is.test(message.text())) {
      pageFailures.push(`${label}: hydration mismatch`);
    }
  });
}

async function visible(locator) {
  await locator.waitFor({ state: 'visible' });
  assert(await locator.isVisible());
}

async function json(response, label) {
  assert(response.ok(), `${label}: HTTP ${response.status()}`);
  return response.json();
}

async function context() {
  return browser.newContext({
    baseURL: base.origin,
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
}

async function register(ctx, { email, username, password }, allowExisting = false) {
  const response = await ctx.request.post('/api/account/register', {
    data: { email, username, password },
  });
  if (response.ok()) return response.json();
  assert(allowExisting, `Synthetic account registration failed: HTTP ${response.status()}`);
  const signedIn = await ctx.request.post('/api/account/session', {
    data: { emailOrUsername: email, password },
  });
  return json(signedIn, 'Synthetic admin sign-in');
}

function mutation(page, path, method = 'POST') {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === path && response.request().method() === method;
  });
}

async function list(ctx) {
  return json(await ctx.request.get(endpoint), 'Tournament listing');
}

async function detail(id) {
  return json(await admin.request.get(`${endpoint}/${id}`), 'Tournament detail');
}

async function screenshot(page, name) {
  if (!screenshots) return;
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: `output/playwright/pool-tournament-${name}.png`, fullPage: true });
}

async function create(page, { name, format = 'bo1', losers = false, betting = false }) {
  await visible(page.getByRole('button', { name: 'Create tournament', exact: true }));
  await page.getByRole('button', { name: 'Create tournament', exact: true }).click();
  await visible(page.getByRole('heading', { name: 'Create tournament', exact: true }));
  const createButton = page.getByRole('button', { name: 'Create', exact: true });
  assert(await createButton.isDisabled(), 'An unnamed tournament cannot be submitted.');
  await page.getByLabel('Tournament name', { exact: true }).fill(name);
  await page.getByRole('button', { name: format === 'bo3' ? 'Best of 3' : 'Best of 1', exact: true }).click();
  if (losers) await page.getByRole('switch', { name: 'Losers bracket', exact: true }).click();
  if (betting) await page.getByRole('switch', { name: 'Spectator betting', exact: true }).click();
  await screenshot(page, `${format}-${losers ? 'double' : 'single'}-create`);
  const response = mutation(page, endpoint);
  await createButton.click();
  const payload = await json(await response, 'Create tournament');
  const tournament = payload.tournament;
  assert(tournament?.id, 'Creation must return a tournament ID.');
  tournamentIds.add(tournament.id);
  assert.equal(tournament.format, format);
  assert.equal(tournament.hasLosersBracket, losers);
  assert.equal(tournament.bettingEnabled, betting);
  await visible(page.getByRole('heading', { name, exact: true }));
  assert.equal(await page.getByRole('button', { name: 'Start', exact: true }).count(), 0,
    'Start is hidden until two players register.');
  return tournament;
}

async function registerOnPage(page, id) {
  const response = mutation(page, `${endpoint}/${id}/register`);
  await page.getByRole('button', { name: 'Register', exact: true }).click();
  await json(await response, 'Register for tournament');
  await visible(page.getByRole('button', { name: 'Leave', exact: true }));
}

async function start(page, id) {
  const response = mutation(page, `${endpoint}/${id}/start`);
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await json(await response, 'Start tournament');
  await visible(page.getByText('In progress', { exact: true }));
}

async function remove(id) {
  const response = await admin.request.delete(`${endpoint}/${id}?action=delete`);
  await json(response, 'Clean up synthetic tournament');
  tournamentIds.delete(id);
}

try {
  const guest = await context();
  assert.equal((await guest.request.get(endpoint)).status(), 401);
  assert.equal((await guest.request.post(endpoint, { data: { name: `qa_pool_guest_${suffix}` } })).status(), 401);
  pass('Anonymous tournament listing and creation require sign-in');

  admin = await context();
  await register(admin, {
    email: adminEmail,
    username: `qa_pool_admin_${suffix}`,
    password: adminPassword,
  }, true);
  const initial = await list(admin);
  assert.equal(initial.isAdmin, true, 'Configure the synthetic email in ARCADE_ADMIN_EMAILS.');
  assert(initial.tournaments.every((t) => t.status === 'completed'),
    'Use an isolated database with no pre-existing registration/active tournaments.');

  const player = await context();
  await register(player, {
    email: `qa_pool_${suffix}@example.invalid`,
    username: `qa_pool_${suffix}`,
    password: `Qa1!${randomBytes(20).toString('base64url')}`,
  });
  const nonAdmin = await list(player);
  assert.equal(nonAdmin.isAdmin, false);
  assert.equal((await player.request.post(endpoint, { data: { name: `qa_pool_forbidden_${suffix}` } })).status(), 403);
  pass('A regular player cannot create tournaments');

  adminPage = await admin.newPage();
  observe(adminPage, 'admin');
  adminPage.on('dialog', (dialog) => dialog.accept());
  const outage = (route) => route.fulfill({ status: 503, json: { error: 'Synthetic tournament outage.' } });
  await adminPage.route(`**${endpoint}`, outage);
  await adminPage.goto('/8-ball');
  await visible(adminPage.getByText(/Pool tournaments could not load/).first());
  await visible(adminPage.getByRole('button', { name: 'Retry tournaments', exact: true }));
  await adminPage.unroute(`**${endpoint}`, outage);
  await adminPage.getByRole('button', { name: 'Retry tournaments', exact: true }).click();
  await visible(adminPage.getByRole('button', { name: 'Create tournament', exact: true }));
  pass('A failed tournament load is visible and Retry restores admin creation controls');

  // Verify the richer creator on mobile, then cancel through the actual admin UI.
  await adminPage.setViewportSize({ width: 390, height: 844 });
  const double = await create(adminPage, {
    name: `qa_pool_bo3_double_${suffix}`, format: 'bo3', losers: true,
  });
  assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth > innerWidth), false,
    'The mobile lobby must not overflow horizontally.');
  const cancellation = mutation(adminPage, `${endpoint}/${double.id}`, 'DELETE');
  await adminPage.getByRole('button', { name: 'Cancel', exact: true }).click();
  await json(await cancellation, 'Cancel registration');
  tournamentIds.delete(double.id);
  await visible(adminPage.getByRole('button', { name: 'Create tournament', exact: true }));
  assert.equal((await admin.request.get(`${endpoint}/${double.id}`)).status(), 404);
  pass('BO3/double-elimination configuration and mobile registration cancellation work');

  await adminPage.setViewportSize({ width: 1280, height: 900 });
  const single = await create(adminPage, { name: `qa_pool_bo1_single_${suffix}` });
  await registerOnPage(adminPage, single.id);
  const playerPage = await player.newPage();
  observe(playerPage, 'player');
  await playerPage.goto('/8-ball');
  await visible(playerPage.getByRole('heading', { name: single.name, exact: true }));
  assert.equal(await playerPage.getByRole('button', { name: 'Cancel', exact: true }).count(), 0);
  await registerOnPage(playerPage, single.id);
  for (const [path, method, data] of [
    [`${endpoint}/${single.id}/start`, 'post', undefined],
    [`${endpoint}/${single.id}/start-round`, 'post', { round: 1 }],
    [`${endpoint}/${single.id}/override`, 'post', { tournamentMatchId: 'unrelated', winnerId: 'unrelated', reason: 'Synthetic unauthorized check' }],
    [`${endpoint}/${single.id}?action=delete`, 'delete', undefined],
  ]) {
    const response = await player.request[method](path, data ? { data } : undefined);
    assert.equal(response.status(), 403, 'Every tournament management mutation must reject a non-admin.');
  }
  await adminPage.reload();
  await visible(adminPage.getByRole('button', { name: 'Start', exact: true }));
  await start(adminPage, single.id);
  await visible(adminPage.getByRole('link', { name: 'Watch', exact: true }).first());
  const active = await detail(single.id);
  assert.equal(active.tournament.status, 'active');
  assert.equal(Object.values(active.activePoolMatches).filter(Boolean).length, 1);
  await playerPage.reload();
  await visible(playerPage.getByRole('link', { name: 'Watch', exact: true }).first());
  assert(/^\/8-ball\/[^/]+$/.test(await playerPage.getByRole('link', { name: 'Watch', exact: true }).first().getAttribute('href')));
  pass('Two-player registration starts one real BO1 pool game and exposes playable/watch links');

  // An unfinished event cannot be crowned by the force-end control.
  const finishButton = adminPage.getByRole('button', { name: 'End tournament', exact: true });
  if (await finishButton.count()) {
    const response = mutation(adminPage, `${endpoint}/${single.id}`, 'DELETE');
    await finishButton.click();
    assert([400, 409].includes((await response).status()), 'Finishing an unresolved bracket must be rejected.');
    assert.equal((await detail(single.id)).tournament.status, 'active');
    pass('End tournament cannot finish an unresolved bracket');
  }
  await screenshot(adminPage, 'active-admin');
  await adminPage.getByRole('button', { name: 'Override', exact: true }).first().click();
  const override = adminPage.locator('.arcade-modal').filter({
    has: adminPage.getByRole('heading', { name: 'Override match result', exact: true }),
  });
  await visible(override);
  const confirmOverride = override.getByRole('button', { name: 'Confirm', exact: true });
  assert(await confirmOverride.isDisabled(), 'Override requires a selected winner and a reason.');
  const winnerName = active.bracket.winners[0][0].player1Name;
  await override.getByRole('button', { name: winnerName, exact: true }).click();
  await override.getByLabel('Reason', { exact: true }).fill('Synthetic local browser regression result');
  const overrideResponse = mutation(adminPage, `${endpoint}/${single.id}/override`);
  await confirmOverride.click();
  await json(await overrideResponse, 'Override synthetic match result');
  const completed = await detail(single.id);
  assert.equal(completed.tournament.status, 'completed');
  assert.equal(completed.tournament.winnerName, winnerName);
  pass('Admin override validates required fields and completes the two-player bracket');
  await remove(single.id);
  await adminPage.reload();

  // Betting-enabled rounds are deliberately pending until the admin starts them.
  const betting = await create(adminPage, { name: `qa_pool_betting_${suffix}`, betting: true });
  await registerOnPage(adminPage, betting.id);
  await json(await player.request.post(`${endpoint}/${betting.id}/register`, { data: { action: 'register' } }), 'Register second betting participant');
  await adminPage.reload();
  await visible(adminPage.getByRole('button', { name: 'Start', exact: true }));
  await start(adminPage, betting.id);
  const startRound = adminPage.getByRole('button', { name: /Start(?:ing)? round\s*1/i });
  await visible(startRound);
  let releaseRound;
  let roundSeen;
  const release = new Promise((resolve) => { releaseRound = resolve; });
  const seen = new Promise((resolve) => { roundSeen = resolve; });
  let roundRequests = 0;
  const delayedRound = async (route) => {
    roundRequests += 1;
    roundSeen();
    await release;
    await route.continue();
  };
  await adminPage.route(`**${endpoint}/${betting.id}/start-round`, delayedRound);
  try {
    const response = mutation(adminPage, `${endpoint}/${betting.id}/start-round`);
    await startRound.click();
    await seen;
    assert(await startRound.isDisabled(), 'Start round must be disabled while its request is pending.');
    await startRound.evaluate((button) => button.click());
    assert.equal(roundRequests, 1, 'A disabled round control must not send a second request.');
    releaseRound();
    const payload = await json(await response, 'Start betting round');
    assert.equal(payload.activated, 1);
  } finally {
    releaseRound();
    await adminPage.unroute(`**${endpoint}/${betting.id}/start-round`, delayedRound);
  }
  await visible(adminPage.getByRole('link', { name: 'Watch', exact: true }).first());
  const bettingMatchIds = Object.values((await detail(betting.id)).activePoolMatches).filter(Boolean);
  assert.equal(bettingMatchIds.length, 1);
  pass('Betting round start disables duplicate clicks and activates exactly one game');
  const activeCancel = mutation(adminPage, `${endpoint}/${betting.id}`, 'DELETE');
  await adminPage.getByRole('button', { name: 'Cancel tournament', exact: true }).click();
  await json(await activeCancel, 'Cancel active synthetic tournament');
  tournamentIds.delete(betting.id);
  assert.equal((await admin.request.get(`${endpoint}/${betting.id}`)).status(), 404);
  for (const matchId of bettingMatchIds) {
    assert.equal((await admin.request.get(`/api/games/8-ball/match/${matchId}`)).status(), 404,
      'Canceled tournament games must no longer remain playable.');
  }
  pass('Admin cancellation removes the active tournament and its linked pool games');

  assert.deepEqual(pageFailures, [], 'Pool tournament pages must not raise runtime/hydration errors.');
  console.log(`Pool tournament browser checks passed (${checks} groups).`);
} catch (error) {
  if (screenshots && adminPage) await screenshot(adminPage, 'failure').catch(() => {});
  throw error;
} finally {
  if (admin) {
    for (const id of tournamentIds) {
      try {
        const response = await admin.request.delete(`${endpoint}/${id}?action=delete`);
        if (!response.ok()) console.error('Synthetic tournament cleanup did not complete. Discard the isolated database.');
      } catch {
        console.error('Synthetic tournament cleanup could not reach the isolated app.');
      }
    }
  }
  await browser.close();
}
