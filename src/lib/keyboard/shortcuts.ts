/**
 * What the Keyboard settings page needs to know about the shortcuts without the
 * mail view (which registers them) being mounted. shortcuts.test.ts fails when a
 * key is registered there and missing here.
 */
export interface Shortcut {
	/** As the keyboard engine writes them: 'a', 'Ctrl+k', 'g i'. */
	keys: string;
	action: string;
}

/** The action keys that make sense to remap, with their default key. */
export const CUSTOM_SHORTCUTS: Shortcut[] = [
	{ keys: 'n', action: 'Compose' },
	{ keys: 'a', action: 'Archive' },
	{ keys: 'd', action: 'Trash' },
	{ keys: 's', action: 'Toggle star' },
	{ keys: 'u', action: 'Toggle read/unread' },
	{ keys: '!', action: 'Mark spam' },
	{ keys: 'U', action: 'Unsubscribe' },
	{ keys: 'v', action: 'Move to…' },
];

/** Keys that always do the same thing. The second key of a custom action (c, e, m)
 *  has that action's name, so giving the action that key is no conflict. */
export const FIXED_SHORTCUTS: Shortcut[] = [
	{ keys: 'c', action: 'Compose' },
	{ keys: 'e', action: 'Archive' },
	{ keys: 'm', action: 'Move to…' },
	{ keys: 'j', action: 'Down' },
	{ keys: 'k', action: 'Up' },
	{ keys: 'ArrowDown', action: 'Down' },
	{ keys: 'ArrowUp', action: 'Up' },
	{ keys: 'Ctrl+ArrowDown', action: 'Down ×5' },
	{ keys: 'Ctrl+ArrowUp', action: 'Up ×5' },
	{ keys: 'PageDown', action: 'Page down' },
	{ keys: 'PageUp', action: 'Page up' },
	{ keys: 'Home', action: 'Top' },
	{ keys: 'End', action: 'Bottom' },
	{ keys: 'g g', action: 'Top' },
	{ keys: 'G', action: 'Bottom' },
	{ keys: ']', action: 'Next thread' },
	{ keys: '[', action: 'Previous thread' },
	{ keys: 'l', action: 'Into reader' },
	{ keys: 'ArrowRight', action: 'Into reader' },
	{ keys: 'Enter', action: 'Open thread' },
	{ keys: 'h', action: 'Back to folders / list' },
	{ keys: 'ArrowLeft', action: 'Back to folders / list' },
	{ keys: 'Escape', action: 'Close / clear' },
	{ keys: 'x', action: 'Select / deselect' },
	{ keys: 'Space', action: 'Select & next' },
	{ keys: 'Shift+ArrowDown', action: 'Select down' },
	{ keys: 'Shift+ArrowUp', action: 'Select up' },
	{ keys: 'Ctrl+Shift+ArrowDown', action: 'Select down ×5' },
	{ keys: 'Ctrl+Shift+ArrowUp', action: 'Select up ×5' },
	{ keys: 'Shift+PageDown', action: 'Select page down' },
	{ keys: 'Shift+PageUp', action: 'Select page up' },
	{ keys: 'Shift+Home', action: 'Select to top' },
	{ keys: 'Shift+End', action: 'Select to bottom' },
	{ keys: 'J', action: 'Select down' },
	{ keys: 'K', action: 'Select up' },
	{ keys: 'D', action: 'Delete forever' },
	{ keys: 'z', action: 'Snooze' },
	{ keys: 'A', action: 'Assign to me' },
	{ keys: 'C', action: 'Add a note' },
	{ keys: 'r', action: 'Reply' },
	{ keys: 'R', action: 'Reply all' },
	{ keys: 'w', action: 'Forward' },
	{ keys: 'y y', action: 'Copy sender address' },
	{ keys: 'y f', action: 'Copy sender address' },
	{ keys: 'y s', action: 'Copy subject' },
	{ keys: 'y b', action: 'Copy body text' },
	{ keys: 'y a', action: 'Copy attachment' },
	{ keys: 'y l', action: 'Copy link to conversation' },
	{ keys: '/', action: 'Search' },
	{ keys: 'f', action: 'Filter loaded list' },
	{ keys: '?', action: 'Keyboard help' },
	{ keys: 'Ctrl+k', action: 'Command palette' },
	{ keys: 'Ctrl+z', action: 'Undo' },
	{ keys: 'g i', action: 'Go to Inbox' },
	{ keys: 'g f', action: 'Go to AI Filtered' },
	{ keys: 'g n', action: 'Go to Notifications' },
	{ keys: 'g p', action: 'Go to Pitches' },
	{ keys: 'g s', action: 'Go to Starred' },
	{ keys: 'g t', action: 'Go to Sent' },
	{ keys: 'g d', action: 'Go to Drafts' },
	{ keys: 'g a', action: 'Go to Archive' },
	...Array.from({ length: 9 }, (_, i) => ({
		keys: `Ctrl+${i + 1}`,
		action: i === 0 ? 'All accounts' : `Account ${i}`,
	})),
];

export interface KeyConflict {
	other: Shortcut;
	/** same: both have this key. first_key: this key only starts the other one, so
	 *  the engine waits for the next key. covers: the other key starts this one. */
	kind: 'same' | 'first_key' | 'covers';
}

/** The first shortcut that gets in the way of `shortcut`, if any does. */
export function findKeyConflict(shortcut: Shortcut, all: Shortcut[]): KeyConflict | null {
	const { keys, action } = shortcut;
	const others = all.filter((s) => s.action !== action);
	const same = others.find((s) => s.keys === keys);
	if (same) return { other: same, kind: 'same' };
	const longer = others.find((s) => s.keys.startsWith(`${keys} `));
	if (longer) return { other: longer, kind: 'first_key' };
	const shorter = others.find((s) => keys.startsWith(`${s.keys} `));
	if (shorter) return { other: shorter, kind: 'covers' };
	return null;
}
