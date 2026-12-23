<script lang="ts">
	import { getContext, onDestroy, tick, untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { Avatar, Button, Expand, List, ListItem, toast } from '@delightstack/components';
	import { slide } from 'svelte/transition';
	import { ripple } from '@delightstack/utilities';
	import Icon from './Icon.svelte';
	import Hint from './Hint.svelte';
	import Sender from './Sender.svelte';
	import { verifiedAvatarUrl } from '#lib/mail/avatar.svelte.ts';
	import type { MailDatabaseClient } from '#lib/clients.ts';
	import type { Message, Thread, ThreadEvent } from '#lib/schema.ts';
	import { useMailboxes } from '#lib/mail/mailboxes.svelte.ts';
	import NoteComposer from './NoteComposer.svelte';
	import InviteCard from './InviteCard.svelte';
	import { partstatOfSubject } from '#lib/mail/ics.ts';
	import type { ThreadActionName } from '#lib/mail/actions.ts';
	import {
		threadSenderLabel,
		threadParticipants,
		parseParticipantText,
	} from '#lib/mail/participants.ts';
	import { useScope } from '#lib/mail/scope.svelte.ts';
	import { warmMessages, rememberMessages } from '#lib/mail/warm-threads.ts';
	import { storedFiles, type StoredFile } from '#lib/mail/stored-files.ts';
	import MessageBody from './MessageBody.svelte';
	import { orgHeaders, withOrg } from '#lib/mail/org-url.ts';
	import type { ComposeInit } from './Compose.svelte';
	import {
		isDismissed,
		noteSettling,
		recalledDraft,
		rememberDraft,
		settled,
	} from '#lib/mail/draft-memory.svelte.ts';
	import { fmtSendTime } from '#lib/mail/schedule-send.ts';
	import type { UndoneSend } from '#lib/mailbox-rpc.ts';

	const scope = useScope();

	interface Props {
		db: MailDatabaseClient;
		/** The team mailbox `db` belongs to; undefined for the personal one. */
		org?: string;
		threadId: string | null;
		/** The thread under the list cursor, from the already-loaded list docs. Drives
		 *  an INSTANT header/snippet on every cursor move (yazi-style): the reader
		 *  repaints from in-memory data immediately, while the heavier message query +
		 *  body iframe (keyed on `threadId`) only fire once the cursor settles. */
		previewThread?: Thread | null;
		/** The open thread's folder — drives the Archive ↔ Unarchive toggle. */
		folder?: string | null;
		/** Whether the user is actually engaging with mail (focus in the list or
		 *  reading pane). Marking-read is gated on this so browsing folders from
		 *  the rail — which previews each folder's top thread — never silently
		 *  reads mail. */
		markReadActive?: boolean;
		/** Surfaces the loaded messages of the open thread so the page can reply/
		 *  forward from data already in hand — no extra round-trip that could hang. */
		onDocs?: (messages: Message[]) => void;
		/** Reply/forward; `message_id` answers that message instead of the latest. */
		onReply?: (kind: 'reply' | 'reply_all' | 'forward', message_id?: string) => void;
		onAct?: (action: ThreadActionName, opts?: { folder?: string }) => void;
		/** Open the page's snooze chord menu for this thread (hung off `anchor`,
		 *  the button that asked, when there is one). */
		onSnooze?: (anchor?: HTMLElement) => void;
		/** Open the page's "Move to…" picker for this thread. */
		onMove?: () => void;
		/** Mobile: the reader is a full-screen push — this closes it (back arrow). */
		onBack?: () => void;
		/**
		 * Called when this thread is fully on screen: messages rendered and the
		 * expanded body painted. The page renders an incoming thread in a hidden
		 * slot and swaps it in on this signal, so switching never shows a
		 * half-loaded reader.
		 */
		onReady?: (threadId: string) => void;
		/**
		 * Keep showing the skeleton even if the thread is ready. Set by the page
		 * so a skeleton, once shown, stays long enough to read as deliberate
		 * loading UI rather than a flash. The real content keeps loading (hidden)
		 * underneath, so it appears complete when the skeleton lifts.
		 */
		holdSkeleton?: boolean;
		/** Whether this reader is the one on screen (the page keeps a hidden one
		 *  for the incoming thread). Only the visible one marks mail read. */
		onScreen?: boolean;
		/** Assign the thread (team conversations): a member id, or null to unassign. */
		onAssign?: (assignee_id: string | null) => void;
		/** A reply just started here (r / R / w, or an undone send coming back):
		 *  shown inline at the end of the conversation. */
		reply?: { key: string; init: ComposeInit } | null;
		/** That reply's composer closed (sent, discarded, popped out). */
		onReplyClosed?: () => void;
		/** Bumped by the page to put the keyboard in the reply (or note) at the
		 *  end of the conversation. */
		focusRequest?: { kind: 'reply' | 'note'; n: number } | null;
	}
	const {
		db,
		org,
		threadId,
		previewThread = null,
		folder = null,
		markReadActive = true,
		onDocs,
		onReply,
		onAct,
		onSnooze,
		onMove,
		onBack,
		onReady,
		holdSkeleton = false,
		onScreen = true,
		onAssign,
		reply = null,
		onReplyClosed,
		focusRequest = null,
	}: Props = $props();

	// --- team conversations: timeline, assignment, presence ---
	const mailboxes = useMailboxes();
	/** The team mailbox this thread lives in; undefined in the personal one. */
	const team = $derived(org ? mailboxes.byOrg(org) : undefined);
	const members = $derived(mailboxes.members(team));
	const assignee = $derived(
		team ? (previewThread?.assignee_id as string | null | undefined) ?? null : null,
	);
	const assigneeName = $derived(mailboxes.nameOf(team, assignee));
	const here = $derived(mailboxes.presenceOn(team, threadId));

	// Comments and activity, shown between the messages by time.
	const events = db.list(
		'thread_event',
		() =>
			threadId
				? {
						where: { thread_id: { eq: threadId } },
						order: [{ field: 'at', direction: 'ASC' }],
						limit: 500,
					}
				: { where: { thread_id: { eq: '__none__' } }, limit: 1 },
		{ debounce: 0 },
	);
	const timeline = $derived(
		threadId
			? ((events.items ?? []) as ThreadEvent[]).filter((e) => String(e.thread_id) === threadId)
			: [],
	);

	// Tell teammates which conversation is on screen here.
	$effect(() => {
		const mb = team;
		const tid = threadId;
		if (!mb || !tid || !onScreen) return;
		untrack(() => mailboxes.setViewing(mb, tid));
		return () => mailboxes.setViewing(mb, null);
	});

	function eventLine(e: ThreadEvent): string {
		const who = e.actor_id === mailboxes.me ? 'You' : e.actor_name || 'Someone';
		const target =
			e.target_id === mailboxes.me ? 'you' : e.target_id === e.actor_id ? 'themselves' : e.target_name;
		switch (e.kind) {
			case 'assigned':
				return e.target_id === e.actor_id && e.actor_id === mailboxes.me
					? 'You took this'
					: `${who} assigned this to ${target ?? 'someone'}`;
			case 'unassigned':
				return `${who} unassigned this`;
			case 'archived':
				return `${who} archived this`;
			case 'reopened':
				return `${who} moved this to the inbox`;
			case 'snoozed':
				return `${who} snoozed this`;
			case 'trashed':
				return `${who} deleted this`;
			case 'spam':
				return `${who} marked this as spam`;
			default:
				return who;
		}
	}
	async function deleteComment(e: ThreadEvent) {
		try {
			await db.delete('thread_event', String(e.id));
		} catch (err) {
			toast((err as Error).message || 'Couldn’t delete the comment.');
		}
	}

	// Reactive query function — the search re-queries when the open thread changes.
	// debounce 0: the library's default 150ms quiet window is for typing; here
	// every step through the list must answer at once (the page already settles
	// held-key scrolling before it changes threadId).
	const messages = db.list(
		'message',
		() => ({
			where: { thread_id: { eq: threadId ?? '' } },
			order: [{ field: 'date', direction: 'ASC' }],
			limit: 200,
		}),
		{ debounce: 0 },
	);

	// Server fallback for the open thread. In client search mode the reactive
	// query above only sees the locally-synced window — a thread older than the
	// backfill's progress answers EMPTY even though it exists, so the reader sat
	// on its skeleton forever ("the body sometimes doesn't load"). When the local
	// query settles empty, fetch the thread's messages from the server one-shot.
	let fallbackDocs = $state<Message[]>([]);
	let fallbackThread = $state<string | null>(null);
	$effect(() => {
		// Read the reactive handle UNCONDITIONALLY, before any early return. This
		// effect is the handle's one lifetime-long subscriber: every other reader
		// (the template, `docs`) is conditional on threadId, and a handle whose
		// readers all bail while threadId is null loses its live subscription —
		// the reactive query then never re-runs when threadId changes and the
		// reader sits on its skeleton forever (the 2026-08-18 "previews stopped
		// loading" regression).
		const status = messages.status;
		const items = (messages.items ?? []).length;
		// Same lifeline for the attachment handle: its only other reader (the
		// chips markup) vanishes whenever the skeleton shows.
		void attachmentDocs.status;
		void events.status;
		const tid = threadId;
		if (!tid || status === 'loading' || status === 'refreshing') return;
		if (items > 0) return;
		if (untrack(() => fallbackThread) === tid) return;
		untrack(() => {
			fallbackThread = tid;
			fallbackDocs = [];
			void loadFallback(tid);
		});
	});
	async function loadFallback(tid: string) {
		try {
			const res = (await db
				.list('message', {
					where: { thread_id: { eq: tid } },
					order: [{ field: 'date', direction: 'ASC' }],
					sparse: false,
					limit: 200,
				} as never)
				.load()) as unknown as { hits?: Array<{ document?: Message }> };
			const rows = (res.hits ?? [])
				.map((h) => h.document)
				.filter((m): m is Message => m != null);
			// The user may have moved on while the fetch was in flight.
			if (fallbackThread === tid) fallbackDocs = rows;
		} catch {
			/* offline / server error — the skeleton stays, same as before */
		}
	}

	/** Every row of the open thread, unsent drafts included. */
	const allDocs = $derived.by(() => {
		if (!threadId) return [];
		const local = (messages.items ?? []) as Message[];
		// The live handle still holds the PREVIOUS thread's rows for a moment
		// after threadId changes — only trust it once it answers for this thread.
		if (local.length && String(local[0].thread_id) === String(threadId)) return local;
		// A warmed thread (a list neighbour) renders from memory immediately; the
		// live query replaces it a moment later with the same rows.
		const warm = warmMessages(String(threadId));
		if (warm?.length) return warm;
		return fallbackThread === threadId ? fallbackDocs : [];
	});
	/** The conversation's mail. Unsent drafts aren't mail yet: yours opens in the
	 *  composer at the end, a teammate's shows as a line saying they're writing. */
	const docs = $derived(allDocs.filter((m) => !m.is_draft));
	// Whatever the reader loads becomes warm, so going back to it is instant too.
	$effect(() => {
		const local = (messages.items ?? []) as Message[];
		if (local.length) untrack(() => rememberMessages(String(local[0].thread_id), local));
	});

	// Attachment chips for every message in the open thread (one live query;
	// filename/mime/size are all in the local index so this renders instantly,
	// offline included). `GET /api/attachments/:id` serves the bytes.
	interface AttachmentDoc {
		id: string;
		message_id: string;
		filename?: string;
		mime_type?: string;
		size_bytes?: number;
	}
	const attachmentDocs = db.list(
		'attachment',
		() => ({
			where: {
				message_id: { in: docs.length ? docs.map((m) => String(m.id)) : ['__none__'] },
			},
			limit: 100,
		}),
		{ debounce: 0 },
	);
	// Stop both handles with the pane: left to their own microtask teardown, their
	// query effects run once more against this component's destroyed props.
	onDestroy(() => {
		messages.destroy();
		attachmentDocs.destroy();
	});
	const attachmentsFor = $derived.by(() => {
		const map = new Map<string, AttachmentDoc[]>();
		for (const a of (attachmentDocs.items ?? []) as unknown as AttachmentDoc[]) {
			const list = map.get(String(a.message_id)) ?? [];
			list.push(a);
			map.set(String(a.message_id), list);
		}
		return map;
	});
	/** A calendar invite (.ics), shown as an event card above the chips. */
	function isInvite(a: AttachmentDoc): boolean {
		const mime = (a.mime_type ?? '').toLowerCase();
		return mime.includes('calendar') || mime.includes('ics') || /\.ics$/i.test(a.filename ?? '');
	}
	/** The answer you last sent to an invite in this conversation, from its subject. */
	const inviteAnswer = $derived.by(() => {
		for (let i = docs.length - 1; i >= 0; i--) {
			const m = docs[i];
			// is_outbound isn't in the synced index rows; your own address is known.
			if (!m.is_outbound && !m.sent_by && !isSelf(whoEmail(m), m)) continue;
			const stat = partstatOfSubject(m.subject);
			if (stat) return stat;
		}
		return null;
	});
	function attIcon(mime?: string): 'image' | 'calendar' | 'file' {
		const m = (mime ?? '').toLowerCase();
		if (m.startsWith('image/')) return 'image';
		if (m.includes('calendar')) return 'calendar';
		return 'file';
	}
	function fmtSize(bytes?: number): string {
		const b = bytes ?? 0;
		if (b < 1024) return `${b} B`;
		if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
		return `${(b / (1024 * 1024)).toFixed(1)} MB`;
	}

	// --- AI triage receipt (threads triage filed out of the inbox) ---
	const FILED_FOLDERS = new Set(['quarantine', 'notifications', 'pitches']);
	// The audit row is the trust loop: the quarantine must say WHY something is
	// here, and offer the one-key way out ("never filter this sender").
	interface AiVerdict {
		category?: string;
		summary?: string;
		confidence?: number;
		/** The ai_review's model: a model id, or rule/builtin/inherit for code decisions. */
		model?: string;
	}
	let aiReview = $state<AiVerdict | null>(null);
	let reviewThread = $state<string | null>(null);
	$effect(() => {
		const tid = threadId;
		if (!tid || !FILED_FOLDERS.has(folder ?? '') || docs.length === 0) {
			if (untrack(() => aiReview)) aiReview = null;
			return;
		}
		if (untrack(() => reviewThread) === tid) return;
		const ids = docs.map((m) => String(m.id));
		untrack(() => {
			reviewThread = tid;
			void loadReview(ids);
		});
	});
	async function loadReview(ids: string[]) {
		try {
			const res = (await db
				.list('ai_review', {
					where: { message_id: { in: ids } },
					sparse: false,
					limit: 10,
				} as never)
				.load()) as unknown as {
				hits?: Array<{ document?: { verdict?: AiVerdict; model?: string } }>;
			};
			const rows = (res.hits ?? []).map((h) => h.document).filter(Boolean);
			const last = rows[rows.length - 1];
			aiReview = last?.verdict ? { ...last.verdict, model: last.model } : null;
		} catch {
			aiReview = null;
		}
	}
	async function neverFilterSender() {
		const m = docs.find((x) => !x.is_outbound) ?? docs[0];
		const from = m?.from?.email ?? parseParticipantText(m?.from_text)[0]?.email;
		if (!from) {
			toast('Could not determine the sender.');
			return;
		}
		try {
			await db.create('sender_rule', {
				matcher: { from_address: from.toLowerCase() },
				action: 'inbox',
				source: 'user',
			} as never);
			onAct?.('move', { folder: 'inbox' });
			toast(`${from} will always land in your inbox.`);
		} catch (e) {
			toast((e as Error).message);
		}
	}
	// Hand the loaded thread up to the page so reply/forward can act on messages
	// already in memory instead of issuing a fresh (possibly hanging) query.
	$effect(() => {
		onDocs?.(allDocs);
	});
	const latestDoc = $derived(docs.length ? docs[docs.length - 1] : null);
	const latestId = $derived(latestDoc?.id ?? null);
	/** Message ids whose body is undesigned mail — rendered without the card. */
	let bareBodies = $state<Record<string, boolean>>({});
	/** Bodies painted for the thread currently in this reader (MessageBody
	 *  `onReady`). Tagged with the thread: this reader instance is reused for
	 *  other threads, and a message painted on an earlier visit says nothing about
	 *  the fresh frame it gets when its thread comes back — trusting it swapped a
	 *  thread in a frame before its body painted. */
	let painted = $state<{ thread: string | null; ids: Record<string, boolean> }>({
		thread: null,
		ids: {},
	});
	function markPainted(message_id: string) {
		const thread = threadId ? String(threadId) : null;
		painted =
			painted.thread === thread
				? { thread, ids: { ...painted.ids, [message_id]: true } }
				: { thread, ids: { [message_id]: true } };
	}
	const subject = $derived((docs[0] ?? allDocs[0])?.subject || '(no subject)');
	const starred = $derived(docs.some((m) => m.is_starred));

	// --- instant preview gating (yazi-style) ---
	// `showMessages` = the loaded messages belong to the thread under the cursor, so
	// the real thread can render. Until then (fast scroll / still loading) the reader
	// keeps the SAME shell — subject, sender row, toolbar — and only the body swaps to
	// a shimmer skeleton, so holding ↑/↓ never shifts the layout, only its text.
	const loadedThreadId = $derived(allDocs.length ? String(allDocs[0].thread_id) : null);
	const ready = $derived(!!threadId && loadedThreadId === String(threadId));
	const showMessages = $derived(
		ready && (!previewThread || String(previewThread.id) === String(threadId)),
	);
	const headSubject = $derived(
		showMessages ? subject : previewThread?.subject || '(no subject)',
	);
	const headStarred = $derived(showMessages ? starred : !!previewThread?.starred);
	// Sender/date for the skeleton's message head — real data we already hold from the
	// list doc, so only the body content is unknown (and shimmers in).
	const previewFrom = $derived(
		threadSenderLabel(previewThread, {
			emails: scope.selfEmails,
			domains: scope.selfDomains,
		}) ||
			previewThread?.subject ||
			'(unknown)',
	);
	const previewDate = $derived(previewThread?.last_message_at ?? 0);

	// A standalone draft thread (every message is a draft) gets a read-only preview
	// instead of the normal reader; Enter/→ resumes it in the compose overlay.
	const draftMsg = $derived(docs.length === 0 && allDocs.length > 0 ? allDocs[0] : null);
	// Draft-ness is known from the thread's folder BEFORE its messages load, so the
	// draft shell (Continue editing / Discard) shows immediately too — no toolbar flip
	// between the skeleton and the loaded reader.
	const isDraft = $derived(
		showMessages ? !!draftMsg : previewThread?.folder === 'drafts',
	);

	// --- Writing back: the dock at the end of the conversation ---
	// Your reply is written right under the mail it answers (scroll up to reread
	// it), and a saved draft is simply there when you come back to the thread.
	const composeCtx = getContext<
		{ editing: () => { thread_id?: string; draft_id?: string } | null } | undefined
	>('mail:compose');
	/** Whose draft a row is: in a team each names its writer; a personal
	 *  mailbox only has yours. */
	function mine(m: Message): boolean {
		return !team || m.sent_by?.id === mailboxes.me;
	}
	/** Your unsent draft here (the newest, should there somehow be two). */
	const myDraft = $derived(
		showMessages ? (allDocs.findLast((m) => m.is_draft && mine(m)) ?? null) : null,
	);
	/** Teammates with an unsent reply here (live ones also show as presence). */
	const othersDrafting = $derived(
		team && showMessages
			? [
					...new Set(
						allDocs
							.filter((m) => m.is_draft && !mine(m))
							.map((m) => m.sent_by?.name || 'A teammate'),
					),
				]
			: [],
	);
	/** The compose dialog has this draft open (popped out): it isn't edited here too. */
	const poppedOut = $derived.by(() => {
		const e = composeCtx?.editing();
		if (!e || !threadId) return false;
		return (
			e.thread_id === String(threadId) || (!!myDraft && e.draft_id === String(myDraft.id))
		);
	});

	// The saved draft as a composer: its full row (the index carries no draft_doc,
	// recipients or threading), read once any composer that just closed on this
	// thread has finished saving it. What that composer last held wins when it's
	// newer than the row (its save failed, or hasn't synced back yet).
	let draftInit = $state<{ id: string; init: ComposeInit } | null>(null);
	let loadingDraft: string | null = null;
	$effect(() => {
		const m = myDraft;
		const tid = threadId ? String(threadId) : null;
		const replying = !!reply && String(reply.init.thread_id) === tid;
		if (!m || !tid || replying || poppedOut || isDismissed(String(m.id))) return;
		const id = String(m.id);
		if (untrack(() => draftInit)?.id === id || loadingDraft === id) return;
		loadingDraft = id;
		void loadDraftInit(id, tid, docs.length === 0).finally(() => {
			if (loadingDraft === id) loadingDraft = null;
		});
	});
	async function loadDraftInit(id: string, tid: string, standalone: boolean) {
		// A composer closing in this same update (leaving the thread, the dialog
		// closing) registers its last save as it tears down: let that happen first.
		await tick();
		await settled(tid);
		const memory = recalledDraft(id);
		let row: Message | null = null;
		try {
			// The thread's own mailbox, as the list knows it by now: a reader opened
			// from a bare ?t= link can still be bound to the personal one.
			const e = mailboxes.forThread(tid).db.entity('message', id);
			await e.load();
			row = e.loaded ? (e.value as Message) : null;
		} catch {
			/* offline — the remembered copy, if any, still opens */
		}
		if (String(threadId) !== tid || isDismissed(id) || (!row && !memory)) return;
		const row_at = (row as { updated_at?: number } | null)?.updated_at ?? 0;
		const draft_org = mailboxes.forThread(tid).org_id;
		if (memory && (!row || memory.at >= row_at)) {
			draftInit = { id, init: { ...memory.init, draft_id: id, draft_org } };
			return;
		}
		const r = row!;
		const attachments = r.attachment_count ? await draftAttachments(id, tid) : [];
		if (String(threadId) !== tid || isDismissed(id)) return;
		if (attachments.length < (r.attachment_count ?? 0)) {
			// Opened without its files, the draft's next save would drop them.
			toast('Couldn’t load this draft’s attachments. Check your connection and open it again.');
			return;
		}
		let bodyDoc: unknown;
		try {
			bodyDoc = r.draft_doc ? JSON.parse(r.draft_doc) : undefined;
		} catch {
			bodyDoc = undefined;
		}
		const addrs = (list: Message['to']) =>
			(list ?? []).map((a) => ({ name: a.name ?? undefined, email: a.email ?? undefined }));
		draftInit = {
			id,
			init: {
				// A draft in its own thread is a new message; in a conversation it
				// answers it (a forward carries no In-Reply-To).
				kind: standalone ? undefined : r.in_reply_to ? 'reply' : 'forward',
				to: addrs(r.to) as ComposeInit['to'],
				cc: addrs(r.cc) as ComposeInit['cc'],
				bcc: addrs(r.bcc) as ComposeInit['bcc'],
				attachments,
				subject: r.subject ?? '',
				bodyDoc,
				identity_email: r.identity_email ?? r.from?.email ?? undefined,
				in_reply_to: r.in_reply_to ?? undefined,
				references: (r.references ?? []).filter(
					(x): x is string => typeof x === 'string' && x.length > 0,
				),
				thread_id: standalone ? undefined : tid,
				draft_id: id,
				draft_org,
			},
		};
	}

	/** The files saved with a draft. The synced rows carry no storage key, which
	 *  sending them again needs, so this reads the full ones. */
	async function draftAttachments(id: string, tid: string) {
		const list = mailboxes
			.forThread(tid)
			.db.list('attachment', { where: { message_id: { eq: id } }, limit: 50, sparse: false } as never);
		try {
			const res = (await list.load()) as unknown as { hits?: Array<{ document?: StoredFile }> };
			return storedFiles(res.hits);
		} catch {
			return [];
		} finally {
			list.destroy();
		}
	}

	/** The composer the dock shows: a reply just started here, else your saved draft. */
	const composing = $derived.by(() => {
		if (!threadId || !showMessages) return null;
		if (reply && String(reply.init.thread_id) === String(threadId))
			return { key: `r:${reply.key}`, init: reply.init, explicit: true };
		if (poppedOut || !myDraft || draftInit?.id !== String(myDraft.id)) return null;
		if (isDismissed(draftInit.id)) return null;
		return { key: `d:${draftInit.id}`, init: draftInit.init, explicit: false };
	});
	/** The composer is done (sent, discarded, popped out). By the time it says
	 *  so `composing` may already be gone (popping out hides it), so this reads
	 *  the props, not that. */
	function composerClosed() {
		draftInit = null;
		if (reply && String(reply.init.thread_id) === String(threadId)) onReplyClosed?.();
	}

	// The editor is the app's largest chunk: loaded on first need (and usually
	// already warm — the layout preloads it when the main thread is idle).
	let ComposeC = $state<typeof import('./Compose.svelte').default | null>(null);
	$effect(() => {
		if ((composing || reply) && !ComposeC)
			void import('./Compose.svelte').then((m) => (ComposeC = m.default));
	});
	let composerRef = $state<{ focusStart: () => void; discard: () => void } | undefined>();

	/** Reply or Note: one place at the end of the conversation for both. */
	let dockMode = $state<'reply' | 'note'>('reply');
	let dockEl = $state<HTMLElement>();
	function focusNoteField() {
		void tick().then(() => dockEl?.querySelector<HTMLTextAreaElement>('.note-field')?.focus());
	}
	// The page asks for the keyboard to land in the reply (r on a thread that
	// already has your draft, Enter in Drafts) or the note (C).
	let focusPending = $state(false);
	let lastFocusN = 0;
	$effect(() => {
		const req = focusRequest;
		if (!req || req.n === lastFocusN || !onScreen) return;
		lastFocusN = req.n;
		untrack(() => {
			if (req.kind === 'note') {
				dockMode = 'note';
				focusNoteField();
			} else {
				dockMode = 'reply';
				focusPending = true;
			}
		});
	});
	$effect(() => {
		if (!focusPending || !composerRef || !onScreen || veiled) return;
		const ref = composerRef;
		untrack(() => (focusPending = false));
		void tick().then(() => ref.focusStart());
	});
	// A reply you just started takes the keyboard — once this reader is the one
	// on screen (a hidden slot's fields can't hold focus).
	let focusedKey: string | null = null;
	$effect(() => {
		const c = composing;
		const ref = composerRef;
		if (!c?.explicit || !ref || !onScreen || veiled || focusedKey === c.key) return;
		focusedKey = c.key;
		void tick().then(() => ref.focusStart());
	});

	// "Your reply ↓": while you've scrolled up to reread, a way back down to it.
	let dockVisible = $state(true);
	$effect(() => {
		const el = dockEl;
		if (!el || !onScreen) return;
		const io = new IntersectionObserver(([e]) => (dockVisible = e.isIntersecting));
		io.observe(el);
		return () => io.disconnect();
	});

	/** Who the reply bar answers: the latest mail that isn't yours. */
	const replyToName = $derived.by(() => {
		// is_outbound isn't in the synced index rows: a team send names its sender,
		// and your own addresses are known.
		const m =
			docs.findLast((x) => !x.is_outbound && !x.sent_by && !isSelf(whoEmail(x), x)) ?? latestDoc;
		return m ? who(m) : '';
	});

	// New mail (and your own sent reply) slides in instead of popping into place.
	// Only messages that arrive while the thread is open; never the first paint.
	let knownIds: { thread: string | null; ids: Set<string> } = { thread: null, ids: new Set() };
	const arrived = new SvelteSet<string>();
	$effect(() => {
		const tid = threadId ? String(threadId) : null;
		if (!tid || !showMessages) return;
		const ids = docs.map((m) => String(m.id));
		untrack(() => {
			if (knownIds.thread !== tid) {
				knownIds = { thread: tid, ids: new Set(ids) };
				arrived.clear();
				return;
			}
			for (const id of ids) {
				if (knownIds.ids.has(id)) continue;
				knownIds.ids.add(id);
				if (onScreen) arrived.add(id);
			}
		});
	});
	const reduceMotion =
		typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
	const slideIn = { duration: reduceMotion ? 0 : 220 };

	// Fully on screen: the messages are rendered and the body that opens
	// expanded (the latest) has painted. A draft preview has no body frame.
	const bodyPainted = $derived(
		showMessages &&
			(isDraft ||
				!latestDoc ||
				!isExpanded(latestDoc) ||
				(painted.thread === String(threadId) && !!painted.ids[String(latestId)])),
	);
	// Safety valve: a body frame that never reports painting must not leave the
	// skeleton up forever. After this long, show what we have.
	const PAINT_GIVE_UP_MS = 2000;
	let paintGaveUp = $state<string | null>(null);
	$effect(() => {
		const id = threadId ? String(threadId) : null;
		if (!id || !showMessages || bodyPainted) return;
		const t = setTimeout(() => (paintGaveUp = id), PAINT_GIVE_UP_MS);
		return () => clearTimeout(t);
	});
	const fullyReady = $derived(bodyPainted || (showMessages && paintGaveUp === String(threadId)));
	/** Rendered (so it keeps loading) but kept behind the skeleton: not painted yet,
	 *  or the page is holding the skeleton for its minimum time. */
	const veiled = $derived(!fullyReady || holdSkeleton);
	$effect(() => {
		if (fullyReady && threadId) {
			const id = String(threadId);
			untrack(() => onReady?.(id));
		}
	});

	// Expansion: a message opens by default when it's the latest, was unread when
	// the thread opened, or is short enough that its snippet would be the whole
	// message anyway. Explicit toggles override that. Everything resets when the
	// open thread changes (untracked to avoid loops).
	let overrides = $state<Map<string, boolean>>(new Map());
	/** Messages toggled at least once in this thread: their body stays mounted
	 *  while collapsed, so the close can animate. */
	const everOpened = new SvelteSet<string>();
	/** Older messages folded into an "N older messages" row until it's clicked. */
	let unstacked = $state(false);
	let currentThread = $state<string | null>(null);
	let wasOnScreen = false;
	$effect(() => {
		const t = threadId;
		const on = onScreen;
		const changed = t !== untrack(() => currentThread);
		// The page keeps the previous thread loaded in its hidden slot, so going
		// back to it swaps this same reader in again. That is a fresh open too:
		// new unread mail, fresh expansion and scroll, mark-read again. (Painted
		// state stays: the frames are still there.)
		const reappeared = on && !wasOnScreen && !changed;
		wasOnScreen = on;
		if (!changed && !reappeared) return;
		untrack(() => {
			currentThread = t;
			overrides = new Map();
			everOpened.clear();
			unstacked = false;
			scrolledFor = null;
			if (changed) {
				draftInit = null;
				dockMode = 'reply';
			}
			if (changed) painted = { thread: null, ids: {} };
			else {
				unreadAtOpen = { thread: null, ids: new Set() };
				markedThread = null;
			}
		});
	});

	/**
	 * Which messages were unread when this thread's messages first arrived. The
	 * reader marks them read a moment after showing them; without the snapshot
	 * they'd fold shut again the instant that lands.
	 */
	let unreadAtOpen = $state<{ thread: string | null; ids: Set<string> }>({
		thread: null,
		ids: new Set(),
	});
	$effect(() => {
		const tid = threadId ? String(threadId) : null;
		if (!tid || !ready) return;
		// Tracked on purpose: a reader coming back on screen clears the snapshot,
		// and this must run again to retake it.
		if (unreadAtOpen.thread === tid) return;
		const ids = new Set(docs.filter((m) => !m.is_read && !m.is_draft).map((m) => String(m.id)));
		untrack(() => (unreadAtOpen = { thread: tid, ids }));
	});
	function wasUnread(id: string): boolean {
		return unreadAtOpen.thread === String(threadId) && unreadAtOpen.ids.has(id);
	}
	/** `preview` is the first 160 characters of the quote-stripped excerpt (mime.ts
	 *  PREVIEW_CHARS): shorter than that, it IS the whole new text. */
	const PREVIEW_CHARS = 160;
	function isShort(m: Message): boolean {
		const p = m.preview ?? '';
		return p.length > 0 && p.length < PREVIEW_CHARS;
	}
	function expandedByDefault(m: Message): boolean {
		const id = String(m.id);
		return id === String(latestId) || wasUnread(id) || isShort(m);
	}
	function isExpanded(m: Message): boolean {
		const id = String(m.id);
		return overrides.has(id) ? overrides.get(id)! : expandedByDefault(m);
	}
	function toggle(m: Message) {
		const id = String(m.id);
		const next = new Map(overrides);
		next.set(id, !isExpanded(m));
		overrides = next;
		everOpened.add(id);
	}

	// --- Stacking ---
	// A long thread keeps its first message and its last two in view and folds
	// the read, collapsed run between them into one "N older messages" row, so
	// the latest message is on the first screen. Membership depends only on the
	// defaults (never on toggles), so opening a message never moves it between
	// the stack and the flow (which would remount its body frame).
	const STACK_MIN_THREAD = 5;
	type Segment =
		| { kind: 'msg'; m: Message }
		| { kind: 'stack'; key: string; msgs: Message[] }
		| { kind: 'event'; e: ThreadEvent };
	const segments = $derived.by((): Segment[] => {
		const n = docs.length;
		const out: Segment[] = [];
		let run: Message[] = [];
		const flush = () => {
			if (run.length >= 2) out.push({ kind: 'stack', key: String(run[0].id), msgs: run });
			else for (const m of run) out.push({ kind: 'msg', m });
			run = [];
		};
		// A team's comments and activity slot in by time; one also ends a folded run,
		// so it's never hidden inside the "older messages" stack.
		let ei = 0;
		docs.forEach((m, i) => {
			while (ei < timeline.length && (timeline[ei].at ?? 0) < (m.date ?? 0)) {
				flush();
				out.push({ kind: 'event', e: timeline[ei++] });
			}
			if (n >= STACK_MIN_THREAD && i > 0 && i < n - 2 && !expandedByDefault(m)) run.push(m);
			else {
				flush();
				out.push({ kind: 'msg', m });
			}
		});
		flush();
		while (ei < timeline.length) out.push({ kind: 'event', e: timeline[ei++] });
		return out;
	});
	/** Distinct sender names in a folded run, for the stack row's second line. */
	function stackSenders(msgs: Message[]): string {
		return [...new Set(msgs.map((m) => who(m)))].join(', ');
	}

	// --- Full rows (recipients, receiving address) ---
	// The local index carries sparse message rows: no to/cc, no identity_email.
	// Once a thread is on screen, fetch its full rows once so each message can say
	// who it went to. Until they arrive the "to" line holds its space with a shimmer.
	let fullRows = $state<{ thread: string | null; byId: Map<string, Message>; failed: boolean }>({
		thread: null,
		byId: new Map(),
		failed: false,
	});
	$effect(() => {
		const tid = threadId ? String(threadId) : null;
		if (!tid || !onScreen || !showMessages) return;
		if (untrack(() => fullRows.thread) === tid) return;
		untrack(() => {
			fullRows = { thread: tid, byId: new Map(), failed: false };
			void loadFullRows(tid);
		});
	});
	async function loadFullRows(tid: string) {
		try {
			const res = (await db
				.list('message', {
					where: { thread_id: { eq: tid } },
					sparse: false,
					limit: 200,
				} as never)
				.load()) as unknown as { hits?: Array<{ document?: Message }> };
			const rows = (res.hits ?? []).map((h) => h.document).filter((m): m is Message => m != null);
			if (fullRows.thread === tid)
				fullRows = { thread: tid, byId: new Map(rows.map((r) => [String(r.id), r])), failed: false };
		} catch {
			if (fullRows.thread === tid) fullRows = { ...fullRows, failed: true };
		}
	}
	function fullRow(m: Message): Message | undefined {
		return fullRows.thread === String(threadId) ? fullRows.byId.get(String(m.id)) : undefined;
	}
	function isSelf(email: string | null | undefined, m?: Message): boolean {
		const e = (email ?? '').toLowerCase();
		if (!e) return false;
		if (scope.selfEmails.some((s) => s.toLowerCase() === e)) return true;
		if (m?.identity_email && m.identity_email.toLowerCase() === e) return true;
		const domain = e.split('@')[1];
		return !!domain && scope.selfDomains.some((d) => d.toLowerCase() === domain);
	}
	function names(list: Message['to'], m: Message): string {
		return (list ?? [])
			.map((a) => (isSelf(a.email, m) ? 'me' : a.name || a.email))
			.filter(Boolean)
			.join(', ');
	}
	/** "to me, Dad · cc Sarah" from the full row; null while it's still loading. */
	function recipientLine(m: Message): string | null {
		const row = fullRow(m) ?? (m.to?.length ? m : undefined);
		if (!row) return fullRows.failed ? '' : null;
		const to = names(row.to, row);
		const cc = names(row.cc, row);
		return [to && `to ${to}`, cc && `cc ${cc}`].filter(Boolean).join(' · ');
	}

	// --- Reply split button ---
	type ReplyKind = 'reply' | 'reply_all' | 'forward';
	const REPLY_ORDER: ReplyKind[] = ['reply', 'reply_all', 'forward'];
	const REPLY_KINDS: Record<
		ReplyKind,
		{ label: string; key: string; icon: 'reply' | 'reply-all' | 'forward' }
	> = {
		reply: { label: 'Reply', key: 'r', icon: 'reply' },
		reply_all: { label: 'Reply all', key: 'R', icon: 'reply-all' },
		forward: { label: 'Forward', key: 'w', icon: 'forward' },
	};
	/** Reply all when anyone besides the sender and me is on the thread. */
	const replyDefault = $derived.by((): ReplyKind => {
		const others = new Set(
			threadParticipants(previewThread ?? {})
				.map((p) => (p.email ?? '').toLowerCase())
				.filter((e) => e && !isSelf(e)),
		);
		return others.size > 1 ? 'reply_all' : 'reply';
	});

	// --- Header meta ---
	/** The account the thread arrived in: only worth naming with 2+ accounts. */
	const threadAccount = $derived.by(() => {
		if (scope.accounts.length < 2) return null;
		const ids = (previewThread?.account_ids as string[] | undefined) ??
			(docs[0]?.account_id ? [String(docs[0].account_id)] : []);
		const acc = scope.accounts.find((a) => ids.includes(a.id));
		if (!acc) return null;
		// The address it was actually delivered to beats the account's label.
		const inbound = docs.findLast((m) => !m.is_outbound);
		const received = inbound ? fullRow(inbound)?.identity_email : undefined;
		return {
			color: acc.color,
			text: received || (acc.detail ? `${acc.label} ${acc.detail}` : acc.label),
		};
	});
	const messageCount = $derived(
		showMessages ? docs.length : Number(previewThread?.message_count ?? 0),
	);
	/** The header's subject block height: the sticky header slides up by it, so
	 *  only the action row stays pinned once you scroll. */
	let titleH = $state(0);
	let headH = $state(0);

	// --- Scroll to the first unread message ---
	let articleEl = $state<HTMLElement>();
	let scrolledFor: string | null = null;
	$effect(() => {
		const tid = threadId ? String(threadId) : null;
		if (!tid || !onScreen || veiled || !showMessages) return;
		// Wait for this visit's unread snapshot.
		if (unreadAtOpen.thread !== tid) return;
		if (scrolledFor === tid) return;
		scrolledFor = tid;
		const first = untrack(() => docs.find((m) => wasUnread(String(m.id))));
		// All new, or only the first is: the top is already the right place.
		if (!first || String(first.id) === String(untrack(() => docs[0]?.id))) return;
		const id = String(first.id);
		// After this update settles, so it lands after the page's own reset-to-top
		// for the swap. (Not rAF: it never fires in a hidden tab.)
		void tick().then(() => {
			articleEl
				?.querySelector(`[data-mid="${CSS.escape(id)}"]`)
				?.scrollIntoView({ block: 'start', behavior: 'instant' });
			settleHeader();
		});
	});
	let headEl = $state<HTMLElement>();
	/** The sticky header slides its subject away as you scroll. A jump that lands
	 *  partway through that slide leaves the subject cut in half, so it finishes
	 *  the other way: back to the top, where the subject shows in full (the
	 *  message is near the top anyway, or the jump would have gone further). */
	function settleHeader() {
		if (!headEl) return;
		let scroller = headEl.parentElement;
		while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
			scroller = scroller.parentElement;
		}
		if (!scroller) return;
		const slide = -parseFloat(getComputedStyle(headEl).top);
		const offset = headEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
		if (offset < -0.5 && offset > -slide + 0.5) scroller.scrollBy({ top: offset, behavior: 'instant' });
	}

	// Mark unread messages read on open. Guarded to run once per thread so the
	// save→re-query→effect cycle can't thrash the reactive engine.
	let markedThread = $state<string | null>(null);
	/** How long a thread must stay on screen before it counts as read. Threads
	 *  open instantly now, so without this, holding j marked every thread you
	 *  scrolled past as read. */
	const MARK_READ_DWELL_MS = 400;
	$effect(() => {
		const tid = threadId;
		// Only mark-read while the list/reader is engaged — previewing from the
		// folder rail must leave mail untouched — and only for the thread actually
		// on screen (the page also renders the incoming thread, hidden).
		if (!tid || !showMessages || veiled || !markReadActive || !onScreen) return;
		if (untrack(() => markedThread) === tid) return;
		const timer = setTimeout(() => {
			// In a team, message flags are shared; whether *you* have read it is the
			// thread as the list shows it to you.
			const anyUnread = team
				? (previewThread?.unread_count ?? 0) > 0
				: docs.some((m) => !m.is_read);
			markedThread = tid;
			if (anyUnread) void markRead(tid);
		}, MARK_READ_DWELL_MS);
		return () => clearTimeout(timer);
	});

	/**
	 * ONE thread-level action instead of a serial load+save per unread message
	 * (opening a 6-unread thread used to cost 12 sequential round trips). The
	 * server marks every message, recounts thread.unread_count (which the old
	 * path never touched — the list badge stayed bold), and enqueues the Gmail
	 * write-back (which the generic PATCH path never did — reading here never
	 * marked the thread read in Gmail).
	 */
	async function markRead(tid: string) {
		// Optimistic: clear the list's unread badge within a frame. In a team that's
		// adding yourself to read_by; the shared count is everyone's.
		const patch = team
			? { read_by: [...new Set([...((previewThread?.read_by as string[] | null) ?? []), mailboxes.me])] }
			: { unread_count: 0 };
		void db.applyLocalPatch('thread', tid, patch as never).catch(() => {});
		try {
			const res = await fetch('/api/threads/actions', {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...orgHeaders(org) },
				body: JSON.stringify({ thread_ids: [tid], action: 'read' }),
			});
			if (!res.ok) throw new Error(String(res.status));
		} catch {
			/* next open retries; the ws echo reconciles the overlay either way */
		}
	}

	// --- scheduled sends: a message waiting in the outbox for its time ---
	let schedBusy = $state<string | null>(null);
	/** Take it back to edit: it turns into your draft here, attachments and all. */
	function editScheduled(m: Message) {
		// The row turns into a draft (over the websocket) before this request
		// answers with what to reopen it with: the reader waits for that.
		noteSettling(String(m.thread_id), takeBackScheduled(m));
	}
	async function takeBackScheduled(m: Message) {
		const id = String(m.id);
		const tid = String(m.thread_id);
		schedBusy = id;
		try {
			const res = await fetch(`/api/send/${encodeURIComponent(id)}/undo`, {
				method: 'POST',
				headers: orgHeaders(org),
			});
			const body = (await res.json().catch(() => ({}))) as { ok?: boolean; reopen?: UndoneSend };
			if (!res.ok || !body.ok || !body.reopen) {
				toast('It already went out.');
				return;
			}
			const r = body.reopen;
			let bodyDoc: unknown;
			try {
				bodyDoc = r.draft_doc ? JSON.parse(r.draft_doc) : undefined;
			} catch {
				bodyDoc = undefined;
			}
			// Remembered so the reader opens it without waiting for the row to sync.
			const standalone = docs.every((x) => String(x.id) === id);
			rememberDraft(id, {
				kind: standalone ? undefined : r.in_reply_to ? 'reply' : 'forward',
				to: r.to,
				cc: r.cc,
				bcc: r.bcc,
				subject: r.subject,
				bodyDoc,
				identity_email: r.identity_email,
				in_reply_to: r.in_reply_to,
				references: r.references,
				thread_id: standalone ? undefined : tid,
				draft_id: id,
				draft_org: mailboxes.forThread(tid).org_id,
				attachments: r.attachments,
			});
			dockMode = 'reply';
			focusPending = true;
		} catch {
			toast('Couldn’t reach the outbox.');
		} finally {
			schedBusy = null;
		}
	}
	// --- a send that didn't go through ---
	async function retrySend(m: Message) {
		const id = String(m.id);
		schedBusy = id;
		try {
			const res = await fetch(`/api/send/${encodeURIComponent(id)}/retry`, {
				method: 'POST',
				headers: orgHeaders(org),
			});
			const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
			toast(res.ok && body.ok ? 'Trying again.' : 'Couldn’t try again. Edit it and send it as new.');
		} catch {
			toast('Couldn’t reach the outbox.');
		} finally {
			schedBusy = null;
		}
	}
	async function sendScheduledNow(m: Message) {
		const id = String(m.id);
		schedBusy = id;
		try {
			const res = await fetch(`/api/send/${encodeURIComponent(id)}/reschedule`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...orgHeaders(org) },
				body: JSON.stringify({ send_at: Date.now() }),
			});
			const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
			toast(res.ok && body.ok ? 'Sending now.' : 'It already went out.');
		} catch {
			toast('Couldn’t reach the outbox.');
		} finally {
			schedBusy = null;
		}
	}

	// A message search hit only carries INDEXED fields, so `from`/`to` (objects) are
	// absent on anything not just written locally — `from_text` is indexed for
	// exactly this reason. Prefer the structured address, fall back to parsing it.
	function who(m: Message): string {
		const from = m.from?.name || m.from?.email;
		if (from) return from;
		const parsed = parseParticipantText(m.from_text)[0];
		return parsed?.name || parsed?.email || '(unknown)';
	}
	/** The sender's actual address (for the hover popover) — structured when
	 *  loaded locally, parsed from the indexed from_text otherwise. */
	function whoEmail(m: Message): string | undefined {
		return m.from?.email ?? parseParticipantText(m.from_text)[0]?.email ?? undefined;
	}
	/**
	 * `body_keys` is not indexed either, so it is absent on every message that came
	 * from a search hit rather than a local write — reading `body_keys.html` there
	 * renders each message as a plain excerpt after a reload. When it's unknown,
	 * attempt the HTML body: MessageBody falls back to the excerpt by itself if the
	 * fetch comes back empty.
	 */
	function hasHtmlBody(m: Message): boolean {
		return m.body_keys ? !!m.body_keys.html : true;
	}
	/** Full date and time, for the date's tooltip. */
	function fmt(ts: number): string {
		return ts ? new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
	}
	/** The list's scannable format: time today, "Yesterday", weekday this week,
	 *  else month and day (with the year once it isn't this year's). */
	function fmtShort(ts: number): string {
		if (!ts) return '';
		const d = new Date(ts);
		const now = new Date();
		if (d.toDateString() === now.toDateString())
			return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
		const yst = new Date(now);
		yst.setDate(now.getDate() - 1);
		const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
		if (d.toDateString() === yst.toDateString()) return `Yesterday, ${time}`;
		if (now.getTime() - ts < 6 * 864e5)
			return `${d.toLocaleDateString(undefined, { weekday: 'short' })}, ${time}`;
		return d.toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric',
			year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
		});
	}
</script>

<!-- Shimmer stand-in for content that hasn't loaded yet (the body). Keeps the
     reader's layout identical between the instant preview and the settled reader —
     only these lines swap for the real body, so holding ↑/↓ never shifts the chrome. -->
{#snippet shimmer(widths: string[])}
	<div class="sk" aria-hidden="true">
		{#each widths as w}<div class="sk-line" style:width={w}></div>{/each}
	</div>
{/snippet}

{#if !threadId && !previewThread}
	<div class="placeholder">
		<div class="ph-mark" aria-hidden="true"><Icon name="mail" size={44} stroke={1.5} /></div>
		<p class="ph-title">No conversation open</p>
		<p class="ph-sub">Pick a message with <kbd>↵</kbd> or <kbd>→</kbd>. Move with <kbd>j</kbd>&nbsp;<kbd>k</kbd>.</p>
	</div>
{:else if isDraft}
	<article class="thread draft" aria-busy={!showMessages}>
		<header class="thread-head">
			<div class="head-col">
				<div class="subject-row">
					{#if onBack}
						<button class="backbtn" onclick={onBack} aria-label="Back to list">
							<Icon name="arrow-left" size={20} />
						</button>
					{/if}
					<span class="draft-tag">Draft</span>
					<h1 class="subject">{headSubject}</h1>
				</div>
			</div>
		</header>
		<!-- A message you haven't sent yet is written right here — no dialog. -->
		<section class="message draft-preview">
			{#if composing && ComposeC}
				{#key composing.key}
					<ComposeC
						bind:this={composerRef}
						{db}
						init={composing.init}
						variant="inline"
						autofocus={false}
						active={onScreen}
						onClose={composerClosed} />
				{/key}
			{:else if showMessages && draftMsg && !myDraft}
				<p class="draft-empty">{draftMsg.sent_by?.name ?? 'A teammate'} is writing this message.</p>
			{:else}
				<div class="draft-shell">{@render shimmer(['40%', '100%', '94%', '70%'])}</div>
			{/if}
		</section>
	</article>
{:else}
	<article
		class="thread"
		aria-busy={!showMessages}
		bind:this={articleEl}
		style:--title-h="{titleH}px"
		style:--head-h="{headH}px">
		<!-- Sticky, but offset by the subject block's height: once you scroll, the
		     subject slides away and only the action row stays pinned. -->
		<header class="thread-head" bind:this={headEl} bind:clientHeight={headH}>
			<div class="head-col">
				<div class="title-block" bind:clientHeight={titleH}>
					<div class="subject-row">
						{#if onBack}
							<button class="backbtn" onclick={onBack} aria-label="Back to list">
								<Icon name="arrow-left" size={20} />
							</button>
						{/if}
						<h1 class="subject">{headSubject}</h1>
						{#if onAct}
							<Hint label={headStarred ? 'Unstar' : 'Star'} keys={['s']}>
								<Button
									size="0"
									transparent
									icon
									class="star-toggle {headStarred ? 'on' : ''}"
									aria-label={headStarred ? 'Unstar' : 'Star'}
									aria-pressed={headStarred}
									onclick={() => onAct(headStarred ? 'unstar' : 'star')}>
									<Icon name="star" size={18} fill={headStarred} />
								</Button>
							</Hint>
						{:else if headStarred}
							<span class="star" title="Starred"><Icon name="star" size={18} fill /></span>
						{/if}
					</div>
					{#if threadAccount || messageCount > 1 || here.length}
						<div class="head-meta">
							{#each here as p (p.user_id)}
								<span class="presence" class:replying={p.state === 'replying'}>
									{p.user_name} is {p.state}
								</span>
							{/each}
							{#if threadAccount}
								<span class="acct">
									<span class="dot" style:background={threadAccount.color}></span>
									{threadAccount.text}
								</span>
							{/if}
							{#if messageCount > 1}
								<span>{messageCount} messages</span>
							{/if}
						</div>
					{/if}
				</div>
				{#if onReply || onAct}
					<div
						class="toolbar"
						class:team={team && onAssign}
						role="toolbar"
						aria-label="Conversation actions">
						{#if onReply}
							<!-- One split button: the likely answer on the face (Reply all when
							     others are on the thread), the other two behind the chevron. -->
							{@const main = REPLY_KINDS[replyDefault]}
							<Hint label={main.label} keys={[main.key]}>
								<Button
									size="00"
									dense
									pill
									translucent
									popover_placement="bottom-start"
									popover_close_on_inside_click
									onclick={() => onReply(replyDefault)}>
									<Icon name={main.icon} size={15} /><span class="pill-label">{main.label}</span>
									{#snippet dropdown()}
										<List>
											{#each REPLY_ORDER.filter((k) => k !== replyDefault) as kind (kind)}
												<ListItem onclick={() => onReply(kind)}>
													<span class="menu-row">
														<span class="menu-label"><Icon name={REPLY_KINDS[kind].icon} size={15} />{REPLY_KINDS[kind].label}</span>
														<kbd>{REPLY_KINDS[kind].key}</kbd>
													</span>
												</ListItem>
											{/each}
										</List>
									{/snippet}
								</Button>
							</Hint>
							{#if composing && !dockVisible && dockMode === 'reply'}
								<!-- Your reply or draft is below the fold: a way back to it that
								     sits in the pinned row instead of floating over the mail. -->
								<Hint label={composing.explicit ? 'Back to your reply' : 'Go to your draft'} keys={['r']}>
									<Button
										size="00"
										dense
										pill
										translucent
										class="neutral to-draft"
										onclick={() => composerRef?.focusStart()}>
										<Icon name="pencil" size={15} /><span class="pill-label"
											>{composing.explicit ? 'Your reply' : 'Your draft'}</span>
									</Button>
								</Hint>
							{/if}
						{/if}
						{#if team && onAssign}
							<span class="tb-gap"></span>
							<Hint label={assignee === mailboxes.me ? 'Unassign me' : 'Assign to me'} keys={['A']}>
								<Button
									size="00"
									dense
									pill
									translucent
									class="neutral assign {assignee ? 'taken' : ''}"
									popover_placement="bottom-start"
									popover_close_on_inside_click>
									<Icon name={assignee ? 'user' : 'user-plus'} size={15} /><span class="pill-label who"
										>{assigneeName ?? 'Assign'}</span>
									{#snippet menu()}
										<List>
											{#each members as mbr (mbr.id)}
												<ListItem active={mbr.id === assignee} onclick={() => onAssign(mbr.id)}>
													<span class="menu-row"
														>{mbr.id === mailboxes.me ? `${mbr.name} (you)` : mbr.name}</span>
												</ListItem>
											{/each}
											{#if assignee}
												<ListItem onclick={() => onAssign(null)}>
													<span class="menu-row">Unassign</span>
												</ListItem>
											{/if}
										</List>
									{/snippet}
								</Button>
							</Hint>
						{/if}
						{#if onAct}
							{#if onReply}<span class="tb-gap"></span>{/if}
							{#if folder === 'archive'}
								<Hint label="Move to Inbox" keys={['a']}>
									<Button size="00" dense pill translucent class="neutral" onclick={() => onAct('move', { folder: 'inbox' })}>
										<Icon name="inbox" size={15} /><span class="pill-label">Unarchive</span>
									</Button>
								</Hint>
							{:else}
								<Hint label="Archive" keys={['a']}>
									<Button size="00" dense pill translucent class="neutral" onclick={() => onAct('archive')}>
										<Icon name="archive" size={15} /><span class="pill-label">Archive</span>
									</Button>
								</Hint>
							{/if}
							{#if onSnooze}
								<Hint label="Snooze" keys={['z']}>
									<Button
										size="00"
										dense
										pill
										translucent
										class="neutral"
										onclick={(e: MouseEvent) => onSnooze(e.currentTarget as HTMLElement)}>
										<Icon name="clock" size={15} /><span class="pill-label">Snooze</span>
									</Button>
								</Hint>
							{/if}
							<Hint label="Move to trash" keys={['d']}>
								<Button size="00" dense pill translucent class="neutral" onclick={() => onAct('trash')}>
									<Icon name="trash" size={15} /><span class="pill-label">Trash</span>
								</Button>
							</Hint>
							<Button
								size="00"
								dense
								pill
								translucent
								icon
								class="neutral"
								aria-label="More actions"
								tooltip="More"
								popover_placement="bottom-end"
								popover_close_on_inside_click>
								<Icon name="more-horizontal" size={15} />
								{#snippet menu()}
									<List>
										<ListItem onclick={() => onAct('unread')}>
											<span class="menu-row">Mark unread<kbd>u</kbd></span>
										</ListItem>
										{#if onMove}
											<ListItem onclick={onMove}>
												<span class="menu-row">Move to…<kbd>v</kbd></span>
											</ListItem>
										{/if}
										<ListItem onclick={() => onAct('spam')}>
											<span class="menu-row">Report spam<kbd>!</kbd></span>
										</ListItem>
									</List>
								{/snippet}
							</Button>
						{/if}
					</div>
				{/if}
			</div>
		</header>

		{#if FILED_FOLDERS.has(folder ?? '') && showMessages}
			<div class="triage-note" role="note">
				<Icon name="shield-check" size={15} />
				<span class="tn-text">
					{#if aiReview && ['rule', 'builtin', 'inherit'].includes(aiReview.model ?? '')}
						Filed by rule{aiReview.summary ? ` — ${aiReview.summary}` : ''}
					{:else}
						AI filed this{aiReview?.category ? ` as ${aiReview.category}` : ''}{aiReview?.summary
							? ` — ${aiReview.summary}`
							: ''}
					{/if}
					{#if aiReview?.confidence != null && !['rule', 'builtin', 'inherit'].includes(aiReview.model ?? '')}
						<span class="tn-conf"
							>{Math.round(
								aiReview.confidence <= 1 ? aiReview.confidence * 100 : aiReview.confidence,
							)}% sure</span>
					{/if}
				</span>
				{#if onAct}
					<Button size="0" outline onclick={() => onAct('move', { folder: 'inbox' })}>Move to Inbox</Button>
				{/if}
				<Button size="0" outline onclick={neverFilterSender}>Never filter this sender</Button>
			</div>
		{/if}

		{#if showMessages}
			<div class="messages" class:veiled>
				{#each segments as seg (seg.kind === 'msg' ? String(seg.m.id) : seg.kind === 'event' ? `event:${seg.e.id}` : `stack:${seg.key}`)}
					{#if seg.kind === 'msg'}
						{@render message(seg.m)}
					{:else if seg.kind === 'event'}
						{@render teamEvent(seg.e)}
					{:else}
						<Expand show={!unstacked}>
							<div class="message">
								<button
									class="msg-head stack-row"
									onclick={() => (unstacked = true)}
									{@attach ripple({ opacity: 0.08 })}>
									<span class="stack-count">{seg.msgs.length}</span>
									<span class="meta">
										<span class="stack-label">{seg.msgs.length} older messages</span>
										<span class="snippet">{stackSenders(seg.msgs)}</span>
									</span>
								</button>
							</div>
						</Expand>
						<Expand show={unstacked}>
							{#each seg.msgs as m (m.id)}
								{@render message(m)}
							{/each}
						</Expand>
					{/if}
				{/each}
				{#if othersDrafting.length}
					<p class="activity">
						{othersDrafting.join(', ')}
						{othersDrafting.length > 1 ? 'have' : 'has'} an unsent reply here
					</p>
				{/if}
				{@render dock()}
			</div>
		{/if}
		{#if !showMessages || veiled}
			<!-- Skeleton: the SAME message shell (avatar, sender, date, framed body) as
			     the loaded reader, with the sender/date real and only the body shimmering. -->
			<section class="message">
				<div class="msg-head static">
					<Avatar name={previewFrom} size="2" />
					<span class="meta">
						<span class="from">{previewFrom}</span>
						<span class="to"><span class="sk-line inline" style:width="120px"></span></span>
					</span>
					<span class="date">{fmtShort(previewDate)}</span>
				</div>
				<div class="msg-body">
					<div class="body-surface skeleton">
						{@render shimmer(['100%', '97%', '92%', '99%', '68%', '100%', '85%', '54%'])}
					</div>
				</div>
			</section>
		{/if}
	</article>
{/if}

<!-- The end of the conversation: your reply (a bar until you start one, then the
     composer, holding your draft between visits) or a note. -->
{#snippet dock()}
	<div class="dock" bind:this={dockEl}>
		<div class="dock-tabs" role="tablist" aria-label="Write">
			<button
				role="tab"
				aria-selected={dockMode === 'reply'}
				onclick={() => (dockMode = 'reply')}>
				{myDraft || composing ? 'Your reply' : 'Reply'}
			</button>
			<button
				role="tab"
				aria-selected={dockMode === 'note'}
				onclick={() => {
					dockMode = 'note';
					focusNoteField();
				}}>{team ? 'Internal note' : 'Note'}</button>
		</div>
		<!-- Kept mounted behind the Note tab, so switching never drops the draft. -->
		<div class="dock-reply" hidden={dockMode !== 'reply'}>
			{#if composing && ComposeC}
				{#key composing.key}
					<div in:slide={slideIn}>
						<ComposeC
							bind:this={composerRef}
							{db}
							init={composing.init}
							variant="inline"
							autofocus={false}
							active={onScreen}
							onClose={composerClosed} />
					</div>
				{/key}
			{:else if onReply}
				{@const main = REPLY_KINDS[replyDefault]}
				<div class="reply-bar">
					<Hint label={main.label} keys={[main.key]} placement="top-start">
						<button
							class="reply-field"
							onclick={() => onReply(replyDefault)}
							{@attach ripple({ opacity: 0.06 })}>
							<Icon name={main.icon} size={16} />
							<span
								>{replyDefault === 'reply_all'
									? 'Reply all…'
									: replyToName
										? `Reply to ${replyToName}…`
										: 'Reply…'}</span>
						</button>
					</Hint>
					{#each REPLY_ORDER.filter((k) => k !== replyDefault) as kind (kind)}
						<Hint label={REPLY_KINDS[kind].label} keys={[REPLY_KINDS[kind].key]}>
							<Button
								icon
								transparent
								class="neutral"
								aria-label={REPLY_KINDS[kind].label}
								onclick={() => onReply(kind)}>
								<Icon name={REPLY_KINDS[kind].icon} size={17} />
							</Button>
						</Hint>
					{/each}
				</div>
			{/if}
		</div>
		{#if dockMode === 'note' && threadId}
			<NoteComposer {db} threadId={String(threadId)} {members} me={mailboxes.me} team={!!team} />
		{/if}
	</div>
	{#if composing?.explicit && !dockVisible && onScreen && !veiled && dockMode === 'reply'}
		<!-- Phone only (desktop has it in the pinned toolbar): sticks to the bottom
		     of the screen while the reply you're writing is below the fold. -->
		<div class="back-to-reply">
			<button
				transition:slide={{ duration: reduceMotion ? 0 : 160 }}
				onclick={() => composerRef?.focusStart()}
				{@attach ripple({ opacity: 0.1 })}>
				<Icon name="chevron-down" size={15} />
				{composing.explicit ? 'Your reply' : 'Your draft'}
			</button>
		</div>
	{/if}
{/snippet}

<!-- A team conversation's timeline entry: a comment card (internal, never sent)
     or a one-line record of who did what. -->
{#snippet teamEvent(e: ThreadEvent)}
	{#if e.kind === 'comment'}
		<div class="note-row">
		<section class="note" aria-label={team ? `Internal comment by ${e.actor_name}` : 'Private note'}>
			<div class="note-head">
				<Avatar name={e.actor_name ?? ''} size="1" />
				<strong>{e.actor_id === mailboxes.me ? 'You' : e.actor_name}</strong>
				<span class="note-tag">{team ? 'Internal' : 'Private note'}</span>
				<span class="date" title={fmt(e.at ?? 0)}>{fmtShort(e.at ?? 0)}</span>
				{#if e.actor_id === mailboxes.me}
					<Button size="0000" transparent class="note-delete" onclick={() => deleteComment(e)}>Delete</Button>
				{/if}
			</div>
			<p class="note-body">{e.body}</p>
		</section>
		</div>
	{:else}
		<p class="activity">
			<span>{eventLine(e)}</span>
			<span class="date" title={fmt(e.at ?? 0)}>{fmtShort(e.at ?? 0)}</span>
		</p>
	{/if}
{/snippet}

<!-- One message: a head that toggles it (hover, press, ripple) with per-message
     reply actions beside it, and a body that animates open and shut. -->
{#snippet message(m: Message)}
	{@const id = String(m.id)}
	{@const open = isExpanded(m)}
	{@const line = recipientLine(m)}
	<section class="message" class:arrived={arrived.has(id)} data-mid={id}>
		<div class="head-wrap">
			<button
				class="msg-head"
				class:has-actions={!!onReply}
				aria-expanded={open}
				onclick={() => toggle(m)}
				{@attach ripple({ opacity: 0.08 })}>
				<Avatar name={who(m)} src={verifiedAvatarUrl(whoEmail(m))} size="2" />
				<span class="meta">
					<Sender name={who(m)} email={whoEmail(m)} />
					<!-- Open: who it went to (a shimmer holds the line while the full
					     row loads). Closed: the opening words. -->
					<Expand show={open && line !== ''}>
						<span class="to">
							{#if line === null}<span class="sk-line inline" style:width="120px"></span>{:else}{line}{/if}{#if team && m.sent_by?.name}<span class="sent-by"
									> · sent by {m.sent_by.id === mailboxes.me ? 'you' : m.sent_by.name}</span
								>{/if}
						</span>
					</Expand>
					<Expand show={!open}>
						<span class="snippet">{m.preview ?? ''}</span>
					</Expand>
				</span>
				{#if m.folder === 'scheduled'}
					<span class="date sched-date" title="Sends {fmt(m.date)}">
						<Icon name="clock" size={13} />{fmtShort(m.date)}
					</span>
				{:else}
					<span class="date" title={fmt(m.date)}>{fmtShort(m.date)}</span>
				{/if}
			</button>
			{#if onReply}
				<div class="msg-actions">
					<Button
						size="0"
						transparent
						icon
						class="neutral"
						aria-label="More for this message"
						tooltip="More"
						popover_placement="bottom-end"
						popover_close_on_inside_click>
						<Icon name="more-horizontal" size={15} />
						{#snippet menu()}
							<List>
								{#each REPLY_ORDER as kind (kind)}
									<ListItem onclick={() => onReply(kind, id)}>
										<span class="menu-label"><Icon name={REPLY_KINDS[kind].icon} size={15} />{REPLY_KINDS[kind].label}</span>
									</ListItem>
								{/each}
							</List>
						{/snippet}
					</Button>
				</div>
			{/if}
		</div>
		{#if m.folder === 'scheduled'}
			<div class="sched-bar">
				<Icon name="clock" size={15} />
				<span class="sched-when">Sends {fmtSendTime(m.date)}</span>
				<Button
					size="0"
					transparent
					disabled={schedBusy === String(m.id)}
					onclick={() => editScheduled(m)}>Edit</Button>
				<Button
					size="0"
					disabled={schedBusy === String(m.id)}
					onclick={() => sendScheduledNow(m)}>Send now</Button>
			</div>
		{/if}
		{#if m.send_error && !m.is_draft}
			{@const failed = m.send_status === 'failed'}
			<div class="sched-bar unsent-bar" role="status">
				<Icon name="triangle-alert" size={15} />
				<span class="sched-when">
					{failed ? 'Not sent.' : 'Not sent yet, trying again.'}
					{m.send_error}
				</span>
				{#if failed}
					<Button
						size="0"
						transparent
						disabled={schedBusy === String(m.id)}
						onclick={() => editScheduled(m)}>Edit</Button>
				{/if}
				<Button size="0" disabled={schedBusy === String(m.id)} onclick={() => retrySend(m)}
					>Try now</Button>
			</div>
		{/if}
		<Expand show={open}>
			<!-- Mounted on first open and kept after, so closing animates instead
			     of the body vanishing. A never-opened message loads no frame. -->
			{#if open || everOpened.has(id)}
				<div class="msg-body">
					<div class="body-surface" class:bare={bareBodies[id]}>
						<MessageBody
							messageId={id}
							{org}
							excerpt={m.text_excerpt ?? m.preview ?? ''}
							hasHtml={hasHtmlBody(m)}
							onTier={(tier) => (bareBodies[id] = tier !== 'design')}
							onReady={() => markPainted(id)} />
					</div>
					{#each (attachmentsFor.get(id) ?? []).filter(isInvite).slice(0, 1) as invite (invite.id)}
						<InviteCard attachmentId={invite.id} {org} message={m} answered={inviteAnswer} />
					{/each}
					{#if attachmentsFor.get(id)?.length}
						<div class="attachments">
							{#each attachmentsFor.get(id) ?? [] as att (att.id)}
								<Button
									size="0"
									dense
									pill
									translucent
									class="neutral att-chip"
									href={withOrg(`/api/attachments/${encodeURIComponent(att.id)}`, org)}
									target="_blank"
									tooltip={att.filename || 'attachment'}>
									<span class="att-icon">
										{#if (att.mime_type ?? '').startsWith('image/')}
											<!-- Images preview themselves: the bytes endpoint serves
											     raster types inline, so the chip's icon IS the file. -->
											<img
												src={withOrg(`/api/attachments/${encodeURIComponent(att.id)}`, org)}
												alt=""
												loading="lazy" />
										{:else}
											<Icon name={attIcon(att.mime_type)} size={14} />
										{/if}
									</span>
									<span class="att-name">{att.filename || 'attachment'}</span>
									<span class="att-size">{fmtSize(att.size_bytes)}</span>
								</Button>
							{/each}
						</div>
					{/if}
				</div>
			{/if}
		</Expand>
	</section>
{/snippet}

<style>
	.placeholder {
		height: 100%;
	}
	/* The thread is NOT a scroll container: the pane around it (.reading-pane in
	   the mail page) is the one scroller, so keyboard motions, the sticky header
	   and the wheel all act on the same element. min-height keeps the skeleton
	   and short threads filling the pane. */
	.thread {
		position: relative;
		min-height: 100%;
		/* The sticky header slides up by its top padding and subject block
		   (measured: --title-h), so only the action row stays pinned, with
		   --space-3 above it to match the header's --space-3 bottom padding:
		   centred in the stuck bar. */
		--stick-top: calc(-1 * (var(--space-4) + var(--title-h, 0px)));
		/* Expand shows its content with an explicit `visibility: visible`, which
		   would punch through the page's hidden staging slot (and .veiled) and
		   paint the incoming thread over the one on screen. Inherit instead. */
		:global(.expand.show > *) {
			visibility: inherit;
		}
	}
	/* The draft shell has no action row: its whole header stays pinned. */
	.thread.draft {
		--stick-top: 0px;
	}
	/* Loaded but held behind the skeleton: laid out (so its body frame loads
	   and measures) and invisible, out of the flow so the skeleton keeps its place. */
	.messages.veiled {
		position: absolute;
		inset: 0 0 auto 0;
		visibility: hidden;
		pointer-events: none;
	}
	.placeholder {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: var(--space-2);
		color: var(--color-text-disabled);
		text-align: center;
		padding: var(--space-6);
	}
	.ph-mark {
		font-size: 2.5rem;
		opacity: 0.5;
	}
	.ph-title {
		font-size: var(--font-size-1);
		color: var(--color-text);
		margin: 0;
	}
	.ph-sub {
		margin: 0;
		font-size: var(--font-size-0);
	}
	.thread-head {
		position: sticky;
		top: var(--stick-top);
		z-index: 1;
		background: var(--color-bg-1);
		padding: var(--space-4) 0 var(--space-3);
		border-bottom: 1px solid var(--color-border);
	}
	/* The header bar stays full-bleed (background + divider span the pane), but its
	   content rides the same centered column as the message bodies below — so the
	   subject and actions line up with the reading column instead of hugging the
	   pane's left edge. Keep this max-width in sync with .message / .draft-preview. */
	.head-col {
		max-width: 76ch;
		margin: 0 auto;
		padding: 0 var(--space-5);
		/* The toolbar drops its pill labels when the column gets narrow. */
		container: head / inline-size;
	}
	/* A long subject wraps beside the star, which stays top-right. */
	.subject-row {
		display: flex;
		align-items: flex-start;
		gap: var(--space-1) var(--space-2);
		--_control: 36px;
	}
	.subject-row .subject {
		flex: 1;
		min-width: 0;
		/* The first line is level with the middle of the buttons beside it. */
		padding-block: calc((var(--_control) - 1lh) / 2);
		overflow-wrap: anywhere;
	}
	.subject-row .star {
		height: var(--_control);
	}
	.star {
		display: inline-flex;
		align-items: center;
		color: var(--color-warning);
	}
	/* Neutral (non-brand) buttons: Button derives its text and wash from the
	   action colour; point it at the page's own text colour instead, read on the
	   ancestor (--_ink) because the button redefines --color-text itself. */
	.thread {
		--_ink: var(--color-text);
		--_ink-muted: var(--color-text-muted, var(--color-text-disabled));
	}
	.thread :global(.button.neutral:is(.translucent, .transparent)) {
		--color-text: var(--_ink);
		--color-text-active: var(--_ink);
	}
	.msg-actions :global(.button.neutral.transparent) {
		--color-text: var(--_ink-muted);
	}
	.subject-row :global(.button.transparent.star-toggle) {
		flex-shrink: 0;
		height: var(--_control);
		--color-text: var(--_ink-muted);
		--color-text-active: var(--_ink);
	}
	.subject-row :global(.button.transparent.star-toggle.on) {
		--color-text: var(--color-warning);
		--color-text-active: var(--color-warning);
	}
	/* State, not explanation: which account it landed in, and how long it is. */
	.head-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px var(--space-3);
		margin-top: 2px;
		font-size: var(--font-size-00);
		color: var(--color-text-disabled);
		font-variant-numeric: tabular-nums;
	}
	.acct {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex-shrink: 0;
	}
	.toolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-1);
		margin-top: var(--space-3);
		/* Pills: neutral grey, icon + label; only Reply carries the brand colour.
		   The icon/label gap goes on the clickable element, not the .button root:
		   on the split Reply button the root holds both halves, side by side. */
		:global(.button > :is(button, a):not(.dropdown-trigger)) {
			gap: 5px;
		}
		.tb-gap {
			margin-inline: var(--space-1);
		}
		/* The ⋯ pill sits at the far end, apart from the thread actions. */
		> :global(:last-child) {
			margin-left: auto;
		}
	}
	/* Too narrow for the labelled row: the pills go icon-only (a screen reader
	   still reads the label) rather than wrapping the toolbar onto two lines. */
	@container head (max-width: 560px) {
		.pill-label {
			position: absolute;
			width: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
	/* A team conversation has one more pill, and who has it is worth reading. With
	   a draft open there are two more, so the labels go sooner. */
	@container head (max-width: 700px) {
		.toolbar.team:has(:global(.to-draft)) .pill-label:not(.who) {
			position: absolute;
			width: 1px;
			overflow: hidden;
			clip-path: inset(50%);
		}
	}
	.menu-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-4);
		width: 100%;
		kbd {
			color: var(--color-text-disabled);
		}
	}
	/* --- Draft preview --- */
	.draft-tag {
		align-self: center;
		font-size: var(--font-size-00);
		font-weight: var(--font-weight-semibold, 600);
		letter-spacing: 0.02em;
		text-transform: uppercase;
		color: var(--color-primary);
		background: var(--dm-accent-soft);
		padding: 2px var(--space-2);
		border-radius: var(--radius-cap, 99px);
	}
	.draft-preview {
		max-width: 76ch;
		margin: var(--space-4) auto;
		padding: 0 var(--space-5);
	}
	.draft-shell {
		padding-top: var(--space-2);
	}
	.draft-empty {
		margin: 0;
		color: var(--color-text-disabled);
	}
	.subject {
		font-size: var(--font-size-3);
		font-weight: var(--font-weight-semibold, 600);
		letter-spacing: -0.01em;
		margin: 0;
		line-height: 1.25;
	}
	/* --- Skeleton (cursor still moving / body not loaded yet) --- */
	/* A non-interactive message head, styled exactly like the real one so the layout
	   doesn't shift when the messages load. */
	.msg-head.static {
		cursor: default;
		&::before {
			display: none;
		}
		&:active {
			translate: none;
			scale: none;
		}
	}
	/* The framed body sheet is reused verbatim (same border/radius/shadow); only its
	   inner content swaps from shimmer lines to the iframe, so the card never jumps. */
	.body-surface.skeleton {
		background: var(--color-bg-1);
		min-height: 180px;
	}
	.sk {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		padding: var(--space-4) var(--space-4);
	}
	/* The shimmer holds back for a beat: a message that loads fast swaps in with
	   no skeleton ever painting (its space is still reserved — only the paint is
	   delayed, so nothing shifts). Kept under reduced-motion: it's a fade. */
	.sk,
	.sk-line.inline {
		animation: sk-appear 150ms var(--ease-out, ease) 200ms backwards;
	}
	@keyframes sk-appear {
		from {
			opacity: 0;
		}
	}
	.sk-line {
		height: 0.72em;
		border-radius: var(--radius-sm, 4px);
		background: var(--color-bg-3, var(--color-bg-2));
		position: relative;
		overflow: hidden;
	}
	.sk-line.inline {
		display: inline-block;
		height: 0.7em;
		vertical-align: middle;
	}
	/* The travelling highlight. Disabled under reduced-motion (the bars still read as
	   placeholders, just static). */
	.sk-line::after {
		content: '';
		position: absolute;
		inset: 0;
		transform: translateX(-100%);
		background: linear-gradient(
			90deg,
			transparent,
			color-mix(in oklab, var(--color-text) 9%, transparent),
			transparent
		);
		animation: sk-shimmer 1.4s ease-in-out infinite;
	}
	@media (prefers-reduced-motion: reduce) {
		.sk-line::after {
			animation: none;
		}
	}
	@keyframes sk-shimmer {
		100% {
			transform: translateX(100%);
		}
	}
	.tb-gap {
		width: 1px;
		align-self: stretch;
		margin: 2px var(--space-2);
		background: var(--color-border);
	}
	.message {
		max-width: 76ch;
		margin: var(--space-3) auto;
		padding: 0 var(--space-5);
		/* The head's press measures its shrink against this width (100cqi). */
		container-type: inline-size;
	}
	/* In the thread, messages are separated by a hairline and spaced with padding
	   (not margins): inside Expand's clipped wrappers margins wouldn't collapse,
	   and a folded stack must take its separators with it. */
	.messages .message {
		margin-block: 0;
		padding-block: var(--space-3);
		border-top: 1px solid var(--dm-hairline);
	}
	.messages > .message:first-child {
		border-top: none;
	}
	/* --- the dock: reply / note at the end of the conversation --- */
	/* Same column as the mail above it. */
	.dock {
		max-width: 76ch;
		margin: var(--space-3) auto var(--space-6);
		padding: 0 var(--space-5);
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		/* NoteComposer brings its own column; here it's already in one. */
		:global(.team-note) {
			margin: 0;
			padding: 0;
		}
	}
	.dock-tabs {
		display: flex;
		gap: 2px;
		button {
			position: relative;
			min-height: 26px;
			padding: 0 var(--space-2);
			border: none;
			border-radius: var(--radius-cap, 99px);
			background: transparent;
			color: var(--color-text-disabled);
			font: inherit;
			font-size: var(--font-size-0);
			cursor: pointer;
			transition:
				color 250ms,
				background-color 250ms;
			&:hover {
				color: var(--color-text);
				transition: none;
			}
			&[aria-selected='true'] {
				color: var(--color-text);
				background: oklch(from var(--color-text) l c h / 0.07);
			}
			&:focus-visible {
				outline: 2px solid var(--color-primary);
				outline-offset: 1px;
			}
		}
	}
	.reply-bar {
		display: flex;
		align-items: center;
		gap: 2px;
		/* The main field fills the row; its Hint wrapper is the flex item. */
		> :global(:first-child) {
			flex: 1;
			min-width: 0;
			display: flex;
		}
	}
	/* Looks like the field it turns into: a quiet box you click to start writing. */
	.reply-field {
		--_radius: var(--radius-lg, 10px);
		position: relative;
		overflow: hidden;
		display: flex;
		align-items: center;
		gap: var(--space-2);
		width: 100%;
		min-height: 44px;
		padding: 0 var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--_radius);
		background: var(--color-bg-0);
		color: var(--color-text-disabled);
		font: inherit;
		text-align: left;
		cursor: text;
		transition:
			border-color 300ms,
			color 300ms,
			translate 200ms ease;
		@supports (corner-shape: squircle) {
			corner-shape: squircle;
			border-radius: calc(var(--_radius) * 2);
		}
		span {
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		&:hover {
			border-color: oklch(from var(--color-text) l c h / 0.3);
			color: var(--color-text-muted, var(--color-text));
			transition: translate 200ms ease;
		}
		&:active {
			translate: 0 1px;
		}
		&:focus-visible {
			outline: 2px solid var(--color-primary);
			outline-offset: 1px;
		}
	}
	/* "Your reply ↓": a zero-height sticky row at the bottom of the pane. */
	.back-to-reply {
		display: none;
		position: sticky;
		bottom: var(--space-4);
		z-index: 2;
		height: 0;
		justify-content: center;
		button {
			position: relative;
			overflow: hidden;
			translate: 0 -100%;
			display: inline-flex;
			align-items: center;
			gap: 6px;
			min-height: 32px;
			padding: 0 var(--space-3);
			border: 1px solid var(--color-border);
			border-radius: var(--radius-cap, 99px);
			background: var(--color-bg-1);
			color: var(--color-text);
			font: inherit;
			font-size: var(--font-size-0);
			box-shadow: 0 4px 14px oklch(0 0 0 / 0.2);
			cursor: pointer;
			transition: background-color 300ms;
			&:hover {
				background: var(--color-bg-2);
				transition: none;
			}
		}
	}
	/* Mail that arrives while the thread is open (your own sent reply too). */
	.message.arrived {
		animation: arrive 320ms cubic-bezier(0.25, 1, 0.5, 1) both;
	}
	@keyframes arrive {
		from {
			opacity: 0;
			translate: 0 10px;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.message.arrived {
			animation-name: fade-in;
		}
		@keyframes fade-in {
			from {
				opacity: 0;
			}
		}
	}
	/* --- team timeline: internal comments and activity lines --- */
	/* Same column as a message, so notes line up with the mail around them. */
	.note-row {
		max-width: 76ch;
		margin: var(--space-2) auto;
		padding: 0 var(--space-5);
	}
	.note {
		padding: var(--space-3);
		border-radius: var(--radius-md);
		/* Tinted so a note can never be mistaken for mail the customer saw. */
		background: oklch(from var(--color-warning, oklch(0.8 0.15 85)) l c h / 0.12);
		box-shadow: inset 0 0 0 1px oklch(from var(--color-warning, oklch(0.8 0.15 85)) l c h / 0.35);
		@supports (corner-shape: squircle) {
			corner-shape: squircle;
			border-radius: calc(var(--radius-md) * 2);
		}
		&:hover :global(.note-delete) {
			opacity: 1;
			transition: none;
		}
		:global(.note-delete) {
			opacity: 0;
			transition: opacity 200ms;
		}
	}
	.note-head {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		font-size: var(--font-size-0);
		.date {
			margin-left: auto;
		}
	}
	.note-tag {
		font-size: var(--font-size-00);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--color-text-disabled);
	}
	.note-body {
		margin: var(--space-2) 0 0;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.activity {
		display: flex;
		justify-content: center;
		gap: var(--space-2);
		max-width: 76ch;
		margin: var(--space-2) auto;
		padding: 0 var(--space-5);
		font-size: var(--font-size-00);
		color: var(--color-text-disabled);
	}
	.presence {
		color: var(--color-text-muted, var(--color-text-disabled));
		&.replying {
			color: var(--color-warning-text, oklch(0.6 0.15 60));
			font-weight: var(--font-weight-semibold, 600);
		}
	}
	.sent-by {
		color: var(--color-text-disabled);
	}
	/* Land a scrolled-to message just under the pinned action row. */
	.message {
		scroll-margin-top: calc(var(--head-h, 0px) + var(--stick-top, 0px) + var(--space-2));
	}
	/* The message body sits on a contained "sheet" so HTML email (rendered on its
	   own white iframe background) reads as an intentional card instead of a slab
	   bleeding edge-to-edge — which is especially jarring in dark mode. overflow
	   clips the iframe's corners to the radius; the border carries the edge. */
	.body-surface {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
		background: var(--color-bg-0);
		box-shadow: 0 1px 2px color-mix(in oklab, black 6%, transparent);
		/* No fade on thread switches: a warmed body paints within a frame or
		   two, and fading it in would only add back the delay we removed. */
	}
	/* Undesigned mail (a person's note, a plain notification) sits on the pane
	   like text, not inside a card that makes it look like a form. Indented to
	   line up with the sender's name above it. */
	.body-surface.bare {
		border: none;
		border-radius: 0;
		background: transparent;
		box-shadow: none;
		overflow: visible;
		/* avatar (size 2 = 40px) + the head's gap */
		margin-left: calc(40px + var(--space-3));
	}
	.triage-note {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: var(--space-2);
		margin: var(--space-3) var(--space-4) 0;
		padding: var(--space-2) var(--space-3);
		border: 1px solid color-mix(in oklab, var(--color-primary) 25%, var(--color-border));
		border-radius: var(--radius-md);
		background: color-mix(in oklab, var(--color-primary) 6%, var(--color-bg-1));
		font-size: var(--font-size-0);
	}
	.tn-text {
		flex: 1;
		min-width: 200px;
	}
	.tn-conf {
		color: var(--color-text-disabled);
		font-variant-numeric: tabular-nums;
		margin-left: 4px;
	}
	.attachments {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
		margin-top: var(--space-2);
	}
	/* Attachment chips are Buttons (pill, neutral wash, press, ripple, hover):
	   a round type badge, the name, and the size. The badge sits 4px in from the
	   pill's end, so it's a circle concentric with the pill's rounded end. */
	.attachments :global(.button.att-chip) {
		max-width: 300px;
		:global(> a) {
			gap: var(--space-2);
			/* 4px around the badge on the top, bottom and left (even insets). */
			padding-block: 4px;
			padding-left: 4px;
			min-width: 0;
		}
	}
	.att-icon {
		display: grid;
		place-items: center;
		/* The dense size-0 pill is 32.5px tall; with its 4px padding the badge sits
		   ~4px in on every side, a circle concentric with the pill's end. An
		   explicit size, not a stretch: the chip has to measure it before layout,
		   or a stretched badge squeezes the name into an ellipsis. */
		width: 24px;
		height: 24px;
		flex-shrink: 0;
		border-radius: 50%;
		overflow: hidden;
		background: oklch(from var(--_ink) l c h / 0.1);
		color: oklch(from var(--_ink) l c h / 0.7);
		img {
			width: 100%;
			height: 100%;
			object-fit: cover;
		}
	}
	.att-name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.att-size {
		/* Button's own disabled tint derives from the brand colour; dim the ink. */
		color: oklch(from var(--_ink) l c h / 0.55);
		font-size: var(--font-size-00);
		font-variant-numeric: tabular-nums;
		flex-shrink: 0;
	}
	.menu-label {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
	}
	/* The head is a full-width press target. It bleeds --_bleed past the reading
	   column on every side, so its hover fill and ripple frame the avatar and date
	   evenly while the content stays on the column's edges. */
	.msg-head {
		--_bleed: var(--space-2);
		--_radius: var(--radius-lg, 8px);
		position: relative;
		isolation: isolate;
		display: flex;
		align-items: center;
		gap: var(--space-3);
		width: calc(100% + 2 * var(--_bleed));
		margin: calc(-1 * var(--_bleed));
		padding: var(--_bleed);
		background: none;
		border: none;
		border-radius: var(--_radius);
		color: inherit;
		cursor: pointer;
		text-align: left;
		font: inherit;
		transition:
			translate 200ms ease,
			scale 200ms ease;
		@supports (corner-shape: squircle) {
			corner-shape: squircle;
			border-radius: calc(var(--_radius) * 2);
		}
		/* Hover fill: snaps in, fades out (the transition lives on the resting rule). */
		&::before {
			content: '';
			position: absolute;
			inset: 0;
			z-index: -1;
			border-radius: inherit;
			corner-shape: inherit;
			background: var(--color-text);
			opacity: 0;
			transition: opacity 300ms;
		}
		&:hover::before {
			opacity: 0.05;
			transition: none;
		}
		&:focus-visible {
			outline: 2px solid var(--color-primary);
			outline-offset: -2px;
		}
		/* Wide-row press: x gives up a fixed --press-shrink of width however wide
		   the row is (100cqi = the .message container), y squashes. */
		&:active {
			translate: 0 2px;
			scale: 0.98 var(--press-scale-y, 0.85);
			scale: clamp(0.9, 1 - tan(atan2(var(--press-shrink, 20px), 100cqi)), 1)
				var(--press-scale-y, 0.85);
		}
	}
	/* The open/close swaps of the snippet and "to" lines ride Expand; the lines
	   themselves just need to clip to one row. */
	.meta :global(.expand) {
		min-width: 0;
	}
	.date.sched-date {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--color-primary);
	}
	/* A scheduled send: when it goes, and the two things to do about it. */
	.sched-bar {
		--_radius: var(--radius-md, 8px);
		--_pad: var(--space-1);
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-3);
		padding: var(--_pad) var(--_pad) var(--_pad) var(--space-3);
		border-radius: var(--_radius);
		background: oklch(from var(--color-primary) l c h / 0.08);
		color: var(--color-text);
		font-size: var(--font-size-0);
		@supports (corner-shape: squircle) {
			corner-shape: squircle;
			border-radius: calc(var(--_radius) * 2);
		}
		& > :global(svg) {
			flex-shrink: 0;
			color: var(--color-primary);
		}
	}
	.unsent-bar {
		background: oklch(from var(--color-error) l c h / 0.1);
		& > :global(svg) {
			color: var(--color-error);
		}
	}
	.sched-when {
		flex: 1;
		min-width: 0;
		font-variant-numeric: tabular-nums;
	}
	.msg-body {
		/* Padding, not margins: Expand clips its content, so the space (and the
		   card's 1px shadow) must sit inside the measured box. */
		padding: var(--space-3) 0 3px;
	}
	/* The head toggle and its per-message actions are siblings (a button can't
	   hold buttons): the actions sit over space the head reserves on its right. */
	.head-wrap {
		position: relative;
		/* the ⋯ button (~39px) plus a gap before the date */
		--_actions-w: 44px;
	}
	.msg-head.has-actions {
		padding-right: calc(var(--_bleed) + var(--_actions-w));
	}
	.msg-actions {
		position: absolute;
		top: 50%;
		right: 0;
		translate: 0 -50%;
		display: flex;
		gap: 2px;
		color: var(--color-text-disabled);
		/* Snap in on hover/focus, fade out on leave. */
		opacity: 0;
		transition: opacity 300ms;
	}
	.head-wrap:hover .msg-actions,
	.msg-actions:focus-within {
		opacity: 1;
		transition: none;
	}
	@media (hover: none) {
		.msg-actions {
			opacity: 1;
		}
	}
	/* Favicons and logos are small transparent glyphs: give them a backdrop and
	   contain them, as the thread list does, instead of cropping with cover. */
	.msg-head :global(.avatar img) {
		background: var(--color-bg-3);
		object-fit: contain;
		padding: 3px;
		box-sizing: border-box;
	}
	/* "N older messages": the count sits in the avatar column so the row reads
	   as part of the same stack of heads. */
	.stack-count {
		display: grid;
		place-items: center;
		width: 40px;
		height: 40px;
		flex-shrink: 0;
		border-radius: 50%;
		border: 1px solid var(--color-border);
		background: var(--color-bg-2);
		font-size: var(--font-size-0);
		font-weight: var(--font-weight-semibold, 600);
		font-variant-numeric: tabular-nums;
	}
	.stack-label {
		font-size: var(--font-size-0);
		font-weight: var(--font-weight-semibold, 600);
	}
	.meta {
		display: flex;
		flex-direction: column;
		min-width: 0;
		flex: 1;
	}
	.from {
		font-weight: var(--font-weight-semibold, 600);
		font-size: var(--font-size-0);
	}
	.to {
		font-size: var(--font-size-00);
		color: var(--color-text-disabled);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.date {
		margin-left: auto;
		font-size: var(--font-size-00);
		color: var(--color-text-disabled);
		font-variant-numeric: tabular-nums;
		flex-shrink: 0;
	}
	.snippet {
		display: block;
		color: var(--color-text-disabled);
		font-size: var(--font-size-0);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	kbd {
		font-family: var(--font-mono);
		font-size: 0.85em;
		background: var(--color-bg-2);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		padding: 0 5px;
	}
	/* Mobile full-screen reader: a back arrow leads the header, the desktop
	   toolbar row gives way to the page's fixed bottom action bar (the draft
	   shell keeps its toolbar — "Continue editing" has no bottom-bar stand-in),
	   and the reading column hugs the narrower screen. */
	.backbtn {
		display: none;
	}
	@media (max-width: 767px) {
		.backbtn {
			display: grid;
			place-items: center;
			width: 40px;
			height: var(--_control);
			margin-left: calc(-1 * var(--space-2));
			border: none;
			border-radius: var(--radius-md);
			background: none;
			color: var(--color-text-muted, var(--color-text-disabled));
			cursor: pointer;
			flex-shrink: 0;
		}
		.backbtn:active {
			background: var(--color-bg-3);
		}
		.back-to-reply {
			display: flex;
		}
		/* The desktop toolbar gives way to the page's fixed bottom action bar. */
		.toolbar {
			display: none;
		}
		/* No action row to keep pinned: the whole header (back arrow included)
		   stays put, as before. */
		.thread {
			--stick-top: 0px;
		}
		.body-surface.bare {
			margin-left: 0;
		}
		.head-col,
		.message,
		.draft-preview,
		.dock {
			padding-left: var(--space-3);
			padding-right: var(--space-3);
		}
		/* Clear of the page's fixed action bar. */
		.back-to-reply {
			bottom: calc(var(--space-4) + 56px + env(safe-area-inset-bottom));
		}
		.ph-sub {
			display: none;
		}
	}
</style>
