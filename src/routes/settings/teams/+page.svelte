<script lang="ts">
	import { freshNavigate } from '#lib/fresh-navigate.ts';
	import { Button, Input, List, ListItem, toast } from '@delightstack/components';
	import Icon from '#lib/components/Icon.svelte';
	import { ROLE_LABEL, roleOf } from '#lib/teams.ts';

	const { data } = $props();
	const teams = $derived(data.mailboxes.filter((m) => m.kind === 'team'));

	let name = $state('');
	let creating = $state(false);

	async function create(e: Event) {
		e.preventDefault();
		if (!name.trim()) return;
		creating = true;
		try {
			const res = await fetch('/api/teams', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ name }),
			});
			const body = (await res.json().catch(() => ({}))) as { org_id?: string; message?: string };
			if (!res.ok || !body.org_id) throw new Error(body.message || 'Could not create the team.');
			// A full load: the new session carries the team, and the app opens one
			// local database per mailbox when it starts.
			await freshNavigate(`/settings/teams/${encodeURIComponent(body.org_id)}`);
		} catch (err) {
			toast((err as Error).message);
			creating = false;
		}
	}
</script>

<svelte:head><title>Teams · Settings</title></svelte:head>

<h2>Teams</h2>

{#if teams.length}
	<List type="button" class="teams">
		{#each teams as t (t.org_id)}
			<ListItem href="/settings/teams/{encodeURIComponent(t.org_id)}">
				<span class="glyph"><Icon name="users" size={17} /></span>
				<span class="name">{t.name}</span>
				<span class="role">{ROLE_LABEL[roleOf(t.permission) ?? 'member']}</span>
			</ListItem>
		{/each}
	</List>
{:else}
	<!-- Empty state: the one place a sentence earns its keep — what a team is. -->
	<p class="empty">
		A team shares inboxes like support@ — everyone in it reads and replies from the same
		address, with their own login.
	</p>
{/if}

<form onsubmit={create}>
	<Input bind:value={name} label="New team" placeholder="Support" maxlength={60} />
	<Button type="submit" loading={creating} disabled={!name.trim()}>Create team</Button>
</form>

<style>
	h2 {
		font-size: var(--font-size-3);
	}
	.empty {
		color: var(--color-text-disabled);
		max-width: 48ch;
	}
	:global(.teams) {
		margin: var(--space-4) 0;
	}
	.glyph {
		display: grid;
		place-items: center;
		margin-right: var(--space-2);
		color: var(--color-text-disabled);
	}
	.name {
		flex: 1;
		font-weight: var(--font-weight-semibold, 600);
	}
	.role {
		font-size: var(--font-size-0);
		color: var(--color-text-disabled);
	}
	form {
		display: flex;
		align-items: end;
		gap: var(--space-2);
		margin-top: var(--space-5);
		max-width: 420px;
		& :global(label) {
			flex: 1;
		}
	}
</style>
