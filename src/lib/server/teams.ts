/**
 * Team (shared inbox) endpoints — `/api/teams/*`.
 *
 * A team is an auth org created with the `team` entitlement bit in its `plan`
 * (see #lib/teams.ts). Its
 * mail lives in its own MailboxServer DO, exactly like a personal mailbox; these
 * routes only manage who belongs to it.
 *
 * Authorization reads the caller's CURRENT role from the AuthServer, not the
 * session JWT: a JWT stays valid for up to an hour, and an admin who was demoted
 * or removed must not keep inviting people for that hour.
 */
import type { RequestEvent } from '@sveltejs/kit';
import { DelightError } from '@delightstack/utilities';
import { sendTransactionalEmail } from './email';
import { countDocs, type ListableDb } from './db-list';
import { isDevEnv } from './is-dev';
import type { TeamActor } from '#lib/mailbox-rpc.ts';
import {
	ASSIGNABLE_ROLES,
	ROLE_BITS,
	TEAM_ENTITLEMENT,
	isTeamPlan,
	canAdmin,
	roleOf,
	type Role,
	type SessionOrg,
} from '#lib/teams.ts';

/**
 * The member behind a request on a team mailbox, or undefined on a personal one.
 * Mailbox methods take it to record who did what and keep per-member state.
 */
export function teamMember(event: RequestEvent): TeamActor | undefined {
	if (!event.locals.org_is_team) return undefined;
	const session = event.locals.session as { uid?: string; name?: string } | undefined;
	if (!session?.uid) return undefined;
	return { id: session.uid, name: session.name || 'A teammate' };
}

/**
 * Whoever is signed in, as the author of a note. Notes exist in every mailbox:
 * a team's are comments its members share, a personal mailbox's are private.
 */
export function noteAuthor(event: RequestEvent): TeamActor | undefined {
	const session = event.locals.session as { uid?: string; name?: string } | undefined;
	if (!session?.uid) return undefined;
	return { id: session.uid, name: session.name || 'You' };
}

/**
 * POST /api/threads/assign { thread_ids, assignee_id | null } — team mailboxes
 * only. The assignee must be a current member of the team.
 */
export async function handleAssign(event: RequestEvent): Promise<Response> {
	const db = event.locals.db;
	const member = teamMember(event);
	const org_id = event.locals.org_id;
	if (!db || !member || !org_id) {
		return DelightError.badRequest('Only team conversations can be assigned.').toResponse();
	}
	const body = (await event.request.json().catch(() => null)) as {
		thread_ids?: unknown;
		assignee_id?: unknown;
	} | null;
	const thread_ids = Array.isArray(body?.thread_ids)
		? body.thread_ids.filter((id): id is string => typeof id === 'string').slice(0, 500)
		: [];
	if (!thread_ids.length) return DelightError.badRequest('No threads selected').toResponse();

	let assignee: TeamActor | null = null;
	if (body?.assignee_id != null) {
		if (typeof body.assignee_id !== 'string') {
			return DelightError.badRequest('Invalid assignee').toResponse();
		}
		const auth = authOf(penvOf(event));
		if (!auth) return DelightError.badRequest('Auth is not configured').toResponse();
		const { list } = await auth.listOrgUsers(org_id);
		const found = list.find((m) => m.id === body.assignee_id && m.permission);
		if (!found) return DelightError.badRequest('That person isn’t in this team.').toResponse();
		assignee = { id: found.id, name: found.name };
	}
	return Response.json(await db.assignThreads(thread_ids, assignee, member));
}

/** Remembers an invitation across the magic-link round trip (see /invite/[id]). */
export const INVITE_COOKIE = 'dm-invite';

/** How long an emailed invitation stays redeemable. */
const INVITE_TTL_MS = 14 * 24 * 60 * 60_000;

/**
 * How long a removal is enforced on top of the JWT. Session tokens refresh at
 * least hourly and a refreshed one no longer carries the org, so a day is ample.
 */
const REVOKE_TTL_S = 24 * 60 * 60;

interface OrgRow {
	id: string;
	name: string;
	owner_id: string;
	plan?: number;
	deleted_at?: number;
}
interface InvitationRow {
	id: string;
	org_id: string;
	user_id: string;
	email?: string;
	permission: number;
	expires_at?: number;
	max_redemptions?: number;
}
interface OrgUserRow {
	id: string;
	name: string;
	permission: number;
	image?: string;
}

/** The AuthServer methods this module calls, typed by hand (the generated stub
 *  types blow TypeScript's instantiation depth). Every call is RPC, so async. */
interface TeamsAuth {
	getOrg(id: string): Promise<OrgRow>;
	createOrg(org: Record<string, unknown>): Promise<OrgRow>;
	updateOrg(id: string, org: Record<string, unknown>): Promise<OrgRow>;
	markOrgDeleted(id: string): Promise<void>;
	listOrgUsers(org_id: string): Promise<{ list: OrgUserRow[] }>;
	updateUserPermission(user_id: string, org_id: string, permission: number): Promise<void>;
	listSignInMethods(
		user_id: string,
	): Promise<{ list: Array<{ email: string; verified_at?: number }> }>;
	getUser(user_id: string): Promise<{ id: string; name: string }>;
	createInvitation(invitation: Record<string, unknown>): Promise<InvitationRow>;
	getInvitation(id: string): Promise<InvitationRow>;
	getInvitationIfValid(id: string): Promise<InvitationRow>;
	listInvitations(org_id: string): Promise<{ list: InvitationRow[] }>;
	deleteInvitation(id: string): Promise<void>;
	acceptInvitation(id: string, user_id: string): Promise<void>;
	refreshSession(
		jti: string,
		meta: Record<string, unknown>,
	): Promise<{ jwt: string; decoded_jwt: { org?: Record<string, SessionOrg> } }>;
}

function penvOf(event: RequestEvent): App.CloudflareEnv | undefined {
	return (event.platform as App.Platform | undefined)?.env;
}

function authOf(penv: Partial<App.CloudflareEnv> | undefined): TeamsAuth | undefined {
	const ns = penv?.AUTH;
	if (!ns) return undefined;
	return ns.get(ns.idFromName('main')) as unknown as TeamsAuth;
}

function revokeKey(org_id: string, user_id: string): string {
	return `team-revoked:${org_id}:${user_id}`;
}

/** Whether a removal from this team is still being enforced for this user. */
export async function isRevoked(
	kv: KVNamespace | undefined,
	org_id: string,
	user_id: string,
): Promise<boolean> {
	if (!kv) return false;
	try {
		return (await kv.get(revokeKey(org_id, user_id))) !== null;
	} catch {
		return false;
	}
}

/**
 * Whether a valid invitation was sent to exactly this address. The signup gate
 * uses it to let an invited person create an account on a closed instance.
 */
export async function invitationAllowsEmail(
	penv: Partial<App.CloudflareEnv> | undefined,
	invitation_id: string,
	email: string,
): Promise<boolean> {
	const auth = authOf(penv);
	if (!auth) return false;
	try {
		const invitation = await auth.getInvitationIfValid(invitation_id);
		const invited = invitation.email?.trim().toLowerCase();
		return !!invited && invited === email.trim().toLowerCase();
	} catch {
		return false;
	}
}

/** A team the caller can see, with their current role in it. */
async function loadTeam(
	auth: TeamsAuth,
	org_id: string,
	user_id: string,
): Promise<{ org: OrgRow; permission: number; members: OrgUserRow[] }> {
	let org: OrgRow;
	try {
		org = await auth.getOrg(org_id);
	} catch {
		throw DelightError.notFound('Team not found');
	}
	if (!isTeamPlan(org.plan) || org.deleted_at) throw DelightError.notFound('Team not found');
	const { list: members } = await auth.listOrgUsers(org_id);
	const me = members.find((m) => m.id === user_id);
	// Not a member: answer exactly as if the team didn't exist.
	if (!me?.permission) throw DelightError.notFound('Team not found');
	return { org, permission: me.permission, members };
}

function requireTeamAdmin(permission: number): void {
	if (!canAdmin(permission)) {
		throw new DelightError({ message: 'Only team admins can do this.', status: 403 });
	}
}

function parseRole(value: unknown): Role {
	if (typeof value === 'string' && (ASSIGNABLE_ROLES as string[]).includes(value)) {
		return value as Role;
	}
	throw DelightError.badRequest('Role must be admin or member');
}

function cleanName(value: unknown): string {
	const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
	if (!name) throw DelightError.badRequest('Give the team a name');
	if (name.length > 60) throw DelightError.badRequest('Team names are at most 60 characters');
	return name;
}

function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function appOrigin(event: RequestEvent): string {
	return penvOf(event)?.PUBLIC_APP_URL || event.url.origin;
}

/**
 * Routes `/api/teams/*`. `setSession` re-issues the session cookie: creating a
 * team or joining one changes the org list carried inside the JWT, so the
 * browser needs a fresh token before it can open the new mailbox.
 */
export async function handleTeams(
	event: RequestEvent,
	setSession: (response: Response, jwt: string) => Response,
): Promise<Response> {
	const session = event.locals.session as { uid: string; jti: string; name?: string } | undefined;
	if (!session) return DelightError.unauthorized('Sign in required').toResponse();
	const penv = penvOf(event);
	const auth = authOf(penv);
	if (!penv || !auth) return DelightError.badRequest('Auth is not configured').toResponse();

	const method = event.request.method;
	const parts = event.url.pathname.split('/').filter(Boolean).slice(2); // after /api/teams
	const meta = {
		ip_address: event.request.headers.get('cf-connecting-ip') ?? undefined,
		user_agent: event.request.headers.get('user-agent') ?? undefined,
	};
	const body = async () =>
		((await event.request.json().catch(() => null)) ?? {}) as Record<string, unknown>;

	// POST /api/teams — create a team owned by the caller.
	if (parts.length === 0 && method === 'POST') {
		const name = cleanName((await body()).name);
		const org = await auth.createOrg({
			id: crypto.randomUUID(),
			name,
			owner_id: session.uid,
			db_id: '',
			plan: TEAM_ENTITLEMENT,
			json: '{}',
		});
		const refreshed = await auth.refreshSession(session.jti, meta);
		return setSession(
			Response.json({ org_id: org.id, name: org.name }, { status: 201 }),
			refreshed.jwt,
		);
	}

	// POST /api/teams/invites/:id/accept — join a team from an invitation.
	if (parts[0] === 'invites' && parts[1] && parts[2] === 'accept' && method === 'POST') {
		const id = decodeURIComponent(parts[1]);
		let invitation: InvitationRow;
		try {
			invitation = await auth.getInvitationIfValid(id);
		} catch {
			return DelightError.badRequest('This invitation has expired or was withdrawn.').toResponse();
		}
		const org = await auth.getOrg(invitation.org_id).catch(() => null);
		if (!org || !isTeamPlan(org.plan) || org.deleted_at) {
			return DelightError.badRequest('This team no longer exists.').toResponse();
		}
		// The library checks the invited address against the caller's verified ones,
		// and leaves an existing member's role alone.
		const { list } = await auth.listOrgUsers(invitation.org_id);
		if (!list.some((m) => m.id === session.uid && m.permission)) {
			await auth.acceptInvitation(id, session.uid);
		}
		// A person removed earlier and invited back must not stay locked out.
		await penv.KV?.delete(revokeKey(invitation.org_id, session.uid));
		const refreshed = await auth.refreshSession(session.jti, meta);
		return setSession(Response.json({ org_id: invitation.org_id, name: org.name }), refreshed.jwt);
	}

	const org_id = parts[0] ? decodeURIComponent(parts[0]) : '';
	if (!org_id) return DelightError.notFound('Not found').toResponse();
	const team = await loadTeam(auth, org_id, session.uid);

	// GET /api/teams/:org — the team, its members, and (for admins) open invitations.
	if (parts.length === 1 && method === 'GET') {
		const members = await Promise.all(
			team.members
				.filter((m) => m.permission)
				.map(async (m) => {
					const methods = await auth.listSignInMethods(m.id).catch(() => ({ list: [] }));
					return {
						id: m.id,
						name: m.name,
						image: m.image,
						email: methods.list.find((x) => x.verified_at)?.email ?? methods.list[0]?.email ?? '',
						role: m.id === team.org.owner_id ? 'owner' : roleOf(m.permission),
					};
				}),
		);
		// Only invitations that can still be redeemed: expired and used-up ones are
		// history. (getInvitationIfValid counts redemptions; the list doesn't.)
		const open_invites = canAdmin(team.permission)
			? (
					await Promise.all(
						(await auth.listInvitations(org_id)).list.map((i) =>
							auth.getInvitationIfValid(i.id).catch(() => null),
						),
					)
				).filter((i): i is InvitationRow => !!i)
			: [];
		const invites = canAdmin(team.permission)
			? open_invites.map((i) => ({
					id: i.id,
					email: i.email ?? '',
					role: roleOf(i.permission),
					expires_at: i.expires_at ?? 0,
				}))
			: [];
		return Response.json({
			id: team.org.id,
			name: team.org.name,
			owner_id: team.org.owner_id,
			role: team.org.owner_id === session.uid ? 'owner' : roleOf(team.permission),
			members,
			invites,
		});
	}

	// PATCH /api/teams/:org — rename.
	if (parts.length === 1 && method === 'PATCH') {
		requireTeamAdmin(team.permission);
		const name = cleanName((await body()).name);
		await auth.updateOrg(org_id, { name });
		const refreshed = await auth.refreshSession(session.jti, meta);
		return setSession(Response.json({ ok: true, name }), refreshed.jwt);
	}

	// DELETE /api/teams/:org — owner only, and only once its accounts are gone:
	// an account holds the team's mail, and deleting the org would strand it.
	if (parts.length === 1 && method === 'DELETE') {
		if (team.org.owner_id !== session.uid) {
			return new DelightError({
				message: 'Only the owner can delete a team.',
				status: 403,
			}).toResponse();
		}
		const db = penv.MAILBOX.get(penv.MAILBOX.idFromName(org_id)) as unknown as ListableDb;
		if ((await countDocs(db, 'account')) > 0) {
			return DelightError.badRequest('Remove the team’s accounts before deleting it.').toResponse();
		}
		await auth.markOrgDeleted(org_id);
		const refreshed = await auth.refreshSession(session.jti, meta);
		return setSession(Response.json({ ok: true }), refreshed.jwt);
	}

	// POST /api/teams/:org/invites — invite someone by email.
	if (parts[1] === 'invites' && parts.length === 2 && method === 'POST') {
		requireTeamAdmin(team.permission);
		const input = await body();
		const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
			return DelightError.badRequest('Enter a valid email address').toResponse();
		}
		const role = parseRole(input.role ?? 'member');
		const invitation = await auth.createInvitation({
			org_id,
			user_id: session.uid,
			email,
			permission: ROLE_BITS[role],
			max_redemptions: 1,
			expires_at: Date.now() + INVITE_TTL_MS,
		});
		const link = `${appOrigin(event)}/invite/${encodeURIComponent(invitation.id)}`;
		const inviter = session.name || 'A teammate';
		const team_name = team.org.name;
		await sendTransactionalEmail(
			penv,
			{
				to: email,
				subject: `${inviter} invited you to ${team_name}`,
				text: `${inviter} invited you to share the ${team_name} inbox.\n\nJoin here: ${link}\n\nThis invitation expires in 14 days.`,
				html:
					`<p>${escapeHtml(inviter)} invited you to share the <strong>${escapeHtml(team_name)}</strong> inbox.</p>` +
					`<p><a href="${escapeHtml(link)}">Join ${escapeHtml(team_name)}</a></p>` +
					`<p style="color:#666">This invitation expires in 14 days.</p>`,
			},
			{ dev: isDevEnv() },
		);
		return Response.json(
			{ id: invitation.id, email, role, expires_at: invitation.expires_at ?? 0 },
			{ status: 201 },
		);
	}

	// DELETE /api/teams/:org/invites/:id — withdraw an invitation.
	if (parts[1] === 'invites' && parts[2] && method === 'DELETE') {
		requireTeamAdmin(team.permission);
		const id = decodeURIComponent(parts[2]);
		const invitation = await auth.getInvitation(id).catch(() => null);
		// Invitation ids are caller-supplied: never touch another org's.
		if (!invitation || invitation.org_id !== org_id) {
			return DelightError.notFound('Invitation not found').toResponse();
		}
		await auth.deleteInvitation(id);
		return Response.json({ ok: true });
	}

	// PATCH /api/teams/:org/members/:uid — change someone's role.
	if (parts[1] === 'members' && parts[2] && method === 'PATCH') {
		requireTeamAdmin(team.permission);
		const user_id = decodeURIComponent(parts[2]);
		const member = team.members.find((m) => m.id === user_id && m.permission);
		if (!member) return DelightError.notFound('Member not found').toResponse();
		if (user_id === team.org.owner_id) {
			return DelightError.badRequest('The owner’s role can’t be changed.').toResponse();
		}
		const role = parseRole((await body()).role);
		await auth.updateUserPermission(user_id, org_id, ROLE_BITS[role]);
		return Response.json({ ok: true, role });
	}

	// DELETE /api/teams/:org/members/:uid — remove someone, or leave (your own id).
	if (parts[1] === 'members' && parts[2] && method === 'DELETE') {
		const user_id = decodeURIComponent(parts[2]);
		const leaving = user_id === session.uid;
		if (!leaving) requireTeamAdmin(team.permission);
		if (user_id === team.org.owner_id) {
			return DelightError.badRequest(
				leaving ? 'The owner can’t leave; delete the team instead.' : 'The owner can’t be removed.',
			).toResponse();
		}
		const member = team.members.find((m) => m.id === user_id && m.permission);
		if (!member) return DelightError.notFound('Member not found').toResponse();
		await auth.updateUserPermission(user_id, org_id, 0);
		await penv.KV?.put(revokeKey(org_id, user_id), '1', { expirationTtl: REVOKE_TTL_S });
		if (!leaving) return Response.json({ ok: true });
		const refreshed = await auth.refreshSession(session.jti, meta);
		return setSession(Response.json({ ok: true }), refreshed.jwt);
	}

	return DelightError.notFound('Not found').toResponse();
}

/** The invitation page's view of an invitation (no secrets, no permission bits). */
export async function describeInvitation(
	penv: Partial<App.CloudflareEnv> | undefined,
	id: string,
): Promise<{ id: string; email: string; team: string; org_id: string; inviter: string } | null> {
	const auth = authOf(penv);
	if (!auth) return null;
	try {
		const invitation = await auth.getInvitationIfValid(id);
		const org = await auth.getOrg(invitation.org_id);
		if (!isTeamPlan(org.plan) || org.deleted_at) return null;
		const inviter = await auth.getUser(invitation.user_id).catch(() => null);
		return {
			id: invitation.id,
			email: invitation.email ?? '',
			team: org.name,
			org_id: org.id,
			inviter: inviter?.name ?? '',
		};
	} catch {
		return null;
	}
}
