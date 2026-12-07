/**
 * What the reader needs to know about drafts that the server doesn't know yet.
 *
 * A reply draft is written in one composer (in the thread, or popped out into
 * the modal) and shown again from its saved row whenever the thread opens.
 * Between those two, the last save is still on its way: a composer that just
 * unmounted is flushing, a sent draft is about to be deleted. Reading the row
 * in that window would bring back stale text or a draft that's already gone.
 *
 * - `settling`: the final save of a composer that just closed, per thread.
 *   The reader waits for it before loading the thread's draft.
 * - `latest`: what each draft looked like when its composer closed. Newer than
 *   the row when the save failed (offline), so the reader prefers it.
 * - `dismissed`: drafts that were sent or discarded. Their rows linger until
 *   the delete syncs; the reader must not open a composer on them.
 */
import { SvelteSet } from 'svelte/reactivity';
import type { ComposeInit } from '#lib/components/Compose.svelte';

const settling = new Map<string, Promise<unknown>>();
const latest = new Map<string, { at: number; init: ComposeInit }>();
const dismissed = new SvelteSet<string>();

/** A composer for `thread_id` is closing; `done` resolves once its draft is saved. */
export function noteSettling(thread_id: string, done: Promise<unknown>): void {
	const p = done.catch(() => {}).finally(() => {
		if (settling.get(thread_id) === p) settling.delete(thread_id);
	});
	settling.set(thread_id, p);
}

/** Resolves once no composer for `thread_id` is still saving. */
export async function settled(thread_id: string): Promise<void> {
	await settling.get(thread_id);
}

export function rememberDraft(draft_id: string, init: ComposeInit): void {
	latest.set(draft_id, { at: Date.now(), init });
}

export function recalledDraft(draft_id: string): { at: number; init: ComposeInit } | undefined {
	return latest.get(draft_id);
}

export function dismissDraft(draft_id: string): void {
	latest.delete(draft_id);
	dismissed.add(draft_id);
}

/** Reactive: a composer reading this re-runs when the draft is dismissed. */
export function isDismissed(draft_id: string): boolean {
	return dismissed.has(draft_id);
}
