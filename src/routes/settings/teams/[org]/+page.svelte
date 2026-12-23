<script lang="ts">
	import { freshNavigate } from '#lib/fresh-navigate.ts';
	import { invalidateAll } from '$app/navigation';
	import { Button, ButtonGroup, Input, toast } from '@delightstack/components';
	import AccountsManager from '#lib/components/AccountsManager.svelte';
	import MemberSettings from '#lib/components/MemberSettings.svelte';
	import { ASSIGNABLE_ROLES, ROLE_LABEL, canAdmin, ROLE_BITS, type Role } from '#lib/teams.ts';

	const { data } = $props();
	const team = $derived(data.team);
	const admin = $derived(canAdmin(ROLE_BITS[team.role]));
	const base = $derived(`/api/teams/${encodeURIComponent(team.id)}`);

	/** A JSON request to this team's endpoints; throws the server's message. */
	async function call(path: string, method: string, body?: unknown): Promise<void> {
		const res = await fetch(`${base}${path}`, {
			method,
			headers: body ? { 'content-type': 'application/json' } : undefined,
			body: body ? JSON.stringify(body) : undefined,
		});
		if (!res.ok) {
			const err = (await res.json().catch(() => ({}))) as { message?: string };
			throw new Error(err.message || `Request failed (${res.status})`);
		}
	}

	// --- rename ---
	// svelte-ignore state_referenced_locally
	let name = $state(team.name);
	let renaming = $state(false);
	async function rename(e: Event) {
		e.preventDefault();
		renaming = true;
		try {
			await call('', 'PATCH', { name });
			// The name rides in the session (and the rail reads it from there).
			await freshNavigate(window.location.href);
		} catch (err) {
			toast((err as Error).message);
			renaming = false;
		}
	}

	// --- invitations ---
	let inviteEmail = $state('');
	let inviteRole = $state<Role>('member');
	let inviting = $state(false);
	async function invite(e: Event) {
		e.preventDefault();
		if (!inviteEmail.trim()) return;
		inviting = true;
		try {
			await call('/invites', 'POST', { email: inviteEmail, role: inviteRole });
			toast(`Invitation sent to ${inviteEmail.trim()}.`);
			inviteEmail = '';
			await invalidateAll();
		} catch (err) {
			toast((err as Error).message);
		} finally {
			inviting = false;
		}
	}

	let busy = $state<string | null>(null);
	async function run(id: string, work: () => Promise<void>) {
		busy = id;
		try {
			await work();
			await invalidateAll();
		} catch (err) {
			toast((err as Error).message);
		} finally {
			busy = null;
		}
	}

	const withdraw = (id: string) => run(id, () => call(`/invites/${encodeURIComponent(id)}`, 'DELETE'));
	const setRole = (id: string, role: Role) =>
		run(id, () => call(`/members/${encodeURIComponent(id)}`, 'PATCH', { role }));

	let confirmRemove = $state<string | null>(null);
	const remove = (id: string) =>
		run(id, async () => {
			confirmRemove = null;
			await call(`/members/${encodeURIComponent(id)}`, 'DELETE');
		});

	// --- leave / delete: both change the session's org list, so reload fully ---
	let confirmLeave = $state(false);
	let leaving = $state(false);
	async function leaveOrDelete() {
		leaving = true;
		try {
			if (team.role === 'owner') await call('', 'DELETE');
			else await call(`/members/${encodeURIComponent(data.me)}`, 'DELETE');
			await freshNavigate('/settings/teams');
		} catch (err) {
			toast((err as Error).message);
			leaving = false;
			confirmLeave = false;
		}
	}

	function initial(s: string): string {
		return (s.trim()[0] ?? '?').toUpperCase();
	}
</script>

<svelte:head><title>{team.name} · Teams · Settings</title></svelte:head>

<a href="/settings/teams" class="back">Teams</a>
{#if admin}
	<form class="rename" onsubmit={rename}>
		<Input bind:value={name} label="Team name" maxlength={60} />
		{#if name.trim() && name.trim() !== team.name}
			<Button type="submit" loading={renaming}>Rename</Button>
		{/if}
	</form>
{:else}
	<h2>{team.name}</h2>
{/if}

{#if admin && data.mailbox}
	<section>
		<h3>Shared accounts</h3>
		<AccountsManager mailbox={data.mailbox} />
	</section>
{/if}

{#if data.mailbox}
	<MemberSettings mailbox={data.mailbox} me={data.me} my_name={data.my_name} />
{/if}

<section>
	<h3>Members</h3>
	<ul class="people">
		{#each team.members as m (m.id)}
			<li>
				<span class="avatar" aria-hidden="true">{initial(m.name || m.email)}</span>
				<span class="who">
					<strong>{m.name || m.email}{m.id === data.me ? ' (you)' : ''}</strong>
					{#if m.name && m.email}<small>{m.email}</small>{/if}
				</span>
				{#if admin && m.role !== 'owner' && m.id !== data.me}
					<ButtonGroup size="0">
						{#each ASSIGNABLE_ROLES as r (r)}
							<Button
								outline={m.role !== r}
								aria-pressed={m.role === r}
								disabled={busy === m.id}
								onclick={() => m.role !== r && setRole(m.id, r)}>{ROLE_LABEL[r]}</Button>
						{/each}
					</ButtonGroup>
					<Button size="0" transparent disabled={busy === m.id} onclick={() => (confirmRemove = m.id)}
						>Remove</Button>
				{:else}
					<span class="role">{ROLE_LABEL[m.role]}</span>
				{/if}
			</li>
			{#if confirmRemove === m.id}
				<li class="confirm">
					<span>Remove {m.name || m.email}? They lose access to the team’s mail right away.</span>
					<Button size="0" error onclick={() => remove(m.id)}>Remove</Button>
					<Button size="0" transparent onclick={() => (confirmRemove = null)}>Cancel</Button>
				</li>
			{/if}
		{/each}
		{#each team.invites as i (i.id)}
			<li class="pending">
				<span class="avatar" aria-hidden="true">{initial(i.email)}</span>
				<span class="who">
					<strong>{i.email}</strong>
					<small>Invited as {ROLE_LABEL[i.role].toLowerCase()}</small>
				</span>
				<Button size="0" transparent disabled={busy === i.id} onclick={() => withdraw(i.id)}
					>Withdraw</Button>
			</li>
		{/each}
	</ul>

	{#if admin}
		<form class="invite" onsubmit={invite}>
			<Input bind:value={inviteEmail} type="email" label="Invite by email" placeholder="name@example.com" />
			<ButtonGroup>
				{#each ASSIGNABLE_ROLES as r (r)}
					<Button
						type="button"
						outline={inviteRole !== r}
						aria-pressed={inviteRole === r}
						onclick={() => (inviteRole = r)}>{ROLE_LABEL[r]}</Button>
				{/each}
			</ButtonGroup>
			<Button type="submit" loading={inviting} disabled={!inviteEmail.trim()}>Send invite</Button>
		</form>
	{/if}
</section>

<section class="danger">
	{#if confirmLeave}
		<div class="confirm">
			<span>
				{team.role === 'owner'
					? `Delete ${team.name}? Remove its accounts first; this can’t be undone.`
					: `Leave ${team.name}? You’ll need a new invitation to come back.`}
			</span>
			<Button size="0" error loading={leaving} onclick={leaveOrDelete}
				>{team.role === 'owner' ? 'Delete team' : 'Leave team'}</Button>
			<Button size="0" transparent onclick={() => (confirmLeave = false)}>Cancel</Button>
		</div>
	{:else}
		<Button size="0" transparent onclick={() => (confirmLeave = true)}
			>{team.role === 'owner' ? 'Delete team' : 'Leave team'}</Button>
	{/if}
</section>

<style>
	.back {
		font-size: var(--font-size-0);
		color: var(--color-text-disabled);
		text-decoration: none;
		&:hover {
			color: var(--color-text);
		}
	}
	h2 {
		font-size: var(--font-size-3);
	}
	h3 {
		font-size: var(--font-size-1);
		margin-bottom: var(--space-2);
	}
	section {
		margin-top: var(--space-6);
	}
	form {
		display: flex;
		align-items: end;
		gap: var(--space-2);
		flex-wrap: wrap;
	}
	.rename {
		margin-top: var(--space-3);
		max-width: 420px;
		& :global(label) {
			flex: 1;
		}
	}
	.invite {
		margin-top: var(--space-4);
		& :global(label) {
			flex: 1;
			min-width: 220px;
		}
	}
	.people {
		list-style: none;
		padding: 0;
		margin: 0;
		li {
			display: flex;
			align-items: center;
			gap: var(--space-3);
			padding: var(--space-2) 0;
			border-bottom: 1px solid var(--color-border);
			/* The role and Remove go under the person rather than over their name. */
			@media (max-width: 767px) {
				flex-wrap: wrap;
				.who {
					flex-basis: 14rem;
				}
				:global(.button-group) {
					flex: 1 1 10rem;
					width: auto;
				}
			}
		}
		.pending .who strong {
			color: var(--color-text-disabled);
		}
	}
	.avatar {
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 50%;
		flex-shrink: 0;
		font-size: var(--font-size-0);
		font-weight: var(--font-weight-semibold, 600);
		color: var(--color-primary);
		background: var(--dm-accent-soft);
	}
	.who {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		overflow-wrap: anywhere;
		small {
			color: var(--color-text-disabled);
		}
	}
	.role {
		font-size: var(--font-size-0);
		color: var(--color-text-disabled);
	}
	.confirm {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: var(--space-2);
		padding: var(--space-2) var(--space-3);
		border: 1px solid oklch(from var(--color-error, #c0392b) l c h / 0.35);
		border-radius: var(--radius-md);
		background: oklch(from var(--color-error, #c0392b) l c h / 0.07);
		font-size: var(--font-size-0);
		span {
			flex: 1;
			min-width: 240px;
		}
	}
	.danger {
		margin-top: var(--space-8);
	}
</style>
