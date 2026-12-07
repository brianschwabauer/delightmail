import { error } from '@sveltejs/kit';
import type { PageLoad } from './$types';
import type { Role } from '#lib/teams.ts';

export interface TeamMember {
	id: string;
	name: string;
	email: string;
	image?: string;
	role: Role;
}
export interface TeamInvite {
	id: string;
	email: string;
	role: Role;
	expires_at: number;
}
export interface TeamDetail {
	id: string;
	name: string;
	owner_id: string;
	role: Role;
	members: TeamMember[];
	invites: TeamInvite[];
}

export const load: PageLoad = async ({ params, fetch, parent }) => {
	const res = await fetch(`/api/teams/${encodeURIComponent(params.org)}`);
	if (!res.ok) error(res.status === 404 ? 404 : res.status, 'Team not found');
	const team = (await res.json()) as TeamDetail;
	const { mailboxes, auth } = await parent();
	return {
		team,
		mailbox: mailboxes.find((m) => m.org_id === params.org),
		me: auth.id ?? '',
		my_name: auth.name ?? '',
	};
};
