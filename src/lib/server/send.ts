/**
 * Compose send endpoints. Renders the editor doc to HTML + text, then hands
 * a queued message to MailboxServer, which stores it (folder=sent,
 * send_status=queued) and starts the undo-send window.
 */
import type { RequestEvent } from '@sveltejs/kit';
import { DelightError } from '@delightstack/utilities';
import { renderHTML, renderText } from '@delightstack/editor/render';
import type { Address } from '#lib/schema.ts';
import { noteAuthor, teamMember } from './teams';

interface SendAttachment {
	r2_key: string;
	filename: string;
	mime_type: string;
	size?: number;
}

const MAX_ATTACHMENTS = 30;

/**
 * Attachments are referenced by an R2 key the client supplies. Every key is
 * `{org_id}/…`; the SyncEngine reads whatever key lands here and attaches its
 * bytes to the outbound mail, so a key outside this org would exfiltrate another
 * tenant's stored mail. Null when any attachment isn't owned by the caller — the
 * same guard body-endpoint.ts enforces on reads (the client CRUD hooks strip r2_key
 * for exactly this reason; sends and drafts are the paths that write it).
 */
function ownAttachments(list: unknown, org_id: string): SendAttachment[] | null {
	const attachments = (Array.isArray(list) ? (list as SendAttachment[]) : []).filter(
		(a) => typeof a?.r2_key === 'string' && a.r2_key && a.filename,
	);
	return attachments.every((a) => a.r2_key.startsWith(`${org_id}/`))
		? attachments.slice(0, MAX_ATTACHMENTS)
		: null;
}
interface SendBody {
	identity_id: string;
	to: Address[];
	cc?: Address[];
	bcc?: Address[];
	subject: string;
	doc: unknown;
	in_reply_to?: string;
	references?: string[];
	thread_id?: string;
	attachments?: SendAttachment[];
	/** The doc as written, without the signature merged in: what an undone
	 *  send reopens with, so the signature isn't added a second time. */
	draft_doc?: unknown;
	/** Epoch ms to send at (schedule send). */
	send_at?: number;
}

/** A scheduled send goes out within a year, like a snooze wakes. */
const MAX_SCHEDULE_MS = 366 * 24 * 60 * 60_000;

/** POST /api/send */
export async function handleSend(event: RequestEvent): Promise<Response> {
	const db = event.locals.db;
	const org_id = event.locals.org_id;
	if (!db || !org_id) return DelightError.badRequest('No mailbox').toResponse();

	const body = (await event.request.json().catch(() => null)) as SendBody | null;
	if (!body?.identity_id) return DelightError.badRequest('Missing identity').toResponse();
	if (!Array.isArray(body.to) || body.to.length === 0) {
		return DelightError.badRequest('No recipients').toResponse();
	}

	// Sending part of what was attached would be worse than not sending.
	if ((body.attachments?.length ?? 0) > MAX_ATTACHMENTS) {
		return DelightError.badRequest(`Attach at most ${MAX_ATTACHMENTS} files.`).toResponse();
	}
	const attachments = ownAttachments(body.attachments, org_id);
	if (!attachments) return DelightError.badRequest('Invalid attachment').toResponse();

	let send_at: number | undefined;
	if (body.send_at != null) {
		send_at = Math.round(Number(body.send_at));
		if (!Number.isFinite(send_at) || send_at <= Date.now()) {
			return DelightError.badRequest('Pick a time in the future.').toResponse();
		}
		if (send_at > Date.now() + MAX_SCHEDULE_MS) {
			return DelightError.badRequest('Schedule it within a year.').toResponse();
		}
	}

	let html = '';
	let text = '';
	try {
		const doc = (body.doc ?? { type: 'doc', content: [] }) as never;
		html = renderHTML(doc);
		text = renderText(doc);
	} catch (err) {
		return DelightError.badRequest(
			`Could not render message: ${(err as Error).message}`,
		).toResponse();
	}

	const result = await db.enqueueSend(
		{
			to: body.to,
			cc: body.cc ?? [],
			bcc: body.bcc ?? [],
			subject: body.subject ?? '',
			html,
			text,
			in_reply_to: body.in_reply_to,
			references: body.references ?? [],
			thread_id: body.thread_id,
			draft_doc: JSON.stringify(body.draft_doc ?? body.doc ?? {}),
			attachments,
			send_at,
		} as never,
		body.identity_id,
		teamMember(event),
	);
	return Response.json(result);
}

/** POST /api/send/:id/undo */
export async function handleUndoSend(event: RequestEvent, messageId: string): Promise<Response> {
	const db = event.locals.db;
	if (!db) return DelightError.badRequest('No mailbox').toResponse();
	const result = await db.undoSend(messageId, noteAuthor(event));
	return Response.json(result);
}

/** POST /api/send/:id/reschedule { send_at } — a past or present time sends it now. */
export async function handleRescheduleSend(
	event: RequestEvent,
	messageId: string,
): Promise<Response> {
	const db = event.locals.db;
	if (!db) return DelightError.badRequest('No mailbox').toResponse();
	const body = (await event.request.json().catch(() => null)) as { send_at?: unknown } | null;
	const send_at = Math.round(Number(body?.send_at));
	if (!Number.isFinite(send_at)) return DelightError.badRequest('Missing send time').toResponse();
	if (send_at > Date.now() + MAX_SCHEDULE_MS) {
		return DelightError.badRequest('Schedule it within a year.').toResponse();
	}
	return Response.json(await db.rescheduleSend(messageId, send_at));
}

/** POST /api/send/:id/retry — send a message that didn't go through again, now. */
export async function handleRetrySend(event: RequestEvent, messageId: string): Promise<Response> {
	const db = event.locals.db;
	if (!db) return DelightError.badRequest('No mailbox').toResponse();
	return Response.json(await db.retrySend(messageId));
}

/** POST /api/drafts — autosave a compose draft. */
export async function handleSaveDraft(event: RequestEvent): Promise<Response> {
	const db = event.locals.db;
	const org_id = event.locals.org_id;
	if (!db || !org_id) return DelightError.badRequest('No mailbox').toResponse();
	const body = (await event.request.json().catch(() => null)) as {
		draft_id?: string;
		identity_id?: string;
		to?: Address[];
		cc?: Address[];
		bcc?: Address[];
		subject?: string;
		doc?: unknown;
		thread_id?: string;
		in_reply_to?: string;
		references?: unknown;
		attachments?: SendAttachment[];
	} | null;
	if (!body?.identity_id) return DelightError.badRequest('Missing identity').toResponse();
	const attachments = body.attachments ? ownAttachments(body.attachments, org_id) : undefined;
	if (attachments === null) return DelightError.badRequest('Invalid attachment').toResponse();
	const result = await db.saveDraft({
		draft_id: body.draft_id,
		identity_id: body.identity_id,
		to: body.to ?? [],
		cc: body.cc ?? [],
		bcc: body.bcc ?? [],
		attachments: attachments?.map((a) => ({
			filename: a.filename,
			mime_type: a.mime_type,
			size: a.size ?? 0,
			r2_key: a.r2_key,
		})),
		subject: body.subject ?? '',
		doc: JSON.stringify(body.doc ?? {}),
		thread_id: typeof body.thread_id === 'string' ? body.thread_id : undefined,
		in_reply_to: typeof body.in_reply_to === 'string' ? body.in_reply_to : undefined,
		references: Array.isArray(body.references)
			? body.references.filter((r): r is string => typeof r === 'string').slice(0, 100)
			: undefined,
		author: noteAuthor(event),
		member: teamMember(event),
	});
	return Response.json(result);
}

/** POST /api/drafts/claim — a personal mailbox's owner takes its unclaimed drafts. */
export async function handleClaimDrafts(event: RequestEvent): Promise<Response> {
	const db = event.locals.db;
	const author = noteAuthor(event);
	if (!db || !author || event.locals.org_is_team) return Response.json({ claimed: 0 });
	return Response.json(await db.claimDrafts(author.id));
}

/** DELETE /api/drafts/:id */
export async function handleDeleteDraft(event: RequestEvent, id: string): Promise<Response> {
	const db = event.locals.db;
	if (!db) return DelightError.badRequest('No mailbox').toResponse();
	return Response.json(await db.deleteDraft(id));
}
