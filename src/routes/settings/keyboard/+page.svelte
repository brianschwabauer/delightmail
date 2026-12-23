<script lang="ts">
	import HelpTip from '#lib/components/HelpTip.svelte';
	import { onMount, tick } from 'svelte';
	import { Button, Expand, Input, toast } from '@delightstack/components';
	import Icon from '#lib/components/Icon.svelte';
	import { CUSTOM_SHORTCUTS, FIXED_SHORTCUTS, findKeyConflict } from '#lib/keyboard/shortcuts.ts';

	const { data } = $props();
	const { db } = $derived(data);

	let overrides = $state<Record<string, string>>({});
	/** What is in each field, until it is left (saves) or Escape puts it back. */
	let typed = $state<Record<string, string>>({});
	/** The row that just saved shows a check for a moment. */
	let just_saved = $state<string | null>(null);
	let saved_timer: ReturnType<typeof setTimeout> | undefined;

	onMount(async () => {
		try {
			const e = db.entity('settings', 'main');
			await e.load();
			const raw = (e.loaded ? (e.value as { keyboard_overrides?: string }).keyboard_overrides : '') ?? '';
			if (raw) overrides = JSON.parse(raw) as Record<string, string>;
		} catch {
			/* defaults */
		}
	});

	function currentKey(def: string): string {
		return overrides[def] ?? def;
	}
	/** Every shortcut as it would be with what is in the fields now. */
	const shortcuts = $derived([
		...CUSTOM_SHORTCUTS.map(({ keys, action }) => ({
			keys: typed[keys]?.trim() || (keys in typed ? keys : currentKey(keys)),
			action,
		})),
		...FIXED_SHORTCUTS,
	]);
	function commitKey(def: string) {
		const k = typed[def]?.trim();
		delete typed[def];
		// Left empty, the action goes back to its default key.
		if (k === undefined || (k || def) === currentKey(def)) return;
		const next = { ...overrides };
		if (!k || k === def) delete next[def];
		else next[def] = k;
		void save(next, def);
	}
	function onKeydown(e: KeyboardEvent, def: string) {
		if (e.key === 'Escape') delete typed[def];
		else if (e.key !== 'Enter') return;
		// Leaving the field is what saves.
		e.preventDefault();
		void tick().then(() => (e.target as HTMLElement).blur());
	}

	async function save(next: Record<string, string>, def: string | null) {
		const before = overrides;
		overrides = next;
		try {
			const e = db.entity('settings', 'main');
			await e.load();
			const patch = { keyboard_overrides: JSON.stringify(overrides) };
			if (!e.loaded) await db.create('settings', { id: 'main', ...patch } as never);
			else await e.save(patch);
			just_saved = def;
			clearTimeout(saved_timer);
			saved_timer = setTimeout(() => (just_saved = null), 1500);
		} catch (err) {
			overrides = before;
			toast(`That key wasn’t saved. ${(err as Error).message ?? ''}`);
		}
	}
</script>

<svelte:head><title>Keyboard · Settings</title></svelte:head>

<h2>
	Keyboard
	<HelpTip label="About shortcuts"><p>Press <kbd>?</kbd> anywhere in your mail for every shortcut.</p></HelpTip>
</h2>

<section>
	<h3>
		Customize action keys
		<HelpTip label="About custom keys"><p>New keys take effect the next time your mail loads.</p></HelpTip>
	</h3>
	{#each CUSTOM_SHORTCUTS as { keys: def, action }, i (def)}
		{@const conflict = findKeyConflict(shortcuts[i], shortcuts)}
		<div class="edit">
			<div class="edit-row">
				<span class="desc">{action}</span>
				<span class="def">default <kbd>{def}</kbd></span>
				<span class="saved" role="status">
					{#if just_saved === def}<Icon name="check" size={16} /><span class="sr">Saved</span>{/if}
				</span>
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div class="key-input" onkeydown={(e) => onKeydown(e, def)}>
					<Input
						size="0"
						value={typed[def] ?? currentKey(def)}
						maxlength={12}
						tooltip="Key for {action}"
						oninput={({ value }) => (typed[def] = String(value ?? ''))}
						onblur={() => commitKey(def)} />
				</div>
			</div>
			<div role="status">
				<Expand show={!!conflict}>
					{#if conflict}
						<p class="conflict">
							{#if conflict.kind === 'same'}
								<kbd>{conflict.other.keys}</kbd> is also {conflict.other.action}. Only one of them will work.
							{:else if conflict.kind === 'first_key'}
								<kbd>{shortcuts[i].keys}</kbd> starts <kbd>{conflict.other.keys}</kbd> ({conflict.other.action}), so it won’t work on its own.
							{:else}
								This starts with <kbd>{conflict.other.keys}</kbd>, so {conflict.other.action} will stop working.
							{/if}
						</p>
					{/if}
				</Expand>
			</div>
		</div>
	{/each}
	<div class="actions">
		<Button
			outline
			disabled={!Object.keys(overrides).length}
			onclick={() => save({}, null)}>Reset to defaults</Button>
	</div>
</section>

<style>
	h2 { font-size: var(--font-size-3); }
	h3 { font-size: var(--font-size-1); margin: var(--space-4) 0 var(--space-2); }
	.edit { border-bottom: 1px solid var(--color-border); }
	.edit-row { display: flex; align-items: center; gap: var(--space-3); padding: 6px 0; }
	.conflict {
		margin: 0; padding-bottom: var(--space-2); font-size: var(--font-size-0);
		/* Toward the text color, or it is too pale to read on a light page. */
		color: color-mix(in oklab, var(--color-warning, oklch(0.7 0.15 70)) 50%, var(--color-text));
	}
	.desc { flex: 1; }
	.def { color: var(--color-text-disabled); font-size: var(--font-size-00, 0.75rem); }
	.key-input { width: 96px; @media (max-width: 767px) { width: 72px; } }
	.saved { display: inline-flex; width: 16px; color: var(--color-success); }
	.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
	.key-input :global(input) { text-align: center; font-family: var(--font-mono, monospace); }
	.actions { display: flex; align-items: center; gap: var(--space-3); margin-top: var(--space-4); }
	kbd {
		font-family: var(--font-mono, monospace); font-size: 0.8em;
		background: var(--color-bg-2); border: 1px solid var(--color-border);
		border-radius: 5px; padding: 1px 7px;
	}
</style>
