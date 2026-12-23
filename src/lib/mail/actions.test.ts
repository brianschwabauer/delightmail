import { describe, it, expect } from 'vitest';
import {
	computeThreadPatch,
	undoSteps,
	actionLabel,
	type ThreadBefore,
	type ThreadStateForAction,
} from './actions';

const base: ThreadStateForAction = {
	folder: 'inbox',
	starred: false,
	unread_count: 2,
	message_count: 3,
	label_ids: [],
};

describe('computeThreadPatch', () => {
	it('archive moves to archive folder', () => {
		expect(computeThreadPatch('archive', base)).toMatchObject({
			folder: 'archive',
			provider_op: 'archive',
		});
	});

	it('trash moves to trash', () => {
		expect(computeThreadPatch('trash', base)).toMatchObject({
			folder: 'trash',
			provider_op: 'trash',
		});
	});

	it('delete forever moves to trash AND hard-deletes locally', () => {
		const p = computeThreadPatch('delete', base);
		expect(p.folder).toBe('trash');
		expect(p.hard_delete).toBe(true);
		expect(p.provider_op).toBe('delete_forever');
	});

	it('spam moves to spam', () => {
		expect(computeThreadPatch('spam', base).folder).toBe('spam');
	});

	it('read clears unread and marks messages read', () => {
		const p = computeThreadPatch('read', base);
		expect(p.unread_count).toBe(0);
		expect(p.mark_read).toBe(true);
		expect(p.folder).toBeUndefined();
	});

	it('unread restores unread count to at least message_count', () => {
		const p = computeThreadPatch('unread', { ...base, unread_count: 0 });
		expect(p.unread_count).toBe(3);
		expect(p.mark_unread).toBe(true);
	});

	it('star / unstar toggle the starred flag', () => {
		expect(computeThreadPatch('star', base).starred).toBe(true);
		expect(computeThreadPatch('unstar', { ...base, starred: true }).starred).toBe(false);
	});

	it('move honors the target folder', () => {
		expect(computeThreadPatch('move', base, { folder: 'spam' }).folder).toBe('spam');
	});

	it('label adds a label id without duplicating', () => {
		const p = computeThreadPatch('label', { ...base, label_ids: ['a'] }, { label_id: 'b' });
		expect(p.label_ids?.sort()).toEqual(['a', 'b']);
		const p2 = computeThreadPatch('label', { ...base, label_ids: ['a'] }, { label_id: 'a' });
		expect(p2.label_ids).toEqual(['a']);
	});
});

describe('undoSteps', () => {
	const NOW = 1_000_000;
	const was = (over: Partial<ThreadBefore> = {}): ThreadBefore => ({
		folder: 'inbox',
		starred: false,
		unread_count: 0,
		snoozed_until: 0,
		...over,
	});

	it('puts each thread back in its own folder', () => {
		const before = new Map([
			['a', was()],
			['b', was({ folder: 'archive' })],
			['c', was()],
		]);
		expect(undoSteps('trash', before, undefined, NOW)).toEqual([
			{ thread_ids: ['a', 'c'], action: 'move', folder: 'inbox' },
			{ thread_ids: ['b'], action: 'move', folder: 'archive' },
		]);
	});

	it('puts a snoozed thread back to sleep until its own time', () => {
		const before = new Map([['a', was({ folder: 'snoozed', snoozed_until: NOW + 60_000 })]]);
		expect(undoSteps('archive', before, undefined, NOW)).toEqual([
			{ thread_ids: ['a'], action: 'snooze', snooze_until: NOW + 60_000 },
		]);
	});

	it('wakes a snoozed thread whose time has passed', () => {
		const before = new Map([['a', was({ folder: 'snoozed', snoozed_until: NOW - 1 })]]);
		expect(undoSteps('trash', before, undefined, NOW)).toEqual([
			{ thread_ids: ['a'], action: 'move', folder: 'inbox' },
		]);
	});

	it('flips a flag back only where the action changed it', () => {
		const before = new Map([
			['a', was({ starred: true, unread_count: 2 })],
			['b', was()],
		]);
		expect(undoSteps('star', before, undefined, NOW)).toEqual([
			{ thread_ids: ['b'], action: 'unstar' },
		]);
		expect(undoSteps('read', before, undefined, NOW)).toEqual([
			{ thread_ids: ['a'], action: 'unread' },
		]);
	});

	it('leaves alone what a move did not move', () => {
		const before = new Map([
			['a', was({ folder: 'archive' })],
			['b', was()],
		]);
		expect(undoSteps('move', before, 'archive', NOW)).toEqual([
			{ thread_ids: ['b'], action: 'move', folder: 'inbox' },
		]);
	});
});

describe('actionLabel', () => {
	it('says what happened', () => {
		expect(actionLabel('trash', 1)).toBe('Moved to trash');
		expect(actionLabel('trash', 3)).toBe('Moved 3 conversations to trash');
		expect(actionLabel('archive', 1)).toBe('Archived');
		expect(actionLabel('move', 1, 'inbox')).toBe('Moved to the inbox');
	});
});
