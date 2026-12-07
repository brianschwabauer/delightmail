/**
 * Saved replies. A template's body is an editor document; `{{variables}}` in
 * its text are filled in when it's inserted. Pure — unit-tested.
 */

/** The variables a template can use, with what they become. */
export const TEMPLATE_VARIABLES = [
	{ key: 'first_name', label: 'Recipient’s first name' },
	{ key: 'name', label: 'Recipient’s full name' },
	{ key: 'email', label: 'Recipient’s address' },
	{ key: 'my_first_name', label: 'Your first name' },
	{ key: 'my_name', label: 'Your full name' },
] as const;

export type TemplateVars = Partial<Record<(typeof TEMPLATE_VARIABLES)[number]['key'], string>>;

interface DocNode {
	type: string;
	text?: string;
	content?: DocNode[];
	[key: string]: unknown;
}

/** The variables for a message to `to` from `me`. Unknown parts stay empty. */
export function templateVars(
	to: { name?: string | null; email?: string | null } | undefined,
	me: { name?: string | null },
): TemplateVars {
	const name = to?.name?.trim() || '';
	const my_name = me.name?.trim() || '';
	return {
		name,
		first_name: name.split(/\s+/)[0] ?? '',
		email: to?.email?.trim() || '',
		my_name,
		my_first_name: my_name.split(/\s+/)[0] ?? '',
	};
}

/**
 * Fill `{{variable}}` in every text node. A variable with no value becomes empty,
 * and the space before it is dropped ("Hi {{first_name}}," → "Hi,"), so a
 * template still reads right when a name isn't known.
 */
export function fillTemplate<T>(doc: T, vars: TemplateVars): T {
	const fill = (node: DocNode): DocNode => {
		const next: DocNode = { ...node };
		if (typeof node.text === 'string') {
			next.text = node.text.replace(/( ?)\{\{\s*(\w+)\s*\}\}/g, (_, space: string, key: string) => {
				const value = vars[key as keyof TemplateVars];
				return value ? `${space}${value}` : '';
			});
		}
		if (node.content) {
			// An empty text node is invalid in the editor schema.
			next.content = node.content.map(fill).filter((c) => c.type !== 'text' || c.text !== '');
		}
		return next;
	};
	return fill(doc as unknown as DocNode) as unknown as T;
}
