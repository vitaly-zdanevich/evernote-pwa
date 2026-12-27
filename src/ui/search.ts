import type { NoteMeta } from '../evernote';
import { matchesSearch, parseSearch } from '../search';
import * as store from '../store';
import * as sync from '../sync';
import { el } from './dom';

/** Use the tags actually shown in the editor, including pending offline edits. */
export function displayTags(note: store.NoteRecord): string[] {
	return note.tagNames ?? store.tagNames(note.tagGuids);
}

/** Replacing the active search invalidates replies for earlier input. */
interface Search {
	input: string;
	results?: NoteMeta[];
	more: boolean;
	loading: boolean;
	error?: string;
}

let active: Search | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Page through metadata only. Fetch a note body when its row is opened. */
async function fetchPage(search: Search, update: () => void): Promise<void> {
	search.loading = true;
	search.error = undefined;
	update();
	try {
		const { filter } = parseSearch(search.input, store.notebookList());
		const offset = search.results?.length ?? 0;
		const page = await sync.searchNotes(filter, offset);
		search.results = [...(search.results ?? []), ...page.notes];
		search.more = page.notes.length > 0 && search.results.length < page.total;
	} catch (error) {
		search.error = error instanceof Error ? error.message : String(error);
	} finally {
		search.loading = false;
		if (active === search) update();
	}
}

/** Show cached matches immediately and debounce account searches while typing. */
function searchFor(input: string, update: () => void, delay: number): void {
	clearSearch();
	if (input.trim()) {
		const online = navigator.onLine && Boolean(store.getSettings().token);
		const search: Search = { input, loading: online, more: false };
		active = search;
		if (online) timer = setTimeout(() => void fetchPage(search, update), delay);
	}
	update();
}

/** Repeat an active query after a refresh. */
export function refreshSearch(update: () => void): void {
	if (active) searchFor(active.input, update, 0);
}

/** Discard earlier results when changing accounts. */
export function clearSearch(): void {
	clearTimeout(timer);
	active = undefined;
}

/** Keep the search field mounted through sync events so the keyboard and caret stay put. */
export function searchForm(update: () => void): HTMLElement {
	const input = el('input', {
		type: 'search', value: active?.input ?? '', placeholder: 'Search notes',
		'aria-label': 'Search notes', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false',
	});
	input.addEventListener('input', () => searchFor(input.value, update, 400));
	const form = el('form', { class: 'search', role: 'search' }, input);
	form.addEventListener('submit', (event) => {
		event.preventDefault();
		searchFor(input.value, update, 0);
		input.blur();
	});
	return form;
}

/** Remote results can include notes outside the device's offline cache. */
export function searchResult(guid: string): NoteMeta | undefined {
	return active?.results?.find((note) => note.guid === guid);
}

/** Keep locally edited notes authoritative while an upload or search is in flight. */
export function visibleNotes(): store.NoteRecord[] {
	const search = active;
	const cached = store.getNotes();
	if (!search) return [...cached].sort((a, b) => b.updated - a.updated);
	const query = parseSearch(search.input, store.notebookList());
	const matches = (note: store.NoteRecord) =>
		matchesSearch(query, note, store.notebookName(note.notebookGuid), displayTags(note));
	if (!search.results) return cached.filter(matches).sort((a, b) => b.updated - a.updated);

	// Let Evernote match full text, including indexed attachments. Overlay edits made here.
	const rows = new Map<string, store.NoteRecord>();
	for (const meta of search.results) {
		const local = store.getNote(meta.guid);
		if (local?.dirty || local?.tagNames || (local && local.updated > meta.updated)) {
			if (matches(local)) rows.set(meta.guid, local);
		} else {
			rows.set(meta.guid, { ...meta, dirty: false, enml: null });
		}
	}
	for (const note of cached) {
		if (note.dirty && matches(note)) rows.set(note.guid, note);
	}
	return [...rows.values()].sort((a, b) => b.updated - a.updated);
}

/** Distinguish empty server results from a partial, offline list. */
export function searchStatus(count: number, update: () => void): HTMLElement | null {
	const search = active;
	if (!search) return null;
	if (search.loading) return el('p', { class: 'hint', role: 'status' }, 'Searching…');
	if (search.error) {
		const fallback = search.results ? '' : ' Showing cached matches.';
		return el('p', { class: 'error', role: 'status' }, search.error + fallback,
			el('button', { type: 'button', onclick: () => void fetchPage(search, update) }, 'Retry'));
	}
	if (!search.results) {
		return el('p', { class: 'hint', role: 'status' }, count ? 'Showing cached matches.' : 'No cached notes match.');
	}
	if (search.more) {
		return el('button', { class: 'more', type: 'button', onclick: () => void fetchPage(search, update) }, 'Load more');
	}
	return count ? null : el('p', { class: 'hint', role: 'status' }, 'No matching notes.');
}
