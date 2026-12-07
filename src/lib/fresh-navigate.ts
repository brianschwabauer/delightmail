/**
 * A full page load that is guaranteed to reflect the current session.
 *
 * The service worker answers navigations from its page cache first and
 * refreshes it in the background (stale-while-revalidate, service-worker/index.ts).
 * After a change to the session's org list — creating, joining, renaming,
 * leaving or deleting a team — that first answer was rendered under the old
 * session: the inbox you land on right after accepting an invitation wouldn't
 * show the team. Dropping the cached pages first makes this load go to the server.
 */
export async function freshNavigate(url: string): Promise<void> {
	try {
		for (const key of await caches.keys()) {
			if (key.startsWith('dm-pages-')) await caches.delete(key);
		}
	} catch {
		/* no Cache Storage (private mode, old browser): nothing cached to drop */
	}
	window.location.href = url;
}
