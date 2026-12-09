# DelightMail

A keyboard-first email client on Cloudflare that mirrors several Gmail accounts and custom-domain addresses into one inbox. Brian uses it every day for all of his email. The GitHub repo, `delightmail`, is public.

## Real mail, public repo

- Production holds Brian's real email: synced Gmail accounts, custom-domain mail from Email Routing, and the archive in R2 and SQLite. Losing or misfiling mail there is not acceptable, and a send reaches a real person.
- Local dev never touches real mail. No provider is connected unless you add one, and with `DEV=true` outbound mail is logged instead of delivered. `pnpm dev:seed` fills a dev mailbox.
- The committed wrangler configs carry placeholders. The real ones are the git-ignored `*.prod.jsonc` files from `scripts/make-prod-config.mjs`. Never commit his hostname, ids, addresses or anything from `.dev.vars` or `secrets.env`.
- AI triage only suggests and files. The model returns JSON, gets no tools, and cannot send or permanently delete.

## Layout

- `src/` is the SvelteKit app and its `/api/*` routes.
- `server/` is the `delightmail-server` worker: a `MailboxServer` DO per user, a `SyncEngine` DO per account, auth, websockets, inbound `email()` and the Gmail webhook. Its migrations run on the live mailbox at the first wake after a deploy.
- `src/lib/mail/` holds the pure mail functions both workers share, and most unit tests.

## Commands

- `pnpm check` skips `server/`. CI also runs `cd server && pnpm exec tsc --noEmit -p tsconfig.json`.
- `timeout -k 10 600 pnpm test`
- `pnpm build`
- Dev server: `system dev start`, project `mail`, app on 5710 and server worker on 8710. Open `http://localhost:5710`, the only URL `scripts/dev.mjs` accepts for magic links and passkeys.
- `pnpm dev:full` runs the production build of both workers in one wrangler session, for DO bugs.

## Deploy

A push to `master` deploys both workers through Cloudflare Builds. There is no staging; Brian's releases are "commit, push, and test" against production. The app binds the server's DOs, so a hand deploy goes server first, with the `*.prod.jsonc` configs and an explicit `--config` for the server.

## Product rules

- Navigation renders from the local IndexedDB mirror. The network is consulted after paint.
- Trash and archive from the keyboard remove the row at once. Only a swipe animates.
- Keep the previous thread on screen until the next is ready. A skeleton, once shown, stays at least `SKELETON_MIN_MS` (500 ms).
- Previewing does not mark a message read. That waits until the list or reading pane has focus.
- Search uses the same @delightstack/database engine on client and server, not SQLite FTS5 in the DO.

## Naming

Stored fields are snake_case. Many local variables in `src/` are camelCase from before Brian's global naming rule; new code follows the global rule.
