<script lang="ts">
	import { tick, onMount, onDestroy, untrack, getContext } from 'svelte';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { Button, Input, List, ListItem, toast } from '@delightstack/components';
	import { withOrg } from '#lib/mail/org-url.ts';
	import { isMobile } from '#lib/mobile.ts';
	import Icon from '#lib/components/Icon.svelte';
	import { viewToQuery, viewTitle, folderOfView } from '#lib/mail/views.ts';
	import { ThreadSource } from '#lib/mail/thread-source.svelte.ts';
	import { mergeThreads } from '#lib/mail/merge-threads.ts';
	import { useMailboxes } from '#lib/mail/mailboxes.svelte.ts';
	import type { Mailbox } from '#lib/clients.ts';
	import { parseSearchInput } from '#lib/mail/search-operators.ts';
	import SnoozeChordMenu from '#lib/components/SnoozeChordMenu.svelte';
	import { currentDensity, resolvedScheme, type Density } from '#lib/theme.ts';
	import { isWarm, warmThread } from '#lib/mail/warm-threads.ts';
	import { connectionState } from '#lib/mail/connection.svelte.ts';
	import { useKeyboard } from '#lib/keyboard/keyboard.svelte.ts';
	import { useActions } from '#lib/mail/actions-client.svelte.ts';
	import { useScope } from '#lib/mail/scope.svelte.ts';
	import { useFocus } from '#lib/mail/focus.svelte.ts';
	import {
		replySubject,
		replyRecipients,
		buildForwardDoc,
		buildQuoteDoc,
		textToDoc,
	} from '#lib/mail/compose.ts';
	import { htmlToBlocks } from '#lib/mail/html-doc.ts';
	import { bodyUrl } from '#lib/mail/body-url.ts';
	import { storedFiles, type StoredFile } from '#lib/mail/stored-files.ts';
	import { resolveReplyIdentity, type IdentityLike } from '#lib/mail/identity.ts';
	import { parseParticipantText } from '#lib/mail/participants.ts';
	import ThreadList from '#lib/components/ThreadList.svelte';
	import ReadingPane from '#lib/components/ReadingPane.svelte';
	import type { ComposeInit } from '#lib/components/Compose.svelte';
	import type { Thread, Message, Identity } from '#lib/schema.ts';
	import type { ThreadActionName } from '#lib/mail/actions.ts';

	const compose = getContext<{
		open: (init?: ComposeInit, opts?: { modal?: boolean }) => void;
		setInline: (handler: ((init: ComposeInit) => boolean) | null) => void;
	}>('mail:compose');
	const drawer = getContext<{ open: () => void }>('mail:drawer');
	const reportBusy = getContext<(busy: () => boolean) => () => void>('mail:busy');

	const { data } = $props();
	const { db, view } = $derived(data);
	const mailboxes = useMailboxes();

	const kb = useKeyboard();
	const connection = connectionState(() => data.ws);
	const actions = useActions();
	const scope = useScope();
	const focus = useFocus();

	// --- search (/) and filter (f) state ---
	let searching = $state(false);
	// Search looks through all mail by default, like every mail app people know;
	// Tab narrows it to the current folder (and `in:` names one).
	let searchScope = $state<'folder' | 'all'>('all');
	let searchTerm = $state('');
	let filtering = $state(false);
	let filterText = $state('');
	// The delightstack <Input> doesn't expose its DOM node or forward keydown, so
	// we bind the wrapping bar and reach the inner <input> for focus, and listen
	// for Escape/Tab on the bar (keydown bubbles up from the input).
	let searchbarEl = $state<HTMLElement>();
	let filterbarEl = $state<HTMLElement>();

	// Operators (from:, has:attachment, is:unread, is:starred, in:folder) are
	// pulled out of the raw input; the remainder is the free-text term.
	// The query follows the typing once it pauses, so a word typed quickly runs
	// once instead of flashing the results for each of its prefixes.
	const SEARCH_SETTLE_MS = 150;
	let queryTerm = $state('');
	$effect(() => {
		const term = searchTerm;
		if (!term) {
			queryTerm = '';
			return;
		}
		const timer = setTimeout(() => (queryTerm = term), SEARCH_SETTLE_MS);
		return () => clearTimeout(timer);
	});
	const parsed = $derived(parseSearchInput(queryTerm));
	/** Whether the list is showing search results. */
	const showing_search = $derived(searching && !!queryTerm);

	// One list per mailbox (personal + each team), merged into the single list the
	// page shows. Searches run in every mailbox too.
	/** The open conversation, while the list doesn't have it: it's queried by id. */
	let pinned_id = $state<string | null>(null);
	const sources = mailboxes.all.map(
		(mb) =>
			new ThreadSource(mb, () => ({
				view,
				searching: showing_search,
				parsed,
				scope: searchScope,
				// An account scope narrows the query itself, so its list pages
				// through that account's mail rather than filtering one page.
				account_id:
					scope.current !== 'all' && !scope.current.startsWith('org:') ? scope.current : undefined,
			}), mailboxes.me, () => pinned_id),
	);
	onDestroy(() => {
		for (const source of sources) source.destroy();
	});
	/** The personal mailbox's list: its status drives the loading state. */
	const results = sources[0].results;
	const listLoading = $derived(sources.some((s) => s.loading));
	/** The rows on hand are this view's, not still the last one's. Until they are,
	 *  nothing acts on them. */
	const settled = $derived(sources.every((s) => s.settled));
	const search_failed = $derived(sources.some((s) => s.failed));
	/** The rows on screen are for an earlier search than the one typed. */
	const searchStale = $derived(searching && (searchTerm !== queryTerm || (!!queryTerm && listLoading)));
	/** Rows the queries matched but haven't loaded: the list grows as you near its end. */
	const unloaded = $derived(sources.reduce((n, s) => n + s.remaining, 0));
	function loadMore() {
		for (const source of sources) if (source.remaining) source.loadMore();
	}
	/** Load every remaining row (wrapping to, or jumping to, the real last row). */
	function loadAll() {
		for (const source of sources) if (source.remaining) source.loadAll();
	}

	/** The folder every listed row has to be in; undefined for lists that span
	 *  folders (Starred, Drafts, an all-mail search). */
	const list_folder = $derived(
		showing_search
			? (parsed.folder ?? (searchScope === 'folder' ? folderOfView(view) : undefined))
			: view === 'drafts'
				? undefined
				: folderOfView(view),
	);
	/** Whether an action has already taken the thread out of this list. */
	function hasLeft(id: string): boolean {
		if (actions.isRemoved(id)) return true;
		const patch = actions.patchFor(id);
		if (!patch) return false;
		if (view === 'drafts' && !showing_search && patch.draft_by) {
			return !patch.draft_by.includes(mailboxes.me);
		}
		return !!list_folder && patch.folder !== undefined && patch.folder !== list_folder;
	}

	// Apply the optimistic action overlay (threads that moved away + flag patches),
	// then the client-only yazi filter over the loaded docs.
	const docs = $derived.by(() => {
		for (const source of sources) {
			mailboxes.noteThreads(source.mailbox, source.threads.map((t) => String(t.id)));
		}
		const order = viewToQuery(showing_search && searchScope === 'all' ? 'search' : view)
			.order?.[0];
		let all = mergeThreads(sources, order);
		all = all
			.filter((t) => !hasLeft(String(t.id)))
			.map(withOverlay)
			// Scope filter (all mail / one account / one team / its Mine & Unassigned).
			// After the overlay, so assigning a thread moves it out of Unassigned at once.
			.filter((t) => {
				const mb = mailboxes.forThread(String(t.id));
				if (!scope.includes(t, mb.org_id)) return false;
				// Outside the team's own views, a member sees the team mail they chose
				// to ("Show in my inbox", Settings › Teams).
				return scope.current.startsWith('org:') || mailboxes.inMyInbox(mb, t);
			});
		if (!filtering || !filterText.trim()) return all;
		const q = filterText.toLowerCase();
		return all.filter(
			(t) =>
				(t.subject ?? '').toLowerCase().includes(q) ||
				(t.participant_text ?? '').toLowerCase().includes(q),
		);
	});

	function withOverlay(t: Thread): Thread {
		const patch = actions.patchFor(String(t.id));
		return patch ? ({ ...t, ...patch } as Thread) : t;
	}

	// --- selection / cursor / open ---
	let cursor = $state(0);
	let selected = $state<Set<string>>(new Set());
	/** Anchor row for Shift-range selection; null until a range starts. */
	let anchor = $state<number | null>(null);
	/** Selection as it stood when the current Shift-range gesture began — the
	 *  range [anchor..cursor] is applied on top of this, so shrinking the range
	 *  (moving back toward the anchor) restores rows instead of leaving them stuck. */
	let rangeBase = $state<Set<string>>(new Set());
	/** Whether the active range gesture is adding or removing rows (yazi-style):
	 *  a gesture that starts on an unselected anchor selects; on a selected anchor
	 *  it deselects. So holding Shift and moving can select OR deselect. */
	let rangeMode = $state<'select' | 'deselect'>('select');
	/** Rows that fit the list viewport (set by ThreadList) — drives PageUp/Down. */
	let listRows = $state(12);
	let openId = $state<string | null>(null);
	/** The conversation in the reader. The list may not have it: a link opened it,
	 *  or it was filed on another device while it was being read. */
	const openThread = $derived.by((): Thread | null => {
		if (!openId) return null;
		const listed = docs.find((d) => String(d.id) === openId);
		if (listed) return listed;
		const row = sources
			.find((s) => s.mailbox === mailboxes.forThread(openId))
			?.pinnedThread(openId);
		return row && !actions.isRemoved(openId) ? withOverlay(row) : null;
	});
	$effect(() => {
		pinned_id =
			openId && settled && !docs.some((d) => String(d.id) === openId) ? openId : null;
	});
	/** Set when a deep-link (?t=) opened a thread before the list loaded — once the
	 *  docs arrive we snap the cursor onto it so the instant preview header agrees
	 *  with the thread the reader is showing. */
	let deepLinkPending = $state(false);
	/** The messages of the open thread, mirrored up from the reading pane so reply/
	 *  forward act on data already loaded (no extra round-trip that could hang). */
	let openMessages = $state<Message[]>([]);
	let density = $state<Density>('comfortable');
	let confirmingDelete = $state(false);
	/** A reply just started (r / R / w, or an undone send coming back): the reader
	 *  showing its thread puts the composer at the end of the conversation. */
	let inlineReply = $state<{ key: string; thread_id: string; init: ComposeInit } | null>(null);
	/** A new message, written in the reading pane (desktop; a phone gets the dialog). */
	let newMessage = $state<{ key: string; init: ComposeInit } | null>(null);
	/** Bumped to put the keyboard in the open thread's reply or note. */
	let focusRequest = $state<{ kind: 'reply' | 'note'; n: number } | null>(null);
	function requestFocus(kind: 'reply' | 'note') {
		focusRequest = { kind, n: (focusRequest?.n ?? 0) + 1 };
		focus.set('reading');
	}
	let moving = $state(false);
	let snoozing = $state(false);
	const MOVE_FOLDERS = ['inbox', 'archive', 'spam', 'trash'] as const;
	// A toast's Open (a mention, an assignment) names a conversation anywhere.
	onMount(() => {
		const onOpenThread = (e: Event) => {
			const { org_id, thread_id } = (e as CustomEvent<{ org_id: string; thread_id: string }>).detail;
			const mb = mailboxes.byOrg(org_id);
			if (mb) mailboxes.noteThreads(mb, [thread_id]);
			const i = docs.findIndex((d) => String(d.id) === thread_id);
			if (i >= 0) cursor = i;
			commit(thread_id);
			focus.set('reading');
		};
		window.addEventListener('dm:open-thread', onOpenThread);
		return () => window.removeEventListener('dm:open-thread', onOpenThread);
	});
	// An update reload waits while you're in the middle of something here.
	onMount(() => reportBusy(() => searching || filtering || selected.size > 0));
	// Compose requests from anywhere (n, c, the FAB, the palette, an undone send)
	// come here first: a reply goes into its conversation, a new message into the
	// reading pane. A phone's new message keeps the full-screen dialog.
	onMount(() => {
		compose.setInline((init) => {
			if (init.thread_id && init.kind) {
				showReply(init);
				return true;
			}
			if (isMobile.current) return false;
			newMessage = { key: crypto.randomUUID(), init };
			focus.set('reading');
			return true;
		});
		return () => compose.setInline(null);
	});
	onMount(() => {
		density = currentDensity();
		// Deep-link: /mail/[view]?t=<thread_id> opens a thread (push notificationclick
		// lands here). Selection lives in the query so list scroll never resets.
		const params = new URLSearchParams(location.search);
		const t = params.get('t');
		// A team thread's link names its mailbox (`mb`), since the list that would
		// tell us may not have loaded yet. Not `org`: that would make the server
		// render the whole page as the team.
		const mb = mailboxes.byOrg(params.get('mb') ?? undefined);
		if (t && mb) mailboxes.noteThreads(mb, [t]);
		if (t) {
			openId = t;
			deepLinkPending = true;
			// A reload (or the update reload) puts back the thread you were on; that
			// is the app restoring itself, not you opening it. A link or a
			// notification tap is a real navigation, and opens it for reading.
			const entry = performance.getEntriesByType('navigation')[0] as
				| PerformanceNavigationTiming
				| undefined;
			if (!isMobile.current && entry && entry.type !== 'navigate') autoOpened = t;
			// Strip ?t= from THIS history entry so the entry under the reader is the
			// plain list — the mirror effect below re-adds it (mobile as a pushed
			// shallow entry, desktop in place), and phone-back from a notification
			// deep-link then lands on the list instead of re-opening the thread.
			const url = new URL(location.href);
			url.searchParams.delete('t');
			url.searchParams.delete('mb');
			history.replaceState(history.state, '', url);
		}
	});

	// Snap the cursor onto a deep-linked thread (a reload, or a notification tap)
	// once the list has it, so the highlighted row (and the list's scroll, which
	// follows the cursor) matches the thread the reader shows. The first rows to
	// arrive can be a partial or stale local page, so keep looking until the
	// query and the initial sync have both settled before giving up on it.
	$effect(() => {
		if (!deepLinkPending || !docs.length) return;
		const id = openId;
		const answered = !listLoading;
		const settled = answered && db.synced;
		untrack(() => {
			const i = docs.findIndex((d) => String(d.id) === id);
			if (i >= 0) {
				cursor = i;
				// Rows that arrive after this (another mailbox's) don't slide it off.
				anchorKey = listKey;
				anchorId = id;
				anchorDocs = docs;
				deepLinkPending = false;
				return;
			}
			if (settled) return leaveDeepLink();
			// Before the first sync finishes, ask the thread's own mailbox whether it
			// belongs in this view at all. One that has moved elsewhere can't show up
			// later, so there's no reason to leave the cursor pointing at another row.
			if (answered && id && !deepLinkChecked) {
				deepLinkChecked = true;
				void deepLinkInView(id).then((inView) => {
					if (!inView && deepLinkPending && openId === id) leaveDeepLink();
				});
			}
		});
	});
	let deepLinkChecked = false;
	/** Whether a thread matches the current view's query (in its own mailbox). */
	async function deepLinkInView(id: string): Promise<boolean> {
		const mb = mailboxes.forThread(id);
		const q = viewToQuery(view, { me: mailboxes.me || undefined });
		try {
			const res = await mb.db
				.list('thread', { ...q, where: { ...(q.where ?? {}), id: { in: [id] } }, limit: 1 } as never)
				.load();
			return (res.items?.length ?? 0) > 0;
		} catch {
			return true;
		}
	}
	/** The deep-linked thread isn't in this view (filed by triage, archived
	 *  elsewhere, deleted). On desktop, open the newest thread instead of showing
	 *  one the list can't point at; on mobile the reader is the whole screen and
	 *  the list isn't visible, so the deep-linked thread stays open. */
	function leaveDeepLink() {
		deepLinkPending = false;
		if (isMobile.current || !docs.length) return;
		cursor = 0;
		commit(String(docs[0].id));
		autoOpened = String(docs[0].id);
	}

	// Mirror the open thread into the URL (?t=) so reload and the notification
	// deep-link stay in sync. On MOBILE, opening additionally pushes a shallow
	// history entry ({threadOpen}) so the phone's back button / edge-swipe closes
	// the full-screen reader instead of leaving the app; in-app closes pop that
	// same entry so stale reader states never pile up in history.
	let pushedReader = false;
	// Shallow goto() fails before the router initializes — and on a ?t=
	// deep link the mirror effect's first run DOES carry a change (openId is set
	// in onMount, before the router is up). The throw didn't just skip the
	// mirror: an exception in an effect aborts the whole flush, freezing every
	// effect on the page — the deep-linked reader sat on its skeleton forever.
	// Gate on router-ready instead; the effect re-runs when the flag flips.
	let routerReady = $state(false);
	afterNavigate((navigation) => {
		routerReady = true;
		// Clicking the folder you're already in closes the search over it.
		if (navigation.type === 'link' && searching) endSearch();
	});
	$effect(() => {
		const id = openId;
		// Opening a folder drops `t` from the URL, even when the same thread stays open.
		void view;
		if (!routerReady || typeof history === 'undefined') return;
		untrack(() => {
			// Only touch history when something actually changes.
			const url = new URL(location.href);
			const current = url.searchParams.get('t');
			if (id) {
				url.searchParams.set('t', id);
				if (isMobile.current && !page.state.threadOpen) {
					void goto(url, { shallow: true, state: { threadOpen: true } });
					pushedReader = true;
				} else if (current !== id) {
					// Desktop, or moving thread→thread inside an already-pushed reader.
					void goto(url, { shallow: true, replace: true, state: page.state });
				}
			} else if (pushedReader) {
				// In-app close (back arrow, Escape, archive-from-reader): pop our own
				// entry. The popstate effect below sees openId already null and no-ops.
				pushedReader = false;
				history.back();
			} else if (current !== null) {
				url.searchParams.delete('t');
				void goto(url, { shallow: true, replace: true, state: page.state });
			}
		});
	});

	// Phone back button / edge-swipe: SvelteKit pops the shallow entry and
	// `threadOpen` drops out of page.state — close the reader to match.
	$effect(() => {
		const open = !!page.state.threadOpen;
		untrack(() => {
			if (open || !pushedReader) return;
			pushedReader = false;
			if (openId) {
				clearCommit();
				openId = null;
				focus.set('list');
			}
		});
	});

	$effect(() => {
		// Clamp cursor when the list shrinks. Depend on length only; read/write
		// cursor untracked so the effect never loops on its own write.
		const len = docs.length;
		untrack(() => {
			const max = Math.max(0, len - 1);
			if (cursor > max) cursor = max;
		});
	});

	// The cursor names a thread, not a row number: when rows arrive above it (new
	// mail, a stale first page replaced by the real one) or the list re-sorts, it
	// stays on the thread it was on. A new view or search starts fresh.
	const listKey = $derived(JSON.stringify([view, showing_search && queryTerm, searchScope, scope.current]));
	let anchorKey = '';
	let anchorId: string | null = null;
	let anchorDocs: Thread[] | null = null;
	$effect(() => {
		const list = docs;
		const at = cursor;
		const key = listKey;
		const loading = listLoading || !settled;
		untrack(() => {
			if (key !== anchorKey) {
				anchorKey = key;
				anchorId = null;
			}
			const here = list[at] ? String(list[at].id) : null;
			if (loading) {
				if (!anchorId) return;
				// Same rows: the cursor itself moved. Other rows: follow the thread,
				// if this part of the list has it yet.
				if (list === anchorDocs) {
					anchorId = here;
					return;
				}
				const i = list.findIndex((d) => String(d.id) === anchorId);
				if (i < 0) return;
				anchorDocs = list;
				cursor = i;
				return;
			}
			if (list !== anchorDocs && anchorId && here !== anchorId) {
				const i = list.findIndex((d) => String(d.id) === anchorId);
				if (i >= 0) {
					anchorDocs = list;
					cursor = i;
					return;
				}
			}
			anchorDocs = list;
			anchorId = here;
		});
	});

	const title = $derived(viewTitle(view));
	/** The header's count: every conversation in the view, loaded or not. With
	 *  several mailboxes (or the f filter) the unloaded rows can't be counted
	 *  exactly, so it reads "100+". */
	const listCount = $derived(
		!unloaded || (sources.length === 1 && !(filtering && filterText.trim()))
			? docs.length + unloaded
			: `${docs.length}+`,
	);

	let readingEl = $state<HTMLElement>();

	function clamp(i: number): number {
		return Math.min(docs.length - 1, Math.max(0, i));
	}

	// --- preview commit (yazi-style two-tier preview) ---
	// The thread under the cursor (`previewThread`) drives an INSTANT header/snippet
	// in the reader on every move — that repaint is free (in-memory list data). The
	// heavier work (the message query + the body iframe's network fetch, both keyed
	// on `openId`) is deferred until the cursor SETTLES, so holding ↑/↓ flies through
	// previews without touching the network. Explicit opens commit immediately.
	const previewThread = $derived(docs[cursor] ?? null);
	// The pane (not the thread inside it) is the scroller and persists across
	// threads, so a new conversation must start at the top rather than inherit
	// the previous one's offset. Track the preview's ID, not the doc object:
	// `docs` is rebuilt with fresh references on every sync echo / overlay tick,
	// and depending on `previewThread` itself reran this on each of those —
	// yanking the reader back to the top mid-read with nothing visibly changed.
	// A derived that recomputes to an equal string doesn't notify dependents,
	// so this now fires only when a genuinely different thread shows.
	// The reader shows `shownId`, not the cursor (see the reader slots below), so
	// it scrolls back to the top when a different thread is actually swapped in —
	// not while the previous one is still on screen.
	$effect(() => {
		void shownId;
		readingEl?.scrollTo({ top: 0 });
	});
	// --- Reader slots: never show a half-loaded thread ---
	// Two readers: the thread on screen and the incoming one, rendered invisibly
	// (laid out, so its body frame loads and measures). The incoming one swaps
	// in only once it's fully painted. If that takes longer than READER_HOLD_MS
	// it swaps in early showing its skeleton — and a skeleton, once shown, stays
	// at least SKELETON_MIN_MS so it reads as loading UI, never as a flash.
	const READER_HOLD_MS = 200;
	const SKELETON_MIN_MS = 500;
	let slots = $state<[string | null, string | null]>([null, null]);
	let shownSlot = $state<0 | 1>(0);
	/** The thread each slot has reported fully painted (ReadingPane `onReady`). */
	let slotReady = $state<[string | null, string | null]>([null, null]);
	/** A skeleton is on screen (or was, until this time) — hold it until then. */
	let skeletonUntil = $state(0);
	let skeletonHeld = $state(false);
	const shownId = $derived(slots[shownSlot]);
	let holdTimer: ReturnType<typeof setTimeout> | null = null;
	let releaseTimer: ReturnType<typeof setTimeout> | null = null;

	/** The last row seen for each slot's thread: the one on screen can leave the
	 *  list (it was archived, the folder changed) before the next one is ready. */
	const last_rows = new Map<string, Thread>();
	function slotThread(id: string | null): Thread | null {
		if (!id) return null;
		const row = docs.find((d) => String(d.id) === id) ?? (id === openId ? openThread : null);
		if (!row) return last_rows.get(id) ?? null;
		if (last_rows.size > 20) last_rows.clear();
		last_rows.set(id, row);
		return row;
	}
	function showSlot(i: 0 | 1) {
		if (holdTimer) clearTimeout(holdTimer);
		holdTimer = null;
		const was = shownSlot;
		shownSlot = i;
		// Swapping in a thread that isn't painted yet means its skeleton shows.
		const id = slots[i];
		if (id && slotReady[i] !== id) {
			if (!skeletonOnScreen(was)) skeletonUntil = performance.now() + SKELETON_MIN_MS;
			holdSkeletonUntilDue();
		}
	}
	function skeletonOnScreen(i: 0 | 1): boolean {
		const id = slots[i];
		return skeletonHeld || (!!id && slotReady[i] !== id);
	}
	/** Keep the skeleton up until `skeletonUntil`, even if the content arrives first. */
	function holdSkeletonUntilDue() {
		const wait = skeletonUntil - performance.now();
		if (releaseTimer) clearTimeout(releaseTimer);
		if (wait <= 0) {
			skeletonHeld = false;
			return;
		}
		skeletonHeld = true;
		releaseTimer = setTimeout(() => {
			releaseTimer = null;
			skeletonHeld = false;
			// Something was waiting for the skeleton to finish.
			tryShowStaged();
		}, wait);
	}
	function tryShowStaged() {
		const staged = (1 - shownSlot) as 0 | 1;
		const id = slots[staged];
		if (!id || id !== openId || slotReady[staged] !== id) return;
		// Mid-skeleton: let it finish its minimum time first.
		if (skeletonOnScreen(shownSlot) && performance.now() < skeletonUntil) {
			holdSkeletonUntilDue();
			return;
		}
		showSlot(staged);
	}
	function onSlotReady(i: 0 | 1, id: string) {
		if (slots[i] !== id) return;
		const next: [string | null, string | null] = [...slotReady];
		next[i] = id;
		slotReady = next;
		if (i !== shownSlot) tryShowStaged();
	}
	$effect(() => {
		const target = openId;
		untrack(() => {
			if (slots[shownSlot] === target) {
				// Back to what's on screen: drop whatever was being staged.
				if (holdTimer) clearTimeout(holdTimer);
				holdTimer = null;
				return;
			}
			// Nothing to keep on screen (closing, the first open, or the phone's
			// full-screen reader): show the target straight away.
			if (!target || !slots[shownSlot] || isMobile.current) {
				const next: [string | null, string | null] = [...slots];
				next[shownSlot] = target;
				slots = next;
				if (target && slotReady[shownSlot] !== target) {
					skeletonUntil = performance.now() + SKELETON_MIN_MS;
				}
				return;
			}
			const staged = (1 - shownSlot) as 0 | 1;
			const next: [string | null, string | null] = [...slots];
			next[staged] = target;
			slots = next;
			if (slotReady[staged] === target) {
				tryShowStaged();
				return;
			}
			// Not painted yet: keep the current thread up for a moment, then fall
			// back to the skeleton. A thread change mid-wait restarts the wait.
			if (holdTimer) clearTimeout(holdTimer);
			holdTimer = setTimeout(() => {
				holdTimer = null;
				if (slots[staged] === openId && slotReady[staged] !== openId) showSlot(staged);
			}, READER_HOLD_MS);
		});
	});

	/** How long the cursor must rest on a row before its body loads. Short enough to
	 *  feel instant when you land, long enough that a fast scroll loads nothing. */
	const PREVIEW_SETTLE_MS = 120;
	let commitTimer: ReturnType<typeof setTimeout> | null = null;
	function clearCommit() {
		if (commitTimer) {
			clearTimeout(commitTimer);
			commitTimer = null;
		}
	}
	/** Open a thread NOW (explicit: Enter/→/click/next-thread) — cancels any pending
	 *  settle so the deferred load can't overwrite the deliberate choice. */
	function commit(id: string | null) {
		clearCommit();
		newMessage = null;
		awaiting_top = false;
		openId = id;
	}
	/** The thread an action, a reply or a copy is about: what the reader shows,
	 *  or the row the cursor just moved to if the reader hasn't followed yet. */
	function currentThread(): Thread | null {
		if (!settled) return null;
		if (commitTimer) return docs[cursor] ?? null;
		return openThread ?? docs[cursor] ?? null;
	}
	// A reply belongs to its conversation: opening another one lets it go (its
	// composer saves the draft, which the reader shows again when you come back).
	$effect(() => {
		const id = openId;
		untrack(() => {
			if (inlineReply && inlineReply.thread_id !== id) inlineReply = null;
		});
	});
	function showReply(init: ComposeInit) {
		const thread_id = String(init.thread_id);
		if (openId !== thread_id) commit(thread_id);
		else newMessage = null;
		inlineReply = { key: crypto.randomUUID(), thread_id, init };
		focus.set('reading');
	}
	/** Show the cursor thread in the reading pane as a live preview, without
	 *  stealing focus (yazi-style: moving the cursor previews the "child"). The
	 *  reader only marks-read once it's actually focused, so previewing is free.
	 *  Drafts preview too (a read-only summary); Enter/→ resumes them in compose. */
	function previewCursor() {
		// No preview pane on mobile — the reader is a separate screen, so cursor
		// moves (taps, checkbox touches, post-action advances) must never open it.
		if (isMobile.current || !settled) return;
		if (!docs.length) return;
		const t = docs[cursor];
		if (!t) return;
		// The instant header already tracks `previewThread`. A warmed thread (its
		// messages and body already in memory) opens NOW — it renders in a frame
		// or two, so there's nothing to wait for. A cold one waits for the cursor
		// to settle, so holding j doesn't start a load per keystroke.
		const id = String(t.id);
		clearCommit();
		newMessage = null;
		autoOpened = null;
		awaiting_top = false;
		warmAround(cursor);
		if (isWarm(id, resolvedScheme(), mailboxes.forThread(id).org)) {
			openId = id;
			return;
		}
		commitTimer = setTimeout(() => {
			commitTimer = null;
			openId = id;
		}, PREVIEW_SETTLE_MS);
	}
	/** A thread the app opened on its own (the top row of a freshly loaded view,
	 *  or the thread a reload restored). It stays unread until you engage with
	 *  it: move to it, open it, or step into the reader. */
	let autoOpened = $state<string | null>(null);
	$effect(() => {
		const id = openId;
		untrack(() => {
			if (autoOpened && autoOpened !== id) autoOpened = null;
		});
	});
	// Auto preview: when a list first shows (boot, a folder or account switch, the
	// end of a search), the reader follows it to its top row. The thread that was
	// open stays on screen until then. Within a list this is one-shot: a null
	// openId after that is a deliberate state (Escape closes the reader) and must
	// stay closed. The reader only marks-read once the list or reading pane holds
	// focus, so browsing folders from the rail never silently reads mail.
	const place = $derived(JSON.stringify([view, scope.current, showing_search]));
	let shown_place: string | null = null;
	/** The list changed under the reader, and the reader hasn't followed yet. */
	let awaiting_top = false;
	let last_place = untrack(() => place);
	let last_view = untrack(() => view);
	$effect(() => {
		const at = place;
		const v = view;
		untrack(() => {
			if (at === last_place) return;
			last_place = at;
			clearCommit();
			awaiting_top = true;
			if (v === last_view) return;
			// Another folder: start from its top row, with no search left over.
			last_view = v;
			cursor = 0;
			clearSelection();
			newMessage = null;
			endSearch();
			endFilter();
			if (isMobile.current) openId = null;
		});
	});
	$effect(() => {
		const at = place;
		if (!settled || (!docs.length && (listLoading || !db.synced))) return;
		untrack(() => {
			if (shown_place === at) return;
			const first = shown_place === null;
			const same_view = !first && (JSON.parse(shown_place!) as [string])[0] === view;
			shown_place = at;
			// A new message already in the reader (a mailto: link, a share, `c`
			// before the list loaded) keeps it.
			if (isMobile.current || deepLinkPending || newMessage) return;
			if (first ? !!openId : !awaiting_top) return;
			// Results come in while you type; Enter or a click steps into them.
			if (showing_search) return;
			// Back from a search or a scope that still has the open thread: stay on it.
			const open = same_view ? docs.findIndex((d) => String(d.id) === openId) : -1;
			if (open >= 0) {
				cursor = open;
				awaiting_top = false;
				return;
			}
			const t = docs[cursor] ?? docs[0];
			commit(t ? String(t.id) : null);
			autoOpened = openId;
		});
	});

	// Body prefetch: opening a thread used to pay its whole chain on click — the
	// local message query, THEN the iframe's network fetch (KV-cold that means a
	// MailboxServer DO wake + an R2 read). Bodies are immutable (max-age=1y), so
	// warming the top threads' latest bodies right after the list loads turns the
	// reader's iframe load into a disk-cache hit — and warms the server's KV body
	// cache for everything else. Serial and low-priority so it never competes
	// with an actual open.
	// Warming (mail/warm-threads.ts): the threads you're about to look at are
	// kept in memory — messages and the expanded body — so switching to them is
	// synchronous. The top of a freshly loaded list, then always the cursor's
	// neighbourhood: j/k walks the list, so the next and previous threads are
	// the ones that matter.
	const WARM_TOP = 6;
	const WARM_RADIUS = 2;
	$effect(() => {
		const top = docs.slice(0, WARM_TOP).map((t) => String(t.id));
		untrack(() => warmQueue(top));
	});
	$effect(() => {
		const id = openId;
		if (!id) return;
		untrack(() => {
			const i = docs.findIndex((t) => String(t.id) === id);
			if (i >= 0) warmAround(i);
		});
	});
	/** Warm the thread at `index` first, then its neighbours, nearest first. */
	function warmAround(index: number) {
		const ids: string[] = [];
		for (let d = 0; d <= WARM_RADIUS; d++) {
			for (const i of d === 0 ? [index] : [index + d, index - d]) {
				const t = docs[i];
				if (t) ids.push(String(t.id));
			}
		}
		warmQueue(ids);
	}
	/** Two at a time, in the given order (warmThread dedupes and skips warm ones). */
	function warmQueue(thread_ids: string[]) {
		const todo = [...thread_ids];
		const scheme = resolvedScheme();
		const next = async () => {
			for (let id = todo.shift(); id !== undefined; id = todo.shift()) {
				const mb = mailboxes.forThread(id);
				await warmThread(mb.db, id, scheme, mb.org);
			}
		};
		void next();
		void next();
	}

	/** Plain page move / next-thread step — clamps at the ends (no wrap). */
	function move(delta: number) {
		if (!docs.length) return;
		cursor = clamp(cursor + delta);
		anchor = null; // a plain move re-anchors the next Shift-range
		previewCursor();
	}
	/** Line move (j/k/↑/↓): wraps past the first/last row so you can loop around.
	 *  The last row is the list's real last row, not the last one loaded. */
	function moveLine(dir: -1 | 1) {
		if (!docs.length) return;
		const n = docs.length;
		// The thread being read left the list (filed on another device): the cursor
		// is already on the one that took its place, so go there, not past it.
		if (!isMobile.current && dir > 0 && openId && !commitTimer && !docs.some((d) => String(d.id) === openId)) {
			anchor = null;
			return previewCursor();
		}
		if (dir > 0 && cursor === n - 1 && unloaded) return loadMore();
		if (dir < 0 && cursor === 0 && unloaded) return toEnd(false);
		cursor = (((cursor + dir) % n) + n) % n;
		anchor = null;
		previewCursor();
	}
	/** Jump move (Ctrl+↑/↓, ×5): clamps to the edge from the middle, but once
	 *  already AT the edge it wraps to the far end and keeps jumping from there —
	 *  so it only loops at the boundary, never mid-list. */
	function moveJump(dir: -1 | 1) {
		if (!docs.length) return;
		const n = docs.length;
		const last = n - 1;
		const STEP = 5;
		const atEdge = dir < 0 ? cursor === 0 : cursor === last;
		if (atEdge && unloaded) return dir < 0 ? toEnd(false) : loadMore();
		const target = atEdge ? (dir < 0 ? last : 0) + dir * (STEP - 1) : cursor + dir * STEP;
		cursor = clamp(target);
		anchor = null;
		previewCursor();
	}
	function cursorTo(i: number) {
		if (!docs.length) return;
		cursor = clamp(i);
		anchor = null;
		previewCursor();
	}
	/** A move to the real last row, waiting for the rest of the list to load. */
	let pendingEnd = $state<{ extend: boolean } | null>(null);
	let pendingEndTimer: ReturnType<typeof setTimeout> | null = null;
	function toEnd(extend: boolean) {
		loadAll();
		pendingEnd = { extend };
		// Never strand the keypress: if the rest doesn't arrive, settle for what did.
		if (pendingEndTimer) clearTimeout(pendingEndTimer);
		pendingEndTimer = setTimeout(landEnd, 8000);
	}
	function landEnd() {
		if (pendingEndTimer) clearTimeout(pendingEndTimer);
		pendingEndTimer = null;
		const end = pendingEnd;
		pendingEnd = null;
		if (!end || !docs.length) return;
		if (end.extend) extendTo(docs.length - 1);
		else cursorTo(docs.length - 1);
	}
	$effect(() => {
		if (!pendingEnd || unloaded || listLoading) return;
		untrack(landEnd);
	});
	// Load the next page before the cursor reaches the end of what's loaded.
	const PREFETCH_ROWS = 30;
	$effect(() => {
		if (!unloaded || listLoading || pendingEnd) return;
		if (cursor < docs.length - PREFETCH_ROWS) return;
		untrack(loadMore);
	});
	function scrollReading(dy: number) {
		readingEl?.scrollBy({ top: dy, behavior: 'smooth' });
	}
	/** One page of the list, in rows (leaving a row of overlap for context). */
	function pageStep(): number {
		return Math.max(1, listRows - 1);
	}

	/** Begin (or continue) a Shift-range gesture anchored at the current cursor.
	 *  Snapshots the selection so the range can grow AND shrink, and locks in
	 *  whether this gesture selects or deselects. */
	function beginGesture(mode: 'select' | 'deselect') {
		anchor = cursor;
		rangeBase = new Set(selected);
		rangeMode = mode;
	}
	/** Paint the range [anchor..cursor] onto the pre-gesture base — add rows when
	 *  the gesture selects, remove them when it deselects. Rows outside the range
	 *  fall back to the base, so backing up over them undoes the pick. */
	function applyRange() {
		if (anchor === null) return;
		const [lo, hi] = anchor <= cursor ? [anchor, cursor] : [cursor, anchor];
		const next = new Set(rangeBase);
		for (let i = lo; i <= hi; i++) {
			const t = docs[i];
			if (!t) continue;
			if (rangeMode === 'select') next.add(String(t.id));
			else next.delete(String(t.id));
		}
		selected = next;
	}
	/** Extend the multi-selection to a target row — anchor-based range that both
	 *  selects and deselects. Every Shift/Ctrl+Shift motion routes through here. */
	function extendTo(target: number) {
		if (!docs.length) return;
		// A fresh gesture (no live anchor): its direction is decided by the anchor
		// row's current state — start on a selected row and Shift+move deselects.
		if (anchor === null) {
			const cur = docs[cursor];
			beginGesture(cur && selected.has(String(cur.id)) ? 'deselect' : 'select');
		}
		cursor = clamp(target);
		applyRange();
		previewCursor();
	}

	/** Shift+click: select from the row the cursor was on (or the one last picked
	 *  with Ctrl) through to this one. */
	function selectTo(i: number) {
		if (anchor === null) beginGesture('select');
		rangeMode = 'select';
		focus.set('list');
		extendTo(i);
	}

	/** The dispatcher behind every arrow / page / home-end motion. In the reading
	 *  pane a motion scrolls the message; in the list it moves the cursor, and
	 *  when `extend` is set it grows the selection as it goes. */
	function nav(kind: 'line' | 'jump' | 'page', dir: -1 | 1, extend: boolean) {
		if (focus.is('reading')) {
			const px =
				kind === 'page' ? (readingEl?.clientHeight ?? 600) * 0.9 : kind === 'jump' ? 320 : 90;
			scrollReading(dir * px);
			return;
		}
		if (!focus.is('list')) return;
		if (extend) {
			// A growing selection doesn't wrap — extend clamps to the ends.
			const delta = dir * (kind === 'line' ? 1 : kind === 'jump' ? 5 : pageStep());
			extendTo(cursor + delta);
			return;
		}
		if (kind === 'line') moveLine(dir);
		else if (kind === 'jump') moveJump(dir);
		else move(dir * pageStep()); // page: clamp, never wrap
	}
	function navEdge(where: 'top' | 'bottom', extend: boolean) {
		if (focus.is('reading')) {
			readingEl?.scrollTo({
				top: where === 'top' ? 0 : (readingEl?.scrollHeight ?? 0),
				behavior: 'smooth',
			});
			return;
		}
		if (!focus.is('list')) return;
		if (where === 'bottom' && unloaded) return toEnd(extend);
		const target = where === 'top' ? 0 : docs.length - 1;
		if (extend) extendTo(target);
		else cursorTo(target);
	}

	// yazi h/l — move between panes. Left never closes the reader (it stays as a
	// live preview, like yazi); Right into the list opens the cursor thread.
	function paneLeft() {
		if (focus.is('reading')) focus.set('list');
		else if (focus.is('list')) focus.set('folders');
	}
	function paneRight() {
		if (!focus.is('list')) return;
		// In Drafts, → also puts the cursor in the draft (openCursor); everything
		// else is already showing as a live preview, so → just moves focus into
		// the reader to scroll it.
		// Commit the cursor thread NOW (even if a preview settle is still pending) so
		// → always opens exactly what's under the cursor, with no settle-delay flash.
		openCursor();
		if (openId) focus.set('reading');
	}

	/** Advance the cursor AND the open thread — next/prev without leaving the reader. */
	function stepThread(delta: number) {
		move(delta); // moves the cursor + schedules a settle-preview…
		const t = docs[cursor];
		if (t) commit(String(t.id)); // …but keep-reading opens it immediately.
	}
	function openCursor() {
		// Enter (and l/→) confirm a pending delete first — "D then Enter" is fast.
		if (confirmingDelete) {
			confirmDelete();
			return;
		}
		const t = docs[cursor];
		if (!t || !settled) return;
		commit(String(t.id));
		autoOpened = null;
		// In Drafts, opening means writing: the draft is right there in the reader.
		if (view === 'drafts') requestFocus('reply');
	}
	// D → confirm-modal defaulting to Yes (Enter confirms, Esc cancels) — never
	// hard-delete on a single keystroke (Gmail-scope caveat).
	function askDelete() {
		// In Drafts a row is the draft, not the conversation it answers.
		if (view === 'drafts' && !showing_search) return act('trash');
		if (targets().length) confirmingDelete = true;
	}
	function confirmDelete() {
		confirmingDelete = false;
		act('delete');
	}

	/** On a phone the reader covers the list, and a conversation left open would be
	 *  read again at once: marking it unread goes back to the list. */
	function markUnreadAndLeave() {
		void act('unread');
		commit(null);
		focus.set('list');
	}

	// v / m → move picker. U → unsubscribe from the current thread's sender.
	function openMove() {
		if (targets().length) moving = true;
	}
	function moveTo(folder: string) {
		moving = false;
		act('move', { folder });
	}

	// z → snooze chord menu. The thread hides in Snoozed and the server's wake
	// job returns it to the inbox at the chosen time. The menu is a which-key
	// overlay: z z snoozes the default, z 1..6 pick presets — fast chords
	// resolve before the panel ever paints.
	/** The Snooze button, when that's what opened it: the menu hangs off it. */
	let snoozeAnchor = $state<HTMLElement | undefined>();
	function openSnooze(anchor?: HTMLElement) {
		// The button toggles its popover.
		if (snoozing && anchor) {
			snoozing = false;
			return;
		}
		snoozeAnchor = anchor;
		if (targets().length) snoozing = true;
	}
	function snoozeUntil(at: number) {
		snoozing = false;
		act('snooze', { snooze_until: at });
	}
	async function unsubscribeCursor() {
		const t = currentThread();
		if (!t) return;
		const m = await latestMessage(String(t.id));
		if (!m) return;
		// unsubscribe_task is indexed by sender_domain (message_id isn't searchable).
		const sender = m.from?.email ?? parseParticipantText(m.from_text)[0]?.email ?? '';
		const domain = sender.split('@')[1]?.toLowerCase();
		if (!domain) return toast('No unsubscribe option for this sender.');
		const mb = mailboxes.forThread(String(t.id));
		try {
			const res = await mb.db
				.list('unsubscribe_task', {
					where: { sender_domain: { eq: domain }, status: { eq: 'suggested' } },
					limit: 1,
				})
				.load();
			const task = res.items?.[0];
			if (!task) return toast('No unsubscribe option for this sender.');
			const r = await mb.fetch(`/api/unsubscribe/${encodeURIComponent(String(task.id))}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}',
			});
			const body = (await r.json().catch(() => ({}))) as { ok?: boolean; manual?: string };
			if (body.ok) toast('Unsubscribed.');
			else if (body.manual) {
				window.open(body.manual, '_blank', 'noopener');
				toast('Opened the unsubscribe page.');
			} else toast('Could not unsubscribe automatically.');
		} catch (e) {
			toast((e as Error).message);
		}
	}
	function toggleSelect() {
		const t = docs[cursor];
		if (!t) return;
		const id = String(t.id);
		const next = new Set(selected);
		const nowSelected = !next.has(id);
		if (nowSelected) next.add(id);
		else next.delete(id);
		selected = next;
		// Seed a range gesture from this row so a following Shift+move continues in
		// the same direction (x-select then Shift+↓ keeps selecting; x-deselect then
		// Shift+↓ keeps deselecting).
		beginGesture(nowSelected ? 'select' : 'deselect');
	}
	/** yazi's Space: toggle the cursor row, then drop the cursor onto the next one
	 *  (previewing it). So you can keep tapping Space to sweep down a list —
	 *  selecting each mail you've just previewed while the next one opens. */
	function toggleSelectAndAdvance() {
		toggleSelect();
		move(1);
	}
	function clearSelection() {
		selected = new Set();
		anchor = null;
	}
	function selectAndMove(delta: number) {
		extendTo(cursor + delta);
	}

	/** The threads an action targets: the selection, or the current thread. On a
	 *  phone the open reader covers the list, so its actions are about what it
	 *  shows, whatever is selected behind it. */
	function targets(): Thread[] {
		if (!settled) return [];
		if (selected.size && !(isMobile.current && openId)) {
			return docs.filter((t) => selected.has(String(t.id)));
		}
		const t = currentThread();
		return t ? [t] : [];
	}

	// --- yank (y-chord): copy things about the current conversation ---
	/** Latest inbound message of the yank target from the reader's loaded docs. */
	function yankMessage(t: Thread): Message | null {
		const loaded = openMessages.filter((m) => String(m.thread_id) === String(t.id) && !m.is_draft);
		for (let i = loaded.length - 1; i >= 0; i--) if (!loaded[i].is_outbound) return loaded[i];
		return loaded[loaded.length - 1] ?? null;
	}
	/** The conversation's sender address: latest inbound from, else the first
	 *  participant that isn't one of the user's own addresses. */
	function yankSender(t: Thread): string | null {
		const m = yankMessage(t);
		const from_msg = m?.from?.email ?? parseParticipantText(m?.from_text)[0]?.email;
		if (from_msg) return from_msg;
		const emails = (t.participants ?? [])
			.map((p) => p?.email)
			.filter((e): e is string => !!e);
		const self = new Set(scope.selfEmails.map((e) => e.toLowerCase()));
		return (
			emails.find((e) => !self.has(e.toLowerCase())) ??
			emails[0] ??
			parseParticipantText(t.participant_text)[0]?.email ??
			null
		);
	}
	async function copyText(text: string | null | undefined, what: string): Promise<void> {
		if (!text) {
			toast(`Nothing to copy — no ${what}.`);
			return;
		}
		try {
			await navigator.clipboard.writeText(text);
			toast(`Copied ${what}.`);
		} catch {
			toast('Clipboard unavailable.');
		}
	}
	async function yankBody(t: Thread): Promise<void> {
		const m = yankMessage(t) ?? (await latestMessage(String(t.id)));
		if (!m) return copyText(t.snippet ?? null, 'body text');
		try {
			// The stored plain-text body (full, quoted chains included); the excerpt
			// and snippet are progressively shorter fallbacks.
			const mb = mailboxes.forThread(String(t.id));
			const res = await mb.fetch(`/api/messages/${encodeURIComponent(String(m.id))}/body?format=text`);
			const text = res.ok ? (await res.text()).trim() : '';
			return copyText(text || m.text_excerpt || m.preview || t.snippet || null, 'body text');
		} catch {
			return copyText(m.text_excerpt || m.preview || t.snippet || null, 'body text');
		}
	}
	async function yankAttachment(t: Thread): Promise<void> {
		const loaded = openMessages.filter((m) => String(m.thread_id) === String(t.id));
		let ids = loaded.map((m) => String(m.id));
		if (!ids.length) {
			const m = await latestMessage(String(t.id));
			if (m) ids = [String(m.id)];
		}
		if (!ids.length) {
			toast('No attachments in this conversation.');
			return;
		}
		interface AttDoc {
			id: string;
			filename?: string;
			mime_type?: string;
		}
		let atts: AttDoc[] = [];
		const mb = mailboxes.forThread(String(t.id));
		try {
			const res = await mb.db
				.list('attachment', { where: { message_id: { in: ids } }, limit: 100 } as never)
				.load();
			atts = (res.items ?? []) as unknown as AttDoc[];
		} catch {
			/* fall through to the empty toast */
		}
		if (!atts.length) {
			toast('No attachments in this conversation.');
			return;
		}
		const urls = atts.map(
			(a) => location.origin + withOrg(`/api/attachments/${encodeURIComponent(String(a.id))}`, mb.org),
		);
		// A single image goes onto the clipboard as an actual image (converted to
		// PNG — the only raster type the async clipboard accepts); everything else
		// copies as download link(s).
		if (atts.length === 1 && (atts[0].mime_type ?? '').startsWith('image/')) {
			try {
				const blob = await fetch(urls[0]).then((r) => (r.ok ? r.blob() : Promise.reject()));
				const bitmap = await createImageBitmap(blob);
				const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
				canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
				const png = await canvas.convertToBlob({ type: 'image/png' });
				await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
				toast(`Copied ${atts[0].filename ?? 'image'}.`);
				return;
			} catch {
				/* fall back to the link */
			}
		}
		await copyText(
			urls.join('\n'),
			atts.length === 1
				? `link to ${atts[0].filename ?? 'attachment'}`
				: `${atts.length} attachment links`,
		);
	}
	function yank(kind: 'sender' | 'subject' | 'body' | 'attachment' | 'link'): void {
		const t = currentThread();
		if (!t) {
			toast('No conversation selected.');
			return;
		}
		switch (kind) {
			case 'sender':
				void copyText(yankSender(t), 'sender address');
				break;
			case 'subject':
				void copyText(t.subject ?? null, 'subject');
				break;
			case 'body':
				void yankBody(t);
				break;
			case 'attachment':
				void yankAttachment(t);
				break;
			case 'link':
				{
					const org = mailboxes.forThread(String(t.id)).org;
					const mb = org ? `&mb=${encodeURIComponent(org)}` : '';
					void copyText(`${location.origin}/mail/${view}?t=${String(t.id)}${mb}`, 'conversation link');
				}
				break;
		}
	}

	// --- reply / reply-all / forward ---
	/** The whole message row (every column, not the index projection). */
	async function fullMessage(id: string, thread_id: string): Promise<Message | null> {
		try {
			const e = mailboxes.forThread(thread_id).db.entity('message', id);
			await e.load();
			return e.loaded ? (e.value as Message) : null;
		} catch {
			return null;
		}
	}
	/** A message's full body, as editor blocks, and every file it came with. */
	async function wholeMessage(m: Message, mb: Mailbox) {
		const org = mb.kind === 'team' ? mb.org_id : undefined;
		const files = mb.db.list('attachment', {
			where: { message_id: { eq: String(m.id) } },
			limit: 50,
			sparse: false,
		} as never);
		const [res, rows] = await Promise.all([
			fetch(bodyUrl(String(m.id), resolvedScheme(), org)),
			files.load() as unknown as Promise<{ hits?: Array<{ document?: StoredFile }> }>,
		]).finally(() => files.destroy());
		if (!res.ok) throw new Error('body unavailable');
		const page = new DOMParser().parseFromString(await res.text(), 'text/html');
		const blocks = htmlToBlocks(page.body);
		const attachments = storedFiles(rows.hits);
		return {
			missing: Math.max(0, (m.attachment_count ?? 0) - attachments.length),
			blocks: blocks.length ? blocks : (textToDoc(m.text_excerpt ?? '').content ?? []),
			attachments,
		};
	}
	async function latestMessage(threadId: string): Promise<Message | null> {
		try {
			const res = await mailboxes
				.forThread(threadId)
				.db.list('message', {
					where: { thread_id: { eq: threadId }, is_draft: false },
					order: [{ field: 'date', direction: 'DESC' }],
					limit: 1,
				})
				.load();
			return (res.items?.[0] as Message | undefined) ?? null;
		} catch {
			return null;
		}
	}
	/** Every identity of the thread's mailbox as a FULL row — the client index only
	 *  carries `email`, and reply-identity resolution also needs account_id /
	 *  is_default. A team thread is answered from the team's addresses. */
	async function loadIdentities(thread_id: string): Promise<IdentityLike[]> {
		try {
			const res = (await mailboxes
				.forThread(thread_id)
				.db.list('identity', { limit: 50, sparse: false } as never)
				.load()) as unknown as { hits?: Array<{ document?: Identity }> };
			return (res.hits ?? []).flatMap(({ document: i }) =>
				i?.email
					? [{ id: String(i.id), email: i.email, account_id: String(i.account_id), is_default: i.is_default }]
					: [],
			);
		} catch {
			return [];
		}
	}
	async function reply(kind: 'reply' | 'reply_all' | 'forward', message_id?: string) {
		const t = message_id ? openThread : currentThread();
		if (!t) return;
		// Already writing here: go back to that draft rather than starting another.
		const mb = mailboxes.forThread(String(t.id));
		if (
			openId === String(t.id) &&
			openMessages.some(
				(mm) =>
					mm.is_draft &&
					String(mm.thread_id) === openId &&
					(mb.kind !== 'team' || mm.sent_by?.id === mailboxes.me),
			)
		) {
			requestFocus('reply');
			return;
		}
		// The reader's messages pick WHICH message to answer (date-ASC, so the last
		// non-draft is the latest); only query when replying to a thread that isn't
		// the one on screen.
		// The reader can also name one message (its per-message Reply).
		const loaded =
			openId && String(t.id) === openId
				? ((message_id ? openMessages.find((mm) => String(mm.id) === message_id) : null) ??
					openMessages.findLast((mm) => !mm.is_draft) ??
					null)
				: null;
		const sparse = loaded ?? (await latestMessage(String(t.id)));
		if (!sparse) return;
		// Those rows are client-index projections: no from/to/cc/reply_to, no
		// identity_email, no Message-ID/References. Load the whole row (and the
		// identities) before building the reply, or it opens addressed to no one,
		// from the wrong identity, and unthreaded.
		const [full, identities] = await Promise.all([
			fullMessage(String(sparse.id), String(t.id)),
			loadIdentities(String(t.id)),
		]);
		const m = full ?? sparse;
		// The DSL types message addresses as nullable ({name: string|null}); the pure
		// compose helpers want the clean {name?: string} shape — normalize here.
		const from = nzAddr(m.from) ?? parseParticipantText(m.from_text)[0];
		const src = {
			from: from?.email ? { name: from.name || undefined, email: from.email } : undefined,
			to: nzList(m.to),
			cc: nzList(m.cc),
			reply_to: nzList(m.reply_to),
			is_outbound: !!m.is_outbound,
		};
		// Answer from the address that received the message (identity_email, else
		// the Delivered-To header, else whichever identity is in To/Cc — or From,
		// when following up on our own message).
		const identity = resolveReplyIdentity(identities, {
			received_as: m.identity_email ?? m.headers_subset?.delivered_to ?? undefined,
			recipients: [...(src.is_outbound && src.from ? [src.from] : []), ...src.to, ...src.cc],
			account_id: m.account_id ? String(m.account_id) : undefined,
		});
		const selfEmails = [
			...identities.map((i) => i.email),
			...scope.selfEmails,
			...(m.identity_email ? [m.identity_email] : []),
		];
		let init: ComposeInit;
		if (kind === 'forward') {
			// A forward is the whole message with its files, or nothing: an excerpt
			// that looks complete would go out missing half of what was said.
			const original = full && (await wholeMessage(full, mb).catch(() => null));
			if (!original) {
				toast('Couldn’t load the whole message to forward. Check your connection and try again.');
				return;
			}
			if (original.missing) {
				toast(
					`${original.missing} of this message’s attachments couldn’t be loaded and won’t be forwarded.`,
					{ duration: 10_000 },
				);
			}
			init = {
				kind,
				subject: replySubject(m.subject ?? t.subject ?? '', 'forward'),
				identity_id: identity?.id,
				bodyDoc: buildForwardDoc(
					{ ...src, date: m.date, subject: m.subject ?? undefined },
					original.blocks,
				),
				attachments: original.attachments,
				thread_id: String(t.id),
			};
		} else {
			// Quoted history (from the excerpt available client-side), collapsed under a
			// blockquote the user types above.
			const quoted = buildQuoteDoc({ from: src.from, date: m.date, text: m.text_excerpt ?? '' });
			const recipients = replyRecipients(src, selfEmails, kind === 'reply_all');
			init = {
				kind,
				to: recipients.to,
				cc: recipients.cc,
				subject: replySubject(m.subject ?? t.subject ?? '', 'reply'),
				identity_id: identity?.id,
				bodyDoc: quoted,
				in_reply_to: m.rfc822_message_id || undefined,
				// A sparse/partial doc (or a legacy null-poisoned row) can leave
				// holes here; the server schema requires every entry be a string.
				references: [...(m.references ?? []), m.rfc822_message_id].filter(
					(r): r is string => typeof r === 'string' && r.length > 0,
				),
				thread_id: String(t.id),
			};
		}
		showReply(init);
	}

	// --- team assignment ---
	/** Assign team conversations (null unassigns); personal ones are skipped. */
	function assignThreads(ts: Thread[], assignee_id: string | null) {
		const team = ts.filter((t) => mailboxes.forThread(String(t.id)).kind === 'team');
		if (!team.length) {
			toast('Only team conversations can be assigned.');
			return;
		}
		const mb = mailboxes.forThread(String(team[0].id));
		const name =
			assignee_id === mailboxes.me
				? 'you'
				: (mailboxes.members(mb).find((m) => m.id === assignee_id)?.name ?? 'them');
		void actions.assign(team, assignee_id, assignee_id ? `Assigned to ${name}` : 'Unassigned');
	}
	/** `A`: take the conversation, or let it go if it's already yours. */
	function toggleAssignMe() {
		const ts = targets();
		const mine = ts.length > 0 && ts.every((t) => t.assignee_id === mailboxes.me);
		assignThreads(ts, mine ? null : mailboxes.me);
	}
	/** `C`: write a note on the open conversation (shared in a team, private otherwise). */
	function focusNote() {
		const t = currentThread();
		if (!t) {
			toast('Open a conversation first.');
			return;
		}
		if (openId !== String(t.id)) commit(String(t.id));
		requestFocus('note');
	}

	// Toggle direction is decided by the first target's current state.
	function starTarget(): ThreadActionName {
		return targets()[0]?.starred ? 'unstar' : 'star';
	}
	function readTarget(): ThreadActionName {
		return (targets()[0]?.unread_count ?? 0) > 0 ? 'read' : 'unread';
	}

	let NewCompose = $state<typeof import('#lib/components/Compose.svelte').default | null>(null);
	$effect(() => {
		if (newMessage && !NewCompose)
			void import('#lib/components/Compose.svelte').then((m) => (NewCompose = m.default));
	});

	// `a` toggles: archive from anywhere, but un-archive (back to inbox) when the
	// target already lives in the archive — so the same key does the sensible
	// thing in the Archive folder (mirrors the reader's Archive/Unarchive button).
	function toggleArchive() {
		if (targets()[0]?.folder === 'archive') act('move', { folder: 'inbox' });
		else act('archive');
	}

	// The inbox-zero ceremony triggers only when an ACTION empties the inbox in
	// this session — a cold-loaded empty inbox stays quiet. The action marks its
	// intent; the ceremony arms when the list actually reaches zero (the row
	// exit lands after apply()).
	let clearedByAction = $state(false);
	let pendingClear = 0;
	$effect(() => {
		void view;
		untrack(() => {
			clearedByAction = false;
			pendingClear = 0;
		});
	});
	$effect(() => {
		const n = docs.length;
		untrack(() => {
			if (n === 0 && pendingClear && Date.now() - pendingClear < 5000) {
				clearedByAction = true;
				pendingClear = 0;
			} else if (n > 0) {
				clearedByAction = false;
			}
		});
	});

	/** Where focus should land after a removal: the cursor thread itself when it
	 *  survives the action (its index just shifts up), otherwise the next
	 *  surviving thread below the cursor (falling back to the nearest one above).
	 *  Computed BEFORE the rows go, by id. */
	function postRemovalFocusId(removed: Set<string>): string | null {
		const cur = docs[cursor];
		if (cur && !removed.has(String(cur.id))) return String(cur.id);
		for (let i = cursor + 1; i < docs.length; i++) {
			const id = String(docs[i].id);
			if (!removed.has(id)) return id;
		}
		for (let i = Math.min(cursor, docs.length - 1); i >= 0; i--) {
			const id = String(docs[i].id);
			if (!removed.has(id)) return id;
		}
		return null;
	}
	/**
	 * Do something to the target threads (or the ones given) and move on. The rows
	 * leave the list right here, so the cursor and the reader go to the next thread
	 * in the same keypress; the server hears about it in the background.
	 */
	async function act(
		action: ThreadActionName,
		opts: { folder?: string; snooze_until?: number; animate?: boolean; threads?: Thread[] } = {},
	) {
		const { threads, ...rest } = opts;
		const ts = threads ?? targets();
		if (!ts.length) return;
		// A row in Drafts is the draft: getting rid of it leaves the conversation
		// it answers where it is.
		if ((action === 'trash' || action === 'delete') && view === 'drafts' && !showing_search) {
			action = 'discard';
		}
		const isOut = ['archive', 'trash', 'delete', 'spam', 'move', 'snooze', 'discard'].includes(
			action,
		);
		const removed = new Set(ts.map((t) => String(t.id)));
		const next_id = postRemovalFocusId(removed);
		if (isOut && view === 'inbox' && ts.length >= docs.length) pendingClear = Date.now();
		const applied = actions.apply(ts, action, rest);
		if (opts.animate) await applied;
		if (!threads) clearSelection();
		if (!isOut) return;

		const was_open = !!openId && removed.has(openId);
		const i = next_id ? docs.findIndex((d) => String(d.id) === next_id) : -1;
		cursor = i >= 0 ? i : clamp(cursor);
		anchorId = docs[cursor] ? String(docs[cursor].id) : null;
		// The reader stays on a thread that wasn't part of this, and steps to the
		// cursor's when it was. A phone goes back to the list.
		if (isMobile.current || !docs.length) {
			if (was_open) commit(null);
		} else if (was_open || (commitTimer && docs[cursor])) {
			previewCursor();
		}
	}

	// Normalize DSL-nullable addresses ({name: string|null}) to the clean shape.
	type CleanAddr = { name?: string; email?: string };
	function nzAddr(a: { name?: string | null; email?: string | null } | null | undefined): CleanAddr | undefined {
		return a ? { name: a.name ?? undefined, email: a.email ?? undefined } : undefined;
	}
	function nzList(list: Array<{ name?: string | null; email?: string | null }> | null | undefined): CleanAddr[] {
		return (list ?? []).map((a) => ({ name: a.name ?? undefined, email: a.email ?? undefined }));
	}

	async function startSearch() {
		searching = true;
		await tick();
		searchbarEl?.querySelector('input')?.select();
	}
	function endSearch() {
		searching = false;
		searchTerm = '';
	}
	/** Enter pressed: step into the results as soon as they answer what was typed. */
	let entering_results = $state(false);
	function enterResults() {
		queryTerm = searchTerm;
		entering_results = !!searchTerm;
		searchbarEl?.querySelector('input')?.blur();
		focus.set('list');
	}
	$effect(() => {
		if (!entering_results || searchStale || !settled) return;
		untrack(() => {
			entering_results = false;
			cursor = 0;
			previewCursor();
		});
	});
	function onSearchKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') endSearch();
		else if (e.key === 'Enter' || e.key === 'ArrowDown') {
			// Not from the scope button, which these keys press or leave alone.
			if (!(e.target instanceof HTMLInputElement)) return;
			e.preventDefault();
			e.stopPropagation();
			enterResults();
		}
		else if (e.key === 'Tab') {
			e.preventDefault();
			searchScope = searchScope === 'folder' ? 'all' : 'folder';
		}
	}
	async function startFilter() {
		filtering = true;
		await tick();
		filterbarEl?.querySelector('input')?.focus();
	}
	function endFilter() {
		filtering = false;
		filterText = '';
	}
	function onFilterKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') endFilter();
	}

	// --- keyboard bindings (list context) ---
	// onMount, NOT $effect: pushContext reads+writes the context-stack $state,
	// which would loop inside a tracked effect. The binding handlers close over
	// the live reactive state, so registering once is correct.
	//
	// Motions are pane-aware: gating on `listOrReading` lets the folder rail's own
	// j/k/←/→ win when the folders pane holds focus (the engine drops any binding
	// whose `when` is false before choosing a winner).
	const inList = () => focus.is('list');
	const listOrReading = () => focus.is('list') || focus.is('reading');
	onMount(() => {
		kb.pushContext('list');
		const off = kb.registerAll([
			// Move the cursor / scroll the reader.
			{ keys: 'j', description: 'Down', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('line', 1, false) },
			{ keys: 'k', description: 'Up', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('line', -1, false) },
			{ keys: 'ArrowDown', description: 'Down', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('line', 1, false) },
			{ keys: 'ArrowUp', description: 'Up', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('line', -1, false) },
			{ keys: 'Ctrl+ArrowDown', description: 'Down ×5', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('jump', 1, false) },
			{ keys: 'Ctrl+ArrowUp', description: 'Up ×5', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('jump', -1, false) },
			{ keys: 'PageDown', description: 'Page down', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('page', 1, false) },
			{ keys: 'PageUp', description: 'Page up', group: 'Navigate', context: 'list', when: listOrReading, handler: () => nav('page', -1, false) },
			{ keys: 'Home', description: 'Top', group: 'Navigate', context: 'list', when: listOrReading, handler: () => navEdge('top', false) },
			{ keys: 'End', description: 'Bottom', group: 'Navigate', context: 'list', when: listOrReading, handler: () => navEdge('bottom', false) },
			{ keys: 'g g', description: 'Top', group: 'Navigate', context: 'list', when: inList, handler: () => navEdge('top', false) },
			{ keys: 'G', description: 'Bottom', group: 'Navigate', context: 'list', when: inList, handler: () => navEdge('bottom', false) },
			// Step to the next/prev thread without leaving the reader.
			{ keys: ']', description: 'Next thread (keep reading)', group: 'Reading', context: 'list', handler: () => stepThread(1) },
			{ keys: '[', description: 'Previous thread (keep reading)', group: 'Reading', context: 'list', handler: () => stepThread(-1) },
			// Pane movement (yazi h/l): folders ↔ list ↔ reading.
			{ keys: 'l', description: 'Into reader', group: 'Panes', context: 'list', when: listOrReading, handler: paneRight },
			{ keys: 'ArrowRight', description: 'Into reader', group: 'Panes', context: 'list', when: listOrReading, handler: paneRight },
			{ keys: 'Enter', description: 'Open thread', group: 'Panes', context: 'list', when: listOrReading, handler: paneRight },
			{ keys: 'h', description: 'Back to folders / list', group: 'Panes', context: 'list', when: listOrReading, handler: paneLeft },
			{ keys: 'ArrowLeft', description: 'Back to folders / list', group: 'Panes', context: 'list', when: listOrReading, handler: paneLeft },
			// Multi-select: Shift extends a range across every motion.
			{ keys: 'x', description: 'Select / deselect', group: 'Select', context: 'list', when: inList, handler: toggleSelect },
			// Space is claimed in EVERY pane so the browser default (scrolling the
			// last-clicked scrollable — usually the thread list) can never fire: the
			// list must only ever scroll by cursor movement. In the reader it pages
			// the message (Shift+Space pages back, classic mail-client style); in the
			// folder rail it's a deliberate no-op.
			{ keys: 'Space', description: 'Select & next / scroll reader', group: 'Select', context: 'list', handler: (e) => {
				if (focus.is('reading')) scrollReading((e.shiftKey ? -1 : 1) * (readingEl?.clientHeight ?? 600) * 0.9);
				else if (focus.is('list')) toggleSelectAndAdvance();
			} },
			{ keys: 'Shift+ArrowDown', description: 'Select down', group: 'Select', context: 'list', when: inList, handler: () => nav('line', 1, true) },
			{ keys: 'Shift+ArrowUp', description: 'Select up', group: 'Select', context: 'list', when: inList, handler: () => nav('line', -1, true) },
			{ keys: 'Ctrl+Shift+ArrowDown', description: 'Select down ×5', group: 'Select', context: 'list', when: inList, handler: () => nav('jump', 1, true) },
			{ keys: 'Ctrl+Shift+ArrowUp', description: 'Select up ×5', group: 'Select', context: 'list', when: inList, handler: () => nav('jump', -1, true) },
			{ keys: 'Shift+PageDown', description: 'Select page down', group: 'Select', context: 'list', when: inList, handler: () => nav('page', 1, true) },
			{ keys: 'Shift+PageUp', description: 'Select page up', group: 'Select', context: 'list', when: inList, handler: () => nav('page', -1, true) },
			{ keys: 'Shift+Home', description: 'Select to top', group: 'Select', context: 'list', when: inList, handler: () => navEdge('top', true) },
			{ keys: 'Shift+End', description: 'Select to bottom', group: 'Select', context: 'list', when: inList, handler: () => navEdge('bottom', true) },
			{ keys: 'J', description: 'Next thread / select down', group: 'Select', context: 'list', when: listOrReading, handler: () => (focus.is('reading') ? stepThread(1) : selectAndMove(1)) },
			{ keys: 'K', description: 'Prev thread / select up', group: 'Select', context: 'list', when: listOrReading, handler: () => (focus.is('reading') ? stepThread(-1) : selectAndMove(-1)) },
			// Actions — operate on the selection (or cursor) from any pane.
			{ keys: 'a', description: 'Archive / Unarchive', group: 'Actions', context: 'list', handler: toggleArchive },
			{ keys: 'd', description: 'Trash', group: 'Actions', context: 'list', handler: () => act('trash') },
			{ keys: 'D', description: 'Delete forever', group: 'Actions', context: 'list', handler: askDelete },
			{ keys: 's', description: 'Toggle star', group: 'Actions', context: 'list', handler: () => act(starTarget()) },
			{ keys: 'u', description: 'Toggle read/unread', group: 'Actions', context: 'list', handler: () => act(readTarget()) },
			{ keys: '!', description: 'Mark spam', group: 'Actions', context: 'list', handler: () => act('spam') },
			{ keys: 'v', description: 'Move to…', group: 'Actions', context: 'list', handler: openMove },
			{ keys: 'm', description: 'Move to…', group: 'Actions', context: 'list', handler: openMove },
			{ keys: 'z', description: 'Snooze… (z z default, z 1–7 presets, z 7 until they reply)', group: 'Actions', context: 'list', handler: () => openSnooze() },
			{ keys: 'e', description: 'Archive / Unarchive', group: 'Actions', context: 'list', handler: toggleArchive },
			{ keys: 'U', description: 'Unsubscribe', group: 'Actions', context: 'list', handler: () => void unsubscribeCursor() },
			{ keys: 'A', description: 'Assign to me / unassign (team)', group: 'Team', context: 'list', handler: toggleAssignMe },
			{ keys: 'C', description: 'Add a note (shared in a team)', group: 'Actions', context: 'list', handler: focusNote },
			{ keys: 'r', description: 'Reply', group: 'Actions', context: 'list', handler: () => reply('reply') },
			{ keys: 'R', description: 'Reply all', group: 'Actions', context: 'list', handler: () => reply('reply_all') },
			{ keys: 'w', description: 'Forward', group: 'Actions', context: 'list', handler: () => reply('forward') },
			// Yank (copy) chords — work from the list and the reader alike; pressing
			// `y` alone shows the which-key hint listing these.
			{ keys: 'y y', description: 'Copy sender address', group: 'Copy', context: 'list', when: listOrReading, handler: () => yank('sender') },
			{ keys: 'y f', description: 'Copy sender address', group: 'Copy', context: 'list', when: listOrReading, handler: () => yank('sender') },
			{ keys: 'y s', description: 'Copy subject', group: 'Copy', context: 'list', when: listOrReading, handler: () => yank('subject') },
			{ keys: 'y b', description: 'Copy body text', group: 'Copy', context: 'list', when: listOrReading, handler: () => yank('body') },
			{ keys: 'y a', description: 'Copy attachment', group: 'Copy', context: 'list', when: listOrReading, handler: () => yank('attachment') },
			{ keys: 'y l', description: 'Copy link to conversation', group: 'Copy', context: 'list', when: listOrReading, handler: () => yank('link') },
			{ keys: '/', description: 'Search', group: 'Find', context: 'list', handler: startSearch },
			{ keys: 'f', description: 'Filter loaded list', group: 'Find', context: 'list', handler: startFilter },
			{ keys: 'Escape', description: 'Close / clear', group: 'Panes', context: 'list', global: true, handler: () => {
				if (confirmingDelete) confirmingDelete = false;
				else if (moving) moving = false;
				else if (snoozing) snoozing = false;
				else if (searching) endSearch();
				else if (filtering) endFilter();
				else if (selected.size) clearSelection();
				else if (newMessage) { newMessage = null; focus.set('list'); }
				else if (openId) { openId = null; focus.set('list'); }
				else focus.set('list');
			} },
		]);
		return () => {
			off();
			kb.popContext('list');
			clearCommit();
		};
	});
</script>

<svelte:head><title>{title} · Mail</title></svelte:head>

<section
	class="list-pane pane"
	class:active={focus.is('list')}
	onmousedowncapture={() => focus.set('list')}>
	<header class="list-head">
		{#if searching}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="searchbar" bind:this={searchbarEl} onkeydown={onSearchKeydown}>
				<span class="search-icon" aria-hidden="true"><Icon name="search" size={16} /></span>
				<Input
					bind:value={searchTerm}
					dense
					clearable
					class="findbar-input"
					placeholder="Search {searchScope === 'all' ? 'all mail' : title}…" />
				<button class="scope" onclick={() => (searchScope = searchScope === 'folder' ? 'all' : 'folder')}>
					<kbd class="d-only">Tab</kbd>
					{searchScope === 'all' ? 'All mail' : 'This folder'}
				</button>
			</div>
		{:else}
			<button class="iconbtn m-only" onclick={() => drawer.open()} aria-label="Folders">
				<Icon name="menu" size={20} />
			</button>
			<h1>{title}</h1>
			{#if selected.size}
				<span class="selcount">{selected.size} selected</span>
			{/if}
			{#if connection.offline}
				<span class="offline m-only">Offline</span>
			{/if}
			<!-- Hidden until the list has answered: a "0" while loading read as
			     an empty folder. Desktop only — the phone header has no room for
			     an unlabelled number. -->
			{#if results.status !== 'loading'}
				<span
					class="count d-only"
					title="{listCount} {listCount === 1 ? 'conversation' : 'conversations'}"
					>{listCount}</span>
			{/if}
			<button class="iconbtn m-only" onclick={startSearch} aria-label="Search">
				<Icon name="search" size={20} />
			</button>
		{/if}
	</header>

	<!-- Mobile contextual selection bar: long-press starts a selection, taps grow
	     it, and the batch actions live here (the keyboard's a/d/u/s equivalents). -->
	{#if selected.size}
		<div class="selbar" role="toolbar" aria-label="Selection actions">
			<button class="iconbtn" onclick={clearSelection} aria-label="Clear selection">
				<Icon name="x" size={20} />
			</button>
			<span class="selbar-count">{selected.size} selected</span>
			<button class="iconbtn" onclick={() => act(readTarget())} aria-label="Toggle read">
				<Icon name="mail-open" size={20} />
			</button>
			<button class="iconbtn" onclick={() => act(starTarget())} aria-label="Toggle star">
				<Icon name="star" size={20} />
			</button>
			<button class="iconbtn" onclick={toggleArchive} aria-label="Archive">
				<Icon name="archive" size={20} />
			</button>
			<button class="iconbtn" onclick={() => act('trash')} aria-label="Trash">
				<Icon name="trash" size={20} />
			</button>
		</div>
	{/if}

	{#if filtering}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="filterbar" bind:this={filterbarEl} onkeydown={onFilterKeydown}>
			<span class="filter-icon" aria-hidden="true"><Icon name="filter" size={16} /></span>
			<Input
				bind:value={filterText}
				dense
				clearable
				class="findbar-input"
				placeholder="Filter loaded conversations…" />
		</div>
	{/if}

	{#if confirmingDelete}
		<div class="bar danger" class:over-reader={!!openId} role="alertdialog" aria-label="Confirm delete">
			<span class="bar-msg">Delete {targets().length} forever? This can't be undone.</span>
			<Button size="0" error onclick={confirmDelete}><kbd class="d-only">↵</kbd> Delete</Button>
			<Button size="0" transparent onclick={() => (confirmingDelete = false)}
				><kbd class="d-only">Esc</kbd><span class="m-only">Cancel</span></Button>
		</div>
	{/if}
	{#if moving}
		<div class="bar move" class:over-reader={!!openId} role="menu" aria-label="Move to folder">
			<span class="bar-msg">Move {targets().length} to</span>
			{#each MOVE_FOLDERS as f}
				<Button size="0" outline onclick={() => moveTo(f)}>{f[0].toUpperCase() + f.slice(1)}</Button>
			{/each}
			<Button size="0" transparent class="bar-cancel" onclick={() => (moving = false)}
				><kbd class="d-only">Esc</kbd><span class="m-only">Cancel</span></Button>
		</div>
	{/if}
	{#if snoozing}
		<SnoozeChordMenu
			count={targets().length}
			anchor={snoozeAnchor}
			onPick={snoozeUntil}
			onClose={() => (snoozing = false)} />
	{/if}

	<div class="list-body" class:stale={searchStale}>
		<ThreadList
			docs={docs}
			{cursor}
			{selected}
			{density}
			view={showing_search ? 'search' : view}
			failed={search_failed}
			celebrate={clearedByAction}
			hasDraft={(t) => ((t.draft_by as string[] | null | undefined) ?? []).includes(mailboxes.me)}
			assigneeOf={(t) => {
				const mb = mailboxes.forThread(String(t.id));
				return mb.kind === 'team' ? mailboxes.nameOf(mb, t.assignee_id) : undefined;
			}}
			leaving={actions.leaving}
			loading={results.status === 'loading' || (docs.length === 0 && (!settled || searchStale || !db.synced))}
			onOpen={(i) => {
				cursor = i;
				// A click opens the thread but the keyboard stays in the list (the
				// pane's mousedown-capture set it) — only ↵/→/l move into the reader.
				openCursor();
			}}
			onCursor={(i) => {
				cursor = i;
				anchor = null;
				focus.set('list');
				previewCursor();
			}}
			onToggleSelect={(i) => {
				cursor = i;
				toggleSelect();
			}}
			onSelectTo={selectTo}
			onRows={(n) => (listRows = n)}
			onNearEnd={() => {
				if (unloaded && !listLoading) loadMore();
			}}
			selecting={isMobile.current && selected.size > 0}
			onLongPress={(i) => {
				cursor = i;
				anchor = null;
				toggleSelect();
			}}
			onSwipe={(i, dir) => {
				const t = docs[i];
				if (!t) return;
				// Swipes earn the exit slide (the gesture set the row in motion);
				// keyboard/toolbar actions skip it so the next thread appears instantly.
				const opts = { animate: true, threads: [t] };
				if (dir === 'read') void act((t.unread_count ?? 0) > 0 ? 'read' : 'unread', opts);
				else if (t.folder === 'archive') void act('move', { ...opts, folder: 'inbox' });
				else void act('archive', opts);
			}} />
	</div>
</section>

<div
	class="reading-pane pane quiet-scroll"
	class:active={focus.is('reading')}
	class:mobile-open={!!openId}
	bind:this={readingEl}
	onmousedowncapture={() => (openId || newMessage) && focus.set('reading')}>
	{#if newMessage && NewCompose}
		<!-- A new message is written where mail is read. Leaving it (Esc, opening a
		     thread) keeps it in Drafts. -->
		<section class="new-message">
			<header><h1>New message</h1></header>
			{#key newMessage.key}
				<NewCompose
					{db}
					init={newMessage.init}
					variant="inline"
					announceSave
					onClose={() => {
						newMessage = null;
						focus.set('list');
					}} />
			{/key}
		</section>
	{/if}
	{#each [0, 1] as const as i (i)}
		{@const slotId = slots[i]}
		{@const slotDoc = slotThread(slotId)}
		{@const slotMailbox = mailboxes.forThread(slotId)}
		<div
			class="reader-slot"
			class:staged={i !== shownSlot || !!newMessage}
			aria-hidden={i !== shownSlot || !!newMessage}>
			<!-- A reader's queries are bound to the database it mounted with, so a slot
			     moving between mailboxes (personal ↔ team) gets a fresh reader. -->
			{#key slotMailbox.org_id}
			<ReadingPane
				db={slotMailbox.db}
				org={slotMailbox.org}
				threadId={slotId}
				previewThread={slotDoc}
				folder={(slotDoc?.folder as string | undefined) ?? null}
				markReadActive={focus.is('reading') || (focus.is('list') && slotId !== autoOpened)}
				holdSkeleton={i === shownSlot && skeletonHeld}
				onScreen={i === shownSlot && !newMessage}
				onReady={(id) => onSlotReady(i, id)}
				onDocs={(m) => {
					// Reply/forward act on the thread you've moved to, staged or shown.
					if (slotId === openId) openMessages = m;
				}}
				onReply={reply}
				onAct={act}
				onSnooze={openSnooze}
				onMove={openMove}
				onBack={() => {
					commit(null);
					focus.set('list');
				}}
				onAssign={slotMailbox.kind === 'team' && slotDoc ? (id) => assignThreads([slotDoc], id) : undefined}
				reply={inlineReply && inlineReply.thread_id === slotId ? inlineReply : null}
				onReplyClosed={() => (inlineReply = null)}
				{focusRequest} />
			{/key}
		</div>
	{/each}
</div>

<!-- Mobile reader action bar: thumb-reachable stand-ins for r/R/w/a/d and [/],
     with the rest of the desktop toolbar behind ⋯. -->
{#if openId}
	<div class="reader-bar" role="toolbar" aria-label="Conversation actions">
		<button class="iconbtn" onclick={() => stepThread(-1)} aria-label="Previous conversation">
			<Icon name="chevron-left" size={22} />
		</button>
		<button class="iconbtn" onclick={() => reply('reply')} aria-label="Reply">
			<Icon name="reply" size={22} />
		</button>
		<button class="iconbtn" onclick={() => reply('reply_all')} aria-label="Reply all">
			<Icon name="reply-all" size={22} />
		</button>
		<button class="iconbtn" onclick={() => reply('forward')} aria-label="Forward">
			<Icon name="forward" size={22} />
		</button>
		<button class="iconbtn" onclick={toggleArchive} aria-label={openThread?.folder === 'archive' ? 'Unarchive' : 'Archive'}>
			<Icon name={openThread?.folder === 'archive' ? 'inbox' : 'archive'} size={22} />
		</button>
		<button class="iconbtn" onclick={() => act('trash')} aria-label="Trash">
			<Icon name="trash" size={22} />
		</button>
		<Button
			icon
			transparent
			class="reader-more"
			aria-label="More actions"
			popover_placement="top-end"
			popover_close_on_inside_click>
			<Icon name="more-horizontal" size={22} />
			{#snippet menu()}
				<List>
					<ListItem onclick={() => openSnooze()}>
						<span class="more-row"><Icon name="clock" size={18} />Snooze</span>
					</ListItem>
					<ListItem onclick={openMove}>
						<span class="more-row"><Icon name="folder-input" size={18} />Move to…</span>
					</ListItem>
					<ListItem onclick={markUnreadAndLeave}>
						<span class="more-row"><Icon name="mail" size={18} />Mark unread</span>
					</ListItem>
					<ListItem onclick={() => act('spam')}>
						<span class="more-row"><Icon name="ban" size={18} />Report spam</span>
					</ListItem>
				</List>
			{/snippet}
		</Button>
		<button class="iconbtn" onclick={() => stepThread(1)} aria-label="Next conversation">
			<Icon name="chevron-right" size={22} />
		</button>
	</div>
{/if}

<style>
	/* --- The pane-focus signature: the active column lifts and grows a top
	   accent rule so yazi ←/→ movement is unmistakable, while inactive panes
	   stay calm. --- */
	.pane {
		position: relative;
		transition:
			background-color var(--duration-fast, 120ms) var(--ease-out, ease),
			--dm-scroll-thumb 300ms;
	}
	.pane::before {
		content: '';
		position: absolute;
		inset: 0 0 auto 0;
		height: 2px;
		background: var(--color-primary);
		opacity: 0;
		transition: opacity var(--duration-fast, 120ms) var(--ease-out, ease);
		z-index: 2;
	}
	.pane.active::before {
		opacity: 1;
	}
	.pane.active {
		background: var(--dm-focus-tint);
	}
	/* One live cursor at a time (vim-split style): when the list pane doesn't
	   hold focus, its cursor row dims to a ghost bar so "where am I" always has
	   exactly one answer. */
	.pane:not(.active) :global(.row.cursor) {
		background: transparent;
		box-shadow: inset 3px 0 0 color-mix(in oklab, var(--dm-cursor-bar) 35%, transparent);
	}

	.list-pane {
		width: 400px;
		flex-shrink: 0;
		border-right: 1px solid var(--color-border);
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}
	.list-head {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-2) var(--space-3);
		border-bottom: 1px solid var(--color-border);
		min-height: 52px;
	}
	.list-head h1 {
		font-size: var(--font-size-2);
		font-weight: var(--font-weight-semibold, 600);
		letter-spacing: -0.01em;
		margin: 0;
		flex: 1;
	}
	.selcount {
		font-size: var(--font-size-00);
		font-weight: var(--font-weight-medium, 500);
		color: var(--color-primary);
		background: var(--dm-accent-soft);
		padding: 2px var(--space-2);
		border-radius: var(--radius-cap, 99px);
	}
	.count {
		color: var(--color-text-disabled);
		font-variant-numeric: tabular-nums;
		font-size: var(--font-size-0);
	}
	.searchbar,
	.filterbar {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		width: 100%;
	}
	.search-icon,
	.filter-icon {
		display: inline-flex;
		align-items: center;
		color: var(--color-text-disabled);
		flex-shrink: 0;
	}
	.searchbar :global(.findbar-input),
	.filterbar :global(.findbar-input) {
		flex: 1;
		min-width: 0;
	}
	.filterbar {
		padding: var(--space-1) var(--space-3) var(--space-2);
		border-bottom: 1px solid var(--color-border);
	}
	.scope {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: var(--font-size-00);
		color: var(--color-text-disabled);
		background: none;
		border: none;
		cursor: pointer;
		white-space: nowrap;
	}
	.bar {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-2) var(--space-3);
		border-bottom: 1px solid var(--color-border);
		background: var(--color-bg-2);
		font-size: var(--font-size-0);
		flex-wrap: wrap;
	}
	.bar-msg {
		flex: 1;
		min-width: 0;
	}
	.bar.danger {
		background: var(--color-error-bg, color-mix(in oklab, var(--color-error) 12%, var(--color-bg-2)));
		color: var(--color-error-text, inherit);
	}
	.bar kbd {
		font-family: var(--font-mono);
		font-size: 0.85em;
		opacity: 0.9;
		margin-right: 3px;
	}
	.list-body {
		flex: 1;
		min-height: 0;
		transition: opacity 200ms var(--ease-out, ease);
	}
	/* Results for an earlier search fade back while the new one runs; the delay
	   keeps a quick answer from flickering. */
	.list-body.stale {
		opacity: 0.55;
		transition-delay: 120ms;
	}
	.reading-pane {
		position: relative;
		flex: 1;
		min-width: 0;
		overflow-y: auto;
		overscroll-behavior-y: contain;
	}
	.reader-slot {
		min-height: 100%;
	}
	/* Same column and title as a conversation, so writing reads like reading. */
	.new-message {
		max-width: 76ch;
		margin: 0 auto;
		padding: var(--space-4) var(--space-5) var(--space-6);
		h1 {
			margin: 0 0 var(--space-3);
			font-size: var(--font-size-3);
			font-weight: var(--font-weight-semibold, 600);
			letter-spacing: -0.01em;
			line-height: 1.25;
		}
	}
	/* The incoming thread: full size (so its body frame lays out and measures
	   exactly as it will on screen) but invisible, inert, and clipped so it
	   adds nothing to the pane's scroll height. */
	.reader-slot.staged {
		position: absolute;
		inset: 0;
		overflow: hidden;
		visibility: hidden;
		pointer-events: none;
	}

	/* Shared touch-target icon button (header, selection bar, reader bar). */
	.iconbtn {
		display: grid;
		place-items: center;
		width: 42px;
		height: 42px;
		border: none;
		border-radius: var(--radius-md);
		background: none;
		color: var(--color-text-muted, var(--color-text-disabled));
		cursor: pointer;
		flex-shrink: 0;
	}
	.iconbtn:active {
		background: var(--color-bg-3);
	}
	.more-row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
	}
	/* Mobile-only chrome: hidden wherever the keyboard is the interface. */
	.m-only,
	.selbar,
	.reader-bar {
		display: none;
	}
	.offline {
		font-size: var(--font-size-00);
		font-weight: var(--font-weight-semibold, 600);
		color: var(--color-warning, #b25d09);
	}

	@media (max-width: 767px) {
		.list-pane {
			width: 100%;
			border-right: none;
		}
		.m-only {
			display: grid;
		}
		span.m-only {
			display: inline;
		}
		.d-only {
			display: none;
		}
		.list-head {
			padding-top: calc(var(--space-2) + env(safe-area-inset-top));
		}
		/* Contextual selection bar (long-press → select → batch actions). */
		.selbar {
			display: flex;
			align-items: center;
			gap: var(--space-1);
			padding: var(--space-1) var(--space-2);
			border-bottom: 1px solid var(--color-border);
			background: var(--dm-accent-soft);
		}
		.selbar-count {
			flex: 1;
			min-width: 0;
			font-size: var(--font-size-0);
			font-weight: var(--font-weight-medium, 500);
			color: var(--color-primary);
		}
		/* The reader is its own screen: fixed over the list, opaque, above the FAB
		   (z 90) and below the drawer (z 400) / modals (401+). */
		.reading-pane {
			display: none;
		}
		.reading-pane.mobile-open {
			display: block;
			position: fixed;
			inset: 0;
			z-index: 120;
			background: var(--color-bg-1);
			padding-top: env(safe-area-inset-top);
			/* Keep the last message clear of the fixed action bar below. */
			padding-bottom: calc(56px + env(safe-area-inset-bottom));
		}
		/* Writing a reply: the keyboard needs the room more than the action bar. */
		.reading-pane:has(:global(.compose.inline:focus-within)) ~ .reader-bar {
			display: none;
		}
		.reader-bar {
			display: flex;
			align-items: center;
			justify-content: space-between;
			position: fixed;
			inset: auto 0 0 0;
			z-index: 130;
			height: calc(56px + env(safe-area-inset-bottom));
			padding: 0 var(--space-2) env(safe-area-inset-bottom);
			background: var(--color-bg-2);
			border-top: 1px solid var(--color-border);
			.iconbtn,
			:global(.reader-more) {
				flex: 0 1 42px;
				min-width: 0;
			}
			:global(.button.reader-more) {
				--color-text: var(--color-text-muted, var(--color-text-disabled));
			}
		}
		/* The move and delete questions sit at the bottom, by the thumb, and over
		   the reader when that's what they are about. */
		.bar {
			position: fixed;
			inset: auto 0 0 0;
			z-index: 140;
			padding-bottom: calc(var(--space-2) + env(safe-area-inset-bottom));
			border-bottom: none;
			border-top: 1px solid var(--color-border);
			&.over-reader {
				bottom: calc(56px + env(safe-area-inset-bottom));
				padding-bottom: var(--space-2);
			}
			/* What it does and the way out on top, the folders sharing the row under it. */
			&.move {
				.bar-msg {
					order: -2;
					flex-basis: calc(100% - 140px);
				}
				:global(.button) {
					flex: 1 0 auto;
				}
				:global(.bar-cancel) {
					order: -1;
					flex: none;
				}
			}
		}
		/* iOS zooms any focused input under 16px — pin the find bars above it. */
		.searchbar :global(.findbar-input input),
		.filterbar :global(.findbar-input input) {
			font-size: 16px;
		}
	}
</style>
