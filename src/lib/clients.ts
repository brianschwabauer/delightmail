/**
 * Wire the WebSocket, Database, and AI clients for a request. Called once in
 * the mail and settings layouts' `load`. Mirrors the delightstack example app's
 * clients.ts, specialized for the mail schema.
 */
import { browser } from '$app/env';
import { DatabaseClient, type DatabaseClientConfig } from '@delightstack/database/client';
import { WebsocketClient } from '@delightstack/websocket/client';
import { AiClient } from '@delightstack/ai/client';
import type { AuthClient } from '@delightstack/auth/client';
import { tables } from './schema';
import { isTeamPlan } from './teams';
import { orgFetch } from './mail/org-url';

/** Custom websocket events beyond the built-in `entity:*`. */
export interface MailEvents {
	'mail:new': {
		thread_id: string;
		message_id: string;
		folder: string;
		category?: string;
		from?: { name?: string; email?: string };
		subject?: string;
	};
	'sync:progress': { account_id: string; phase: string; percent: number; detail?: string };
	'send:status': { message_id: string; status: string; error?: string };
	'triage:done': { message_id: string; verdict: unknown };
}

export type MailDatabaseClient = DatabaseClient<typeof tables>;

/**
 * One mailbox the user can see: their own, or a team's. Each is its own org and
 * MailboxServer DO, so each gets its own local database and websocket room.
 */
export interface Mailbox {
	org_id: string;
	name: string;
	kind: 'personal' | 'team';
	/** Permission bitfield in this org (see #lib/teams.ts). */
	permission: number;
	db: MailDatabaseClient;
	ws: WebsocketClient;
	/**
	 * What to name this mailbox in a URL or header: the org id for a team,
	 * undefined for the personal mailbox (the server's default).
	 */
	org: string | undefined;
	/** `fetch` that addresses this mailbox. */
	fetch: typeof globalThis.fetch;
}

interface ClientOptions {
	auth: AuthClient;
	fetch: typeof globalThis.fetch;
	dev?: boolean;
	entities?: DatabaseClientConfig<typeof tables>['entities'];
}

function createMailbox(
	options: ClientOptions,
	org: { id: string; name: string; permissions: number; kind: Mailbox['kind'] },
): { mailbox: Mailbox; init: () => Promise<void> } {
	const { auth, fetch, dev, entities } = options;

	const ws = new WebsocketClient({
		dev,
		// `pnpm dev` runs the server worker (the WS host in dev) on :8710 — a port no
		// other project in ~/Work claims (5173/8787 all are).
		dev_worker_port: 8710,
		dev_query: {
			user_id: auth.id ?? undefined,
			user_name: auth.name ?? undefined,
		},
	});

	const db = new DatabaseClient({
		tables,
		// v2: the 2026-07 "empty inbox" incident left some devices with a truncated
		// client index that believed it was fully synced (docs silently dropped by
		// insert failures the library used to swallow — fixed in
		// @delightstack/database). A new IDB name abandons any such index and
		// resyncs from scratch; the old `delightmail:<org>` database is unused.
		db_name: `delightmail:v2:${org.id}`,
		// Cookies are shared by every tab and every mailbox, so name the org on each
		// request: `pickOrg` in hooks.server.ts reads `Org-ID`.
		headers: { 'Org-ID': org.id },
		fetch,
		hooks: ws.databaseHooks(),
		// `thread` and `message` stay in CLIENT search mode: every keystroke and
		// folder switch renders from the local index with zero network round trips,
		// which is the app's core promise (offline lists included). The library's
		// per-entity threshold still switches an enormous mailbox to server search
		// automatically — but based on the real index size, not inflated counters.
		entities,
		dev,
	});

	const name_in_urls = org.kind === 'team' ? org.id : undefined;
	const mailbox: Mailbox = {
		org_id: org.id,
		name: org.name,
		kind: org.kind,
		permission: org.permissions,
		db,
		ws,
		org: name_in_urls,
		fetch: orgFetch(name_in_urls, fetch),
	};

	const init = async () => {
		// The websocket client stays idle until it is told which room to join; the
		// room is the org (see the WS handle in hooks.server.ts, one DO per org).
		// Browser-only: connect() runs through a SharedWorker, which does not exist
		// during SSR (this load is universal). A WebSocket can't send headers, so the
		// org goes in the URL (`?org=`, which `pickOrg` also reads).
		if (browser) await ws.connect(org.id, { query: { org: org.id } });
		await db.init();
	};
	return { mailbox, init };
}

/**
 * Wire the websocket, database and AI clients: one database + websocket per
 * mailbox the user belongs to, so team mail is live alongside their own and
 * never needs a switch. `db` and `ws` are the personal mailbox's, for the
 * screens that only ever deal with it.
 */
export async function createClients(options: ClientOptions): Promise<{
	ws: WebsocketClient;
	db: MailDatabaseClient;
	ai: AiClient;
	mailboxes: Mailbox[];
}> {
	const { auth } = options;
	const personal_id = auth.org_id ?? '';
	const personal = createMailbox(options, {
		id: personal_id,
		name: 'Personal',
		permissions: auth.org?.permissions ?? 0,
		kind: 'personal',
	});
	const teams = auth.orgs
		.filter((o) => isTeamPlan(o.entitlements) && o.id !== personal_id)
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((o) => createMailbox(options, { ...o, kind: 'team' }));

	const ai = new AiClient({ ws: personal.mailbox.ws });

	// A team that can't open (removed a moment ago, a DO hiccup) must never keep
	// the user out of their own mail: only the personal mailbox is awaited strictly.
	await Promise.all([
		personal.init(),
		...teams.map((t) =>
			t.init().catch((err) => console.error(`[mail] team ${t.mailbox.name} failed to open:`, err)),
		),
	]);

	return {
		ws: personal.mailbox.ws,
		db: personal.mailbox.db,
		ai,
		mailboxes: [personal.mailbox, ...teams.map((t) => t.mailbox)],
	};
}
