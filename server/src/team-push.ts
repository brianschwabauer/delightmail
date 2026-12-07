/**
 * Who on a team hears about what. Pure — unit-tested in team-push.test.ts.
 */

/** A member's "Show in my inbox" choice (member_pref.inbox). */
export type InboxMode = 'all' | 'mine_unassigned' | 'mine';

/**
 * The members to notify about new mail in a conversation: those whose inbox
 * includes it — everything, theirs and unassigned, or only theirs. A member
 * with no saved choice gets everything.
 */
export function teamMailTargets(
	members: string[],
	modes: Map<string, string | null>,
	assignee: string | null,
): string[] {
	return members.filter((user_id) => {
		const mode = (modes.get(user_id) ?? 'all') as InboxMode;
		if (mode === 'mine') return assignee === user_id;
		if (mode === 'mine_unassigned') return !assignee || assignee === user_id;
		return true;
	});
}

/** The device subscriptions a push goes to: every device, or the named members' only. */
export function pushRecipients<T extends { user_id?: string | null }>(
	subs: T[],
	user_ids: string[] | undefined,
): T[] {
	if (!user_ids) return subs;
	return subs.filter((s) => !!s.user_id && user_ids.includes(s.user_id));
}
