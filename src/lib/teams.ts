/**
 * Teams (shared inboxes) — the bits both the app worker and the browser need.
 *
 * Every mailbox is an auth org, and every org gets its own MailboxServer DO.
 * A user's *personal* mailbox is the org provisioned for them on first sign-in;
 * a *team* is an org created to hold shared accounts (support@, billing@) whose
 * members all see and send from them.
 *
 * Which kind an org is rides in the session JWT for free, as an *entitlement*:
 * the org's `plan` column is an entitlement bitfield, carried as `e` on each
 * `session.org` entry. Team orgs are created with the `team` bit set; every org
 * created before teams existed has plan 0 and is therefore personal. Only
 * server code can write `plan` (the auth library's org update route accepts a
 * name and an owner, nothing else), so no one can turn their mailbox into a team
 * or the reverse.
 *
 * Not `db_id`: delightstack reserves that for the id of the org's database
 * Durable Object (its example app routes with `idFromString(org.db)`).
 *
 * If billing is ever added, delightstack's planned `syncSubscription` rewrites
 * `plan` from the subscription. The team bit must then survive it: keep it in
 * the planned `entitlement_overrides` field (ORed into `e`), or OR it back in.
 */

/**
 * Must match `entitlements` in hooks.server.ts AND server/src/index.ts, in this
 * order: an entitlement's bit is its index. Append only — reordering changes
 * what every stored `plan` means.
 */
export const ENTITLEMENTS = ['ai', 'push', 'domains', 'team'] as const;

/** The `plan` / `e` bit that marks a team org. */
export const TEAM_ENTITLEMENT = 1 << ENTITLEMENTS.indexOf('team');

/** Whether an org's `plan` (or a session's `e`) marks it as a team. */
export function isTeamPlan(plan: number | undefined | null): boolean {
	return ((plan ?? 0) & TEAM_ENTITLEMENT) !== 0;
}

/** Must match `permissions` in hooks.server.ts: bit i = 1 << index. */
export const PERMISSIONS = ['owner', 'admin', 'member'] as const;
export type Role = (typeof PERMISSIONS)[number];

export const ROLE_BITS: Record<Role, number> = { owner: 1, admin: 2, member: 4 };

/** The strongest role a permission bitfield grants, or null for none. */
export function roleOf(permission: number | undefined): Role | null {
	const p = permission ?? 0;
	if (p & ROLE_BITS.owner) return 'owner';
	if (p & ROLE_BITS.admin) return 'admin';
	if (p & ROLE_BITS.member) return 'member';
	return null;
}

/** Owners and admins manage accounts, members and settings. */
export function canAdmin(permission: number | undefined): boolean {
	const p = permission ?? 0;
	return (p & (ROLE_BITS.owner | ROLE_BITS.admin)) !== 0;
}

/** The org entry a session JWT carries per membership. */
export interface SessionOrg {
	/** Permission bitfield. */
	p?: number;
	/** Org name. */
	n?: string;
	/** Entitlement bitfield (the org's `plan`) — the `team` bit marks a team. */
	e?: number;
}

export function isTeamOrg(org: SessionOrg | undefined): boolean {
	return isTeamPlan(org?.e);
}

/** Roles an admin can hand out from the UI (ownership is transferred, never granted). */
export const ASSIGNABLE_ROLES: Role[] = ['admin', 'member'];

export const ROLE_LABEL: Record<Role, string> = {
	owner: 'Owner',
	admin: 'Admin',
	member: 'Member',
};
