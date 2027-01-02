import { enmlToHtml, htmlToEnml } from '../enml';
import type { XmlNode } from '../enml';
import type { NoteMeta } from '../evernote';
import { md5Hex } from '../md5';
import { isAndroidBuild } from '../transport';
import * as store from '../store';
import * as sync from '../sync';
import { clear, el } from './dom';
import { withImageActions } from './image-actions';
import { immersiveModeSetting, restoreImmersiveMode } from './immersive';
import { clearSearch, displayTags, refreshSearch, searchForm, searchResult, searchStatus, visibleNotes } from './search';

const SAVE_DEBOUNCE_MS = 1000;

let root: HTMLElement;

/** Repaints the current view; set once initUi has run. */
export let rerender: () => void = () => undefined;

// editor state; reset on every route change
let editorGuid = '';
let editorAttrs = '';
let editorBody: HTMLElement | null = null;
let editorTitle: HTMLInputElement | null = null;
let editorLoading = false;
let toolbar: HTMLElement | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let pendingEdit = false;

export function initUi(): void {
	root = document.getElementById('app') as HTMLElement;
	if (isAndroidBuild) restoreImmersiveMode();
	addEventListener('hashchange', render);
	addEventListener('popstate', updateEnmlView);
	addEventListener('online', () => refreshSearch(updateList));
	document.addEventListener('selectionchange', updateToolbar);
	document.addEventListener('visibilitychange', () => {
		if (document.hidden) flushEditor(); // persist before iOS suspends us
		else if (isAndroidBuild) restoreImmersiveMode();
	});
	sync.onChange(onSyncChange);
	rerender = render;
	sync.onGuidChange((from, to) => {
		// the note being edited just got its server guid
		if (editorGuid === from) {
			editorGuid = to;
			history.replaceState(history.state, '', '#n/' + encodeURIComponent(to));
		}
	});
	render();
}

function route(): { view: 'list' | 'editor' | 'settings'; guid: string } {
	const h = location.hash;
	if (h.startsWith('#n/')) return { view: 'editor', guid: decodeURIComponent(h.slice(3)) };
	return { view: h === '#settings' ? 'settings' : 'list', guid: '' };
}

function render(): void {
	flushEditor();
	store.setOpenNote(undefined);
	editorGuid = '';
	editorBody = editorTitle = toolbar = null;
	editorLoading = false;
	const r = route();
	if (r.view === 'list') store.dropUntouchedLocalNotes();
	clear(root);
	if (r.view === 'editor') {
		root.append(editorView(r.guid));
		updateEnmlView();
	} else if (r.view === 'settings') root.append(settingsView());
	else root.append(listView());
}

function onSyncChange(): void {
	const r = route();
	if (r.view === 'list') {
		updateDots();
		updateList();
		return;
	}
	if (r.view === 'editor' && editorLoading && store.getNote(r.guid)?.enml != null) {
		render(); // content arrived while the placeholder was up
		return;
	}
	updateDots();
}

function uiStatus(): sync.SyncState {
	return pendingEdit ? 'syncing' : sync.status();
}

const STATUS_LABEL: Record<sync.SyncState, string> = {
	synced: 'Synced',
	syncing: 'Syncing…',
	error: 'Sync failed — will retry',
};

function dot(state: sync.SyncState = uiStatus()): HTMLElement {
	return el('span', { class: 'dot ' + state, role: 'status', title: STATUS_LABEL[state] });
}

function updateDots(): void {
	const state = uiStatus();
	for (const d of root.querySelectorAll('.dot.global')) {
		d.className = 'dot global ' + state;
		(d as HTMLElement).title = STATUS_LABEL[state];
	}
}

function header(title: string | HTMLElement, back: boolean, ...actions: (Node | null)[]): HTMLElement {
	const d = dot();
	d.classList.add('global');
	return el(
		'header',
		{},
		back ? el('a', { class: 'back', href: '#', 'aria-label': 'Back' }, '‹') : null,
		typeof title === 'string' ? el('h1', {}, title) : title,
		d,
		...actions,
	);
}

/** "Notebook · tag1, tag2" — whatever parts the note has. */
function noteContext(n: store.NoteRecord): string {
	const parts = [store.notebookName(n.notebookGuid), displayTags(n).join(', ')];
	return parts.filter(Boolean).join(' · ');
}

function fmtDate(ms: number): string {
	const d = new Date(ms);
	const now = new Date();
	if (d.toDateString() === now.toDateString()) {
		return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
	}
	return d.toLocaleDateString(undefined, {
		month: 'short',
		day: 'numeric',
		year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
	});
}

function newNote(): void {
	const rec = store.createLocalNote();
	location.hash = '#n/' + encodeURIComponent(rec.guid);
}

/** The same gesture refreshes the regular list and any active search. */
async function refreshList(): Promise<void> {
	await sync.refresh();
	refreshSearch(updateList);
}

/** iOS standalone has no reload button; overscrolling the list re-syncs. */
function attachPullToRefresh(section: HTMLElement): void {
	const bar = el('div', { class: 'ptr' }, 'Pull to refresh');
	section.append(bar);
	let startY = 0;
	let tracking = false;
	let armed = false;
	const opts = { passive: true };
	section.addEventListener(
		'touchstart',
		(e) => {
			tracking = window.scrollY <= 0;
			armed = false;
			startY = (e as TouchEvent).touches[0].clientY;
		},
		opts,
	);
	section.addEventListener(
		'touchmove',
		(e) => {
			if (!tracking) return;
			const delta = (e as TouchEvent).touches[0].clientY - startY;
			armed = delta > 70 && window.scrollY <= 0;
			bar.classList.toggle('show', delta > 20 && window.scrollY <= 0);
			bar.classList.toggle('armed', armed);
			bar.textContent = armed ? 'Release to refresh' : 'Pull to refresh';
		},
		opts,
	);
	section.addEventListener(
		'touchend',
		() => {
			if (armed) void refreshList();
			tracking = false;
			armed = false;
			bar.classList.remove('show', 'armed');
		},
		opts,
	);
}

function listView(): HTMLElement {
	const section = el(
		'section',
		{},
		header(
			searchForm(updateList),
			false,
			el('button', { class: 'iconbtn', type: 'button', 'aria-label': 'New note', onclick: newNote }, '+'),
			el('button', { class: 'iconbtn', type: 'button', 'aria-label': 'Refresh', onclick: () => void refreshList() }, '↻'),
			el('a', { class: 'iconbtn', href: '#settings', 'aria-label': 'Settings' }, '⚙'),
		),
		listContent(),
	);
	attachPullToRefresh(section);
	return section;
}

/** Update the rows independently so a background sync cannot interrupt typing. */
function updateList(): void {
	root.querySelector('.list-content')?.replaceWith(listContent());
}

function listContent(): HTMLElement {
	const notes = visibleNotes();
	const status = searchStatus(notes.length, updateList);
	const err = sync.lastRefreshError();
	const hasToken = Boolean(store.getSettings().token);
	return el(
		'div',
		{ class: 'list-content' },
		err ? el('p', { class: 'error' }, err) : null,
		!hasToken
			? el('p', { class: 'hint' }, 'Add your Evernote token in ', el('a', { href: '#settings' }, 'Settings'), ' to load notes.')
			: null,
		el(
			'ul',
			{ class: 'notes' },
			...notes.map((n) => {
				const context = noteContext(n);
				return el(
					'li',
					{},
					el(
						'a',
						{ href: '#n/' + encodeURIComponent(n.guid) },
						n.dirty || n.error ? dot(n.error ? 'error' : 'syncing') : null,
						el(
							'div',
							{ class: 'tw' },
							el('div', { class: 't' }, n.title || 'Untitled'),
							context ? el('div', { class: 'sub' }, context) : null,
							n.error ? el('div', { class: 'error' }, n.error) : null,
						),
						el('span', { class: 'd' }, fmtDate(n.updated)),
					),
				);
			}),
		),
		status,
		!status && hasToken && !notes.length && !err
			? el('p', { class: 'hint' }, `Loading your ${store.MAX_NOTES} latest notes…`)
			: null,
	);
}

function fmtButton(label: string, cmd: string): HTMLElement {
	return el(
		'button',
		{
			class: 'fmtb',
			type: 'button',
			'data-cmd': cmd,
			'aria-label': cmd,
			// keep the text selection: don't let the button take focus
			onmousedown: (e: Event) => e.preventDefault(),
			onclick: () => {
				document.execCommand(cmd);
				updateToolbar();
			},
		},
		label,
	);
}

function updateToolbar(): void {
	if (!toolbar || !editorBody) return;
	const sel = getSelection();
	const show = Boolean(sel && !sel.isCollapsed && sel.anchorNode && editorBody.contains(sel.anchorNode));
	toolbar.classList.toggle('show', show);
	if (!show) return;
	for (const b of toolbar.querySelectorAll('.fmtb')) {
		b.classList.toggle('on', document.queryCommandState((b as HTMLElement).dataset.cmd as string));
	}
}

/**
 * Big camera photos become bounded JPEGs; small GIF/PNG/WebP keep their
 * format (animation, transparency). Falls back to the original bytes when
 * decoding fails.
 */
async function prepareImage(file: Blob): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string }> {
	const keepFormat = /image\/(gif|png|webp)/.test(file.type) && file.size < 1_500_000;
	if (!keepFormat) {
		try {
			const bmp = await createImageBitmap(file);
			const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
			const canvas = document.createElement('canvas');
			canvas.width = Math.round(bmp.width * scale);
			canvas.height = Math.round(bmp.height * scale);
			const ctx = canvas.getContext('2d');
			if (!ctx) throw new Error('no 2d context');
			ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
			const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
			if (blob) return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/jpeg' };
		} catch {
			// not decodable here; upload the original bytes
		}
	}
	return { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || 'application/octet-stream' };
}

async function addPhoto(file: Blob): Promise<void> {
	if (!editorBody || !editorGuid) return;
	const { bytes, mime } = await prepareImage(file);
	const hash = md5Hex(bytes);
	const blob = new Blob([bytes], { type: mime });
	store.cacheImage(hash, blob);
	const image = imageElement(rememberResource(hash, blob), hash, mime);
	editorBody.append(el('div', {}, image));
	const rec = store.getNote(editorGuid);
	const pending = rec?.pendingResources ?? [];
	if (!pending.includes(hash)) {
		store.patchNote(editorGuid, { pendingResources: [...pending, hash] });
	}
	scheduleSave();
	flushEditor(); // a photo is worth syncing immediately
}

/** Native select over the cached notebook names; picking one moves the note. */
function notebookPicker(rec: store.NoteRecord): HTMLElement | null {
	const notebooks = store.notebookList();
	if (!notebooks.length) {
		const name = store.notebookName(rec.notebookGuid);
		return name ? el('span', {}, name + ' · ') : null;
	}
	const select = el('select', { class: 'nbselect', 'aria-label': 'Notebook' });
	if (store.isLocalGuid(rec.guid) && !rec.pendingNotebook) {
		select.append(el('option', { value: '', selected: true }, '(default notebook)'));
	} else if (rec.notebookGuid && !notebooks.some((n) => n.guid === rec.notebookGuid)) {
		// stale cache: keep the current notebook selectable
		select.append(el('option', { value: rec.notebookGuid, selected: true }, store.notebookName(rec.notebookGuid) || 'Current notebook'));
	}
	for (const nb of notebooks) {
		select.append(el('option', { value: nb.guid, selected: nb.guid === rec.notebookGuid }, nb.name));
	}
	select.addEventListener('change', () => {
		if (editorGuid && select.value) sync.notebookEdited(editorGuid, select.value);
	});
	return select;
}

/** A delayed response must never take the user back to a result they left. */
function loadResult(meta: NoteMeta): HTMLElement {
	const section = el('section', {}, header('Note', true), el('p', { class: 'hint' }, 'Loading…'));
	void sync.loadSearchNote(meta).then((note) => {
		if (!section.isConnected) return;
		const cached = store.getNote(meta.guid);
		if (cached?.dirty || (cached?.enml != null && cached.updated >= note.updated)) {
			section.replaceWith(editorView(meta.guid, cached));
			return;
		}
		if (cached) store.patchNote(meta.guid, note);
		section.replaceWith(editorView(meta.guid, note));
	}).catch((error) => {
		if (!section.isConnected) return;
		clear(section).append(header('Note', true),
			el('p', { class: 'error' }, error instanceof Error ? error.message : String(error)),
			el('button', { class: 'editor-retry', type: 'button', onclick: render }, 'Retry'));
	});
	return section;
}

/** Keep the editor mounted so Back restores the same note, including uncached search results. */
function updateEnmlView(): void {
	const editor = editorBody?.closest<HTMLElement>('.editor');
	if (!editor) return;
	const viewer = root.querySelector<HTMLElement>(':scope > .enml-view');
	if (!history.state?.enml) {
		if (!viewer) return;
		viewer.remove();
		editor.hidden = false;
		// A new note may have received its server GUID while the viewer was open.
		if (viewer.dataset.guid === route().guid && viewer.dataset.guid !== editorGuid) {
			history.replaceState(null, '', '#n/' + encodeURIComponent(editorGuid));
		}
		editor.querySelector<HTMLButtonElement>('.enml-button')?.focus();
		return;
	}
	if (viewer) return;
	// Only serialize pending edits. Opening an untouched note must preserve its exact XML.
	flushEditor();
	const note = store.getNote(editorGuid);
	if (note?.enml == null) return;
	const source = el('pre', { tabindex: 0 }, note.enml);
	const close = el('button', { type: 'button', onclick: () => history.back() }, 'Close');
	const panel = el('section', { class: 'enml-view', 'data-guid': editorGuid, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Raw ENML' },
		el('header', {}, el('h1', {}, 'Raw ENML'), el('span', {}, new Blob([note.enml]).size + ' bytes'), close),
		source,
	);
	panel.addEventListener('keydown', (event) => {
		if (event.key === 'Escape') history.back();
	});
	editor.hidden = true;
	root.append(panel);
	source.focus();
}

function editorView(guid: string, loaded?: store.NoteRecord): HTMLElement {
	const rec = loaded ?? store.getNote(guid);
	const hit = searchResult(guid);
	if (!loaded && hit && !rec?.dirty && (rec?.enml == null || hit.updated > rec.updated)) return loadResult(hit);
	if (!rec) {
		return el('section', {}, header('Note', true), el('p', { class: 'hint' }, 'Note not found.'));
	}
	store.setOpenNote(rec);
	editorGuid = guid;
	editorTitle = el('input', {
		class: 'title',
		type: 'text',
		value: rec.title,
		placeholder: 'Title',
		'aria-label': 'Note title',
		oninput: scheduleSave,
	});
	if (store.isLocalGuid(guid) && !rec.title && !rec.dirty) {
		const t = editorTitle;
		setTimeout(() => t.focus(), 0); // after it is in the document
	}
	toolbar = el('div', { class: 'fmt' }, fmtButton('B', 'bold'), fmtButton('I', 'italic'));
	const fileInput = el('input', { type: 'file', accept: 'image/*', hidden: true });
	fileInput.addEventListener('change', () => {
		const file = fileInput.files?.[0];
		if (file) void addPhoto(file);
		fileInput.value = '';
	});
	const photoBtn = el(
		'button',
		{ class: 'iconbtn', type: 'button', 'aria-label': 'Add photo', onclick: () => fileInput.click() },
		'📷',
	);
	const enmlBtn = rec.enml === null ? null : el('button', {
		class: 'enml-button',
		type: 'button',
		'aria-haspopup': 'dialog',
		onclick: () => {
			// Android's system Back button and browser Back both dismiss the viewer.
			history.pushState({ enml: true }, '');
			updateEnmlView();
		},
	}, 'ENML');
	let contextLine: HTMLElement;
	let body: HTMLElement;
	if (rec.enml === null) {
		editorLoading = true;
		// tags become editable once the content is here and syncing can work
		const context = noteContext(rec);
		contextLine = el('div', { class: 'notemeta' }, context);
		body = el('div', { class: 'body hint' }, 'Loading…');
	} else {
		const parsed = enmlToHtml(rec.enml);
		editorAttrs = parsed.attrs;
		body = el('div', { class: 'body', contenteditable: 'true' });
		body.innerHTML = parsed.html;
		body.addEventListener('input', scheduleSave);
		body.addEventListener('paste', (ev) => {
			const file = (ev as ClipboardEvent).clipboardData?.files?.[0];
			if (file && file.type.startsWith('image/')) {
				ev.preventDefault();
				void addPhoto(file);
			}
		});
		// contenteditable swallows link clicks (they just move the caret)
		body.addEventListener('click', (ev) => {
			const target = ev.target as Element | null;
			const link = target?.closest ? target.closest('a[href]') : null;
			const href = link?.getAttribute('href') ?? '';
			if (/^(https?:|mailto:|tel:)/i.test(href)) {
				ev.preventDefault();
				window.open(href, '_blank', 'noopener');
			}
		});
		editorBody = body;
		hydrateTodos(body);
		void hydrateMedia(body.querySelectorAll('en-media'), guid);
		// checkbox toggles: mirror the property to the attribute the
		// serializer reads, then save like any other edit
		body.addEventListener('change', (ev) => {
			const box = ev.target as HTMLInputElement | null;
			if (!box?.matches?.('input[data-en-todo]')) return;
			if (box.checked) box.setAttribute('checked', 'checked');
			else box.removeAttribute('checked');
			scheduleSave();
		});
		const tagsInput = el('input', {
			class: 'tagsinput',
			type: 'text',
			value: displayTags(rec).join(', '),
			placeholder: 'tags',
			autocapitalize: 'off',
			autocorrect: 'off',
			spellcheck: 'false',
			'aria-label': 'Tags, comma separated',
		});
		tagsInput.addEventListener('keydown', (e) => {
			if ((e as KeyboardEvent).key === 'Enter') tagsInput.blur();
		});
		tagsInput.addEventListener('change', () => {
			if (editorGuid) sync.tagsEdited(editorGuid, store.parseTags(tagsInput.value));
		});
		contextLine = el('div', { class: 'notemeta' }, notebookPicker(rec), tagsInput);
	}
	return el(
		'section',
		{ class: 'editor' },
		header('', true, toolbar, enmlBtn, photoBtn, fileInput),
		editorTitle,
		contextLine,
		body,
	);
}

interface Resource {
	url: string;
	blob: Blob;
}

const resources = new Map<string, Resource>();

/** Keep the original bytes with the session URL for offline saves and shares. */
function rememberResource(hash: string, blob: Blob): Resource {
	const known = resources.get(hash);
	if (known) return known;
	const resource = { url: URL.createObjectURL(blob), blob };
	resources.set(hash, resource);
	return resource;
}

/** Resolve an attachment from the session cache, IndexedDB or Evernote. */
async function loadResource(noteGuid: string, hash: string): Promise<Resource> {
	const known = resources.get(hash);
	if (known) return known;
	let blob = await store.getCachedImage(hash);
	if (!blob) {
		blob = await sync.fetchImage(noteGuid, hash);
		store.cacheImage(hash, blob);
	}
	return rememberResource(hash, blob);
}

/** Use the same controls for downloaded images and newly attached photos. */
function imageElement(resource: Resource, hash: string, type: string, media?: Element): HTMLElement {
	const img = el('img', {
		src: resource.url,
		'data-en-hash': hash,
		'data-en-type': type,
		width: media?.getAttribute('width'),
		height: media?.getAttribute('height'),
	});
	return isAndroidBuild ? withImageActions(img, resource.blob) : img;
}

/** en-todo -> real checkbox; the change listener on the body syncs it back. */
function hydrateTodos(body: HTMLElement): void {
	for (const todo of Array.from(body.querySelectorAll('en-todo'))) {
		const box = el('input', { type: 'checkbox', 'data-en-todo': '', contenteditable: 'false' });
		box.checked = /^true$/i.test(todo.getAttribute('checked') ?? '');
		if (box.checked) box.setAttribute('checked', 'checked');
		// the HTML parser nests the following inline content inside the
		// unknown element; put it back beside the checkbox
		todo.replaceWith(box, ...Array.from(todo.childNodes));
	}
}

/** Resolve attachments in order. A retry only requests the failed attachment. */
async function hydrateMedia(elements: Iterable<Element>, noteGuid: string): Promise<void> {
	for (const media of elements) {
		const type = media.getAttribute('type') ?? '';
		const hash = media.getAttribute('hash') ?? '';
		if (!hash || !/^(image|audio)\//.test(type)) continue; // others stay placeholders
		try {
			const resource = await loadResource(noteGuid, hash);
			if (!media.isConnected) continue; // user navigated away or deleted it
			// content the HTML parser nested inside the unknown element
			// moves back out beside it
			const swallowed = Array.from(media.childNodes);
			if (type.startsWith('audio/')) {
				// display-only player next to the (hidden) en-media, which is
				// what actually round-trips; the class is stripped on save
				media.after(el('audio', { controls: true, src: resource.url, contenteditable: 'false' }), ...swallowed);
				media.setAttribute('class', 'played');
			} else {
				media.replaceWith(imageElement(resource, hash, type, media), ...swallowed);
			}
		} catch {
			if (!media.isConnected) continue;
			// Keep the original en-media and caption. The ENML serializer omits buttons and classes.
			const retry = el('button', {
				class: 'editor-retry', type: 'button', contenteditable: 'false',
				onclick: () => {
					retry.remove();
					media.classList.remove('failed');
					void hydrateMedia([media], noteGuid);
				},
			}, type.startsWith('image/') ? 'Image unavailable. Retry' : 'Audio unavailable. Retry');
			media.classList.add('failed');
			media.prepend(retry);
		}
	}
}

function scheduleSave(): void {
	if (!editorGuid) return;
	pendingEdit = true;
	updateDots(); // orange immediately, not only when the debounce fires
	clearTimeout(saveTimer);
	saveTimer = setTimeout(flushEditor, SAVE_DEBOUNCE_MS);
}

function flushEditor(): void {
	clearTimeout(saveTimer);
	saveTimer = undefined;
	if (!pendingEdit || !editorGuid || !editorTitle) return;
	pendingEdit = false;
	const enml = editorBody
		? htmlToEnml(editorBody as unknown as XmlNode, editorAttrs)
		: (store.getNote(editorGuid)?.enml ?? null);
	sync.noteEdited(editorGuid, editorTitle.value.trim() || 'Untitled', enml);
}

const GITHUB_OWNER = 'vitaly-zdanevich';
const GITHUB_REPO = 'evernote-pwa';
const GITHUB_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;

interface GhCommit {
	sha: string;
	html_url: string;
	commit: { message: string; committer?: { date?: string }; author?: { date?: string } };
}

/** package.json version at a given commit; raw.githubusercontent is CORS-open and not API-rate-limited. */
async function versionAt(sha: string): Promise<string> {
	try {
		const res = await fetch(`https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${sha}/package.json`);
		if (!res.ok) return '';
		const v = (JSON.parse(await res.text()) as { version?: string }).version;
		return v ? `v${v}` : '';
	} catch {
		return '';
	}
}

async function loadCommits(container: HTMLElement): Promise<void> {
	try {
		let commits: GhCommit[] | null = null;
		let versions: string[] | null = null;
		const cached = sessionStorage.getItem('en_commits');
		if (cached) {
			const parsed = JSON.parse(cached) as { ts: number; data: GhCommit[]; versions: string[] };
			if (Date.now() - parsed.ts < 10 * 60 * 1000) {
				commits = parsed.data;
				versions = parsed.versions;
			}
		}
		if (!commits || !versions) {
			const res = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/commits?per_page=10`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			commits = (await res.json()) as GhCommit[];
			versions = await Promise.all(commits.map((c) => versionAt(c.sha)));
			sessionStorage.setItem('en_commits', JSON.stringify({ ts: Date.now(), data: commits, versions }));
		}
		const ul = el('ul', { class: 'commits' });
		commits.forEach((c, i) => {
			const date = (c.commit.committer?.date ?? c.commit.author?.date ?? '').slice(0, 10);
			const ver = versions?.[i] ? ` ${versions[i]}` : '';
			ul.append(
				el(
					'li',
					{},
					el('a', { href: c.html_url, target: '_blank', rel: 'noopener' }, c.sha.slice(0, 7)),
					`${ver} ${date} ${c.commit.message.split('\n')[0]}`,
				),
			);
		});
		clear(container).append(ul);
	} catch {
		clear(container).append(el('p', { class: 'hint' }, 'Could not load commits.'));
	}
}

function settingsView(): HTMLElement {
	const s = store.getSettings();
	const token = el('input', {
		class: 'field',
		type: 'password',
		value: s.token,
		autocapitalize: 'off',
		autocorrect: 'off',
		autocomplete: 'off',
		spellcheck: 'false',
		'aria-label': 'Evernote token',
	});
	const show = el('input', {
		type: 'checkbox',
		onchange: () => {
			token.type = show.checked ? 'text' : 'password';
		},
	});
	const apiBase = isAndroidBuild ? null : el('input', {
		class: 'field',
		type: 'url',
		value: s.apiBase,
		placeholder: 'https://your-cors-proxy.example',
		autocapitalize: 'off',
		autocorrect: 'off',
		spellcheck: 'false',
		'aria-label': 'API base URL',
	});
	const commitList = el('div', {}, el('p', { class: 'hint' }, 'Loading…'));
	void loadCommits(commitList);
	return el(
		'section',
		{ class: 'settings' },
		header('Settings', true),
		el('label', {}, 'Evernote token'),
		token,
		el('label', { class: 'check' }, show, ' show token'),
		apiBase && el('label', {}, 'API base URL'),
		apiBase,
		apiBase && el(
			'p',
			{ class: 'hint' },
			'Browsers cannot call the Evernote API directly (no CORS headers), so point this at your own tiny proxy — see the ',
			el('a', { href: 'https://github.com/vitaly-zdanevich/evernote-pwa#cors-proxy', target: '_blank', rel: 'noopener' }, 'README'),
			'.',
		),
		el(
			'button',
			{
				class: 'primary',
				type: 'button',
				onclick: () => {
					store.saveSettings({
						token: token.value.trim(),
						apiBase: apiBase?.value.trim().replace(/\/+$/, '') ?? '',
					});
					store.setNoteStoreUrl('');
					clearSearch();
					location.hash = '';
					void sync.refresh();
				},
			},
			'Save',
		),
		isAndroidBuild ? immersiveModeSetting() : null,
		el('label', {}, 'Last 10 commits'),
		commitList,
		el(
			'p',
			{ class: 'hint version' },
			`v${__APP_VERSION__} · `,
			el('a', { href: GITHUB_URL, target: '_blank', rel: 'noopener' }, 'source'),
		),
	);
}
