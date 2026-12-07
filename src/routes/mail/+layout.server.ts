import { redirect } from '@sveltejs/kit';
import { countDocs, type ListableDb } from '#lib/server/db-list.ts';
import { INVITE_COOKIE } from '#lib/server/teams.ts';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, cookies }) => {
	if (!locals.session) throw redirect(307, '/signin');

	// A magic link always lands on `/`, so someone who signed in to accept a team
	// invitation would lose it here. The invitation page left a cookie: finish there.
	const invite = cookies.get(INVITE_COOKIE);
	if (invite) throw redirect(303, `/invite/${encodeURIComponent(invite)}`);

	// Does this mailbox have any account at all? Answered here, during SSR, so the very
	// first paint already knows which shell to render: the mail UI, or the setup wizard.
	//
	// The client's own account search cannot answer until its local index has loaded, and
	// treating "hasn't answered yet" as "no accounts" is what made the wizard flash over
	// the mail UI on every cold load.
	let has_accounts = true; // Fail open — a transient DO error must not look like a fresh install.
	try {
		const db = locals.db as unknown as ListableDb | undefined;
		if (db) has_accounts = (await countDocs(db, 'account')) > 0;
	} catch (err) {
		console.error('[mail] could not read accounts during SSR:', err);
	}

	return { has_accounts };
};
