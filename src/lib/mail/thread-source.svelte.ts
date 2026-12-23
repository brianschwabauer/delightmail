/**
 * One mailbox's share of the thread list: the view (or search) query, plus the
 * body / attachment-name search hits that map back to threads. The mail page
 * runs one per mailbox and merges them (see mergeThreads).
 */
import { untrack } from 'svelte';
import type { Mailbox } from '#lib/clients.ts';
import type { Message, Thread } from '#lib/schema.ts';
import { viewToQuery, folderOfView } from './views';
import { asSeenBy } from './team-state';
import { isMessageSearch, type parseSearchInput } from './search-operators';

export interface ListState {
	view: string;
	/** Whether a search is active (search bar open with a term). */
	searching: boolean;
	parsed: ReturnType<typeof parseSearchInput>;
	scope: 'folder' | 'all';
	/** The account the scope switcher narrows to, if any. */
	account_id?: string;
}

/** How many rows a list asks for at first, and how many more each page adds. */
export const PAGE = 100;

const NONE_THREAD = { where: { thread_id: { in: ['__none__'] } }, limit: 1 };
const NONE_MESSAGE = { where: { message_id: { in: ['__none__'] } }, limit: 1 };
const NONE_ID = { where: { id: { in: ['__none__'] } }, limit: 1 };

export class ThreadSource {
	readonly mailbox: Mailbox;
	readonly #state: () => ListState;
	readonly #me: string;
	/** Rows added past the first page, and the list state they were added for —
	 *  a new view or search starts again from one page. */
	#extra = $state(0);
	#extra_key = $state('');

	// Pass REACTIVE query functions — the list handle re-queries automatically when
	// its reactive deps (view / search state) change. (Recreating the handle or
	// setting `.query` in an effect fights its own reactivity.)
	readonly results;
	// MESSAGE-scope search: the thread index only covers subject + participants,
	// so "find that invoice" (body text) or from:alice need the message index —
	// text_excerpt and from_text are indexed for exactly this. Hits map back to
	// their threads and merge into the list. text_excerpt is server-only, and
	// naming it in `fields` is what routes this query to the server.
	readonly messageHits;
	// ATTACHMENT-name search: "the lease pdf" should find the mail carrying
	// lease.pdf. Attachment → message → thread, then merged like body hits.
	readonly attachmentHits;
	readonly attachmentMessages;
	readonly bodyThreads;
	/** The open conversation, when the list doesn't have it (see `openThread`). */
	readonly pinned;

	/** What the list handle is asked for, without the paging: a change means the
	 *  rows on hand answer an earlier question until new ones arrive. */
	readonly #question = $derived.by(() => {
		const { limit: _limit, ...query } = this.#listQuery();
		return JSON.stringify(query);
	});
	/** The rows on hand when the question last changed; null once it's answered. */
	#outdated = $state.raw<unknown>(null);

	/** The message search this list is showing, when it's an operator search. */
	readonly #message_search = $derived.by(() => {
		const { searching, parsed, scope, view } = this.#state();
		if (!searching || !isMessageSearch(parsed)) return null;
		const { term, from, to, subject, after, before, unread, starred } = parsed;
		const folder = parsed.folder ?? (scope === 'folder' ? folderOfView(view) : undefined);
		return JSON.stringify({ term, from, to, subject, after, before, unread, starred, folder });
	});
	#found = $state.raw<{ search: string; thread_ids: string[] } | null>(null);
	/** The operator search couldn't be answered (offline, or the server failed). */
	failed = $state(false);

	readonly attachmentMessageIds = $derived.by(() =>
		[...new Set((this.attachmentHits.items ?? []).map((a) => String(a.message_id)))].filter(
			Boolean,
		),
	);

	readonly bodyThreadIds = $derived.by(() => {
		const { searching, parsed, scope, view } = this.#state();
		if (!searching) return [] as string[];
		// The previous answer stays up while the next one is on its way.
		if (this.#message_search) return this.#found?.thread_ids ?? [];
		const ids = new Set<string>();
		for (const m of (this.messageHits.items ?? []) as Message[]) {
			if (m.thread_id) ids.add(String(m.thread_id));
		}
		const scopeFolder = parsed.folder ?? (scope === 'folder' ? folderOfView(view) : undefined);
		for (const m of (this.attachmentMessages.items ?? []) as Message[]) {
			if (scopeFolder && m.folder !== scopeFolder) continue;
			if (m.thread_id) ids.add(String(m.thread_id));
		}
		return [...ids];
	});

	/** The view's threads, with body-search matches the thread index missed, each
	 *  as the signed-in member sees it (in a team, unread is per person). */
	readonly threads = $derived.by(() => {
		const { searching, parsed } = this.#state();
		const team = this.mailbox.kind === 'team';
		const seen = (list: Thread[]) => (team ? list.map((t) => asSeenBy(t, true, this.#me)) : list);
		let all = seen((this.results.items ?? []) as Thread[]);
		// is:unread asks the index for shared unread mail; drop what this member read.
		if (team && searching && parsed.unread) all = all.filter((t) => (t.unread_count ?? 0) > 0);
		if (!searching) return all;
		const listed = new Set(all.map((t) => String(t.id)));
		const extras = seen((this.bodyThreads.items ?? []) as Thread[]).filter((t) => {
			if (listed.has(String(t.id))) return false;
			// Thread-level operators still apply to body matches.
			if (parsed.starred && !t.starred) return false;
			if (parsed.hasAttachment && !t.has_attachments) return false;
			if (parsed.unread && !((t.unread_count ?? 0) > 0)) return false;
			return true;
		});
		if (extras.length) {
			all = [...all, ...extras].sort((a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0));
		}
		return all;
	});

	/** Identifies the list being shown, so paging resets when it changes. */
	#key(): string {
		const { view, searching, parsed, scope, account_id } = this.#state();
		return JSON.stringify([view, searching, searching ? parsed : null, scope, account_id]);
	}

	/** How many rows the list asks for right now. */
	get limit(): number {
		const first = this.#state().searching ? SEARCH_LIMIT : PAGE;
		return this.#extra_key === this.#key() ? first + this.#extra : first;
	}

	/** Rows the query matched that haven't been loaded yet. */
	get remaining(): number {
		return Math.max(0, this.results.count - (this.results.items?.length ?? 0));
	}

	/** Grow the list by a page, unless a page is already on its way. */
	loadMore(): void {
		const loaded = this.results.items?.length ?? 0;
		const limit = this.limit;
		if (limit > loaded || limit >= this.results.count) return;
		this.#grow(PAGE);
	}

	/** Ask for every row the query matched. */
	loadAll(): void {
		const missing = this.results.count - this.limit;
		if (missing > 0) this.#grow(missing);
	}

	#grow(count: number): void {
		const key = this.#key();
		const extra = untrack(() => (this.#extra_key === key ? this.#extra : 0));
		this.#extra_key = key;
		this.#extra = extra + count;
	}

	#listQuery() {
		const { searching, parsed, scope, view, account_id } = this.#state();
		const limit = this.limit;
		if (!searching) return { ...viewToQuery(view, { me: this.#me || undefined, account_id }), limit };
		// Operators about a message are answered by the message rows (below).
		if (this.#message_search) return NONE_ID;
		const q = viewToQuery(scope === 'all' ? 'search' : view, { account_id });
		const where: Record<string, unknown> = { ...(q.where ?? {}) };
		if (parsed.folder) where.folder = { eq: parsed.folder };
		if (parsed.starred) where.starred = true;
		if (parsed.hasAttachment) where.has_attachments = true;
		if (parsed.unread) where.unread_count = { gt: 0 };
		return { ...q, where, term: parsed.term || undefined, limit };
	}

	async #searchMessages(search: string, signal: AbortSignal): Promise<void> {
		try {
			const res = await this.mailbox.fetch('/api/messages/search', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: search,
				signal,
			});
			if (!res.ok) throw new Error(String(res.status));
			const { thread_ids } = (await res.json()) as { thread_ids: string[] };
			if (signal.aborted) return;
			this.#found = { search, thread_ids };
			this.failed = false;
		} catch {
			if (signal.aborted) return;
			this.#found = { search, thread_ids: [] };
			this.failed = true;
		}
	}

	/**
	 * `pinned_id` names a conversation the page has open that may not be in the
	 * list (a link, a mail archived on another device); null when there is none.
	 */
	constructor(
		mailbox: Mailbox,
		state: () => ListState,
		me: string,
		pinned_id: () => string | null,
	) {
		this.mailbox = mailbox;
		this.#state = state;
		this.#me = me;
		const db = mailbox.db;

		// No debounce: typing already settles before it gets here, and a folder
		// switch must not leave the last folder's rows looking current.
		this.results = db.list('thread', () => this.#listQuery(), { debounce: 0 });
		this.pinned = db.list('thread', () => {
			const id = pinned_id();
			return id ? { where: { id: { in: [id] } }, limit: 1 } : NONE_ID;
		});

		let asked = '';
		$effect(() => {
			const question = this.#question;
			untrack(() => {
				if (question === asked) return;
				asked = question;
				this.#outdated = this.results.hits;
			});
		});
		$effect(() => {
			const search = this.#message_search;
			if (!search) {
				this.failed = false;
				this.#found = null;
				return;
			}
			const request = new AbortController();
			void this.#searchMessages(search, request.signal);
			return () => request.abort();
		});

		this.messageHits = db.list('message', () => {
			const { searching, parsed, scope, view } = this.#state();
			if (!searching || !parsed.term || this.#message_search) return NONE_THREAD;
			const where: Record<string, unknown> = {};
			if (parsed.unread) where.is_read = false;
			if (parsed.starred) where.is_starred = true;
			const scopeFolder = parsed.folder ?? (scope === 'folder' ? folderOfView(view) : undefined);
			if (scopeFolder) where.folder = { eq: scopeFolder };
			return {
				term: parsed.term,
				fields: ['subject', 'from_text', 'text_excerpt'],
				where: Object.keys(where).length ? where : undefined,
				limit: SEARCH_LIMIT,
			};
		});

		this.attachmentHits = db.list('attachment', () => {
			const { searching, parsed } = this.#state();
			return searching && parsed.term && !this.#message_search ? { term: parsed.term, limit: 100 } : NONE_MESSAGE;
		});

		this.attachmentMessages = db.list('message', () =>
			this.attachmentMessageIds.length
				? { where: { id: { in: this.attachmentMessageIds } }, limit: 100 }
				: NONE_ID,
		);

		this.bodyThreads = db.list('thread', () =>
			this.bodyThreadIds.length
				? { where: { id: { in: this.bodyThreadIds } }, limit: SEARCH_LIMIT }
				: NONE_ID,
		);
	}

	get loading(): boolean {
		const searching = !!this.#message_search && this.#found?.search !== this.#message_search;
		return searching || this.results.status === 'loading' || this.results.status === 'refreshing';
	}

	/** Whether the rows on hand answer the view and search being shown now, and not
	 *  the ones before them. (The handle's own status lags a query change.) */
	get settled(): boolean {
		return this.results.status === 'error' || this.#outdated !== this.results.hits;
	}

	/** The open conversation's row, as the signed-in member sees it. */
	pinnedThread(id: string): Thread | null {
		const t = (this.pinned.items as Thread[]).find((row) => String(row.id) === id);
		if (!t) return null;
		return this.mailbox.kind === 'team' ? asSeenBy(t, true, this.#me) : t;
	}

	/**
	 * A handle stops a microtask after its last reader goes away, and until then its
	 * query effect still runs. Leaving the mail layout (e.g. for settings) would run
	 * it against the page's destroyed deriveds (Svelte's derived_inert warning), so
	 * the page stops the handles when it goes.
	 */
	destroy(): void {
		for (const handle of [
			this.results,
			this.messageHits,
			this.attachmentHits,
			this.attachmentMessages,
			this.bodyThreads,
			this.pinned,
		]) {
			handle.destroy();
		}
	}
}

const SEARCH_LIMIT = 200;
