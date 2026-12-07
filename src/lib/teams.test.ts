import { describe, expect, it } from 'vitest';
import { canAdmin, ENTITLEMENTS, isTeamOrg, roleOf, ROLE_BITS, TEAM_ENTITLEMENT } from './teams';

describe('roles', () => {
	it('names the strongest role a bitfield grants', () => {
		expect(roleOf(ROLE_BITS.owner | ROLE_BITS.member)).toBe('owner');
		expect(roleOf(ROLE_BITS.admin)).toBe('admin');
		expect(roleOf(ROLE_BITS.member)).toBe('member');
		expect(roleOf(0)).toBeNull();
		expect(roleOf(undefined)).toBeNull();
	});

	it('lets owners and admins set a mailbox up, never members', () => {
		expect(canAdmin(ROLE_BITS.owner)).toBe(true);
		expect(canAdmin(ROLE_BITS.admin)).toBe(true);
		expect(canAdmin(ROLE_BITS.member)).toBe(false);
		expect(canAdmin(0)).toBe(false);
	});

	it('tells teams from personal mailboxes by the session entitlement bit', () => {
		expect(isTeamOrg({ p: 1, e: TEAM_ENTITLEMENT })).toBe(true);
		// Other entitlements alongside it don't matter.
		expect(isTeamOrg({ p: 1, e: TEAM_ENTITLEMENT | 1 })).toBe(true);
		expect(isTeamOrg({ p: 1, e: 0 })).toBe(false);
		expect(isTeamOrg({ p: 1, e: 1 | 2 | 4 })).toBe(false);
		expect(isTeamOrg({ p: 1 })).toBe(false);
		expect(isTeamOrg(undefined)).toBe(false);
	});

	it('appends `team` after the entitlements that existed before it', () => {
		// Stored plans encode entitlements by index: the old ones must keep theirs.
		expect(ENTITLEMENTS.slice(0, 3)).toEqual(['ai', 'push', 'domains']);
		expect(TEAM_ENTITLEMENT).toBe(8);
	});
});
