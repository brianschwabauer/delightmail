/** Attachment rows (loaded in full) as the files a composer carries. */
import type { ComposeInit } from '#lib/components/Compose.svelte';

export interface StoredFile {
	filename?: string | null;
	mime_type?: string | null;
	size_bytes?: number | null;
	r2_key?: string | null;
}

export function storedFiles(
	hits: Array<{ document?: StoredFile }> | undefined,
): NonNullable<ComposeInit['attachments']> {
	return (hits ?? []).flatMap(({ document: f }) =>
		f?.r2_key
			? [
					{
						filename: f.filename || 'attachment',
						size: f.size_bytes ?? 0,
						mime_type: f.mime_type || 'application/octet-stream',
						r2_key: f.r2_key,
					},
				]
			: [],
	);
}
