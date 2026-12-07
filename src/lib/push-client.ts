/**
 * Client-side web-push subscription. Requests permission, subscribes via
 * the service worker using the server's VAPID public key, and registers the
 * subscription. iOS requires the PWA installed to Home Screen (16.4+).
 */
export async function isPushSupported(): Promise<boolean> {
	return (
		typeof navigator !== 'undefined' &&
		'serviceWorker' in navigator &&
		'PushManager' in window &&
		'Notification' in window
	);
}

/**
 * Register this device's existing push subscription with each team mailbox, so
 * team mail, mentions and assignments reach it too. Silent and idempotent: does
 * nothing until the user has turned push on (Settings › Appearance).
 */
export async function shareSubscription(team_fetches: Array<typeof fetch>): Promise<void> {
	if (!team_fetches.length || !(await isPushSupported())) return;
	if (Notification.permission !== 'granted') return;
	const reg = await navigator.serviceWorker.getRegistration();
	const sub = await reg?.pushManager.getSubscription();
	if (!sub) return;
	await Promise.all(team_fetches.map((f) => register(f, sub).catch(() => false)));
}

async function register(fetcher: typeof fetch, sub: PushSubscription): Promise<boolean> {
	const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
	const res = await fetcher('/api/push/subscribe', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			endpoint: json.endpoint,
			keys: json.keys,
			device_label: navigator.platform || 'This device',
		}),
	});
	return res.ok;
}

/** Turn push on for this device: the personal mailbox, and each team's (`team_fetches`). */
export async function enablePush(
	team_fetches: Array<typeof fetch> = [],
): Promise<{ ok: boolean; reason?: string }> {
	if (!(await isPushSupported()))
		return { ok: false, reason: 'Push is not supported on this device.' };

	const vapidRes = await fetch('/api/push/vapid');
	if (!vapidRes.ok) return { ok: false, reason: 'Push is not configured on this instance.' };
	const { publicKey } = (await vapidRes.json()) as { publicKey: string };

	const permission = await Notification.requestPermission();
	if (permission !== 'granted') return { ok: false, reason: 'Notification permission denied.' };

	const reg = await navigator.serviceWorker.ready;
	const existing = await reg.pushManager.getSubscription();
	const sub =
		existing ??
		(await reg.pushManager.subscribe({
			userVisibleOnly: true,
			applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
		}));

	if (!(await register(fetch, sub)))
		return { ok: false, reason: 'Could not register the subscription.' };
	await Promise.all(team_fetches.map((f) => register(f, sub).catch(() => false)));
	return { ok: true };
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
	const padded = base64.replace(/-/g, '+').replace(/_/g, '/');
	const withPad = padded.padEnd(padded.length + ((4 - (padded.length % 4)) % 4), '=');
	const raw = atob(withPad);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}
