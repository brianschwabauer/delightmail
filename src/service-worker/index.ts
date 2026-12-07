/**
 * PWA service worker. Precaches the app shell, serves immutable message
 * bodies + attachments cache-first (they never change), and network-only for
 * everything else — the real offline data layer is the DatabaseClient's IndexedDB
 * mirror, not the SW. Also displays web-push notifications and deep-links on click.
 */
import { self as sw } from '$app/service-worker';
import { version } from '$app/env';
import { immutable, assets } from '$app/manifest';
import { asset } from '$app/paths';
import type { AssetPath } from '$app/types';

const SHELL_CACHE = `dm-shell-${version}`;
// Bodies, attachments and email images are immutable, so this cache is NOT tied
// to the deploy: a version-scoped name wiped every cached body on every deploy,
// and the next open of each message paid the network again. A change to how
// bodies are served bumps BODY_VERSION in the URL (mail/body-url.ts) instead,
// which naturally misses the old entries. Cleared on sign-out. Shared with the
// page, which fills it in the background (mail/body-downloader.ts).
const BODY_CACHE = 'dm-bodies';
const PAGE_CACHE = `dm-pages-${version}`;
// Manifest paths are relative to the base path; `asset()` turns them into the
// absolute pathnames the fetch handler compares against.
const SHELL_ASSETS: string[] = [...immutable, ...assets].map((file) =>
	asset(file.path as AssetPath),
);

sw.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(SHELL_CACHE)
			.then((cache) => cache.addAll(SHELL_ASSETS))
			.then(() => sw.skipWaiting()),
	);
});

sw.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			for (const key of await caches.keys()) {
				// Old `dm-bodies-<version>` caches from before the body cache outlived
				// deploys fall out here too.
				if (key !== SHELL_CACHE && key !== BODY_CACHE && key !== PAGE_CACHE) {
					await caches.delete(key);
				}
			}
			await sw.clients.claim();
		})(),
	);
});

sw.addEventListener('fetch', (event) => {
	const req = event.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (url.origin !== location.origin) return;

	// Immutable message bodies + attachments → cache-first (they never change).
	if (
		/\/api\/messages\/[^/]+\/(body|raw)/.test(url.pathname) ||
		url.pathname.startsWith('/api/attachments/') ||
		url.pathname === '/api/img'
	) {
		event.respondWith(cacheFirst(req, BODY_CACHE));
		return;
	}

	// Precached shell assets → cache-first.
	if (SHELL_ASSETS.includes(url.pathname)) {
		event.respondWith(cacheFirst(req, SHELL_CACHE));
		return;
	}

	// Navigations → stale-while-revalidate: serve the cached page instantly
	// so cold PWA start is fast, and refresh it in the background. The real data
	// still comes from the DatabaseClient's IndexedDB mirror after boot.
	//
	// Cache per pathname, never under a single shared key. A SvelteKit SSR document
	// is only valid for the URL it was rendered for: at hydration the client
	// re-derives the route and its params from `location.href`, but replays the
	// `node_ids` baked into the document. Serving /mail/inbox's HTML at `/` therefore
	// runs mail/[view]'s load() with `params` = {} and throws. Search params don't
	// change the route, so they're excluded from the key to bound the cache.
	if (req.mode === 'navigate') {
		event.respondWith(
			(async () => {
				const cache = await caches.open(PAGE_CACHE);
				const key = new Request(url.origin + url.pathname);
				const cached = await cache.match(key);
				// `redirect: 'manual'` keeps the SW from swallowing the auth redirects:
				// the opaqueredirect is handed back to the browser, which follows it and
				// updates the address bar. Letting fetch() follow would paint /signin's
				// HTML under the requested URL — the same URL/document mismatch again.
				const network = fetch(new Request(req, { redirect: 'manual' }))
					.then((res) => {
						if (res.ok && !res.redirected) void cache.put(key, res.clone());
						// Auth state changed (e.g. signed out) — this page now redirects,
						// so drop the stale copy instead of serving it again next time.
						else if (res.type === 'opaqueredirect') void cache.delete(key);
						return res;
					})
					.catch(() => null);
				if (cached) {
					event.waitUntil(network);
					return cached;
				}
				return (
					(await network) ??
					new Response('Offline', {
						status: 503,
						headers: { 'content-type': 'text/plain' },
					})
				);
			})(),
		);
	}
});

async function cacheFirst(req: Request, cacheName: string): Promise<Response> {
	const cache = await caches.open(cacheName);
	const hit = await cache.match(req);
	if (hit) return hit;
	const res = await fetch(req);
	if (res.ok) cache.put(req, res.clone());
	return res;
}

// The app posts { type: 'clear-caches' } on sign-out so this device never serves
// one user's private bodies/attachments or cached shell navigation to the next
// user who signs in on it.
sw.addEventListener('message', (event) => {
	const data = event.data as { type?: string } | undefined;
	if (data?.type === 'clear-caches') event.waitUntil(clearPrivateCaches());
});

async function clearPrivateCaches(): Promise<void> {
	await caches.delete(BODY_CACHE);
	await caches.delete(PAGE_CACHE);
}

// --- Web push ---
sw.addEventListener('push', (event) => {
	if (!event.data) return;
	// `mb`: the team mailbox the thread lives in (absent for the personal one).
	let payload: { title?: string; body?: string; thread_id?: string; mb?: string; badge?: number } =
		{};
	try {
		payload = event.data.json();
	} catch {
		payload = { title: 'New mail', body: event.data.text() };
	}
	event.waitUntil(
		(async () => {
			await sw.registration.showNotification(payload.title ?? 'New mail', {
				body: payload.body ?? '',
				icon: '/icon.svg',
				badge: '/icon.svg',
				data: { thread_id: payload.thread_id, mb: payload.mb },
				tag: payload.thread_id ?? 'mail',
			});
			if (typeof payload.badge === 'number' && 'setAppBadge' in navigator) {
				await (navigator as unknown as { setAppBadge(n: number): Promise<void> })
					.setAppBadge(payload.badge)
					.catch(() => {});
			}
		})(),
	);
});

sw.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const { thread_id, mb } = (event.notification.data ?? {}) as { thread_id?: string; mb?: string };
	const target = thread_id
		? `/mail/inbox?t=${encodeURIComponent(thread_id)}${mb ? `&mb=${encodeURIComponent(mb)}` : ''}`
		: '/mail/inbox';
	event.waitUntil(
		(async () => {
			const all = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
			for (const client of all) {
				if ('focus' in client) {
					await client.focus();
					(client as WindowClient).navigate?.(target);
					return;
				}
			}
			await sw.clients.openWindow(target);
		})(),
	);
});

export {};
