/**
 * DB-integrated ingest orchestration. Takes normalized messages from the
 * sync adapters / email() handler and writes them into MailboxServer:
 *   raw/body already in R2 → metadata + excerpt into SQLite → threading →
 *   counters. Idempotent on rfc822_message_id (unique index).
 *
 * The pure threading algorithm lives in src/lib/mail/threading.ts.
 */
import { z } from 'zod';
import type { Address } from '../../src/lib/schema';
import {
	resolveThread,
	normalizeSubject,
	type ThreadCandidate,
	type ThreadLookups,
} from '../../src/lib/mail/threading';
import { toExcerpt, toPreview } from '../../src/lib/mail/mime';

/** A source-agnostic message ready for ingest. */
export interface NormalizedMessage {
	rfc822_message_id: string;
	account_id: string;
	identity_email?: string;
	gmail_thread_id?: string;
	in_reply_to?: string;
	references?: string[];
	provider_ids?: Record<string, unknown>;
	from?: Address;
	to?: Address[];
	cc?: Address[];
	bcc?: Address[];
	reply_to?: Address[];
	subject?: string;
	snippet?: string;
	text_excerpt?: string;
	body_keys?: { raw?: string; html?: string; text?: string };
	date: number;
	is_read?: boolean;
	is_starred?: boolean;
	is_outbound?: boolean;
	folder?: string;
	headers_subset?: Record<string, unknown>;
	attachments?: Array<{
		filename: string;
		mime_type: string;
		size_bytes: number;
		content_id?: string;
		r2_key: string;
	}>;
	/** User (non-system) provider labels to map onto DelightMail labels. */
	labels?: Array<{ name: string; provider_id: string }>;
	attachment_count?: number;
	size_bytes?: number;
}

/** The subset of MailboxServer methods ingest uses (structural, avoids cycles). */
export interface DbLike {
	exec(sql: string, ...bindings: unknown[]): Array<Record<string, unknown>>;
	get(entity_type: string, id: string | number): Record<string, unknown>;
	create(entity_type: string, data: Record<string, unknown>): Record<string, unknown>;
	update(
		entity_type: string,
		id: string | number,
		data: Record<string, unknown>,
	): Record<string, unknown>;
	delete(entity_type: string, id: string | number): void;
	/**
	 * Declarative multi-op write. One transaction serializes each touched
	 * entity's search index ONCE (a single-op write pays the same full-index
	 * serialization), and — unlike raw SQL — keeps the index, delete
	 * tombstones, and websocket broadcasts in sync.
	 */
	transaction(
		operations: Array<
			| { create: { type: string; data: Record<string, unknown> } }
			| { update: { type: string; id: string | number; data: Record<string, unknown> } }
			| { delete: { type: string; id: string | number } }
			| { exec: { statement: string; bindings?: unknown[] } }
		>,
	): unknown[];
	/**
	 * True while an outbound provider write for this Gmail message is still
	 * queued (or retrying) on the SyncEngine. Fetched provider flag/folder state
	 * then predates the local action and must not overwrite it — see
	 * reconcileExistingMessage.
	 */
	hasPendingProviderOp?(gmail_id: string): boolean;
	/**
	 * True while database 3 is still moving object fields out of `json` into
	 * their own columns. Lookups by Gmail id then also read the old location;
	 * after it, they use only the indexed column expression.
	 */
	jsonColumnsMovePending?(): boolean;
}

export interface IngestResult {
	ingested: number;
	skipped: number;
	new_messages: Array<{
		id: string;
		thread_id: string;
		folder: string;
		from?: Address;
		subject?: string;
		is_outbound: boolean;
	}>;
}

export function ingestBatch(db: DbLike, batch: NormalizedMessage[]): IngestResult {
	const result: IngestResult = { ingested: 0, skipped: 0, new_messages: [] };

	for (const msg of batch) {
		// Idempotency is PER-ACCOUNT: the same message delivered to two
		// connected accounts stays two rows. Scoping the check by account_id is
		// what keeps the Gmail→DelightMail migration overlap from collapsing.
		const existing = db.exec(
			`SELECT id, thread_id FROM message
			 WHERE rfc822_message_id = ? AND account_id = ? LIMIT 1`,
			msg.rfc822_message_id,
			msg.account_id,
		) as Array<{ id: string; thread_id: string }>;
		if (existing.length) {
			result.skipped++;
			reconcileExistingMessage(db, existing[0], msg);
			continue;
		}
		// Gmail replaces the Message-ID of mail sent through its API, so the
		// sent copy syncing back never matches the row enqueueSend made. That
		// row already carries the Gmail id (markSendResult), so match on it.
		const sent_copy = findByGmailId(db, msg);
		if (sent_copy) {
			result.skipped++;
			adoptProviderMessageId(db, sent_copy, msg);
			reconcileExistingMessage(db, sent_copy, msg);
			continue;
		}

		const participants = collectParticipants(msg);
		const participant_emails = participants.map((p) => p.email ?? '').filter(Boolean);

		const lookups = makeLookups(db);
		const decision = resolveThread(
			{
				gmail_thread_id: msg.gmail_thread_id,
				in_reply_to: msg.in_reply_to,
				references: msg.references,
				subject: msg.subject,
				participant_emails,
				self_emails: msg.identity_email ? [msg.identity_email] : [],
				date: msg.date,
			},
			lookups,
		);

		const folder = (msg.folder ?? (msg.is_outbound ? 'sent' : 'inbox')) as string;
		// Resolve user provider-labels to DelightMail label rows (with provider_map).
		const label_ids = resolveLabelIds(db, msg);

		// Thread create + message insert + counter update must land together.
		// DatabaseServer.transaction is a *declarative batch* API and can't express
		// "create thread → reference its new id → update its counters", so we rely on
		// the DO's single-threaded, synchronous execution: this block runs to
		// completion with no interleaving, which is the atomicity guarantee we need.
		const run = (): { message_id: string; thread_id: string } => {
			let thread_id = decision.thread_id;
			if (!thread_id) {
				const thread = db.create('thread', {
					subject: msg.subject ?? '(no subject)',
					subject_normalized: decision.subject_normalized,
					snippet: msg.snippet ?? msg.text_excerpt?.slice(0, 120),
					participants,
					participant_text: participantText(participants),
					account_ids: [msg.account_id],
					message_count: 0,
					unread_count: 0,
					starred: msg.is_starred ?? false,
					has_attachments: (msg.attachment_count ?? 0) > 0,
					folder,
					last_message_at: msg.date,
					label_ids: label_ids.length ? label_ids : undefined,
					gmail_thread_ids: msg.gmail_thread_id
						? [{ account_id: msg.account_id, thread_id: msg.gmail_thread_id }]
						: undefined,
				});
				thread_id = thread.id as string;
			}

			const created = db.create('message', {
				thread_id,
				account_id: msg.account_id,
				identity_email: msg.identity_email,
				rfc822_message_id: msg.rfc822_message_id,
				in_reply_to: msg.in_reply_to,
				references: msg.references,
				provider_ids: msg.provider_ids,
				from: msg.from,
				from_text: msg.from ? addressText(msg.from) : undefined,
				to: msg.to,
				cc: msg.cc,
				bcc: msg.bcc,
				reply_to: msg.reply_to,
				subject: msg.subject,
				// Already stripped + excerpted by the parse path; this is a
				// byte-accurate clamp for any adapter that hands over raw text.
				text_excerpt: msg.text_excerpt ? toExcerpt(msg.text_excerpt) : undefined,
				preview: toPreview(msg.text_excerpt),
				body_keys: msg.body_keys,
				date: msg.date,
				is_read: msg.is_read ?? !!msg.is_outbound,
				is_starred: msg.is_starred ?? false,
				is_outbound: msg.is_outbound ?? false,
				folder,
				headers_subset: msg.headers_subset,
				attachment_count: msg.attachment_count ?? 0,
				size_bytes: msg.size_bytes ?? 0,
			});

			updateThreadCounters(db, thread_id, msg, participants, label_ids);

			// Attachment rows (bytes already in R2) for the reading-pane chips.
			for (const att of msg.attachments ?? []) {
				db.create('attachment', {
					message_id: created.id,
					filename: att.filename,
					mime_type: att.mime_type,
					size_bytes: att.size_bytes,
					content_id: att.content_id,
					r2_key: att.r2_key,
				});
			}
			return { message_id: created.id as string, thread_id };
		};
		const { message_id, thread_id } = run();

		// Contact autocomplete + the known-correspondent guardrail depend on this
		// running — without it the contact table stays empty and the guard
		// never fires. Inbound records the sender; outbound records recipients.
		maintainContacts(db, msg);

		result.ingested++;
		result.new_messages.push({
			id: message_id,
			thread_id,
			folder,
			from: msg.from,
			subject: msg.subject,
			is_outbound: msg.is_outbound ?? false,
		});
	}

	return result;
}

function makeLookups(db: DbLike): ThreadLookups {
	return {
		byGmailThreadId(gmail_thread_id) {
			// The plain expression matches idx_message_gmail_thread_id (MailboxServer);
			// the COALESCE form can't use it and scans every message.
			const rows = db.exec(
				db.jsonColumnsMovePending?.()
					? `SELECT thread_id FROM message
					   WHERE COALESCE(json_extract(provider_ids, '$.gmail_thread_id'),
					                  json_extract(json, '$.provider_ids.gmail_thread_id')) = ? LIMIT 1`
					: `SELECT thread_id FROM message
					   WHERE json_extract(provider_ids, '$.gmail_thread_id') = ? LIMIT 1`,
				gmail_thread_id,
			);
			return rows[0]?.thread_id as string | undefined;
		},
		byMessageId(rfc822_message_id) {
			const rows = db.exec(
				`SELECT thread_id FROM message WHERE rfc822_message_id = ? LIMIT 1`,
				rfc822_message_id,
			);
			return rows[0]?.thread_id as string | undefined;
		},
		bySubject(subject_normalized) {
			const rows = db.exec(
				`SELECT id, last_message_at,
				        COALESCE(participants, json_extract(json, '$.participants')) AS participants
				 FROM thread
				 WHERE subject_normalized = ? ORDER BY last_message_at DESC LIMIT 20`,
				subject_normalized,
			);
			return rows.map((r) => {
				const parts = safeArray(r.participants as string | null) as Address[];
				return {
					id: r.id as string,
					subject_normalized,
					participant_emails: parts.map((p) => p.email ?? '').filter(Boolean),
					last_message_at: (r.last_message_at as number) ?? 0,
				} satisfies ThreadCandidate;
			});
		},
	};
}

/**
 * Reconcile an already-ingested message against a re-fetched copy (resync,
 * 404-recovery, backfill overlap). The dedup skip used to only backfill provider
 * ids and discard the authoritative flag/folder state, so read/archived changes
 * made while the history cursor was stale could never be repaired.
 *
 * The pending-op guard below closes the other direction of that race: while a
 * local trash/archive's Gmail write is still queued behind a long sync job, a
 * re-fetch carries PRE-action labels — applying them yanked the thread back
 * into the inbox until the write-back's own echo re-trashed it (the "items
 * reappear ~10s after archiving, then vanish again" jank). Local intent wins
 * until the SyncEngine confirms the provider write.
 */
/** This account's message row with the same Gmail id, if any. */
function findByGmailId(
	db: DbLike,
	msg: NormalizedMessage,
): { id: string; thread_id: string } | undefined {
	const gmail_id = msg.provider_ids?.gmail_id;
	if (typeof gmail_id !== 'string' || !gmail_id) return undefined;
	// The plain expression matches idx_message_gmail_id (MailboxServer).
	const rows = db.exec(
		db.jsonColumnsMovePending?.()
			? `SELECT id, thread_id FROM message
			   WHERE COALESCE(json_extract(provider_ids, '$.gmail_id'),
			                  json_extract(json, '$.provider_ids.gmail_id')) = ? AND account_id = ? LIMIT 1`
			: `SELECT id, thread_id FROM message
			   WHERE json_extract(provider_ids, '$.gmail_id') = ? AND account_id = ? LIMIT 1`,
		gmail_id,
		msg.account_id,
	) as Array<{ id: string; thread_id: string }>;
	return rows[0];
}

/**
 * Take the Message-ID the provider actually sent, so replies to this message
 * (In-Reply-To / References) name the id its recipients saw, and keep the raw
 * .eml the provider copy brought.
 */
function adoptProviderMessageId(
	db: DbLike,
	existing: { id: string },
	msg: NormalizedMessage,
): void {
	let cur: { rfc822_message_id?: string; body_keys?: NormalizedMessage['body_keys'] };
	try {
		cur = db.get('message', existing.id) as never;
	} catch {
		return;
	}
	const patch: Record<string, unknown> = {};
	if (msg.rfc822_message_id && cur.rfc822_message_id !== msg.rfc822_message_id) {
		patch.rfc822_message_id = msg.rfc822_message_id;
	}
	if (msg.body_keys?.raw && !cur.body_keys?.raw) {
		patch.body_keys = { ...cur.body_keys, raw: msg.body_keys.raw };
	}
	if (!Object.keys(patch).length) return;
	try {
		db.update('message', existing.id, patch);
	} catch {
		/* best-effort: the row still dedupes on its Gmail id */
	}
}

/** Local-only folders that Gmail represents as plain archive. */
const PARKED_FOLDERS = new Set(['snoozed', 'quarantine', 'notifications', 'pitches']);

function reconcileExistingMessage(
	db: DbLike,
	existing: { id: string; thread_id: string },
	msg: NormalizedMessage,
): void {
	if (msg.provider_ids && Object.keys(msg.provider_ids).length) {
		try {
			db.update('message', existing.id, { provider_ids: msg.provider_ids });
		} catch {
			/* best-effort */
		}
	}

	const gmail_id = msg.provider_ids?.gmail_id;
	if (typeof gmail_id === 'string' && gmail_id && db.hasPendingProviderOp?.(gmail_id)) return;

	let cur: { is_read?: unknown; is_starred?: unknown; folder?: string };
	try {
		cur = db.get('message', existing.id) as never;
	} catch {
		return;
	}
	const nextRead = msg.is_read ?? !!msg.is_outbound;
	const nextStarred = msg.is_starred ?? false;
	const nextFolder = (msg.folder ?? (msg.is_outbound ? 'sent' : 'inbox')) as string;

	const patch: Record<string, unknown> = {};
	if (!!cur.is_read !== nextRead) patch.is_read = nextRead;
	if (!!cur.is_starred !== nextStarred) patch.is_starred = nextStarred;
	// Gmail has no Notifications/Pitches/Snoozed/AI Filtered: those archive
	// there, so Gmail reporting "archived" for them is agreement, not a move.
	if (cur.folder !== nextFolder && !(nextFolder === 'archive' && PARKED_FOLDERS.has(cur.folder ?? ''))) {
		patch.folder = nextFolder;
	}
	if (!Object.keys(patch).length) return;

	try {
		db.update('message', existing.id, patch);
	} catch {
		return;
	}
	recomputeThreadFromMessages(db, existing.thread_id);
}

/** Recompute a thread's unread_count / folder / starred from its message rows,
 * after a flag reconcile. Thread lives in inbox if any message does,
 *  otherwise it follows its newest message. */
function recomputeThreadFromMessages(db: DbLike, thread_id: string): void {
	const rows = db.exec(
		`SELECT is_read, is_starred, is_outbound, folder FROM message WHERE thread_id = ?`,
		thread_id,
	) as Array<{ is_read?: unknown; is_starred?: unknown; is_outbound?: unknown; folder?: string }>;
	if (!rows.length) return;

	let unread = 0;
	let anyInbox = false;
	let anyStarred = false;
	for (const r of rows) {
		if (!r.is_outbound && !r.is_read) unread++;
		if (r.folder === 'inbox') anyInbox = true;
		if (r.is_starred) anyStarred = true;
	}
	const newest = db.exec(
		`SELECT folder FROM message WHERE thread_id = ? ORDER BY date DESC LIMIT 1`,
		thread_id,
	) as Array<{ folder?: string }>;
	const folder = anyInbox ? 'inbox' : (newest[0]?.folder ?? 'archive');

	try {
		db.update('thread', thread_id, { unread_count: unread, folder, starred: anyStarred });
	} catch {
		/* best-effort */
	}
}

function updateThreadCounters(
	db: DbLike,
	thread_id: string,
	msg: NormalizedMessage,
	participants: Address[],
	label_ids: string[],
): void {
	const thread = db.get('thread', thread_id) as {
		message_count?: number;
		unread_count?: number;
		participants?: Address[];
		account_ids?: string[];
		folder?: string;
		last_message_at?: number;
		has_attachments?: boolean;
		starred?: boolean;
		label_ids?: string[];
		gmail_thread_ids?: Array<{ account_id: string; thread_id: string }>;
	};
	const mergedLabels = [...new Set([...(thread.label_ids ?? []), ...label_ids])];

	const mergedParticipants = dedupeAddresses([...(thread.participants ?? []), ...participants]);
	const accountIds = new Set([...(thread.account_ids ?? []), msg.account_id]);
	const inbound = !msg.is_outbound;
	// Any parked thread wakes — not just archive/snoozed. A thread sitting in
	// trash, spam, or AI quarantine otherwise swallows every future inbound
	// message silently: the message row lands with folder inbox, but the UI
	// lists THREADS by folder, so it's invisible everywhere (GitHub sends one
	// long-lived thread per issue — trash it once and the issue goes dark).
	const wasAsleep =
		thread.folder === 'archive' ||
		thread.folder === 'snoozed' ||
		thread.folder === 'trash' ||
		thread.folder === 'spam' ||
		thread.folder === 'quarantine' ||
		thread.folder === 'notifications' ||
		thread.folder === 'pitches';

	// A new inbound message promotes a parked thread back to inbox — a reply is
	// exactly what a snooze is waiting for. A thread you started sits in Sent;
	// the first reply to it belongs in the inbox too, as it does in Gmail.
	const wakes =
		inbound && (wasAsleep || thread.folder === 'sent') && (msg.folder ?? 'inbox') === 'inbox';
	const nextFolder = wakes ? 'inbox' : thread.folder;

	const gmailIds = thread.gmail_thread_ids ?? [];
	if (msg.gmail_thread_id && !gmailIds.some((g) => g.thread_id === msg.gmail_thread_id)) {
		gmailIds.push({ account_id: msg.account_id, thread_id: msg.gmail_thread_id });
	}

	// The list preview (snippet/subject) must come from the thread's NEWEST
	// message. Gmail backfill ingests newest→oldest, so writing them
	// unconditionally left every imported multi-message thread previewing its
	// FIRST-ever message until new mail arrived.
	const is_newest = msg.date >= (thread.last_message_at ?? 0);

	db.update('thread', thread_id, {
		message_count: (thread.message_count ?? 0) + 1,
		unread_count: (thread.unread_count ?? 0) + (inbound && !(msg.is_read ?? false) ? 1 : 0),
		participants: mergedParticipants,
		participant_text: participantText(mergedParticipants),
		account_ids: [...accountIds],
		folder: nextFolder,
		last_message_at: Math.max(thread.last_message_at ?? 0, msg.date),
		snippet: is_newest ? (msg.snippet ?? msg.text_excerpt?.slice(0, 120)) : undefined,
		starred: thread.starred || (msg.is_starred ?? false),
		label_ids: mergedLabels.length ? mergedLabels : undefined,
		has_attachments: thread.has_attachments || (msg.attachment_count ?? 0) > 0,
		subject: is_newest ? (msg.subject ?? undefined) : undefined,
		subject_normalized: is_newest ? normalizeSubject(msg.subject) : undefined,
		gmail_thread_ids: gmailIds.length ? gmailIds : undefined,
		snoozed_until: wakes ? 0 : undefined,
		// New mail from outside is unread for every member of a team mailbox (in a
		// personal one the client ignores read_by and reads unread_count).
		read_by: inbound ? [] : undefined,
	});
}

/**
 * Ensure a DelightMail `label` row exists for each user provider-label on the
 * message, recording the provider id in `provider_map` for two-way sync, and
 * return the label row ids. No-op when the message carries no user labels.
 */
function resolveLabelIds(db: DbLike, msg: NormalizedMessage): string[] {
	if (!msg.labels?.length) return [];
	const ids: string[] = [];
	for (const l of msg.labels) {
		const id = ensureLabel(db, l.name, msg.account_id, l.provider_id);
		if (id) ids.push(id);
	}
	return ids;
}

function ensureLabel(
	db: DbLike,
	name: string,
	account_id: string,
	provider_id: string,
): string | undefined {
	const rows = db.exec(
		`SELECT id, COALESCE(provider_map, json_extract(json, '$.provider_map')) AS provider_map
		 FROM label WHERE name = ? LIMIT 1`,
		name,
	) as Array<{ id: string; provider_map?: string | null }>;
	if (rows.length) {
		const id = rows[0].id;
		const existing = safeArray(rows[0].provider_map ?? null) as Array<{
			account_id: string;
			provider_id: string;
		}>;
		if (!existing.some((p) => p.account_id === account_id && p.provider_id === provider_id)) {
			db.update('label', id, {
				provider_map: [...existing, { account_id, provider_id }],
			});
		}
		return id;
	}
	const created = db.create('label', {
		name,
		provider_map: [{ account_id, provider_id }],
		position: 0,
	});
	return created.id as string;
}

/**
 * Maintain the contact table on every ingested message. Sending to someone marks
 * them a known correspondent ("never auto-trash known correspondents").
 */
export function maintainContacts(db: DbLike, msg: NormalizedMessage): void {
	const now = Date.now();
	if (msg.is_outbound) {
		for (const a of [...(msg.to ?? []), ...(msg.cc ?? [])]) upsertContact(db, a, true, now);
	} else if (msg.from) {
		upsertContact(db, msg.from, false, now);
	}
}

function upsertContact(db: DbLike, a: Address, sent: boolean, now: number): void {
	const email = (a.email ?? '').toLowerCase();
	if (!email) return;
	// contact.email is the ONE ingest-written field with `.email()` schema
	// validation. A malformed address (spam senders, mangled headers) must skip
	// the contact upsert, not throw — the throw failed the whole ingest batch,
	// the page retried 7× against the same message, and the backfill then gave
	// up with all older mail permanently missing ("Field 'email' is invalid").
	if (!z.email().safeParse(email).success) return;
	const rows = db.exec(
		`SELECT id, send_count, receive_count FROM contact WHERE email = ? LIMIT 1`,
		email,
	) as Array<{ id: string; send_count?: number; receive_count?: number }>;
	if (rows.length) {
		const r = rows[0];
		const send_count = (r.send_count ?? 0) + (sent ? 1 : 0);
		const receive_count = (r.receive_count ?? 0) + (sent ? 0 : 1);
		db.update('contact', r.id, {
			send_count,
			receive_count,
			last_interacted_at: now,
			is_known_correspondent: send_count > 0,
			...(a.name ? { name: a.name } : {}),
		});
	} else {
		db.create('contact', {
			email,
			name: a.name,
			send_count: sent ? 1 : 0,
			receive_count: sent ? 0 : 1,
			last_interacted_at: now,
			is_known_correspondent: sent,
		});
	}
}

function collectParticipants(msg: NormalizedMessage): Address[] {
	const all: Address[] = [];
	if (msg.from) all.push(msg.from);
	for (const list of [msg.to, msg.cc]) {
		if (list) all.push(...list);
	}
	return dedupeAddresses(all);
}

function dedupeAddresses(list: Address[]): Address[] {
	const seen = new Set<string>();
	const out: Address[] = [];
	for (const a of list) {
		const key = (a.email ?? '').toLowerCase();
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push({ name: a.name, email: a.email });
	}
	return out;
}

function participantText(list: Address[]): string {
	return list.map((a) => [a.name, a.email].filter(Boolean).join(' ')).join(', ');
}

function addressText(a: Address): string {
	return [a.name, a.email].filter(Boolean).join(' ');
}

/** A JSON array column's value, or `[]` when it is missing or unreadable. */
function safeArray(s: string | null): unknown[] {
	if (!s) return [];
	try {
		const parsed: unknown = JSON.parse(s);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}
