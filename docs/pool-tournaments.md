# Pool tournaments

Pool tournaments are still available in the 8-ball lobby. Creating, starting,
canceling, finalizing, and overriding results require an administrator account.
Players can register or leave while registration is open. The organizer's Start
button appears once at least two players have registered.

The lobby shows the current registration or active tournament. When none exists,
admins see Create tournament; other players see no empty tournament section.
A failed tournament request now shows an error and Retry tournaments instead of
silently hiding the section. Authentication is still required.

Matches support BO1 or BO3 and single or double elimination. Non-betting games
start automatically when their players are ready. Betting-enabled events leave
ready games pending so players can place wagers; Start round closes that window
and creates each game once, including simultaneous or repeated organizer requests.

Use Cancel tournament to stop an unfinished event and refund its active wagers.
End tournament is a recovery action for a completed decisive final whose overall
completion was not saved. It derives the champion from that final and refuses
unfinished games or unresolved wagers. An override must identify a match belonging
to the tournament being managed.

## Local verification

Use Node.js 24 and a separate disposable PostgreSQL database, migrated with
`npm run db:migrate`. Never use the shared or production database. The backend
verifier requires `POOL_TOURNAMENT_TEST_DATABASE_URL` to name a database ending in
`_pool_tournament_test`. It creates and cleans up synthetic fixtures and briefly
adds a test-only database constraint to exercise rollback.

```sh
npm run test:pool-tournament-admin
```

For browser checks, start a local app backed by a disposable database. Configure
`ARCADE_ADMIN_EMAILS=pool-admin@example.invalid`. Set `QA_BASE_URL` to its loopback
origin, `QA_POOL_ADMIN_EMAIL` to that synthetic address, and
`QA_POOL_ADMIN_PASSWORD` to a synthetic test password. The script refuses public
targets, creates local test accounts/events, and cleans up its tournaments.

```sh
npm run test:pool-tournament-browser
```

Set `QA_SCREENSHOTS=1` for evidence under `output/playwright`. The browser verifier
covers admin and player permissions, creation, formats, registration, bracket/game
links, cancellation, unfinished-final rejection, request-failure recovery, and
start-round double-click prevention. The database verifier covers real concurrent
activation, transactional rollback, override ownership, and decisive-final safety.
Run typecheck, lint, and a production build locally. These commands do not change
CI triggers; Actions remains restricted to main.
