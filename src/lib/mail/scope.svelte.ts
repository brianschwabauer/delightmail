/**
 * Account scope switcher: a persistent All / per-account filter applied
 * client-side across every view. `Ctrl+1..9` switches scope (1 = All), and the
 * folder rail's account rows set it. It's a shared reactive singleton provided
 * via context, like the keyboard/action managers.
 */
import { getContext, setContext } from 'svelte';

export interface ScopeAccount {
	id: string;
	label: string;
	/** Always set: the account's own colour, or a stable one derived from its id. */
	color: string;
	/** Tells accounts with the same label apart ("Gmail 2"); empty when unique. */
	detail?: string;
	/** The mailbox (personal or team org) the account belongs to. */
	org_id: string;
}

/**
 * A scope narrows every view: `'all'`, an account id, or one team —
 * `org:<org_id>` (everything), `org:<org_id>:mine` (assigned to the signed-in
 * member) or `org:<org_id>:unassigned`.
 */
export class ScopeState {
	/** The signed-in member (for the Mine scope). */
	me = '';
	/** See the class comment. */
	current = $state<'all' | string>('all');
	/** Populated by the folder rail from the live account list (drives Ctrl+1..9). */
	accounts = $state<ScopeAccount[]>([]);
	/** Every address the user owns — lets a thread row list the *other* people. */
	selfEmails = $state<string[]>([]);
	/** Domains the user owns; every address at them is theirs (catch-all aliases). */
	selfDomains = $state<string[]>([]);

	set(scope: 'all' | string): void {
		this.current = scope;
	}

	/** Ctrl+1 → All, Ctrl+2 → first account, … (index is 0-based: 0 = All). */
	setByIndex(index: number): void {
		if (index <= 0) {
			this.current = 'all';
			return;
		}
		const account = this.accounts[index - 1];
		if (account) this.current = account.id;
	}

	/** True when a thread (by its accounts, assignee and mailbox) is in scope. */
	includes(
		thread: { account_ids?: string[] | null; assignee_id?: string | null },
		org_id?: string,
	): boolean {
		const scope = this.current;
		if (scope === 'all') return true;
		if (!scope.startsWith('org:')) return !!thread.account_ids?.includes(scope);
		const [, org, part] = scope.split(':');
		if (org !== org_id) return false;
		if (part === 'mine') return !!this.me && thread.assignee_id === this.me;
		if (part === 'unassigned') return !thread.assignee_id;
		return true;
	}
}

const KEY = Symbol('mail:scope');
export function provideScope(): ScopeState {
	const s = new ScopeState();
	setContext(KEY, s);
	return s;
}
export function useScope(): ScopeState {
	return getContext<ScopeState>(KEY);
}
