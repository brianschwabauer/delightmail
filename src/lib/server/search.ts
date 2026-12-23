/**
 * POST /api/messages/search — operator searches (from:, to:, subject:, before:,
 * after:), answered from the message rows. Word searches use the synced index.
 */
import type { RequestEvent } from '@sveltejs/kit';
import { DelightError } from '@delightstack/utilities';
import type { MessageSearch } from '#lib/mailbox-rpc.ts';

const MAX_TEXT = 200;

export async function handleMessageSearch(event: RequestEvent): Promise<Response> {
	const db = event.locals.db;
	if (!db) return DelightError.badRequest('No mailbox').toResponse();
	const body = (await event.request.json().catch(() => null)) as Record<string, unknown> | null;
	const text = (v: unknown) =>
		typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_TEXT) : undefined;
	const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
	const query: MessageSearch = {
		term: text(body?.term),
		from: text(body?.from),
		to: text(body?.to),
		subject: text(body?.subject),
		after: time(body?.after),
		before: time(body?.before),
		folder: text(body?.folder),
		unread: body?.unread === true,
		starred: body?.starred === true,
	};
	if (
		!query.from &&
		!query.to &&
		!query.subject &&
		query.after === undefined &&
		query.before === undefined
	) {
		return DelightError.badRequest('Nothing to search for').toResponse();
	}
	return Response.json(await db.searchMessages(query));
}
