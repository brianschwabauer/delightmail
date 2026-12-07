import { describeInvitation, INVITE_COOKIE } from '#lib/server/teams.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals, platform, cookies, url }) => {
	const invitation = await describeInvitation(platform?.env, params.id);
	const session = locals.session as { org?: Record<string, { p?: number }> } | undefined;

	if (!invitation || session) {
		// Nothing left to come back to: an invalid invitation, or a signed-in visitor
		// already looking at it.
		cookies.delete(INVITE_COOKIE, { path: '/' });
	} else {
		// Signing in goes through an emailed link that always lands on `/`. Remember
		// the invitation so the mail layout can send them back here afterwards.
		cookies.set(INVITE_COOKIE, params.id, {
			path: '/',
			maxAge: 60 * 60 * 24,
			httpOnly: true,
			sameSite: 'lax',
			secure: url.protocol === 'https:',
		});
	}

	return {
		invitation: invitation
			? {
					id: invitation.id,
					team: invitation.team,
					inviter: invitation.inviter,
					email: invitation.email,
				}
			: null,
		signed_in: !!session,
		member: !!invitation && !!session?.org?.[invitation.org_id]?.p,
	};
};
