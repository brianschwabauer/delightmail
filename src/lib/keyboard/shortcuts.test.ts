import { describe, expect, it } from 'vitest';
import folder_rail from '../components/FolderRail.svelte?raw';
import mail_layout from '../../routes/mail/+layout.svelte?raw';
import mail_page from '../../routes/mail/[view]/+page.svelte?raw';
import { CUSTOM_SHORTCUTS, FIXED_SHORTCUTS, findKeyConflict } from './shortcuts.ts';

const ALL = [...CUSTOM_SHORTCUTS, ...FIXED_SHORTCUTS];

describe('shortcut list', () => {
	it('has every key the app registers', () => {
		const registered = [mail_layout, mail_page, folder_rail].flatMap((source) =>
			[...source.matchAll(/\bkeys: '([^']+)'/g)].map((m) => m[1]),
		);
		expect(registered.length).toBeGreaterThan(50);
		const known = new Set(ALL.map((s) => s.keys));
		expect(registered.filter((keys) => !known.has(keys))).toEqual([]);
	});
});

describe('findKeyConflict', () => {
	it('finds none among the defaults', () => {
		for (const s of CUSTOM_SHORTCUTS) expect(findKeyConflict(s, ALL)).toBeNull();
	});
	it('finds another action on the same key', () => {
		expect(findKeyConflict({ keys: 'r', action: 'Archive' }, ALL)).toMatchObject({
			kind: 'same',
			other: { action: 'Reply' },
		});
	});
	it('tells r from R', () => {
		expect(findKeyConflict({ keys: 'R', action: 'Archive' }, ALL)?.other.action).toBe('Reply all');
	});
	it('allows the second key an action already has', () => {
		expect(findKeyConflict({ keys: 'e', action: 'Archive' }, ALL)).toBeNull();
		expect(findKeyConflict({ keys: 'e', action: 'Trash' }, ALL)?.other.action).toBe('Archive');
	});
	it('finds a key that starts a two-key shortcut, and the reverse', () => {
		expect(findKeyConflict({ keys: 'g', action: 'Archive' }, ALL)?.kind).toBe('first_key');
		expect(findKeyConflict({ keys: 'd d', action: 'Archive' }, ALL)).toMatchObject({
			kind: 'covers',
			other: { action: 'Trash' },
		});
	});
});
