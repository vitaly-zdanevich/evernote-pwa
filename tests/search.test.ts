import { describe, expect, it } from 'vitest';
import { matchesSearch, parseSearch } from '../src/search';
import type { NoteRecord } from '../src/store';

const notebooks = [
	{ guid: 'nb1', name: 'MyNote' },
	{ guid: 'nb2', name: 'Work Projects' },
];

describe('evertui search', () => {
	it.each(['invoice n mynote', 'n mynote invoice', 'invoice N:MyNote', 'notebook:mynote invoice'])(
		'limits %s to the same notebook', (text) => {
			expect(parseSearch(text, notebooks).filter).toEqual({ notebookGuid: 'nb1', words: 'invoice' });
		},
	);

	it('keeps notebook and tag restrictions separate from the search words', () => {
		expect(parseSearch('n mynote', notebooks).filter).toEqual({ notebookGuid: 'nb1' });
		expect(parseSearch('t mytag', notebooks).filter).toEqual({ words: 'tag:mytag' });
		expect(parseSearch('invoice n "Work Projects" t "paid bills" -t:draft', notebooks).filter)
			.toEqual({ notebookGuid: 'nb2', words: 'tag:"paid bills" -tag:draft invoice' });
		expect(parseSearch('"n mynote" tag:paid', notebooks).filter).toEqual({ words: 'tag:paid "n mynote"' });
	});

	it('resolves a unique partial name and puts unresolved notebooks first in the server query', () => {
		expect(parseSearch('invoice n projects', notebooks).filter.notebookGuid).toBe('nb2');
		expect(parseSearch('invoice n "Old Work" t tax', notebooks).filter)
			.toEqual({ words: 'notebook:"Old Work" tag:tax invoice' });
		expect(parseSearch('n o', notebooks).filter).toEqual({ words: 'notebook:o' });
	});

	it('checks an entire tag name, even on notes with several tags', () => {
		const note: NoteRecord = { guid: '1', title: 'mytag', enml: null, updated: 0, dirty: false };
		const query = parseSearch('t mytag', notebooks);
		expect(matchesSearch(query, note, 'mytag', ['mytagged', 'other'])).toBe(false);
		expect(matchesSearch(query, note, 'Work', ['other', 'MyTag'])).toBe(true);
	});
});
