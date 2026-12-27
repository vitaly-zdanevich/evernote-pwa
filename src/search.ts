import { enmlToHtml } from './enml';
import type { NamedEntity, NoteFilter } from './evernote';
import type { NoteRecord } from './store';

/** The same query drives the Evernote request and the offline preview. */
export interface SearchQuery {
	filter: NoteFilter;
	notebook?: string;
	tags: { name: string; excluded: boolean }[];
	terms: string[];
}

/** Like evertui, prefer an exact name, then a single unambiguous partial match. */
function resolveNotebook(name: string, notebooks: NamedEntity[]): string | undefined {
	const lower = name.toLowerCase();
	const exact = notebooks.find((n) => n.name.toLowerCase() === lower);
	if (exact) return exact.guid;
	const partial = notebooks.filter((n) => n.name.toLowerCase().includes(lower));
	if (partial.length === 1) return partial[0].guid;
}

/** Quote phrases and multiword names in Evernote's search grammar. */
function quote(value: string): string {
	return /\s/.test(value) ? '"' + value + '"' : value;
}

/** Parse evertui's space and colon aliases, keeping quoted names and phrases together. */
export function parseSearch(input: string, notebooks: NamedEntity[]): SearchQuery {
	const tokens = input.match(/(?:[^\s"]+|"[^"]*"?)+/g) ?? [];
	const query: SearchQuery = { filter: {}, tags: [], terms: [] };
	const words: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		const prefix = /^(n|notebook|-?t|-?tag)(?::(.*)|$)/i.exec(token);
		const key = prefix?.[1].toLowerCase();
		const spaceAlias = key === 'n' || key === 't' || key === '-t';
		if (prefix && (spaceAlias || prefix[2] !== undefined) && (prefix[2] || tokens[i + 1])) {
			const value = (prefix[2] || tokens[++i]).replace(/"/g, '').trim();
			if (!value) continue;
			if (key === 'n' || key === 'notebook') query.notebook = value;
			else query.tags.push({ name: value, excluded: key === '-t' || key === '-tag' });
			continue;
		}
		const text = token.replace(/"/g, '').trim();
		if (!text) continue;
		query.terms.push(text.toLowerCase());
		words.push(token.startsWith('"') ? '"' + text + '"' : quote(text));
	}
	const fields: string[] = [];
	if (query.notebook) {
		const guid = resolveNotebook(query.notebook, notebooks);
		if (guid) query.filter.notebookGuid = guid;
		else fields.push('notebook:' + quote(query.notebook));
	}
	for (const tag of query.tags) fields.push((tag.excluded ? '-tag:' : 'tag:') + quote(tag.name));
	if (fields.length || words.length) query.filter.words = [...fields, ...words].join(' ');
	return query;
}

// The store replaces a note object on edit, so its previous text can be collected.
const textCache = new WeakMap<NoteRecord, string>();

/** Extract visible words in an inert template, keeping paragraph and cell boundaries. */
function searchableText(note: NoteRecord): string {
	const cached = textCache.get(note);
	if (cached !== undefined) return cached;
	const template = document.createElement('template');
	template.innerHTML = enmlToHtml(note.enml ?? '').html;
	for (const block of template.content.querySelectorAll('div,p,br,li,td,th,h1,h2,h3,h4,pre,blockquote')) {
		block.after(' ');
	}
	const text = (note.title + '\n' + template.content.textContent).replace(/\s+/g, ' ').toLowerCase();
	textCache.set(note, text);
	return text;
}

/** Apply notebook and exact tag restrictions before reading any cached note body. */
export function matchesSearch(
	query: SearchQuery,
	note: NoteRecord,
	notebook: string,
	tags: string[],
): boolean {
	if (query.filter.notebookGuid) {
		if (note.notebookGuid !== query.filter.notebookGuid) return false;
	} else if (query.notebook && notebook.toLowerCase() !== query.notebook.toLowerCase()) {
		return false;
	}
	for (const tag of query.tags) {
		const present = tags.some((name) => name.toLowerCase() === tag.name.toLowerCase());
		if (present === tag.excluded) return false;
	}
	return query.terms.every((term) => searchableText(note).includes(term));
}
