/**
 * Every mailbox the user can see — their own and each team's — and which one a
 * given thread, account or identity lives in. For teams it also knows the
 * members (for assigning and @mentions) and who is looking at what right now.
 *
 * The UI shows one merged inbox, but every write (an action, a reply, a draft)
 * has to go to the mailbox that holds the row. Ids are random per mailbox, so a
 * plain id → mailbox map is enough; the merged lists keep it current.
 */
import { getContext, setContext } from 'svelte';
import type { Mailbox } from '#lib/clients.ts';
import { canAdmin, type Role } from '#lib/teams.ts';
import type { MemberPref, Thread } from '#lib/schema.ts';

/** Which team conversations join a member's own inbox (see member_pref). */
export type InboxMode = 'all' | 'mine_unassigned' | 'mine';

export interface TeamMember {
	id: string;
	name: string;
	email: string;
	role: Role;
}

/** Someone else's presence on a team conversation. */
export interface Presence {
	user_id: string;
	user_name: string;
	state: 'viewing' | 'replying';
}

/** How long a presence report lasts without being repeated. */
const PRESENCE_TTL_MS = 25_000;
/** How often this client repeats its own presence. */
const PRESENCE_EVERY_MS = 10_000;

interface PresenceReport extends Presence {
	thread_id: string;
	org_id: string;
	at: number;
}

export class Mailboxes {
	readonly all: Mailbox[];
	readonly personal: Mailbox;
	readonly teams: Mailbox[];
	/** The signed-in user's auth id. */
	readonly me: string;
	// Plain maps, not state: they're lookups for writes, never rendered.
	#threads = new Map<string, Mailbox>();
	#accounts = new Map<string, Mailbox>();
	#identities = new Map<string, Mailbox>();

	#members = $state<Record<string, TeamMember[]>>({});
	#member_loads = new Map<string, Promise<void>>();

	/** Other people's presence, keyed by their websocket session. */
	#presence = $state<Record<string, PresenceReport>>({});
	/** Re-evaluates presence expiry without a report arriving. */
	#now = $state(Date.now());
	/** What this client is doing in each team: viewing and/or replying to a thread. */
	#mine = new Map<string, { viewing: string | null; replying: string | null }>();
	#stop: Array<() => void> = [];
	/** This member's own settings row in each team (live). */
	#prefs: Map<string, { items: unknown[]; destroy(): void }>;

	constructor(all: Mailbox[], me: string) {
		this.all = all;
		this.personal = all[0];
		this.teams = all.slice(1);
		this.me = me;
		this.#prefs = new Map(
			this.teams.map((mb) => [
				mb.org_id,
				mb.db.list('member_pref', { where: { id: { in: [me] } }, limit: 1 }) as unknown as {
					items: unknown[];
					destroy(): void;
				},
			]),
		);
	}

	// --- this member's settings in a team ---

	/** My settings row in a team (undefined until saved once). */
	pref(mailbox: Mailbox | undefined): MemberPref | undefined {
		if (!mailbox) return undefined;
		return this.#prefs.get(mailbox.org_id)?.items?.[0] as MemberPref | undefined;
	}

	/** Which of a team's conversations show in my own inbox. */
	inboxMode(mailbox: Mailbox | undefined): InboxMode {
		return ((this.pref(mailbox)?.inbox as InboxMode | undefined) ?? 'all') as InboxMode;
	}

	/**
	 * Whether a team conversation belongs in my own (unscoped) views. The team's
	 * own views in the rail always show everything.
	 */
	inMyInbox(mailbox: Mailbox, thread: Pick<Thread, 'assignee_id'>): boolean {
		if (mailbox.kind !== 'team') return true;
		const mode = this.inboxMode(mailbox);
		const assignee = (thread.assignee_id as string | null | undefined) ?? null;
		if (mode === 'mine') return assignee === this.me;
		if (mode === 'mine_unassigned') return !assignee || assignee === this.me;
		return true;
	}

	/** My From name and signature for a shared address, when I've set them. */
	myIdentity(
		mailbox: Mailbox | undefined,
		identity_id: string | undefined,
	): { name?: string; signature_doc?: string } | undefined {
		if (!identity_id) return undefined;
		const entry = (this.pref(mailbox)?.identities ?? []).find((i) => i.identity_id === identity_id);
		if (!entry) return undefined;
		return {
			name: entry.name?.trim() || undefined,
			signature_doc: entry.signature_doc || undefined,
		};
	}

	/** Save my settings in a team (creating the row the first time). */
	async savePref(
		mailbox: Mailbox,
		patch: { inbox?: InboxMode; identities?: MemberPref['identities'] },
	): Promise<void> {
		const data = $state.snapshot(patch) as Record<string, unknown>;
		if (this.pref(mailbox)) await mailbox.db.update('member_pref', this.me, data as never);
		else
			await mailbox.db.create('member_pref', { ...data, id: this.me, user_id: this.me } as never);
	}

	byOrg(org_id: string | undefined): Mailbox | undefined {
		return this.all.find((m) => m.org_id === org_id);
	}

	/** Remember which mailbox listed these threads. */
	noteThreads(mailbox: Mailbox, ids: Iterable<string>): void {
		for (const id of ids) this.#threads.set(id, mailbox);
	}
	noteAccounts(mailbox: Mailbox, ids: Iterable<string>): void {
		for (const id of ids) this.#accounts.set(id, mailbox);
	}
	noteIdentities(mailbox: Mailbox, ids: Iterable<string>): void {
		for (const id of ids) this.#identities.set(id, mailbox);
	}

	/** The mailbox holding a thread (the personal one until a list has seen it). */
	forThread(id: string | null | undefined): Mailbox {
		return (id && this.#threads.get(id)) || this.personal;
	}
	forAccount(id: string | null | undefined): Mailbox | undefined {
		return id ? this.#accounts.get(id) : undefined;
	}
	forIdentity(id: string | null | undefined): Mailbox {
		return (id && this.#identities.get(id)) || this.personal;
	}

	/** Teams the user can set up (accounts, members). */
	get administered(): Mailbox[] {
		return this.teams.filter((m) => canAdmin(m.permission));
	}

	// --- members ---

	/** A team's members (empty until loaded; loading starts on first ask). */
	members(mailbox: Mailbox | undefined): TeamMember[] {
		if (!mailbox || mailbox.kind !== 'team') return [];
		void this.#loadMembers(mailbox);
		return this.#members[mailbox.org_id] ?? [];
	}

	/** A member's display name, "You" for the signed-in user. */
	nameOf(mailbox: Mailbox | undefined, user_id: string | null | undefined): string | undefined {
		if (!user_id) return undefined;
		if (user_id === this.me) return 'You';
		return this.members(mailbox).find((m) => m.id === user_id)?.name;
	}

	#loadMembers(mailbox: Mailbox): Promise<void> {
		const existing = this.#member_loads.get(mailbox.org_id);
		if (existing) return existing;
		const load = (async () => {
			try {
				const res = await fetch(`/api/teams/${encodeURIComponent(mailbox.org_id)}`);
				if (!res.ok) return;
				const body = (await res.json()) as { members?: TeamMember[] };
				this.#members = { ...this.#members, [mailbox.org_id]: body.members ?? [] };
			} catch {
				this.#member_loads.delete(mailbox.org_id); // try again on the next ask
			}
		})();
		this.#member_loads.set(mailbox.org_id, load);
		return load;
	}

	// --- presence ---

	/** Start relaying presence for every team (call once, from the mail layout). */
	startPresence(): () => void {
		for (const mb of this.teams) {
			this.#stop.push(
				mb.ws.on('presence:update', (raw) => {
					const msg = raw as unknown as {
						user_id?: string;
						user_name?: string;
						ws_session_id?: string;
						thread_id?: string | null;
						state?: string;
					};
					if (!msg.ws_session_id || !msg.user_id || msg.user_id === this.me) return;
					const next = { ...this.#presence };
					if (!msg.thread_id || (msg.state !== 'viewing' && msg.state !== 'replying')) {
						delete next[msg.ws_session_id];
					} else {
						next[msg.ws_session_id] = {
							user_id: msg.user_id,
							user_name: msg.user_name || 'A teammate',
							state: msg.state,
							thread_id: msg.thread_id,
							org_id: mb.org_id,
							at: Date.now(),
						};
					}
					this.#presence = next;
				}),
			);
		}
		const timer = setInterval(() => {
			this.#now = Date.now();
			for (const mb of this.teams) this.#announce(mb);
		}, PRESENCE_EVERY_MS);
		return () => {
			clearInterval(timer);
			for (const stop of this.#stop) stop();
			this.#stop = [];
			for (const handle of this.#prefs.values()) handle.destroy();
		};
	}

	/** Others on a team thread right now, one entry per person (replying wins). */
	presenceOn(mailbox: Mailbox | undefined, thread_id: string | null | undefined): Presence[] {
		if (!mailbox || mailbox.kind !== 'team' || !thread_id) return [];
		const cutoff = this.#now - PRESENCE_TTL_MS;
		const people = new Map<string, Presence>();
		for (const r of Object.values(this.#presence)) {
			if (r.org_id !== mailbox.org_id || r.thread_id !== thread_id || r.at < cutoff) continue;
			const seen = people.get(r.user_id);
			if (!seen || (seen.state === 'viewing' && r.state === 'replying')) {
				people.set(r.user_id, { user_id: r.user_id, user_name: r.user_name, state: r.state });
			}
		}
		return [...people.values()];
	}

	/** Tell teammates which thread this client is reading (null: none). */
	setViewing(mailbox: Mailbox | undefined, thread_id: string | null): void {
		this.#setMine(mailbox, { viewing: thread_id });
	}
	/** Tell teammates which thread this client is replying to (null: done). */
	setReplying(mailbox: Mailbox | undefined, thread_id: string | null): void {
		this.#setMine(mailbox, { replying: thread_id });
	}

	#setMine(
		mailbox: Mailbox | undefined,
		patch: Partial<{ viewing: string | null; replying: string | null }>,
	): void {
		if (!mailbox || mailbox.kind !== 'team') return;
		const current = this.#mine.get(mailbox.org_id) ?? { viewing: null, replying: null };
		const next = { ...current, ...patch };
		this.#mine.set(mailbox.org_id, next);
		if (next.viewing !== current.viewing || next.replying !== current.replying) {
			this.#announce(mailbox);
		}
	}

	#announce(mailbox: Mailbox): void {
		const mine = this.#mine.get(mailbox.org_id);
		if (!mine) return;
		const thread_id = mine.replying ?? mine.viewing;
		const state = mine.replying ? 'replying' : mine.viewing ? 'viewing' : 'idle';
		void mailbox.ws.send({ event: 'presence:update', thread_id, state }).catch(() => {});
		// Nothing to repeat once idle has been said.
		if (state === 'idle') this.#mine.delete(mailbox.org_id);
	}
}

const KEY = Symbol('mail:mailboxes');
export function provideMailboxes(all: Mailbox[], me: string): Mailboxes {
	const m = new Mailboxes(all, me);
	setContext(KEY, m);
	return m;
}
export function useMailboxes(): Mailboxes {
	return getContext<Mailboxes>(KEY);
}
