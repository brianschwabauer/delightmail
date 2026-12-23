import { describe, expect, it } from 'vitest';
import { planTrim } from './body-cache';
import { bodyUrl } from './body-url';

const at = (path: string) => `https://mail.test${path}`;
const body = (id: string) => ({ url: at(bodyUrl(id, 'dark')), size: 10 });
const image = (n: number) => ({ url: at(`/api/img?u=${n}`), size: 10 });
const old_version = { url: at('/api/messages/kept/body?scheme=dark&v=1'), size: 10 };

describe('planTrim', () => {
	it('leaves a cache under the limit alone', () => {
		expect(planTrim([body('a'), image(1), old_version], new Set(), 30, 0)).toEqual([]);
	});

	it('drops outdated bodies, then images, then bodies outside the window', () => {
		const entries = [body('kept'), body('gone'), image(1), image(2), old_version];
		const plan = planTrim(entries, new Set(['kept']), 40, 0);
		expect(plan).toEqual([old_version.url, image(1).url, image(2).url, body('gone').url]);
	});

	it('stops once it is small enough', () => {
		expect(planTrim([image(1), image(2), image(3)], new Set(), 20, 15)).toEqual([
			image(1).url,
			image(2).url,
		]);
	});

	it('knows a team message by its id, whatever mailbox its URL names', () => {
		const team = { url: at(bodyUrl('kept', 'light', 'org_1')), size: 10 };
		expect(planTrim([team, image(1)], new Set(['kept']), 10, 0)).toEqual([image(1).url]);
	});
});
