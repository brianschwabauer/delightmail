<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Button, Input, toast } from '@delightstack/components';
	import { docToText, textToDoc } from '#lib/mail/compose.ts';
	import { TEMPLATE_VARIABLES } from '#lib/mail/templates.ts';
	import type { Template } from '#lib/schema.ts';
	import type { Mailbox } from '#lib/clients.ts';

	const { data } = $props();

	// svelte-ignore state_referenced_locally
	const groups = data.mailboxes.map((mb) => ({
		mb,
		list: mb.db.list('template', { order: [{ field: 'use_count', direction: 'DESC' }], limit: 200 }),
	}));
	onDestroy(() => {
		for (const g of groups) g.list.destroy();
	});

	const VARIABLES_HINT = TEMPLATE_VARIABLES.map((v) => `{{${v.key}}} — ${v.label}`).join('\n');

	/** The template being edited (or `new:<org>` for one being written). */
	let editing = $state<string | null>(null);
	let name = $state('');
	let body = $state('');
	let saving = $state(false);
	let confirmDelete = $state<string | null>(null);

	function key(mb: Mailbox, id: string) {
		return `${mb.org_id}:${id}`;
	}
	function startNew(mb: Mailbox) {
		editing = `new:${mb.org_id}`;
		name = '';
		body = '';
	}
	function startEdit(mb: Mailbox, t: Template) {
		editing = key(mb, String(t.id));
		name = t.name;
		try {
			body = docToText(JSON.parse(t.body_doc)).trimEnd();
		} catch {
			body = t.body_text ?? '';
		}
	}
	async function save(mb: Mailbox, t?: Template) {
		if (!name.trim() || !body.trim()) {
			toast('A template needs a name and some text.');
			return;
		}
		saving = true;
		const fields = {
			name: name.trim(),
			body_doc: JSON.stringify(textToDoc(body)),
			body_text: body.trim(),
		};
		try {
			if (t) await mb.db.update('template', String(t.id), fields as never);
			else await mb.db.create('template', fields as never);
			editing = null;
		} catch (err) {
			toast((err as Error).message || 'Couldn’t save the template.');
		} finally {
			saving = false;
		}
	}
	async function remove(mb: Mailbox, t: Template) {
		confirmDelete = null;
		try {
			await mb.db.delete('template', String(t.id));
		} catch (err) {
			toast((err as Error).message || 'Couldn’t delete the template.');
		}
	}
</script>

<svelte:head><title>Templates · Settings</title></svelte:head>

<h2>Templates</h2>

{#each groups as { mb, list } (mb.org_id)}
	<section>
		{#if data.mailboxes.length > 1}
			<h3>{mb.kind === 'team' ? mb.name : 'Yours'}</h3>
		{/if}
		<ul>
			{#each list.items as Template[] as t (t.id)}
				{@const k = key(mb, String(t.id))}
				<li>
					{#if editing === k}
						{@render form(mb, t)}
					{:else}
						<button class="row" onclick={() => startEdit(mb, t)}>
							<strong>{t.name}</strong>
							<span class="preview">{(t.body_text ?? '').split('\n')[0]}</span>
						</button>
						{#if confirmDelete === k}
							<Button size="0" error onclick={() => remove(mb, t)}>Delete</Button>
							<Button size="0" transparent onclick={() => (confirmDelete = null)}>Cancel</Button>
						{:else}
							<Button size="0" transparent onclick={() => (confirmDelete = k)}>Delete</Button>
						{/if}
					{/if}
				</li>
			{:else}
				{#if editing !== `new:${mb.org_id}`}
					<li class="empty">
						{mb.kind === 'team'
							? `No ${mb.name} templates yet. Everyone in the team can use them.`
							: 'No templates yet. Save a reply as one from compose, or write one here.'}
					</li>
				{/if}
			{/each}
			{#if editing === `new:${mb.org_id}`}
				<li>{@render form(mb)}</li>
			{/if}
		</ul>
		{#if editing !== `new:${mb.org_id}`}
			<Button size="0" outline onclick={() => startNew(mb)}>New template</Button>
		{/if}
	</section>
{/each}

{#snippet form(mb: Mailbox, t?: Template)}
	<div class="form">
		<Input bind:value={name} label="Name" placeholder="Refund approved" maxlength={120} />
		<label>
			<span class="label">
				Text
				<span class="help" title={VARIABLES_HINT} aria-label="Variables you can use">?</span>
			</span>
			<textarea bind:value={body} rows="6" placeholder={'Hi {{first_name}},\n\n…'}></textarea>
		</label>
		<div class="actions">
			<Button size="0" transparent onclick={() => (editing = null)}>Cancel</Button>
			<Button size="0" loading={saving} onclick={() => save(mb, t)}>Save</Button>
		</div>
	</div>
{/snippet}

<style>
	h2 {
		font-size: var(--font-size-3);
	}
	h3 {
		font-size: var(--font-size-1);
		margin: var(--space-5) 0 var(--space-2);
	}
	ul {
		list-style: none;
		padding: 0;
		margin: 0 0 var(--space-3);
	}
	li {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-2) 0;
		border-bottom: 1px solid var(--color-border);
	}
	.empty {
		color: var(--color-text-disabled);
		border-bottom: none;
	}
	.row {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 2px;
		padding: var(--space-1) 0;
		font: inherit;
		color: inherit;
		text-align: left;
		background: none;
		border: none;
		cursor: pointer;
	}
	.preview {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--font-size-0);
		color: var(--color-text-disabled);
	}
	.form {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		label {
			display: flex;
			flex-direction: column;
			gap: 4px;
		}
		textarea {
			--radius: var(--radius-md);
			font: inherit;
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
	.label {
		display: flex;
		align-items: center;
		gap: var(--space-1);
		font-size: var(--font-size-0);
	}
	/* A 24px target around a small "?" (hover shows the variables). */
	.help {
		position: relative;
		display: grid;
		place-items: center;
		width: 16px;
		height: 16px;
		border-radius: 50%;
		font-size: 0.7rem;
		cursor: help;
		color: var(--color-text-disabled);
		box-shadow: inset 0 0 0 1px var(--color-border);
		&::before {
			content: '';
			position: absolute;
			inset: -4px;
		}
	}
	.actions {
		display: flex;
		justify-content: flex-end;
		gap: var(--space-2);
	}
</style>
