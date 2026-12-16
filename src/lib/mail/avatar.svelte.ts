/**
 * Reactive wrapper over `contactAvatarUrl` that only hands out an image URL
 * once the image has actually loaded AND is sharp enough to show.
 *
 * Google's s2 favicon service never 404s — domains with no favicon get a
 * generic 16px globe, and plenty of real favicons only exist at 16px. Upscaled
 * into a 32–48px avatar they read as a blurry smudge, worse than initials. So
 * each candidate URL is decoded off-screen once per session; favicons below
 * MIN_FAVICON_PX are rejected and the Avatar falls back to its initials.
 * Gravatar URLs use `d=404`, so any successful load there is a real photo.
 *
 * Verdicts are remembered on the device, so after a reload a known logo shows
 * at once (from the HTTP cache) instead of initials until it's checked again.
 */
import { SvelteMap } from 'svelte/reactivity';
import { contactAvatarUrl } from './avatar';

/** Below this natural size a favicon upscales into a blur — including the s2
 *  default globe, which is served at 16px no matter what `sz` asks for. */
const MIN_FAVICON_PX = 32;

const STORAGE_KEY = 'dm-avatar-verdicts';
/** Enough for every sender in a busy inbox; the oldest verdicts go first. */
const MAX_REMEMBERED = 3000;

/** url → usable? Reactive, so avatars appear as verdicts land. */
const verdicts = new SvelteMap<string, boolean>(remembered());
const checking = new Set<string>();
/** Failed loads: possibly just offline, so they're retried next session. */
const failed = new Set<string>();

function remembered(): Array<[string, boolean]> {
	if (typeof localStorage === 'undefined') return [];
	try {
		const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as unknown;
		return Array.isArray(saved) ? (saved as Array<[string, boolean]>) : [];
	} catch {
		return [];
	}
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function remember(url: string, ok: boolean) {
	verdicts.set(url, ok);
	if (saveTimer || typeof localStorage === 'undefined') return;
	saveTimer = setTimeout(() => {
		saveTimer = null;
		try {
			const all = [...verdicts.entries()].filter(([url]) => !failed.has(url));
			localStorage.setItem(STORAGE_KEY, JSON.stringify(all.slice(-MAX_REMEMBERED)));
		} catch {
			/* storage full or blocked: verdicts just last the session */
		}
	}, 2000);
}

/** An avatar URL that is known to load and look sharp, or undefined (initials).
 *  Safe to call every render — verification runs once per URL per session. */
export function verifiedAvatarUrl(email?: string | null): string | undefined {
	const url = contactAvatarUrl(email);
	if (!url) return undefined;
	const ok = verdicts.get(url);
	if (ok === undefined) {
		verify(url);
		return undefined;
	}
	return ok ? url : undefined;
}

function verify(url: string) {
	if (checking.has(url) || typeof Image === 'undefined') return;
	checking.add(url);
	const img = new Image();
	img.onload = () => {
		const is_favicon = url.includes('/s2/favicons');
		remember(url, !is_favicon || img.naturalWidth >= MIN_FAVICON_PX);
	};
	img.onerror = () => {
		failed.add(url);
		remember(url, false);
	};
	img.src = url;
}
