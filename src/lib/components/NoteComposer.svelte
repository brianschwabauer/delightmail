<script lang="ts">
	/**
	 * Write a note on a conversation. Notes are timeline rows, never mail: in a
	 * team they're comments the members share (`@` suggests members; a mention is
	 * whoever's `@Name` is in the text when it's posted, and they get notified),
	 * and in a personal mailbox they're private notes to yourself.
	 */
	import { Button, toast } from '@delightstack/components';
	import type { MailDatabaseClient } from '#lib/clients.ts';
	import type { TeamMember } from '#lib/mail/mailboxes.svelte.ts';

	interface Props {
		db: MailDatabaseClient;
		threadId: string;
		members: TeamMember[];
		me: string;
		/** A team conversation: notes are shared comments with @mentions. */
		team: boolean;
	}
	const { db, threadId, members, me, team }: Props = $props();

	let text = $state('');
	let posting = $state(false);
	let field = $state<HTMLTextAreaElement>();
	/** The `@partial` being typed right before the caret, if any. */
	let query = $state<string | null>(null);

	const others = $derived(members.filter((m) => m.id !== me));
	const suggestions = $derived(
		query === null
			? []
			: others
					.filter(
						(m) =>
							m.name.toLowerCase().startsWith(query!.toLowerCase()) ||
							m.email.toLowerCase().startsWith(query!.toLowerCase()),
					)
					.slice(0, 5),
	);

	function track() {
		if (!field || !team) return;
		const before = text.slice(0, field.selectionStart ?? text.length);
		const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
		query = match ? match[1] : null;
	}

	function pick(member: TeamMember) {
		if (!field) return;
		const caret = field.selectionStart ?? text.length;
		const before = text.slice(0, caret).replace(/@([^\s@]*)$/, `@${member.name} `);
		text = before + text.slice(caret);
		query = null;
		const at = before.length;
		queueMicrotask(() => {
			field?.focus();
			field?.setSelectionRange(at, at);
		});
	}

	/** Members whose `@Name` appears in the text. */
	function mentioned(body: string): string[] {
		const lower = body.toLowerCase();
		return others.filter((m) => lower.includes(`@${m.name.toLowerCase()}`)).map((m) => m.id);
	}

	async function post() {
		const body = text.trim();
		if (!body || posting) return;
		posting = true;
		try {
			await db.create('thread_event', {
				thread_id: threadId,
				kind: 'comment',
				body,
				mentions: mentioned(body),
				at: Date.now(),
			} as never);
			text = '';
			query = null;
		} catch (err) {
			toast((err as Error).message || 'Couldn’t post the comment.');
		} finally {
			posting = false;
		}
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			void post();
		} else if (e.key === 'Tab' && suggestions.length) {
			e.preventDefault();
			pick(suggestions[0]);
		} else if (e.key === 'Escape') {
			e.stopPropagation();
			if (query !== null) query = null;
			else field?.blur();
		}
	}
</script>

<div class="team-note">
	<textarea
		bind:this={field}
		bind:value={text}
		class="note-field"
		rows="1"
		aria-label={team ? 'Comment for your team' : 'Private note'}
		placeholder={team ? 'Comment for your team… @ to mention' : 'Note to yourself…'}
		oninput={track}
		onclick={track}
		{onkeydown}></textarea>
	{#if suggestions.length}
		<div class="mentions" role="listbox" aria-label="Mention a teammate">
			{#each suggestions as m, i (m.id)}
				<button type="button" role="option" aria-selected={i === 0} onclick={() => pick(m)}>
					{m.name}<small>{m.email}</small>
				</button>
			{/each}
		</div>
	{/if}
	{#if text.trim()}
		<div class="actions">
			<Button size="0" loading={posting} onclick={post} tooltip="Ctrl+Enter"
				>{team ? 'Comment' : 'Save note'}</Button>
		</div>
	{/if}
</div>

<style>
	.team-note {
		max-width: 76ch;
		margin: var(--space-3) auto var(--space-6);
		padding: 0 var(--space-5);
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}
	.note-field {
		--radius: var(--radius-md);
		width: 100%;
		min-height: 2.5em;
		/* Grows with what's typed (Baseline 2024 progressive enhancement). */
		field-sizing: content;
		max-height: 40vh;
		resize: none;
		padding: var(--space-2) var(--space-3);
		font: inherit;
		color: inherit;
		background: oklch(from var(--color-warning, oklch(0.8 0.15 85)) l c h / 0.06);
		border: 1px dashed oklch(from var(--color-warning, oklch(0.8 0.15 85)) l c h / 0.45);
		border-radius: var(--radius);
		transition: border-color 250ms;
		@supports (corner-shape: squircle) {
			corner-shape: squircle;
			border-radius: calc(var(--radius) * 2);
		}
		&:focus {
			outline: none;
			border-style: solid;
			border-color: oklch(from var(--color-warning, oklch(0.8 0.15 85)) l c h / 0.8);
			transition: none;
		}
	}
	.mentions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-1);
		button {
			display: inline-flex;
			align-items: baseline;
			gap: 6px;
			min-height: 24px;
			padding: 2px var(--space-2);
			font: inherit;
			font-size: var(--font-size-0);
			color: inherit;
			cursor: pointer;
			background: var(--color-bg-2);
			border: 1px solid var(--color-border);
			border-radius: var(--radius-cap, 99px);
			transition: background-color 250ms;
			&[aria-selected='true'] {
				border-color: var(--color-primary);
			}
			&:hover {
				background: var(--color-bg-3);
				transition: none;
			}
		}
		small {
			color: var(--color-text-disabled);
		}
	}
	.actions {
		display: flex;
		justify-content: flex-end;
	}
</style>
