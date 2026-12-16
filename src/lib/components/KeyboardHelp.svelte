<script lang="ts">
	import { tick } from 'svelte';
	import { Input } from '@delightstack/components';
	import type { Keyboard, Binding } from '#lib/keyboard/keyboard.svelte.ts';

	interface Props {
		kb: Keyboard;
		open: boolean;
		onClose: () => void;
	}
	const { kb, open, onClose }: Props = $props();

	let filter = $state('');
	let headerEl = $state<HTMLElement>();
	// Land the caret in the filter as the sheet opens (delightstack <Input> has no
	// autofocus prop, so focus its inner field once it's in the DOM).
	$effect(() => {
		if (open) void tick().then(() => headerEl?.querySelector('input')?.focus());
	});

	/** One row per action: keys that do the same thing (j and ↓, n and c) share it. */
	interface Row {
		description: string;
		keys: string[];
	}
	const groups = $derived.by(() => {
		const bindings = kb.activeBindings().filter((b: Binding) => {
			if (!filter) return true;
			const q = filter.toLowerCase();
			return b.description.toLowerCase().includes(q) || b.keys.toLowerCase().includes(q);
		});
		const map = new Map<string, Row[]>();
		for (const b of bindings) {
			const rows = map.get(b.group) ?? [];
			const row = rows.find((r) => r.description === b.description);
			if (!row) rows.push({ description: b.description, keys: [b.keys] });
			else if (!row.keys.includes(b.keys)) row.keys.push(b.keys);
			map.set(b.group, rows);
		}
		return [...map.entries()];
	});

	const GLYPHS: Record<string, string> = {
		ArrowUp: '↑',
		ArrowDown: '↓',
		ArrowLeft: '←',
		ArrowRight: '→',
		Enter: '↵',
		Escape: 'Esc',
		Shift: '⇧',
		PageUp: 'PgUp',
		PageDown: 'PgDn',
	};
	/** A chord's keys as they read on a keyboard: `Ctrl+ArrowDown` → Ctrl ↓. */
	function keyParts(keys: string): string[][] {
		return keys.split(' ').map((step) => step.split('+').map((k) => GLYPHS[k] ?? k));
	}
</script>

{#if open}
	<div
		class="scrim"
		role="button"
		tabindex="-1"
		onclick={onClose}
		onkeydown={(e) => e.key === 'Escape' && onClose()}>
		<div class="sheet" role="dialog" aria-label="Keyboard shortcuts" onclick={(e) => e.stopPropagation()}>
			<header bind:this={headerEl}>
				<h2>Keyboard shortcuts</h2>
				<Input placeholder="Filter…" bind:value={filter} dense class="kbd-filter" />
			</header>
			<div class="groups">
				{#each groups as [group, bindings] (group)}
					<section>
						<h3>{group}</h3>
						{#each bindings as row (row.description)}
							<div class="binding">
								<span class="keys">
									{#each row.keys as keys, k (keys)}
										{#if k > 0}<span class="or">/</span>{/if}
										{#each keyParts(keys) as step, i (i)}
											<kbd>{step.join(' ')}</kbd>
										{/each}
									{/each}
								</span>
								<span class="desc">{row.description}</span>
							</div>
						{/each}
					</section>
				{/each}
			</div>
		</div>
	</div>
{/if}

<style>
	.scrim {
		position: fixed;
		inset: 0;
		background: var(--color-backdrop, color-mix(in oklch, black 40%, transparent));
		display: grid;
		place-items: center;
		z-index: var(--layer-modal, 100);
	}
	.sheet {
		width: min(820px, 92vw);
		max-height: 82vh;
		background: var(--color-bg-1);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-xl, 14px);
		box-shadow: var(--shadow-2xl, 0 20px 60px rgba(0, 0, 0, 0.35));
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}
	header {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-3) var(--space-4);
		border-bottom: 1px solid var(--color-border);
	}
	h2 {
		font-size: var(--font-size-2);
		font-weight: var(--font-weight-semibold, 600);
		margin: 0;
		flex: 1;
	}
	header :global(.kbd-filter) {
		width: 220px;
		max-width: 50%;
	}
	.groups {
		overflow-y: auto;
		padding: var(--space-4);
		columns: 2;
		column-gap: var(--space-5);
	}
	section {
		break-inside: avoid;
		margin-bottom: var(--space-4);
	}
	h3 {
		font-size: var(--font-size-00);
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--color-primary);
		font-weight: var(--font-weight-semibold, 600);
		margin: 0 0 var(--space-2);
	}
	.binding {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: 4px 0;
		font-size: var(--font-size-0);
	}
	.keys {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 3px;
		width: 128px;
		flex-shrink: 0;
	}
	.or {
		color: var(--color-text-disabled);
		font-size: 0.85em;
		padding: 0 1px;
	}
	kbd {
		font-family: var(--font-mono);
		font-size: 0.78em;
		background: var(--color-bg-2);
		border: 1px solid var(--color-border);
		border-bottom-width: 2px;
		border-radius: var(--radius-sm);
		padding: 1px 6px;
		white-space: nowrap;
	}
	.desc {
		color: var(--color-text-muted, var(--color-text));
	}
</style>
