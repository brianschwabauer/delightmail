/**
 * Per-member state of a team conversation, as the client shows it.
 *
 * In a team mailbox `unread_count` is shared: it counts mail nobody has dealt
 * with in the provider's sense, and reading in the app never lowers it. Who has
 * read the latest mail is `read_by`. So a conversation is unread for a member
 * when it has unread mail and they aren't in `read_by` — each person gets their
 * own unread dot, and new inbound mail (which resets `read_by`) relights it for
 * everyone.
 */
import type { Thread } from '#lib/schema.ts';

/** The unread count a member sees on a team thread. */
export function teamUnread(thread: Pick<Thread, 'unread_count' | 'read_by'>, me: string): number {
	const read_by = (thread.read_by as string[] | null | undefined) ?? [];
	return read_by.includes(me) ? 0 : (thread.unread_count ?? 0);
}

/**
 * The thread as a member of its team sees it (their own unread state), or the
 * thread untouched in a personal mailbox. Returns the same object when nothing
 * changes, so list rendering keeps its identity.
 */
export function asSeenBy<T extends Pick<Thread, 'unread_count' | 'read_by'>>(
	thread: T,
	team: boolean,
	me: string,
): T {
	if (!team) return thread;
	const unread = teamUnread(thread, me);
	return unread === (thread.unread_count ?? 0) ? thread : { ...thread, unread_count: unread };
}
