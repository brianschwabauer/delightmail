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
import type { parseSearchInput } from './search-operators';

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

	readonly attachmentMessageIds = $derived.by(() =>
		[...new Set((this.attachmentHits.items ?? []).map((a) => String(a.message_id)))].filter(
			Boolean,
		),
	);

	readonly bodyThreadIds = $derived.by(() => {
		const { searching, parsed, scope, view } = this.#state();
		if (!searching) return [] as string[];
		const from = parsed.from;
		const ids = new Set<string>();
		for (const m of (this.messageHits.items ?? []) as Message[]) {
			// from: post-filters the hits precisely (the term search is fuzzy).
			if (from && !(m.from_text ?? '').toLowerCase().includes(from)) continue;
			if (m.thread_id) ids.add(String(m.thread_id));
		}
		if (!from) {
			const scopeFolder = parsed.folder ?? (scope === 'folder' ? folderOfView(view) : undefined);
			for (const m of (this.attachmentMessages.items ?? []) as Message[]) {
				if (scopeFolder && m.folder !== scopeFolder) continue;
				if (m.thread_id) ids.add(String(m.thread_id));
			}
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

	constructor(mailbox: Mailbox, state: () => ListState, me: string) {
		this.mailbox = mailbox;
		this.#state = state;
		this.#me = me;
		const db = mailbox.db;

		this.results = db.list('thread', () => {
			const { searching, parsed, scope, view, account_id } = this.#state();
			const limit = this.limit;
			if (!searching) return { ...viewToQuery(view, { me: this.#me || undefined, account_id }), limit };
			const q = viewToQuery(scope === 'all' ? 'search' : view, { account_id });
			const where: Record<string, unknown> = { ...(q.where ?? {}) };
			if (parsed.folder) where.folder = { eq: parsed.folder };
			if (parsed.starred) where.starred = true;
			if (parsed.hasAttachment) where.has_attachments = true;
			if (parsed.unread) where.unread_count = { gt: 0 };
			return { ...q, where, term: parsed.term || undefined, limit };
		});

		this.messageHits = db.list('message', () => {
			const { searching, parsed, scope, view } = this.#state();
			if (!(searching && (parsed.term || parsed.from))) return NONE_THREAD;
			const where: Record<string, unknown> = {};
			if (parsed.unread) where.is_read = false;
			if (parsed.starred) where.is_starred = true;
			const scopeFolder = parsed.folder ?? (scope === 'folder' ? folderOfView(view) : undefined);
			if (scopeFolder) where.folder = { eq: scopeFolder };
			return {
				term: parsed.term || parsed.from,
				fields: ['subject', 'from_text', 'text_excerpt'],
				where: Object.keys(where).length ? where : undefined,
				limit: SEARCH_LIMIT,
			};
		});

		this.attachmentHits = db.list('attachment', () => {
			const { searching, parsed } = this.#state();
			return searching && parsed.term ? { term: parsed.term, limit: 100 } : NONE_MESSAGE;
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
		return this.results.status === 'loading' || this.results.status === 'refreshing';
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
		]) {
			handle.destroy();
		}
	}
}

const SEARCH_LIMIT = 200;
