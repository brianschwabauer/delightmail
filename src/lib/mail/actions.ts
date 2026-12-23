/**
 * Pure mapping from a user/AI action to the field changes it makes on a thread
 * (and its messages). Unit-tested in actions.test.ts. The DB write + provider
 * job fan-out lives in server/src/actions.ts.
 */
export type ThreadActionName =
	| 'archive'
	| 'trash'
	| 'delete'
	| 'spam'
	| 'read'
	| 'unread'
	| 'star'
	| 'unstar'
	| 'move'
	| 'label'
	| 'snooze'
	/** Throw away the drafts in a conversation; the conversation itself stays. */
	| 'discard';

export type Folder =
	| 'inbox'
	| 'archive'
	| 'trash'
	| 'spam'
	| 'sent'
	| 'drafts'
	| 'snoozed'
	| 'scheduled'
	| 'quarantine'
	| 'notifications'
	| 'pitches';

export interface ThreadStateForAction {
	folder: Folder;
	starred: boolean;
	unread_count: number;
	message_count: number;
	label_ids?: string[];
}

export interface ThreadPatch {
	folder?: Folder;
	starred?: boolean;
	unread_count?: number;
	label_ids?: string[];
	/** Epoch-ms wake time (snooze); 0 clears it (any move out of snoozed). */
	snoozed_until?: number;
	/** True when the message rows also need is_read flipped. */
	mark_read?: boolean;
	mark_unread?: boolean;
	/** True when this action hard-deletes locally (delete forever). */
	hard_delete?: boolean;
	/** The provider operation this maps to (for two-way sync). */
	provider_op:
		| 'archive'
		| 'trash'
		| 'delete_forever'
		| 'spam'
		| 'read'
		| 'unread'
		| 'star'
		| 'unstar'
		| 'move'
		| 'label'
		| 'none';
}

export function computeThreadPatch(
	action: ThreadActionName,
	state: ThreadStateForAction,
	opts: { folder?: Folder; label_id?: string; snooze_until?: number } = {},
): ThreadPatch {
	switch (action) {
		case 'archive':
			return { folder: 'archive', snoozed_until: 0, provider_op: 'archive' };
		case 'trash':
			return { folder: 'trash', snoozed_until: 0, provider_op: 'trash' };
		case 'delete':
			// Delete forever — Gmail scope caveat handled at the provider layer.
			return { folder: 'trash', hard_delete: true, provider_op: 'delete_forever' };
		case 'spam':
			return { folder: 'spam', snoozed_until: 0, provider_op: 'spam' };
		case 'read':
			return { unread_count: 0, mark_read: true, provider_op: 'read' };
		case 'unread':
			return {
				unread_count: Math.max(1, state.message_count),
				mark_unread: true,
				provider_op: 'unread',
			};
		case 'star':
			return { starred: true, provider_op: 'star' };
		case 'unstar':
			return { starred: false, provider_op: 'unstar' };
		case 'move':
			return { folder: (opts.folder ?? 'inbox') as Folder, snoozed_until: 0, provider_op: 'move' };
		case 'snooze':
			// The thread hides in `snoozed` until snoozed_until; the MailboxServer's
			// wake job moves it back to the inbox. Gmail's copy archives while
			// snoozed (so other clients quiet down too) and returns on wake.
			return {
				folder: 'snoozed',
				snoozed_until: opts.snooze_until ?? Date.now() + 60 * 60_000,
				provider_op: 'archive',
			};
		case 'label': {
			const set = new Set(state.label_ids ?? []);
			if (opts.label_id) set.add(opts.label_id);
			return { label_ids: [...set], provider_op: 'label' };
		}
		default:
			return { provider_op: 'none' };
	}
}

/** What a thread looked like before an action, as far as undo needs to know. */
export interface ThreadBefore {
	folder: string;
	starred: boolean;
	unread_count: number;
	snoozed_until: number;
}

/** One request that puts some of the threads back. */
export interface UndoStep {
	thread_ids: string[];
	action: ThreadActionName;
	folder?: string;
	snooze_until?: number;
}

/**
 * The requests that reverse an action. A selection can span folders (a search, the
 * Starred view), so each thread goes back to its own; and a flag is only flipped
 * back on the threads the action changed.
 */
export function undoSteps(
	action: ThreadActionName,
	before: ReadonlyMap<string, ThreadBefore>,
	folder: string | undefined,
	now: number,
): UndoStep[] {
	const idsWhere = (test: (b: ThreadBefore) => boolean) =>
		[...before].filter(([, b]) => test(b)).map(([id]) => id);
	const flip = (thread_ids: string[], inverse: ThreadActionName): UndoStep[] =>
		thread_ids.length ? [{ thread_ids, action: inverse }] : [];
	switch (action) {
		case 'star':
			return flip(idsWhere((b) => !b.starred), 'unstar');
		case 'unstar':
			return flip(idsWhere((b) => b.starred), 'star');
		case 'read':
			return flip(idsWhere((b) => b.unread_count > 0), 'unread');
		case 'unread':
			return flip(idsWhere((b) => b.unread_count === 0), 'read');
		case 'archive':
		case 'trash':
		case 'spam':
		case 'move':
		case 'snooze': {
			const steps = new Map<string, UndoStep>();
			for (const [id, b] of before) {
				if (action === 'move' && b.folder === folder) continue;
				// Back to sleep until the time it was snoozed for, unless that has passed.
				const snoozed = b.folder === 'snoozed';
				const asleep = snoozed && b.snoozed_until > now + 1000;
				const key = asleep ? `snooze:${b.snoozed_until}` : b.folder;
				const step = steps.get(key);
				if (step) step.thread_ids.push(id);
				else if (asleep) {
					steps.set(key, { thread_ids: [id], action: 'snooze', snooze_until: b.snoozed_until });
				} else {
					steps.set(key, { thread_ids: [id], action: 'move', folder: snoozed ? 'inbox' : b.folder });
				}
			}
			return [...steps.values()];
		}
		default:
			return [];
	}
}

const FOLDER_LABELS: Record<string, string> = {
	inbox: 'the inbox',
	archive: 'the archive',
	quarantine: 'AI Filtered',
	notifications: 'Notifications',
	pitches: 'Pitches',
};

/** What an action did, for its toast. */
export function actionLabel(action: ThreadActionName, n: number, folder?: string): string {
	const what = n === 1 ? '' : ` ${n} conversations`;
	switch (action) {
		case 'archive':
			return `Archived${what}`;
		case 'trash':
			return `Moved${what} to trash`;
		case 'spam':
			return `Marked${what} as spam`;
		case 'move':
			return `Moved${what} to ${FOLDER_LABELS[folder ?? 'inbox'] ?? folder}`;
		case 'snooze':
			return `Snoozed${what}`;
		case 'star':
			return `Starred${what}`;
		case 'unstar':
			return n === 1 ? 'Star removed' : `Removed the star from ${n} conversations`;
		case 'read':
			return `Marked${what} as read`;
		case 'unread':
			return `Marked${what} as unread`;
		case 'discard':
			return n === 1 ? 'Draft discarded' : `Discarded ${n} drafts`;
		default:
			return 'Done';
	}
}
