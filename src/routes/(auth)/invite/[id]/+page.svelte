<script lang="ts">
	import { freshNavigate } from '#lib/fresh-navigate.ts';
	import { Button, Callout } from '@delightstack/components';

	const { data } = $props();
	const invitation = $derived(data.invitation);

	let busy = $state(false);
	let error = $state('');

	async function join() {
		if (!invitation) return;
		error = '';
		busy = true;
		try {
			const res = await fetch(`/api/teams/invites/${encodeURIComponent(invitation.id)}/accept`, {
				method: 'POST',
			});
			if (!res.ok) {
				throw new Error(
					((await res.json().catch(() => ({}))) as { message?: string }).message ||
						'Could not join the team. Try again.',
				);
			}
			// A full load: the new session carries the team, and the mail layout opens
			// one local database per mailbox when it starts.
			await freshNavigate('/mail/inbox');
		} catch (err) {
			error = (err as Error).message;
			busy = false;
		}
	}

	const signinHref = $derived(
		invitation
			? `/signin?invite=${encodeURIComponent(invitation.id)}&email=${encodeURIComponent(invitation.email)}`
			: '/signin',
	);
</script>

<svelte:head><title>Join {invitation?.team ?? 'a team'} · Mail</title></svelte:head>

<main>
	<article>
		{#if !invitation}
			<h1>Invitation expired</h1>
			<p>This invitation has expired or was withdrawn. Ask whoever sent it for a new one.</p>
			<Button href="/mail/inbox" outline>Open mail</Button>
		{:else if data.member}
			<h1>You’re in {invitation.team}</h1>
			<Button href="/mail/inbox">Open mail</Button>
		{:else}
			<header>
				<h1>Join {invitation.team}</h1>
				<p>
					{invitation.inviter || 'A teammate'} invited you to share the {invitation.team} inbox.
				</p>
			</header>
			{#if error}<Callout error>{error}</Callout>{/if}
			{#if data.signed_in}
				<Button full_width disabled={busy} onclick={join}>
					{busy ? 'Joining…' : `Join ${invitation.team}`}
				</Button>
			{:else}
				<Button full_width href={signinHref}>Sign in as {invitation.email}</Button>
			{/if}
		{/if}
	</article>
</main>

<style>
	/* Optically centred, like the sign-in page: more space below than above. */
	main {
		display: flex;
		flex-direction: column;
		align-items: center;
		min-height: 100dvh;
		padding: var(--space-5);
		&::before {
			content: '';
			flex: 2;
		}
		&::after {
			content: '';
			flex: 3;
		}
	}
	article {
		width: 100%;
		max-width: 380px;
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}
	header {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}
	h1 {
		margin: 0;
		font-size: var(--font-size-5);
		font-weight: 800;
		letter-spacing: -0.03em;
		text-box: trim-both cap alphabetic;
	}
	p {
		margin: 0;
		color: var(--color-text-disabled);
	}
</style>
