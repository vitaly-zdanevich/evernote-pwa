// Sync engine: every edit is persisted locally first, then pushed to
// Evernote. Uploads run one at a time; failures retry on a timer and when
// the app comes back online or into view. Last write wins (proof of concept).

import * as api from './evernote';
import { evernoteHttpsUrl, isAndroidBuild } from './transport';
import {
	MAX_NOTES,
	applyCreatedGuid,
	getCachedImage,
	getLastUpdateCount,
	getNote,
	getNoteStoreUrl,
	getNotes,
	getSettings,
	isLocalGuid,
	mergeNotes,
	patchNote,
	pruneImages,
	saveNames,
	saveNotes,
	setLastUpdateCount,
	setNoteStoreUrl,
} from './store';
import type { NoteRecord } from './store';

export type SyncState = 'synced' | 'syncing' | 'error';

const RETRY_SECONDS = 30;

const listeners = new Set<() => void>();
const revs = new Map<string, number>();
let uploading: Promise<void> | undefined;
let refreshing = false;
let refreshError = '';
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let rateLimitedUntil = 0;

const guidListeners = new Set<(from: string, to: string) => void>();

export function onChange(cb: () => void): void {
	listeners.add(cb);
}

/** Fired when createNote replaces a local guid with the server one. */
export function onGuidChange(cb: (from: string, to: string) => void): void {
	guidListeners.add(cb);
}

function emit(): void {
	for (const cb of listeners) cb();
}

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export function status(): SyncState {
	const notes = getNotes();
	if (uploading || refreshing || notes.some((n) => n.dirty && !n.error)) return 'syncing';
	if (refreshError || notes.some((n) => n.error)) return 'error';
	return 'synced';
}

export function lastRefreshError(): string {
	return refreshError;
}

/** True while anything is unsaved or in flight; blocks SW-update reloads. */
export function busy(): boolean {
	return Boolean(uploading) || getNotes().some((n) => n.dirty);
}

async function session(): Promise<{ url: string; token: string }> {
	const { token, apiBase } = getSettings();
	if (!token) throw new api.EvernoteError('Add your Evernote token in Settings');
	let url = getNoteStoreUrl();
	if (!url || (isAndroidBuild && !evernoteHttpsUrl(url))) {
		url = await api.fetchNoteStoreUrl(apiBase, token);
		setNoteStoreUrl(url);
	}
	return { url, token };
}

/** Bytes for the images awaiting upload with this note. */
async function pendingResources(note: NoteRecord): Promise<api.NewResource[]> {
	const out: api.NewResource[] = [];
	for (const hashHex of note.pendingResources ?? []) {
		const blob = await getCachedImage(hashHex);
		// a missing blob (cleared site data) leaves a dangling en-media; skip it
		if (blob) out.push({ bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type, hashHex });
	}
	return out;
}

function clearUploaded(guid: string, sent: api.NewResource[], sentNotebook?: string): void {
	const done = new Set(sent.map((r) => r.hashHex));
	const note = getNote(guid);
	const left = (note?.pendingResources ?? []).filter((h) => !done.has(h));
	patchNote(guid, {
		pendingResources: left.length ? left : undefined,
		// keep a move picked while the request was in flight
		pendingNotebook: note?.pendingNotebook === sentNotebook ? undefined : note?.pendingNotebook,
	});
}

/** Queue an editor change. A title edited while loading still needs the original ENML. */
export function noteEdited(guid: string, title: string, enml: string | null): void {
	revs.set(guid, (revs.get(guid) ?? 0) + 1);
	// `updated` is bumped optimistically; the server value replaces it on sync
	patchNote(guid, { title, enml, dirty: true, error: undefined, updated: Date.now() });
	emit();
	void upload();
}

/** Called by the editor when the tags input is committed. */
export function tagsEdited(guid: string, tagNames: string[]): void {
	revs.set(guid, (revs.get(guid) ?? 0) + 1);
	patchNote(guid, { tagNames, dirty: true, error: undefined, updated: Date.now() });
	emit();
	void upload();
}

/** Called by the editor when a notebook is picked. */
export function notebookEdited(guid: string, notebookGuid: string): void {
	if (!notebookGuid) return;
	revs.set(guid, (revs.get(guid) ?? 0) + 1);
	patchNote(guid, {
		notebookGuid,
		pendingNotebook: notebookGuid,
		dirty: true,
		error: undefined,
		updated: Date.now(),
	});
	emit();
	void upload();
}

/** Join the active upload so overlapping edits and refreshes share one writer. */
function upload(retryFailed = false): Promise<void> {
	if (retryFailed && navigator.onLine && Date.now() >= rateLimitedUntil) {
		for (const n of getNotes()) if (n.dirty && n.error) patchNote(n.guid, { error: undefined });
	}
	if (!uploading && getNotes().some((n) => n.dirty)) {
		uploading = Promise.resolve().then(drainUploads);
		emit();
	}
	return uploading ?? Promise.resolve();
}

/** Send pending notes one at a time, preserving edits made during a request. */
async function drainUploads(): Promise<void> {
	try {
		while (navigator.onLine && Date.now() >= rateLimitedUntil) {
			const note = getNotes().find((n) => n.dirty && !n.error);
			if (!note) break;
			const sent = revs.get(note.guid) ?? 0;
			try {
				const { url, token } = await session();
				if (note.enml === null) {
					// A cached metadata edit can still be waiting for the original body.
					if (isLocalGuid(note.guid)) throw new Error('The local note has no saved content to upload');
					const remote = await api.getNote(url, token, note.guid);
					if (getNote(note.guid)?.enml === null) patchNote(note.guid, { enml: remote.content });
					emit();
					continue;
				}
				const added = await pendingResources(note);
				const sentNotebook = note.pendingNotebook;
				if (isLocalGuid(note.guid)) {
					const created = await api.createNote(
						url,
						token,
						{
							title: note.title,
							content: note.enml,
							notebookGuid: sentNotebook,
							tagNames: note.tagNames,
						},
						added,
					);
					// an edit made while the request was in flight keeps the note dirty
					const clean = (revs.get(note.guid) ?? 0) === sent;
					saveNotes(applyCreatedGuid(getNotes(), note.guid, created, clean));
					revs.set(created.guid, revs.get(note.guid) ?? 0);
					revs.delete(note.guid);
					for (const cb of guidListeners) cb(note.guid, created.guid);
					clearUploaded(created.guid, added, sentNotebook);
				} else {
					const keepGuids = added.length
						? await api.getNoteResourceGuids(url, token, note.guid)
						: [];
					const result = await api.updateNote(
						url,
						token,
						{
							guid: note.guid,
							title: note.title,
							content: note.enml,
							notebookGuid: sentNotebook,
							tagNames: note.tagNames,
						},
						{ keepGuids, added },
					);
					clearUploaded(note.guid, added, sentNotebook);
					if ((revs.get(note.guid) ?? 0) === sent) {
						patchNote(note.guid, { dirty: false, updated: result.updated, error: undefined });
					}
				}
			} catch (e) {
				patchNote(note.guid, { error: message(e) });
				if (e instanceof api.EvernoteError && e.rateLimitSeconds) {
					rateLimitedUntil = Date.now() + e.rateLimitSeconds * 1000;
				}
			}
			emit();
		}
	} finally {
		uploading = undefined;
		if (getNotes().some((n) => n.dirty)) {
			armRetry(Math.max(RETRY_SECONDS, (rateLimitedUntil - Date.now()) / 1000));
		} else {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
		emit();
	}
}

function armRetry(seconds: number): void {
	retryTimer ??= setTimeout(() => {
		retryTimer = undefined;
		void upload(true);
	}, seconds * 1000);
}

/** Resume queued uploads, then pull changes since the last completed download. */
export async function refresh(): Promise<void> {
	if (!navigator.onLine || !getSettings().token) return;
	await upload(true);
	if (refreshing || !navigator.onLine || Date.now() < rateLimitedUntil) return;
	refreshing = true;
	refreshError = '';
	emit();
	try {
		const { url, token } = await session();
		// one tiny call: skip the whole pull when nothing changed server-side
		const count = await api.getUpdateCount(url, token);
		const cacheComplete = getNotes().length > 0 && getNotes().every((n) => n.enml !== null);
		if (count >= 0 && count === getLastUpdateCount() && cacheComplete) return;
		const metas = await api.listNotes(url, token, MAX_NOTES);
		saveNotes(mergeNotes(getNotes(), metas));
		emit();
		const [notebooks, tags] = await Promise.all([
			api.listNotebooks(url, token),
			api.listTags(url, token),
		]);
		saveNames({
			notebooks: Object.fromEntries(notebooks.map((n) => [n.guid, n.name])),
			tags: Object.fromEntries(tags.map((t) => [t.guid, t.name])),
		});
		emit();
		for (const meta of getNotes()) {
			if (meta.enml !== null) continue;
			const note = await api.getNote(url, token, meta.guid);
			// skip if the user started editing this note while it was loading
			const current = getNote(meta.guid);
			if (current?.enml === null && !current.dirty) {
				patchNote(meta.guid, { enml: note.content, title: note.title, updated: note.updated });
			}
			emit();
		}
		pruneImages();
		// An upload's sequence number can also cover changes from other clients.
		setLastUpdateCount(count);
	} catch (e) {
		refreshError = message(e);
		setNoteStoreUrl(''); // in case a stale shard URL is what failed
	} finally {
		refreshing = false;
		emit();
	}
}

/** Search across the account without replacing recent notes or advancing sync state. */
export async function searchNotes(filter: api.NoteFilter, offset: number): Promise<api.NotePage> {
	const { url, token } = await session();
	return api.findNotes(url, token, filter, offset, MAX_NOTES);
}

/** Fetch the body of a selected search result without changing the recent list. */
export async function loadSearchNote(meta: api.NoteMeta): Promise<NoteRecord> {
	const { url, token } = await session();
	const remote = await api.getNote(url, token, meta.guid);
	return { ...meta, title: remote.title, updated: remote.updated, enml: remote.content, dirty: false };
}

/** Resolves an en-media image to its bytes; used lazily by the editor. */
export async function fetchImage(noteGuid: string, hashHex: string): Promise<Blob> {
	const { url, token } = await session();
	const meta = await api.getResourceMeta(url, token, noteGuid, hashHex);
	return api.fetchResourceBlob(url, token, meta.guid, meta.mime);
}

export function init(): void {
	addEventListener('online', () => void refresh());
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) void refresh();
	});
}
