/**
 * Client-side optimistic action manager ("optimistic everything").
 * Actions apply to the local view within one frame, fire the authoritative
 * /api/threads/actions endpoint (which updates messages + provider write-back),
 * and are reversible via the undo stack (Ctrl+z).
 *
 * Optimism model:
 * - Every change goes into an OVERLAY first, so the list the page shows is right
 *   in the same tick as the keypress. Nothing waits for the server.
 * - Folder MOVES (archive/trash/spam/move/snooze) also relocate the thread in the
 *   LOCAL MIRROR, so it shows up in its new folder without the websocket
 *   round-trip. That write is async, which is why the overlay carries it first.
 * - Hard delete HIDES the thread (a `removed` set) until the delete broadcast
 *   lands (the row is gone server-side, so there's nothing to reindex to).
 * Overlays clear a moment after the mirror has caught up, so the two never
 * disagree for long.
 */
import { getContext, setContext } from 'svelte';
import { toast } from '@delightstack/components';
import type { Thread } from '#lib/schema.ts';
import type { DiscardedDraft } from '#lib/mailbox-rpc.ts';
import type { Mailboxes } from './mailboxes.svelte';
import {
	actionLabel,
	computeThreadPatch,
	undoSteps,
	type ThreadActionName,
	type ThreadPatch,
	type ThreadStateForAction,
} from './actions';
import { playTick } from './sound';

const OVERLAY_TTL = 4000;

interface UndoEntry {
	/** Puts it back, and says so (what came back may not be all that was lost). */
	restore: () => Promise<string>;
}

interface PostOptions {
	folder?: string;
	label_id?: string;
	snooze_until?: number;
}

/** What the server threw away to carry an action out, so undo can put it back. */
interface PostResult {
	discarded: DiscardedDraft[];
	/** Threads that were nothing but drafts, and went with them. */
	deleted: string[];
}

const EXIT_MS = 160;

export class ActionManager {
	#removed = $state<Set<string>>(new Set());
	#patches = $state<Map<string, Partial<Thread>>>(new Map());
	/** Which overlay last wrote each thread's field, so an older one clearing
	 *  can't take a newer one's change with it. Keyed `<thread id>:<field>`. */
	#owners = new Map<string, number>();
	#next_overlay = 1;
	/** Rows playing their exit animation — still rendered, sliding out. */
	#leaving = $state<Set<string>>(new Set());
	#undoStack: UndoEntry[] = [];
	/** Each thread is written in the mailbox (personal or team) that holds it. */
	#mailboxes: Mailboxes;

	constructor(mailboxes: Mailboxes) {
		this.#mailboxes = mailboxes;
	}

	isRemoved(id: string): boolean {
		return this.#removed.has(id);
	}
	patchFor(id: string): Partial<Thread> | undefined {
		return this.#patches.get(id);
	}
	get leaving(): Set<string> {
		return this.#leaving;
	}

	/** Apply an action to one or more threads with instant optimistic feedback.
	 *  Returns once the change is on screen: without `animate` that is before the
	 *  first await, so the caller can read the updated list straight away. The
	 *  server call settles on its own, and rolls the change back if it fails.
	 *  `animate` plays the row exit slide (swipe gestures only — keyboard and
	 *  toolbar actions remove the row instantly so the next thread appears fast). */
	async apply(
		threads: Thread[],
		action: ThreadActionName,
		opts: PostOptions & { animate?: boolean } = {},
	): Promise<void> {
		if (!threads.length) return;
		const ids = threads.map((t) => String(t.id));

		// Snapshot previous state for undo / rollback.
		const before = new Map(threads.map((t) => [String(t.id), snapshot(t)]));

		const { animate, ...post_opts } = opts;
		const patches = new Map(
			threads.map((t) => [
				String(t.id),
				computeThreadPatch(action, stateOf(t), {
					folder: opts.folder as never,
					label_id: opts.label_id,
					snooze_until: opts.snooze_until,
				}),
			]),
		);

		// Opt-in tactile tick, exactly at the keypress (Settings › Appearance).
		if (action === 'archive' || action === 'trash') {
			playTick(action === 'trash' ? 'trash' : 'archive');
		}

		// Fire the authoritative call immediately (provider write-back +
		// per-message fields) — the exit animation must never delay it.
		const posted = this.#post(ids, action, post_opts);

		if (animate && MOVES.has(action)) await this.#exit(ids);

		const changes = new Map(ids.map((id) => [id, localFields(patches.get(id)!)]));
		// A discarded draft leaves the Drafts view; its conversation stays put.
		if (action === 'discard') for (const id of ids) changes.set(id, { draft_by: [] });
		// The same fields as they were, for undo and rollback.
		const previous = new Map(
			ids.map((id) => {
				const was = before.get(id)!;
				const fields = Object.keys(changes.get(id)!) as Array<keyof Snapshot>;
				return [id, Object.fromEntries(fields.map((f) => [f, was[f]])) as Partial<Thread>];
			}),
		);

		let overlay = 0;
		if (action === 'delete') this.#hide(ids);
		else {
			overlay = this.#overlay(changes);
			if (MOVES.has(action)) this.#moveLocal(changes);
		}

		// Undo is offered at once and waits for the action itself to land, so a
		// quick Ctrl+z reverses this action and not the one before it.
		let entry: UndoEntry | null = null;
		let toast_id = '';
		if (action !== 'delete') {
			entry = {
				restore: async () =>
					this.#restore(before, previous, action, opts.folder, await posted),
			};
			this.#pushUndo(entry);
			// The toast's Undo button reverses THIS entry (not whatever is on top of
			// the stack) — it's the only undo affordance on touch.
			const undo = entry;
			toast_id = toast(actionLabel(action, ids.length, opts.folder), {
				action: { label: 'Undo', onclick: () => void this.#undoEntry(undo) },
			});
		}

		void posted.then(
			() => {
				if (action === 'delete') setTimeout(() => this.#unhide(ids), OVERLAY_TTL);
				else setTimeout(() => this.#clearOverlay(ids, overlay), OVERLAY_TTL);
			},
			(err: Error) => {
				if (action === 'delete') this.#unhide(ids);
				else {
					this.#clearOverlay(ids, overlay);
					if (MOVES.has(action)) this.#moveLocal(previous);
				}
				// Nothing happened, so there is nothing to undo.
				const i = entry ? this.#undoStack.indexOf(entry) : -1;
				if (i >= 0) this.#undoStack.splice(i, 1);
				// In place of the toast that said it was done, and its Undo.
				if (toast_id) toast.dismiss(toast_id);
				toast(`That didn't go through (${err.message}). Nothing was changed.`);
			},
		);
	}

	/** Put threads back the way they were before `action`. */
	async #restore(
		before: Map<string, Snapshot>,
		previous: Map<string, Partial<Thread>>,
		action: ThreadActionName,
		folder: string | undefined,
		result: PostResult,
	): Promise<string> {
		const gone = new Set(result.deleted);
		const kept = new Map([...before].filter(([id]) => !gone.has(id)));
		const fields = new Map([...previous].filter(([id]) => !gone.has(id)));
		const ids = [...kept.keys()];
		const overlay = this.#overlay(fields);
		if (MOVES.has(action)) this.#moveLocal(fields);
		try {
			for (const step of undoSteps(action, kept, folder, Date.now())) {
				await this.#post(step.thread_ids, step.action, {
					folder: step.folder,
					snooze_until: step.snooze_until,
				});
			}
			for (const draft of result.discarded) await this.#restoreDraft(draft);
		} finally {
			setTimeout(() => this.#clearOverlay(ids, overlay), OVERLAY_TTL);
		}
		return result.discarded.some((d) => d.scheduled)
			? 'Undone. The scheduled message is a draft now, and won’t send by itself.'
			: 'Undone';
	}

	/** Save a discarded draft again: in its conversation, or on its own. */
	async #restoreDraft(draft: DiscardedDraft): Promise<void> {
		const { scheduled: _scheduled, ...body } = draft;
		const mailbox = this.#mailboxes.forThread(draft.thread_id);
		const res = await mailbox.fetch('/api/drafts', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
		if (!res.ok) throw new Error(`the draft couldn't be saved again (${res.status})`);
	}

	async undo(): Promise<void> {
		const entry = this.#undoStack.pop();
		if (!entry) return;
		await this.#runUndo(entry);
	}

	/** Undo a specific entry (a toast's Undo button), wherever it sits in the stack. */
	async #undoEntry(entry: UndoEntry): Promise<void> {
		const i = this.#undoStack.indexOf(entry);
		if (i < 0) return; // already undone (z, or a second tap)
		this.#undoStack.splice(i, 1);
		await this.#runUndo(entry);
	}

	async #runUndo(entry: UndoEntry): Promise<void> {
		try {
			toast(await entry.restore());
		} catch (err) {
			toast(`Undo failed: ${(err as Error).message}`);
		}
	}

	/** Move threads to a folder in the LOCAL MIRROR ONLY — an index-overlay
	 *  patch with zero network. `/api/threads/actions` is the ONLY server write
	 *  (its websocket echo replaces the overlay with real data): a `db.update`
	 *  here would PATCH the server too, doubling every archive into two writes. */
	#moveLocal(moves: Map<string, Partial<Thread>>): void {
		for (const [id, { folder, snoozed_until }] of moves) {
			if (!folder) continue;
			void this.#mailboxes
				.forThread(id)
				.db.applyLocalPatch('thread', id, {
					folder,
					...(snoozed_until !== undefined ? { snoozed_until } : {}),
				} as never)
				.catch(() => {});
		}
	}

	/** Play the exit animation on the given rows, resolving when it's done.
	 *  Skipped entirely (resolves immediately) under prefers-reduced-motion. */
	async #exit(ids: string[]): Promise<void> {
		if (
			typeof matchMedia !== 'undefined' &&
			matchMedia('(prefers-reduced-motion: reduce)').matches
		) {
			return;
		}
		const leaving = new Set(this.#leaving);
		for (const id of ids) leaving.add(id);
		this.#leaving = leaving;
		await new Promise((r) => setTimeout(r, EXIT_MS));
		const done = new Set(this.#leaving);
		for (const id of ids) done.delete(id);
		this.#leaving = done;
	}

	#hide(ids: string[]): void {
		const removed = new Set(this.#removed);
		for (const id of ids) removed.add(id);
		this.#removed = removed;
	}

	#unhide(ids: string[]): void {
		// No-op when nothing is hidden: assigning a fresh Set retriggers every
		// consumer of the overlay (the whole `docs` pipeline), and the OVERLAY_TTL
		// timers land here on every action — rebuilding state for no visible
		// change caused downstream churn (e.g. the reader losing its scroll).
		if (!ids.some((id) => this.#removed.has(id))) return;
		const removed = new Set(this.#removed);
		for (const id of ids) removed.delete(id);
		this.#removed = removed;
	}

	/**
	 * Assign team threads to a member (null unassigns). Shows at once; the server
	 * checks the assignee is in the team and logs it on each conversation.
	 */
	async assign(threads: Thread[], assignee_id: string | null, label: string): Promise<void> {
		const ids = threads.map((t) => String(t.id));
		if (!ids.length) return;
		const overlay = this.#overlay(new Map(ids.map((id) => [id, { assignee_id }])));
		const groups = new Map<ReturnType<Mailboxes['forThread']>, string[]>();
		for (const id of ids) {
			const mailbox = this.#mailboxes.forThread(id);
			if (mailbox.kind !== 'team') continue;
			groups.set(mailbox, [...(groups.get(mailbox) ?? []), id]);
		}
		try {
			await Promise.all(
				[...groups].map(async ([mailbox, thread_ids]) => {
					const res = await mailbox.fetch('/api/threads/assign', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ thread_ids, assignee_id }),
					});
					if (!res.ok) {
						const body = (await res.json().catch(() => ({}))) as { message?: string };
						throw new Error(body.message || `${res.status}`);
					}
				}),
			);
			toast(label);
		} catch (err) {
			this.#clearOverlay(ids, overlay);
			toast(`Couldn't assign: ${(err as Error).message}`);
			return;
		}
		setTimeout(() => this.#clearOverlay(ids, overlay), OVERLAY_TTL);
	}

	/** Show `changes` over the list at once. Returns the id that clears them. */
	#overlay(changes: Map<string, Partial<Thread>>): number {
		const overlay = this.#next_overlay++;
		const patches = new Map(this.#patches);
		for (const [id, fields] of changes) {
			patches.set(id, { ...patches.get(id), ...fields });
			for (const field of Object.keys(fields)) this.#owners.set(`${id}:${field}`, overlay);
		}
		this.#patches = patches;
		return overlay;
	}

	/** Drop what `overlay` still owns; fields a later one wrote stay. */
	#clearOverlay(ids: string[], overlay: number): void {
		const patches = new Map(this.#patches);
		let changed = false;
		for (const id of ids) {
			const patch = patches.get(id);
			if (!patch) continue;
			const left = Object.entries(patch).filter(([field]) => {
				const key = `${id}:${field}`;
				if (this.#owners.get(key) !== overlay) return true;
				this.#owners.delete(key);
				changed = true;
				return false;
			});
			if (left.length) patches.set(id, Object.fromEntries(left) as Partial<Thread>);
			else patches.delete(id);
		}
		// Same no-op guard as #unhide: the TTL timers call this unconditionally.
		if (changed) this.#patches = patches;
	}

	#pushUndo(entry: UndoEntry): void {
		this.#undoStack.push(entry);
		if (this.#undoStack.length > 20) this.#undoStack.shift();
	}

	/** One request per mailbox the threads live in (a selection can span several). */
	async #post(ids: string[], action: string, opts: PostOptions): Promise<PostResult> {
		const groups = new Map<ReturnType<Mailboxes['forThread']>, string[]>();
		for (const id of ids) {
			const mailbox = this.#mailboxes.forThread(id);
			groups.set(mailbox, [...(groups.get(mailbox) ?? []), id]);
		}
		const results = await Promise.all(
			[...groups].map(async ([mailbox, thread_ids]) => {
				const res = await mailbox.fetch('/api/threads/actions', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ thread_ids, action, ...opts }),
				});
				const body = (await res.json().catch(() => ({}))) as Partial<PostResult> & {
					message?: string;
				};
				if (!res.ok) throw new Error(body.message || `${res.status}`);
				return body;
			}),
		);
		return {
			discarded: results.flatMap((r) => r.discarded ?? []),
			deleted: results.flatMap((r) => r.deleted ?? []),
		};
	}
}

/** Actions that take a thread out of the folder it's in. */
const MOVES = new Set<ThreadActionName>(['archive', 'trash', 'spam', 'move', 'snooze']);

type Snapshot = Pick<Thread, 'folder' | 'draft_by'> & {
	starred: boolean;
	unread_count: number;
	snoozed_until: number;
};

function snapshot(t: Thread): Snapshot {
	return {
		folder: t.folder,
		starred: !!t.starred,
		unread_count: t.unread_count ?? 0,
		snoozed_until: t.snoozed_until ?? 0,
		draft_by: t.draft_by,
	};
}
function stateOf(t: Thread): ThreadStateForAction {
	return {
		folder: t.folder as never,
		starred: !!t.starred,
		unread_count: t.unread_count ?? 0,
		message_count: t.message_count ?? 1,
		label_ids: (t.label_ids as string[]) ?? [],
	};
}
/** The part of an action's patch the list shows. */
function localFields(patch: ThreadPatch): Partial<Thread> {
	const { folder, starred, unread_count, snoozed_until } = patch;
	return Object.fromEntries(
		Object.entries({ folder, starred, unread_count, snoozed_until }).filter(
			([, value]) => value !== undefined,
		),
	) as Partial<Thread>;
}

const KEY = Symbol('actions');
export function provideActions(mailboxes: Mailboxes): ActionManager {
	const mgr = new ActionManager(mailboxes);
	setContext(KEY, mgr);
	return mgr;
}
export function useActions(): ActionManager {
	return getContext<ActionManager>(KEY);
}
