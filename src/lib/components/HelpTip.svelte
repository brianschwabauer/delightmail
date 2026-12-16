<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Popover } from '@delightstack/components';
	import { ripple } from '@delightstack/utilities';

	/** A `?` beside a label: the explanation opens on hover, focus or tap, so it
	 *  stays out of the page until someone wants it. */
	interface Props {
		/** What the explanation is about, for screen readers ("About AI triage"). */
		label: string;
		children: Snippet;
	}
	const { label, children }: Props = $props();

	let ref = $state<HTMLButtonElement>();
</script>

<button type="button" class="help" bind:this={ref} aria-label={label} {@attach ripple({ opacity: 0.12 })}
	>?</button>
<Popover
	ref_element={ref}
	open_on_hover
	open_on_click
	placement="bottom-start"
	dense
	arrow={false}
	disable_initial_focus
	hover_delay={250}>
	<div class="tip">{@render children()}</div>
</Popover>

<style>
	.help {
		position: relative;
		overflow: hidden;
		display: inline-grid;
		place-items: center;
		width: 18px;
		height: 18px;
		margin-left: var(--space-1);
		padding: 0;
		border: 1px solid var(--color-border);
		border-radius: 50%;
		background: none;
		color: var(--color-text-disabled);
		font: inherit;
		font-size: 11px;
		font-weight: var(--font-weight-semibold, 600);
		line-height: 1;
		vertical-align: middle;
		cursor: help;
		transition:
			background-color 300ms,
			color 300ms;
		&:hover {
			background: var(--color-bg-3);
			color: var(--color-text);
			transition: none;
		}
		&:active {
			scale: 0.94;
		}
	}
	.tip {
		max-width: 34ch;
		font-size: var(--font-size-0);
		line-height: 1.45;
		color: var(--color-text);
		:global(p) {
			margin: 0;
		}
		:global(p + p) {
			margin-top: var(--space-2);
		}
		:global(kbd) {
			font-family: var(--font-mono);
			font-size: 0.85em;
			padding: 0 4px;
			border: 1px solid var(--color-border);
			border-radius: var(--radius-sm, 4px);
			background: var(--color-bg-2);
		}
	}
</style>
