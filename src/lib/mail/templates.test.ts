import { describe, expect, it } from 'vitest';
import { fillTemplate, templateVars } from './templates';

const doc = (text: string) => ({
	type: 'doc',
	content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

describe('templates', () => {
	it('fills recipient and sender variables', () => {
		const vars = templateVars({ name: 'Carla Diaz', email: 'carla@x.test' }, { name: 'Brian S' });
		const out = fillTemplate(
			doc('Hi {{first_name}}, this is {{ my_first_name }}. ({{email}})'),
			vars,
		);
		expect(out.content[0].content[0].text).toBe('Hi Carla, this is Brian. (carla@x.test)');
	});

	it('drops an unknown variable and the space before it', () => {
		const out = fillTemplate(doc('Hi {{first_name}},'), templateVars({ email: 'a@b.c' }, {}));
		expect(out.content[0].content[0].text).toBe('Hi,');
	});

	it('removes text nodes that end up empty', () => {
		const out = fillTemplate(
			{
				type: 'doc',
				content: [{ type: 'paragraph', content: [{ type: 'text', text: '{{name}}' }] }],
			},
			{},
		);
		expect(out.content[0].content).toEqual([]);
	});

	it('leaves the original document untouched', () => {
		const original = doc('Hi {{first_name}}');
		fillTemplate(original, { first_name: 'X' });
		expect(original.content[0].content[0].text).toBe('Hi {{first_name}}');
	});
});
