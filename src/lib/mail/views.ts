/**
 * Maps a UI view name (the `/mail/[view]` param) to a thread search query.
 * Pure — unit-tested in views.test.ts. The `folder` enum values match the schema.
 */
export interface ThreadQuery {
	where?: Record<string, unknown>;
	order?: Array<{ field: string; direction: 'ASC' | 'DESC' }>;
	term?: string;
	limit?: number;
}

const BY_LAST_MESSAGE: ThreadQuery['order'] = [{ field: 'last_message_at', direction: 'DESC' }];

/** Enum `where` uses `{ eq }`; string[] fields take a plain string. */
function folderIs(folder: string) {
	return { folder: { eq: folder } };
}

export function viewToQuery(
	view: string,
	opts: { account_id?: string; term?: string; me?: string } = {},
): ThreadQuery {
	const account = opts.account_id ? { account_ids: opts.account_id } : {};
	const base: ThreadQuery = { order: BY_LAST_MESSAGE, limit: 100 };

	switch (view) {
		case 'inbox':
			return { ...base, where: { ...folderIs('inbox'), ...account } };
		case 'filtered':
			return { ...base, where: { ...folderIs('quarantine'), ...account } };
		case 'notifications':
		case 'pitches':
			return { ...base, where: { ...folderIs(view), ...account } };
		case 'starred':
			return { ...base, where: { starred: true, ...account } };
		case 'snoozed':
			// Soonest wake first — the top row is the next thing coming back.
			return {
				where: { ...folderIs('snoozed'), ...account },
				order: [{ field: 'snoozed_until', direction: 'ASC' }],
				limit: 100,
			};
		case 'scheduled':
			// Every conversation with a send waiting — a new message (its own
			// thread) or a reply (its thread stays where it is). Soonest first.
			return {
				where: { scheduled_at: { gt: 0 }, ...account },
				order: [{ field: 'scheduled_at', direction: 'ASC' }],
				limit: 100,
			};
		case 'outbox':
			// Every conversation with a send that hasn't gone through. Oldest first.
			return {
				where: { outbox_at: { gt: 0 }, ...account },
				order: [{ field: 'outbox_at', direction: 'ASC' }],
				limit: 100,
			};
		case 'sent':
			return { ...base, where: { ...folderIs('sent'), ...account } };
		case 'drafts':
			// Your drafts, wherever they are: a reply draft lives in the conversation
			// it answers (inbox, archive…), a new message in its own Drafts thread.
			return opts.me
				? { ...base, where: { draft_by: opts.me, ...account } }
				: { ...base, where: { ...folderIs('drafts'), ...account } };
		case 'archive':
			return { ...base, where: { ...folderIs('archive'), ...account } };
		case 'spam':
			return { ...base, where: { ...folderIs('spam'), ...account } };
		case 'trash':
			return { ...base, where: { ...folderIs('trash'), ...account } };
		case 'search':
			return { ...base, term: opts.term, where: account };
		default:
			if (view.startsWith('label/')) {
				const label_id = view.slice('label/'.length);
				return { ...base, where: { label_ids: label_id, ...account } };
			}
			return { ...base, where: { ...folderIs('inbox'), ...account } };
	}
}

/** The folder a view maps to, or undefined for cross-folder views
 *  (starred/search/label). Used to scope message-index searches. */
export function folderOfView(view: string): string | undefined {
	const map: Record<string, string> = {
		inbox: 'inbox',
		filtered: 'quarantine',
		notifications: 'notifications',
		pitches: 'pitches',
		sent: 'sent',
		drafts: 'drafts',
		archive: 'archive',
		spam: 'spam',
		trash: 'trash',
		snoozed: 'snoozed',
	};
	return map[view];
}

/** Human label for a view, used in the list header + document title. */
export function viewTitle(view: string): string {
	const map: Record<string, string> = {
		inbox: 'Inbox',
		filtered: 'AI Filtered',
		notifications: 'Notifications',
		pitches: 'Pitches',
		starred: 'Starred',
		snoozed: 'Snoozed',
		scheduled: 'Scheduled',
		outbox: 'Outbox',
		sent: 'Sent',
		drafts: 'Drafts',
		archive: 'Archive',
		spam: 'Spam',
		trash: 'Trash',
		search: 'Search',
	};
	return map[view] ?? (view.startsWith('label/') ? 'Label' : 'Mail');
}
