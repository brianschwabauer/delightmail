<script lang="ts">
	/**
	 * One member's own settings in a team: which of the team's conversations join
	 * their inbox (and their notifications), and how they sign mail they send from
	 * the team's shared addresses. Saved to their member_pref row.
	 */
	import { Button, ButtonGroup, Input, toast } from '@delightstack/components';
	import type { Mailbox } from '#lib/clients.ts';
	import type { Identity, MemberPref } from '#lib/schema.ts';
	import { docToText, textToDoc } from '#lib/mail/compose.ts';
	import { onDestroy } from 'svelte';

	interface Props {
		mailbox: Mailbox;
		me: string;
		/** The member's own name, for the From-name example. */
		my_name: string;
	}
	const { mailbox, me, my_name }: Props = $props();

	// svelte-ignore state_referenced_locally
	const prefs = mailbox.db.list('member_pref', { where: { id: { in: [me] } }, limit: 1 });
	// svelte-ignore state_referenced_locally
	const identities = mailbox.db.list('identity', { limit: 50 });
	onDestroy(() => {
		prefs.destroy();
		identities.destroy();
	});

	const pref = $derived(prefs.items[0] as MemberPref | undefined);
	const mode = $derived(pref?.inbox ?? 'all');
	const MODES = [
		{ value: 'all', label: 'Everything' },
		{ value: 'mine_unassigned', label: 'Mine and unassigned' },
		{ value: 'mine', label: 'Only mine' },
	] as const;

	async function save(patch: Partial<MemberPref>, done: string) {
		try {
			const data = $state.snapshot(patch) as Record<string, unknown>;
			if (pref) await mailbox.db.update('member_pref', me, data as never);
			else await mailbox.db.create('member_pref', { ...data, id: me, user_id: me } as never);
			toast(done);
		} catch (err) {
			toast((err as Error).message || 'Couldn’t save.');
		}
	}

	// --- per shared address: draft edits until saved ---
	let drafts = $state<Record<string, { name: string; signature: string }>>({});
	function saved(identity_id: string): { name: string; signature: string } {
		const entry = (pref?.identities ?? []).find((i) => i.identity_id === identity_id);
		let signature = '';
		try {
			signature = entry?.signature_doc ? docToText(JSON.parse(entry.signature_doc)).trimEnd() : '';
		} catch {
			signature = '';
		}
		return { name: entry?.name ?? '', signature };
	}
	function draft(identity_id: string) {
		return drafts[identity_id] ?? saved(identity_id);
	}
	function edit(identity_id: string, field: 'name' | 'signature', value: string) {
		drafts = { ...drafts, [identity_id]: { ...draft(identity_id), [field]: value } };
	}
	function dirty(identity_id: string): boolean {
		const d = drafts[identity_id];
		if (!d) return false;
		const s = saved(identity_id);
		return d.name.trim() !== s.name.trim() || d.signature.trim() !== s.signature.trim();
	}
	let savingId = $state<string | null>(null);
	async function saveIdentity(identity_id: string) {
		const d = draft(identity_id);
		savingId = identity_id;
		const others = (pref?.identities ?? []).filter((i) => i.identity_id !== identity_id);
		await save(
			{
				identities: [
					...others,
					{
						identity_id,
						name: d.name.trim(),
						signature_doc: d.signature.trim() ? JSON.stringify(textToDoc(d.signature)) : '',
					},
				],
			},
			'Saved.',
		);
		const { [identity_id]: _, ...rest } = drafts;
		drafts = rest;
		savingId = null;
	}
</script>

<section>
	<h3>Show in my inbox</h3>
	<ButtonGroup>
		{#each MODES as m (m.value)}
			<Button
				outline={mode !== m.value}
				aria-pressed={mode === m.value}
				tooltip={m.value === 'all'
					? 'Every team conversation joins your inbox'
					: m.value === 'mine'
						? 'Only conversations assigned to you'
						: 'Yours, plus the ones nobody has yet'}
				onclick={() => mode !== m.value && save({ inbox: m.value }, `Showing ${m.label.toLowerCase()}.`)}
				>{m.label}</Button>
		{/each}
	</ButtonGroup>
</section>

{#each identities.items as Identity[] as i (i.id)}
	{@const id = String(i.id)}
	{@const d = draft(id)}
	<section class="identity">
		<h3>Sending as {i.email}</h3>
		<Input
			label="Your From name"
			value={d.name}
			placeholder="{my_name} at {mailbox.name}"
			oninput={({ value }) => edit(id, 'name', String(value ?? ''))} />
		<label class="sig">
			<span>Your signature</span>
			<textarea
				rows="3"
				value={d.signature}
				placeholder={`${my_name}\n${mailbox.name}`}
				oninput={(e) => edit(id, 'signature', e.currentTarget.value)}></textarea>
		</label>
		{#if dirty(id)}
			<div class="actions">
				<Button size="0" loading={savingId === id} onclick={() => saveIdentity(id)}>Save</Button>
			</div>
		{/if}
	</section>
{/each}

<style>
	section {
		margin-top: var(--space-5);
	}
	h3 {
		font-size: var(--font-size-1);
		margin-bottom: var(--space-2);
	}
	.identity {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		max-width: 480px;
	}
	.sig {
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-size: var(--font-size-0);
		textarea {
			--radius: var(--radius-md);
			font: inherit;
			font-size: var(--font-size-1);
			color: inherit;
			padding: var(--space-2) var(--space-3);
			background: var(--color-bg-1);
			border: 1px solid var(--color-border);
			border-radius: var(--radius);
			resize: vertical;
			@supports (corner-shape: squircle) {
				corner-shape: squircle;
				border-radius: calc(var(--radius) * 2);
			}
		}
	}
	.actions {
		display: flex;
		justify-content: flex-end;
	}
</style>
