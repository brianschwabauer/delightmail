import { describe, expect, it } from 'vitest';
import { pushRecipients, teamMailTargets } from './team-push';

describe('teamMailTargets', () => {
	const modes = new Map<string, string | null>([
		['alice', 'all'],
		['bob', 'mine'],
		['cara', 'mine_unassigned'],
	]);
	const members = ['alice', 'bob', 'cara', 'dan'];

	it('unassigned mail: everyone but those who only want their own', () => {
		expect(teamMailTargets(members, modes, null)).toEqual(['alice', 'cara', 'dan']);
	});

	it('assigned mail: everything-members and the assignee', () => {
		expect(teamMailTargets(members, modes, 'bob')).toEqual(['alice', 'bob', 'dan']);
		expect(teamMailTargets(members, modes, 'cara')).toEqual(['alice', 'cara', 'dan']);
	});
});

describe('pushRecipients', () => {
	const subs = [{ user_id: 'alice' }, { user_id: 'bob' }, { user_id: null }];
	it('targets only the named members in a team', () => {
		expect(pushRecipients(subs, ['bob'])).toEqual([{ user_id: 'bob' }]);
	});
	it('reaches every device without targets (personal mailbox)', () => {
		expect(pushRecipients(subs, undefined)).toBe(subs);
	});
});
