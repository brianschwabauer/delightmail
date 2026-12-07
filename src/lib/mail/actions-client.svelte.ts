/**
 * Client-side optimistic action manager ("optimistic everything").
 * Actions apply to the local view within one frame, fire the authoritative
 * /api/threads/actions endpoint (which updates messages + provider write-back),
 * and are reversible via the undo stack (Ctrl+z).
 *
 * Optimism model:
 * - Folder MOVES (archive/trash/spam/move) relocate the thread IN THE LOCAL
 *   MIRROR immediately (`db.update` reindexes it), so it leaves its old folder
 *   AND shows up in the new one without waiting on the websocket round-trip —
 *   which the old "just hide it" overlay never did, so an archived mail was
 *   missing from the Archive folder until a full reload.
 * - Hard delete HIDES the thread (a `removed` set) until the delete broadcast
 *   lands (the row is gone server-side, so there's nothing to reindex to).
 * - Flag actions (star/unstar/read/unread) apply a local `patch` overlay.
 * Overlays clear once the server broadcast reconciles the mirror (or after a
 * short fallback timeout), so the two never disagree for long.
 */
import { getContext, setContext } from 'svelte';
import { toast } from '@delightstack/components';
import type { Thread } from '#lib/schema.ts';
import type { Mailboxes } from './mailboxes.svelte';
import { computeThreadPatch, type ThreadActionName, type ThreadStateForAction } from './actions';
import { playTick } from './sound';

const OVERLAY_TTL = 4000;

interface UndoEntry {
	thread_ids: string[];
	label: string;
	restore: () => Promise<void>;
}

const EXIT_MS = 160;

export class ActionManager {
	#removed = $state<Set<string>>(new Set());
	#patches = $state<Map<string, Partial<Thread>>>(new Map());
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
	 *  `animate` plays the row exit slide (swipe gestures only — keyboard and
	 *  toolbar actions remove the row instantly so the next thread appears fast). */
	async apply(
		threads: Thread[],
		action: ThreadActionName,
		opts: { folder?: string; label_id?: string; snooze_until?: number; animate?: boolean } = {},
	): Promise<void> {
		if (!threads.length) return;
		const ids = threads.map((t) => String(t.id));

		// Snapshot previous state for undo / rollback.
		const prev = new Map(threads.map((t) => [String(t.id), snapshot(t)]));

		const patch = computeThreadPatch(action, stateOf(threads[0]), {
			folder: opts.folder as never,
			label_id: opts.label_id,
		});

		// A folder MOVE (archive/trash/spam/move) relocates the thread; a hard
		// delete removes it; everything else is a flag toggle. Read vs unread carry
		// a folder in the patch but must stay put, so exclude them explicitly.
		const movesFolder =
			patch.folder !== undefined &&
			!patch.hard_delete &&
			patch.provider_op !== 'read' &&
			patch.provider_op !== 'unread';

		// Opt-in tactile tick, exactly at the keypress (Settings › Appearance).
		if (action === 'archive' || action === 'trash') {
			playTick(action === 'trash' ? 'trash' : 'archive');
		}

		// Fire the authoritative call immediately (provider write-back +
		// per-message fields) — the exit animation must never delay it.
		const { animate, ...postOpts } = opts;
		const posted = this.#post(ids, action, postOpts).then(
			() => null,
			(err: Error) => err,
		);

		// Optimistic local update. A swiped row plays a short exit (the gesture
		// already set it in motion); keyboard/toolbar actions remove instantly.
		if (patch.hard_delete) {
			if (animate) await this.#exit(ids);
			this.#hide(ids);
		} else if (movesFolder) {
			if (animate) await this.#exit(ids);
			this.#moveLocal(ids, patch.folder as string);
		} else {
			this.#patchFlags(ids, patch);
		}

		const err = await posted;
		if (err) {
			// Roll back the optimistic change — and register NO undo entry, so a
			// later `z` can't fire an inverse action for something that never happened.
			if (patch.hard_delete) this.#unhide(ids);
			else if (movesFolder) for (const [id, s] of prev) this.#moveLocal([id], s.folder);
			else this.#clearPatch(ids);
			toast(`Couldn't ${action}: ${(err as Error).message}`);
			return;
		}

		// Register undo only after the action actually succeeded, and show
		// the undo toast the plan requires where undo is possible. The toast's Undo
		// button reverses THIS entry (not whatever is on top of the stack) — it's
		// the only undo affordance on touch, where `Ctrl+z` doesn’t exist.
		if (isUndoable(action)) {
			const restore = async () => {
				if (movesFolder) for (const [id, s] of prev) this.#moveLocal([id], s.folder);
				else this.#clearPatch(ids);
				await this.#post(ids, inverseAction(action), { folder: prev.get(ids[0])?.folder });
			};
			const entry: UndoEntry = { thread_ids: ids, label: undoLabel(action, ids.length), restore };
			this.#pushUndo(entry);
			toast(capitalize(undoLabel(action, ids.length)), {
				action: { label: 'Undo', onclick: () => void this.#undoEntry(entry) },
			});
		}

		// Folder moves are already real in the mirror (nothing to clear). Flag
		// overlays + the delete hide are dropped once the broadcast reconciles.
		if (patch.hard_delete) setTimeout(() => this.#unhide(ids), OVERLAY_TTL);
		else if (!movesFolder) setTimeout(() => this.#clearPatch(ids), OVERLAY_TTL);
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
			await entry.restore();
			toast('Undone');
		} catch (err) {
			toast(`Undo failed: ${(err as Error).message}`);
		}
	}

	/** Move threads to a folder in the LOCAL MIRROR ONLY — an index-overlay
	 *  patch with zero network. The thread leaves its old folder and shows up
	 *  in the target folder within a frame; `/api/threads/actions` is the ONLY
	 *  server write (its websocket echo replaces the overlay with real data).
	 *  The previous `db.update` here PATCHed the server too, which (a) doubled
	 *  every archive into two server writes + two echoes and (b) raced the
	 *  actions endpoint's archive TOGGLE — if the PATCH landed first, `archive`
	 *  read folder='archive' and flipped the thread straight back to inbox. */
	#moveLocal(ids: string[], folder: string): void {
		for (const id of ids) {
			void this.#mailboxes
				.forThread(id)
				.db.applyLocalPatch('thread', id, { folder } as never)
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
		const patches = new Map(this.#patches);
		for (const id of ids) patches.set(id, { ...(patches.get(id) ?? {}), assignee_id });
		this.#patches = patches;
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
			this.#clearPatch(ids);
			toast(`Couldn't assign: ${(err as Error).message}`);
			return;
		}
		setTimeout(() => this.#clearPatch(ids), OVERLAY_TTL);
	}

	#patchFlags(ids: string[], patch: ReturnType<typeof computeThreadPatch>): void {
		const patches = new Map(this.#patches);
		for (const id of ids) {
			patches.set(id, {
				...(patches.get(id) ?? {}),
				...(patch.starred !== undefined ? { starred: patch.starred } : {}),
				...(patch.unread_count !== undefined ? { unread_count: patch.unread_count } : {}),
			});
		}
		this.#patches = patches;
	}

	#clearPatch(ids: string[]): void {
		// Same no-op guard as #unhide: the TTL timers call this unconditionally.
		if (!ids.some((id) => this.#patches.has(id))) return;
		const patches = new Map(this.#patches);
		for (const id of ids) patches.delete(id);
		this.#patches = patches;
	}

	#pushUndo(entry: UndoEntry): void {
		this.#undoStack.push(entry);
		if (this.#undoStack.length > 20) this.#undoStack.shift();
	}

	/** One request per mailbox the threads live in (a selection can span several). */
	async #post(
		ids: string[],
		action: string,
		opts: { folder?: string; label_id?: string },
	): Promise<void> {
		const groups = new Map<ReturnType<Mailboxes['forThread']>, string[]>();
		for (const id of ids) {
			const mailbox = this.#mailboxes.forThread(id);
			groups.set(mailbox, [...(groups.get(mailbox) ?? []), id]);
		}
		await Promise.all(
			[...groups].map(async ([mailbox, thread_ids]) => {
				const res = await mailbox.fetch('/api/threads/actions', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ thread_ids, action, ...opts }),
				});
				if (!res.ok) {
					const body = (await res.json().catch(() => ({}))) as { message?: string };
					throw new Error(body.message || `${res.status}`);
				}
			}),
		);
	}
}

function snapshot(t: Thread): { folder: string; starred: boolean; unread_count: number } {
	return { folder: t.folder as string, starred: !!t.starred, unread_count: t.unread_count ?? 0 };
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

/**
 * Whether `z` can meaningfully reverse this action. delete (hard delete forever)
 * can't be locally restored, so it never enters the undo stack.
 */
function isUndoable(action: ThreadActionName): boolean {
	return action !== 'delete';
}

function capitalize(s: string): string {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The action that reverses a given action (for undo). */
function inverseAction(action: ThreadActionName): ThreadActionName {
	switch (action) {
		case 'archive':
		case 'trash':
		case 'spam':
		case 'delete':
		case 'move':
		case 'snooze':
			return 'move'; // move back to the previous folder (also clears the snooze)
		case 'star':
			return 'unstar';
		case 'unstar':
			return 'star';
		case 'read':
			return 'unread';
		case 'unread':
			return 'read';
		default:
			return action;
	}
}

function undoLabel(action: ThreadActionName, n: number): string {
	const noun = n === 1 ? 'conversation' : `${n} conversations`;
	return `${action} ${noun}`;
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
