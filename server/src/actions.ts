/**
 * DB-integrated thread actions (outbound). Applies the pure patch
 * from src/lib/mail/actions.ts to the thread + its messages, optimistically.
 * MailboxServer fans out provider write-back jobs after this returns.
 */
import {
	computeThreadPatch,
	type ThreadActionName,
	type ThreadStateForAction,
	type Folder,
} from '../../src/lib/mail/actions';
import type { DbLike } from './ingest';
import type { Address, Message } from '../../src/lib/schema';
import type { DiscardedDraft, StoredAttachment } from '../../src/lib/mailbox-rpc';

export interface ThreadActionRequest {
	thread_ids: string[];
	action: string;
	folder?: string;
	label_id?: string;
	snooze_until?: number;
	/** In a team, whose drafts a `discard` may throw away. */
	member_id?: string;
}

export interface ThreadActionResult {
	affected: string[];
	/** Drafts and scheduled sends thrown away on the way, so undo can restore them. */
	discarded: DiscardedDraft[];
	/** Threads that were nothing but drafts, and were deleted with them. */
	deleted: string[];
}

/** One create/update/delete for the DO's declarative transaction API. */
type TxOp =
	| { update: { type: string; id: string | number; data: Record<string, unknown> } }
	| { delete: { type: string; id: string | number } };

// Stay safely under the transaction API's 5000-op ceiling; flushing at a
// thread boundary keeps each thread's changes atomic.
const MAX_OPS_PER_TRANSACTION = 1000;

/** The files stored with a message. */
export function storedAttachments(db: DbLike, message_id: string): StoredAttachment[] {
	const rows = db.exec(
		`SELECT filename, mime_type, size_bytes, r2_key FROM attachment WHERE message_id = ?`,
		message_id,
	) as Array<{ filename: string; mime_type: string; size_bytes: number; r2_key: string | null }>;
	return rows.flatMap((a) =>
		a.r2_key
			? [{ filename: a.filename, mime_type: a.mime_type, size: a.size_bytes, r2_key: a.r2_key }]
			: [],
	);
}

/** Everything needed to save a draft again after it's deleted. */
function snapshotDraft(db: DbLike, message_id: string): DiscardedDraft | null {
	const msg = db.get('message', message_id) as unknown as Message;
	const identity = db.exec(
		`SELECT id FROM identity WHERE email = ? LIMIT 1`,
		msg.identity_email ?? '',
	) as Array<{ id: string }>;
	if (!identity.length) return null;
	let doc: unknown = {};
	try {
		doc = JSON.parse(msg.draft_doc || '{}');
	} catch {
		/* an unreadable doc restores as an empty one */
	}
	return {
		thread_id: String(msg.thread_id),
		identity_id: String(identity[0].id),
		to: (msg.to as Address[] | null) ?? [],
		cc: (msg.cc as Address[] | null) ?? [],
		bcc: (msg.bcc as Address[] | null) ?? [],
		subject: msg.subject ?? '',
		doc,
		in_reply_to: msg.in_reply_to || undefined,
		references: msg.references ?? [],
		attachments: storedAttachments(db, message_id),
		scheduled: !msg.is_draft,
	};
}

export function applyThreadActionLocal(db: DbLike, req: ThreadActionRequest): ThreadActionResult {
	const affected: string[] = [];
	const discarded: DiscardedDraft[] = [];
	const deleted: string[] = [];
	const action = req.action as ThreadActionName;

	// Every write goes through the declarative transaction API — NEVER raw SQL.
	// Raw UPDATE/DELETE bypasses the Orama search index, delete tombstones, and
	// websocket broadcasts: a raw-deleted thread stayed in the index forever
	// (reappearing on every device as an unopenable ghost that still matched
	// searches), and raw flag updates were invisible to other devices. Batching
	// all ops into one transaction also means each entity's index serializes
	// once per flush instead of once per row.
	let ops: TxOp[] = [];
	const flush = () => {
		if (!ops.length) return;
		db.transaction(ops);
		ops = [];
	};

	for (const thread_id of req.thread_ids) {
		let thread: Record<string, unknown>;
		try {
			thread = db.get('thread', thread_id);
		} catch {
			continue;
		}

		const state: ThreadStateForAction = {
			folder: (thread.folder as Folder) ?? 'inbox',
			starred: !!thread.starred,
			unread_count: (thread.unread_count as number) ?? 0,
			message_count: (thread.message_count as number) ?? 0,
			label_ids: (thread.label_ids as string[]) ?? [],
		};

		const patch = computeThreadPatch(action, state, {
			folder: req.folder as Folder | undefined,
			label_id: req.label_id,
			snooze_until: req.snooze_until,
		});

		const rows = db.exec(
			`SELECT id, COALESCE(is_draft, 0) AS is_draft, send_status FROM message WHERE thread_id = ?`,
			thread_id,
		) as Array<{ id: string; is_draft: number; send_status: string | null }>;

		// Throwing a draft away leaves the conversation it answers alone.
		if (action === 'discard') {
			const drafts = rows.filter((r) => {
				if (!r.is_draft) return false;
				if (!req.member_id) return true;
				const author = (db.get('message', r.id) as unknown as Message).sent_by?.id;
				return !author || author === req.member_id;
			});
			if (!drafts.length) continue;
			for (const { id } of drafts) {
				const draft = snapshotDraft(db, id);
				if (draft) discarded.push(draft);
				ops.push({ delete: { type: 'message', id } });
			}
			if (drafts.length === rows.length) {
				ops.push({ delete: { type: 'thread', id: thread_id } });
				deleted.push(thread_id);
			} else {
				const draft_by = ((thread.draft_by as string[] | null) ?? []).filter(
					(id) => !!req.member_id && id !== req.member_id,
				);
				ops.push({ update: { type: 'thread', id: thread_id, data: { draft_by } } });
			}
			if (ops.length >= MAX_OPS_PER_TRANSACTION) flush();
			affected.push(thread_id);
			continue;
		}
		const message_ids = rows.map((r) => r.id);
		// Unsent drafts and scheduled sends are local only: no provider copy to
		// move, and folder/flag changes mean nothing to them. Trashing (or
		// spamming) a conversation discards them (a scheduled send's outbox row
		// finds its message gone and drops); a conversation that was nothing but
		// those goes entirely.
		const unsent = (r: { is_draft: number; send_status: string | null }) =>
			!!r.is_draft || r.send_status === 'scheduled';
		const draft_ids = rows.filter(unsent).map((r) => r.id);
		const mail_ids = rows.filter((r) => !unsent(r)).map((r) => r.id);
		const had_scheduled = rows.some((r) => !r.is_draft && r.send_status === 'scheduled');
		const discards = patch.folder === 'trash' || patch.folder === 'spam';
		if (discards) {
			for (const id of draft_ids) {
				const draft = snapshotDraft(db, id);
				if (draft) discarded.push(draft);
			}
		}
		if (discards && draft_ids.length && !mail_ids.length) {
			patch.hard_delete = true;
			deleted.push(thread_id);
		}

		if (patch.hard_delete) {
			// Delete-forever hard-deletes locally after moving to trash on the
			// provider. Tombstoned deletes so every device drops the rows too.
			for (const id of message_ids) ops.push({ delete: { type: 'message', id } });
			// A team conversation's comments and activity go with it.
			const event_ids = (
				db.exec(`SELECT id FROM thread_event WHERE thread_id = ?`, thread_id) as Array<{
					id: string;
				}>
			).map((r) => r.id);
			for (const id of event_ids) ops.push({ delete: { type: 'thread_event', id } });
			ops.push({ delete: { type: 'thread', id: thread_id } });
		} else {
			const threadUpdate: Record<string, unknown> = {};
			if (patch.folder !== undefined) threadUpdate.folder = patch.folder;
			if (patch.starred !== undefined) threadUpdate.starred = patch.starred;
			if (patch.unread_count !== undefined)
				threadUpdate.unread_count = patch.unread_count;
			if (patch.label_ids !== undefined) threadUpdate.label_ids = patch.label_ids;
			if (patch.snoozed_until !== undefined)
				threadUpdate.snoozed_until = patch.snoozed_until;
			if (discards && draft_ids.length) {
				for (const id of draft_ids) ops.push({ delete: { type: 'message', id } });
				threadUpdate.draft_by = [];
				if (had_scheduled) threadUpdate.scheduled_at = 0;
			}
			if (Object.keys(threadUpdate).length) {
				ops.push({ update: { type: 'thread', id: thread_id, data: threadUpdate } });
			}

			// Propagate to message rows where the change is per-message.
			const messageUpdate: Record<string, unknown> = {};
			if (
				patch.folder !== undefined &&
				patch.provider_op !== 'read' &&
				patch.provider_op !== 'unread'
			) {
				messageUpdate.folder = patch.folder;
			}
			if (patch.mark_read) messageUpdate.is_read = true;
			if (patch.mark_unread) messageUpdate.is_read = false;
			if (patch.starred !== undefined) messageUpdate.is_starred = patch.starred;
			if (Object.keys(messageUpdate).length) {
				for (const id of mail_ids) {
					ops.push({ update: { type: 'message', id, data: messageUpdate } });
				}
			}
		}

		if (ops.length >= MAX_OPS_PER_TRANSACTION) flush();
		affected.push(thread_id);
	}

	flush();
	return { affected, discarded, deleted };
}
