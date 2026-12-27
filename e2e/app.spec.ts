import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { preview } from 'vite';
import { T, ThriftReader, ThriftWriter } from '../src/thrift';

const PROLOG =
	'<?xml version="1.0" encoding="UTF-8"?>' +
	'<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">';

// 1x1 red PNG for image-hydration checks
const TINY_PNG =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

interface SeedNote {
	guid: string;
	title: string;
	updated: number;
	enml: string | null;
	dirty: boolean;
	error?: string;
	notebookGuid?: string;
	tagGuids?: string[];
	tagNames?: string[];
}

function note(guid: string, title: string, body: string, extra: Partial<SeedNote> = {}): SeedNote {
	return {
		guid,
		title,
		updated: Date.now(),
		enml: `${PROLOG}<en-note>${body}</en-note>`,
		dirty: false,
		...extra,
	};
}

interface Seed {
	notes?: SeedNote[];
	names?: { notebooks: Record<string, string>; tags: Record<string, string> };
	settings?: { token: string; apiBase: string };
	extraLocalStorage?: Record<string, string>;
}

/** Plant state (IndexedDB + localStorage) from a neutral same-origin page —
 * the app itself must not be running or its open DB connection blocks the
 * deleteDatabase call — then load the app seeded. */
async function seed(page: Page, data: Seed = {}): Promise<void> {
	// sw.js renders as plain text in every browser (an .ico can trigger a
	// download navigation in Chromium when request routing is active)
	await page.goto('/sw.js');
	await page.evaluate(
		async (s) => {
			localStorage.clear();
			localStorage.setItem('en_settings', JSON.stringify(s.settings));
			localStorage.setItem('en_names', JSON.stringify(s.names));
			for (const [k, v] of Object.entries(s.extraLocalStorage)) localStorage.setItem(k, v);
			await new Promise((resolve) => {
				const del = indexedDB.deleteDatabase('enpwa');
				del.onsuccess = del.onerror = del.onblocked = () => resolve(null);
			});
			await new Promise((resolve, reject) => {
				const open = indexedDB.open('enpwa', 1);
				open.onupgradeneeded = () => {
					open.result.createObjectStore('notes', { keyPath: 'guid' });
					open.result.createObjectStore('images');
				};
				open.onsuccess = () => {
					const tx = open.result.transaction('notes', 'readwrite');
					s.notes.forEach((n, i) => tx.objectStore('notes').put({ ...n, order: i }));
					tx.oncomplete = () => {
						open.result.close();
						resolve(null);
					};
					tx.onerror = () => reject(new Error(String(tx.error)));
				};
				open.onerror = () => reject(new Error(String(open.error)));
			});
		},
		{
			notes: data.notes ?? [],
			names: data.names ?? { notebooks: {}, tags: {} },
			settings: data.settings ?? { token: 'tok', apiBase: 'https://mock.test' },
			extraLocalStorage: data.extraLocalStorage ?? {},
		},
	);
	await page.goto('/');
}

function readNotes(page: Page): Promise<SeedNote[]> {
	return page.evaluate(
		() =>
			new Promise((resolve) => {
				const open = indexedDB.open('enpwa', 1);
				open.onsuccess = () => {
					const req = open.result.transaction('notes').objectStore('notes').getAll();
					req.onsuccess = () => {
						open.result.close();
						resolve(req.result);
					};
				};
			}),
	);
}

function thriftReply(name: string, build: (w: ThriftWriter) => void): Buffer {
	const w = new ThriftWriter();
	w.i32((0x80010000 | 2) | 0)
		.string(name)
		.i32(1);
	build(w);
	return Buffer.from(w.bytes());
}

test('boots to the token hint on pure black', async ({ page }) => {
	await page.goto('/');
	await page.evaluate(() => localStorage.clear());
	await page.reload();
	await expect(page.getByText('Add your Evernote token')).toBeVisible();
	await expect(page.getByRole('button', { name: 'New note' })).toBeVisible();
	const bg = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
	expect(bg).toBe('rgb(0, 0, 0)');
});

test.describe('offline browser PWA', () => {
	test.use({ serviceWorkers: 'allow' });

	test('reopens the cached shell and keeps the browser proxy setting', async ({ page }) => {
		// Shut down this origin so both browser engines exercise a real network failure.
		const server = await preview({ preview: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' });
		try {
			await page.goto(server.resolvedUrls!.local[0]);
			await page.evaluate(async () => {
				await navigator.serviceWorker.ready;
				if (!navigator.serviceWorker.controller) {
					await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
				}
				localStorage.setItem('en_settings', JSON.stringify({ token: '', apiBase: 'https://mock-proxy.test' }));
			});
		} finally {
			await server.close();
		}
		await page.reload();
		await page.getByRole('link', { name: 'Settings', exact: true }).first().click();
		await expect(page.getByLabel('API base URL')).toHaveValue('https://mock-proxy.test');
		await expect(page.getByRole('checkbox', { name: /Immersive mode/ })).toHaveCount(0);
	});
});

test('list shows notes with notebook and tags', async ({ page }) => {
	await seed(page, {
		notes: [
			note('g1', 'Trip plan', '<div>Pack</div>', { notebookGuid: 'nb1', tagGuids: ['t1', 't2'] }),
			note('g2', 'Recipe', '<div>Beets</div>', { updated: Date.now() - 86400000, notebookGuid: 'nb2' }),
		],
		names: {
			notebooks: { nb1: 'Travel', nb2: 'Kitchen' },
			tags: { t1: 'summer', t2: 'family' },
		},
	});
	const rows = page.locator('.notes li');
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(0)).toContainText('Trip plan');
	await expect(rows.nth(0)).toContainText('Travel · summer, family');
	await expect(rows.nth(1)).toContainText('Kitchen');
});

test('searches cached text in either order and requires exact tags while offline', async ({ page }) => {
	await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
	await seed(page, {
		notes: [
			note('g1', 'Receipt', '<div>New <b>invoice</b></div>', { notebookGuid: 'work', tagGuids: ['paid'] }),
			note('g2', 'Invoice from home', 'mytag', { notebookGuid: 'home', tagGuids: ['longer'] }),
			note('g3', 'Draft', '<div title="invoice">mytag</div>', {
				notebookGuid: 'work', tagGuids: ['paid'], tagNames: ['draft'], dirty: true,
			}),
		],
		names: { notebooks: { work: 'MyNote', home: 'Home' }, tags: { paid: 'MyTag', longer: 'mytagged' } },
	});
	const input = page.getByRole('searchbox', { name: 'Search notes' });
	const titles = page.locator('.notes .t');
	await expect(titles).toHaveCount(3);
	await input.fill('n mynote');
	await expect(titles).toHaveCount(2);
	for (const text of ['invoice n mynote', 'n mynote invoice', 't mytag', 'invoice t mytag n mynote']) {
		await input.fill(text);
		await expect(titles).toHaveText(['Receipt']);
		await expect(input).toBeFocused();
	}
	await input.fill('t draft');
	await expect(titles).toHaveText(['Draft']);
	await input.fill('t missing');
	await expect(page.getByText('No cached notes match.')).toBeVisible();
	await input.clear();
	await expect(titles).toHaveCount(3);
});

test('searches beyond the PWA cache and opens a result without losing recent notes', async ({ page }) => {
	const url = 'https://mock.test/shard/s1/notestore';
	const searches: unknown[][] = [];
	const loaded: unknown[] = [];
	await page.route(url, async (route) => {
		const r = new ThriftReader(new Uint8Array(route.request().postDataBuffer()!));
		const { name } = r.messageBegin();
		const args = r.struct();
		const body = thriftReply(name, (w) => {
			switch (name) {
				case 'getSyncState':
					w.field(T.STRUCT, 0).field(T.I32, 3).i32(42).stop();
					break;
				case 'findNotesMetadata': {
					const filter = args.get(2) as Map<number, unknown>;
					searches.push([filter.get(3), filter.get(4), args.get(3)]);
					const first = args.get(3) === 0;
					w.field(T.STRUCT, 0).field(T.I32, 2).i32(2);
					w.field(T.LIST, 3).byte(T.STRUCT).i32(1);
					w.field(T.STRING, 1).string(first ? 'old' : 'older');
					w.field(T.STRING, 2).string(first ? 'January' : 'December').field(T.STRING, 11).string('nb').stop().stop();
					break;
				}
				case 'getNote': {
					const guid = String(args.get(2));
					const month = guid === 'old' ? 'January' : 'December';
					loaded.push(guid);
					w.field(T.STRUCT, 0).field(T.STRING, 1).string(guid).field(T.STRING, 2).string(month);
					w.field(T.STRING, 3).string(`<en-note>Invoice from ${month}</en-note>`).stop();
					break;
				}
				default:
					throw new Error('Unexpected Evernote call: ' + name);
			}
			w.stop();
		});
		await route.fulfill({ contentType: 'application/x-thrift', body });
	});
	await seed(page, {
		notes: [note('recent', 'Latest', 'Hello')],
		names: { notebooks: { nb: 'MyNote' }, tags: {} },
		extraLocalStorage: { en_notestore_url: url, en_update_count: '42' },
	});
	await expect(page.getByText('Latest')).toBeVisible();
	const input = page.getByRole('searchbox');
	await input.fill('invoice n mynote');
	await input.press('Enter');
	await page.getByRole('button', { name: 'Load more' }).click();
	await expect(page.locator('.notes .t')).toHaveText(['January', 'December']);
	expect(searches).toEqual([['invoice', 'nb', 0], ['invoice', 'nb', 1]]);
	expect(loaded).toEqual([]);
	await page.getByText('December').click();
	await expect(page.locator('.body')).toHaveText('Invoice from December');
	await page.getByRole('button', { name: 'ENML' }).click();
	await expect(page.getByRole('dialog').locator('pre')).toHaveText('<en-note>Invoice from December</en-note>');
	await page.getByRole('button', { name: 'Close' }).click();
	await expect(page.locator('.body')).toHaveText('Invoice from December');
	expect(loaded).toEqual(['older']);
	await page.getByRole('link', { name: 'Back' }).click();
	await expect(input).toHaveValue('invoice n mynote');
	expect((await readNotes(page)).map((n) => n.guid)).toEqual(['recent']);
	await input.clear();
	await expect(page.locator('.notes .t')).toHaveText(['Latest']);

	// Editing an older result must persist it in the same offline upload queue.
	await input.fill('n mynote invoice');
	await input.press('Enter');
	await page.getByText('January').click();
	await expect(page.locator('.body[contenteditable]')).toBeVisible();
	await page.evaluate(() => Object.defineProperty(navigator, 'onLine', { value: false }));
	await page.locator('.body').fill('Invoice with an offline edit');
	await page.getByRole('link', { name: 'Back' }).click();
	await input.clear();
	await expect(page.locator('.notes .dot.syncing')).toHaveCount(1);
	await expect.poll(async () => (await readNotes(page)).find((n) => n.guid === 'old'))
		.toMatchObject({ dirty: true, enml: expect.stringContaining('Invoice with an offline edit') });
	expect(searches[2]).toEqual(searches[0]);
});

test('raw ENML preserves the original XML, wraps long lines and leaves the offline editor unchanged', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 520 });
	await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
	const enml = PROLOG + '\n<en-note lang="fr"><div>Thé &amp; café &#9733;</div>\n' +
		'<en-todo checked="true"/><en-media type="application/pdf" hash="1234"/>' +
		'<div>' + 'a'.repeat(4000) + '</div></en-note>';
	await seed(page, { notes: [note('g1', 'Original XML', '', { enml })] });
	await page.getByText('Original XML').click();
	const button = page.getByRole('button', { name: 'ENML' });
	await button.click();
	const panel = page.getByRole('dialog', { name: 'Raw ENML' });
	const source = panel.locator('pre');
	await expect(source).toBeVisible();
	expect(await source.textContent()).toBe(enml);
	await expect(source.locator('*')).toHaveCount(0);
	await expect(panel).toContainText(Buffer.byteLength(enml) + ' bytes');
	expect(await source.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight > node.clientHeight)).toBe(true);
	await page.keyboard.press('Escape');
	await expect(button).toBeFocused();
	await expect(page.getByRole('checkbox')).toBeChecked();
	await page.goForward();
	await expect(source).toBeVisible();
	await page.getByRole('button', { name: 'Close' }).click();
	await page.getByRole('link', { name: 'Back' }).click();
	await expect(page.getByText('Original XML')).toBeVisible();
	expect(await readNotes(page)).toMatchObject([{ enml, dirty: false }]);
});

test('a new note can finish syncing while its ENML is open', async ({ page }) => {
	const url = 'https://mock.test/shard/s1/notestore';
	await page.route(url, async (route) => {
		const r = new ThriftReader(new Uint8Array(route.request().postDataBuffer()!));
		const { name } = r.messageBegin();
		if (name === 'createNote') await page.getByRole('dialog').waitFor();
		const body = thriftReply(name, (w) => {
			w.field(T.STRUCT, 0);
			if (name === 'getSyncState') w.field(T.I32, 3).i32(42);
			else if (name === 'createNote') w.field(T.STRING, 1).string('created');
			else throw new Error('Unexpected Evernote call: ' + name);
			w.stop().stop();
		});
		await route.fulfill({ contentType: 'application/x-thrift', body });
	});
	await seed(page, {
		notes: [note('recent', 'Latest', 'Hello')],
		extraLocalStorage: { en_notestore_url: url, en_update_count: '42' },
	});
	await expect(page.getByText('Latest')).toBeVisible();
	await page.getByRole('button', { name: 'New note' }).click();
	await page.locator('.body').fill('Draft content');
	await page.getByRole('button', { name: 'ENML' }).click();
	await expect(page).toHaveURL(/#n\/created$/);
	await expect(page.getByRole('dialog')).toContainText('Draft content');
	await page.goBack();
	await expect(page.locator('.body')).toBeVisible();
	await expect(page).toHaveURL(/#n\/created$/);
	await page.goForward();
	await expect(page.getByRole('dialog')).toContainText('Draft content');
});

test('top bar scrolls away with long notes', async ({ page }) => {
	await seed(page, { notes: [note('g1', 'Long note', '<div style="height: 1400px;">Tall block</div>')] });
	await page.goto('/#n/g1');
	await page.locator('.body div[style*="height"]').waitFor({ state: 'attached' });

	const header = page.locator('header');
	expect(await header.evaluate((el) => getComputedStyle(el).position)).toBe('static');
	await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(1000);
	await page.evaluate(() => window.scrollTo(0, 260));
	await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
	await expect.poll(() => header.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThan(0);
});

test('editor renders every formatting kind we have regressed on', async ({ page }) => {
	const body =
		'<h1>Big heading</h1>' +
		'<div>Some <b>bold</b> and <i>italic</i> text with a <a href="https://gentoo.org">link</a></div>' +
		'<div><en-todo checked="true"/>buy milk</div>' +
		'<div><en-todo/>call the bank</div>' +
		'<table><tr><td>Mon</td><td>Tue</td></tr></table>' +
		'<div style="font-family: Monaco, monospace;-en-codeblock:true;"><div>terraform apply</div></div>';
	await seed(page, {
		notes: [note('g1', 'Formats', body, { notebookGuid: 'nb1', tagGuids: ['t1'] })],
		names: { notebooks: { nb1: 'Travel', nb2: 'Work' }, tags: { t1: 'summer' } },
	});
	await page.goto('/#n/g1');

	// note h1 must keep its real size (the app-header h1 rule once bled in)
	const h1Size = await page
		.locator('.body h1')
		.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
	expect(h1Size).toBeGreaterThan(28);

	// checkbox labels once vanished (parser nests them inside en-todo)
	const boxes = page.locator('.body input[data-en-todo]');
	await expect(boxes).toHaveCount(2);
	await expect(boxes.nth(0)).toBeChecked();
	await expect(boxes.nth(1)).not.toBeChecked();
	await expect(page.locator('.body')).toContainText('buy milk');
	await expect(page.locator('.body')).toContainText('call the bank');

	// tables must show a grid even without inline styles
	const cellBorder = await page
		.locator('.body td')
		.first()
		.evaluate((el) => getComputedStyle(el).borderTopWidth);
	expect(cellBorder).toBe('1px');

	// code blocks: dark background + monospace must beat inline styles
	const code = page.locator('.body div[style*="-en-codeblock"]');
	const codeStyle = await code.evaluate((el) => {
		const s = getComputedStyle(el);
		return { bg: s.backgroundColor, font: s.fontFamily };
	});
	expect(codeStyle.bg).toBe('rgb(43, 43, 43)');
	expect(codeStyle.font.toLowerCase()).toContain('mono');

	await expect(page.locator('.body b')).toHaveText('bold');
	await expect(page.locator('.body a[href="https://gentoo.org"]')).toBeVisible();

	// context line: notebook picker + editable tags
	await expect(page.locator('.nbselect')).toHaveValue('nb1');
	await expect(page.locator('.tagsinput')).toHaveValue('summer');
});

test('images hydrate through the resource pipeline', async ({ page }) => {
	const png = Buffer.from(TINY_PNG.split(',')[1], 'base64');
	await page.route('https://mock.test/**', async (route) => {
		if (route.request().url().includes('/res/')) {
			return route.fulfill({ contentType: 'image/png', body: png });
		}
		const data = route.request().postDataBuffer();
		const r = new ThriftReader(new Uint8Array(data ?? Buffer.alloc(0)));
		const { name } = r.messageBegin();
		if (name === 'getResourceByHash') {
			return route.fulfill({
				contentType: 'application/x-thrift',
				body: thriftReply('getResourceByHash', (w) => {
					w.field(T.STRUCT, 0);
					w.field(T.STRING, 1).string('res-1');
					w.field(T.STRING, 4).string('image/png');
					w.stop();
					w.stop();
				}),
			});
		}
		return route.fulfill({
			contentType: 'application/x-thrift',
			body: thriftReply('getSyncState', (w) => {
				w.field(T.STRUCT, 0);
				w.field(T.I32, 3).i32(42);
				w.stop();
				w.stop();
			}),
		});
	});
	await seed(page, {
		notes: [note('g1', 'Photo', '<div><en-media type="image/png" hash="aa11"/>caption</div>')],
		extraLocalStorage: {
			en_notestore_url: 'https://mock.test/shard/s1/notestore',
			en_update_count: '42',
		},
	});
	await page.goto('/#n/g1');
	const img = page.locator('.body img[data-en-hash="aa11"]');
	await expect(img).toBeVisible();
	expect(await img.getAttribute('src')).toMatch(/^blob:/);
	await expect(page.locator('.body')).toContainText('caption'); // not swallowed
});

test('typing persists the edit locally even with the API down', async ({ page }) => {
	await seed(page, { notes: [note('g1', 'Draft', '<div>start</div>')] });
	await page.goto('/#n/g1');
	await page.locator('.body').click();
	await page.keyboard.type(' plus typed words');
	await expect
		.poll(async () => {
			const notes = await readNotes(page);
			return notes.find((n) => n.guid === 'g1');
		})
		.toMatchObject({ dirty: true });
	const stored = (await readNotes(page)).find((n) => n.guid === 'g1');
	expect(stored?.enml).toContain('plus typed words');
});

test('an untouched new note is discarded on going back', async ({ page }) => {
	await seed(page, { notes: [note('g1', 'Existing', '<div>x</div>')] });
	await page.getByRole('button', { name: 'New note' }).click();
	await expect(page.locator('.title')).toBeFocused();
	await page.getByRole('link', { name: 'Back' }).click();
	await expect(page.locator('.notes li')).toHaveCount(1);
});

test('toggling a checkbox syncs valid ENML and the dot goes green', async ({ page }) => {
	const updates: string[] = [];
	await page.route('https://mock.test/**', async (route) => {
		const data = route.request().postDataBuffer();
		const r = new ThriftReader(new Uint8Array(data ?? Buffer.alloc(0)));
		const { name } = r.messageBegin();
		if (name === 'updateNote') {
			const args = r.struct();
			const sentNote = args.get(2) as Map<number, unknown>;
			updates.push(String(sentNote.get(3)));
			return route.fulfill({
				contentType: 'application/x-thrift',
				body: thriftReply('updateNote', (w) => {
					w.field(T.STRUCT, 0);
					w.field(T.I64, 7).i64(Date.now());
					w.field(T.I32, 10).i32(43);
					w.stop();
					w.stop();
				}),
			});
		}
		// boot refresh short-circuits: same updateCount as seeded below
		return route.fulfill({
			contentType: 'application/x-thrift',
			body: thriftReply('getSyncState', (w) => {
				w.field(T.STRUCT, 0);
				w.field(T.I32, 3).i32(42);
				w.stop();
				w.stop();
			}),
		});
	});
	await seed(page, {
		notes: [note('g1', 'Todos', '<div><en-todo/>buy milk</div>')],
		extraLocalStorage: {
			en_notestore_url: 'https://mock.test/shard/s1/notestore',
			en_update_count: '42',
		},
	});
	await page.goto('/#n/g1');
	await page.locator('.body input[data-en-todo]').click();
	await expect(page.locator('.dot.global.syncing')).toBeVisible(); // orange right away
	await expect.poll(() => updates.length, { timeout: 8000 }).toBeGreaterThan(0);
	expect(updates[0]).toContain('<en-todo checked="true"/>buy milk');
	expect(updates[0]).not.toContain('<input');
	await expect(page.locator('.dot.global.synced')).toBeVisible({ timeout: 8000 });
});

test('reopens a pending title edit through the browser proxy and pulls other changes', async ({ page }) => {
	const url = 'https://mock.test/shard/s1/notestore';
	const original = '<en-note>Original body</en-note>';
	const writes: unknown[][] = [];
	await page.route(url, async (route) => {
		const r = new ThriftReader(new Uint8Array(route.request().postDataBuffer()!));
		const { name } = r.messageBegin();
		const args = r.struct();
		expect(args.get(1)).toBe('tok');
		const body = thriftReply(name, (w) => {
			switch (name) {
				case 'getNote': {
					const guid = String(args.get(2));
					w.field(T.STRUCT, 0).field(T.STRING, 1).string(guid);
					w.field(T.STRING, 2).string(guid === 'g1' ? 'Old title' : 'From desktop');
					w.field(T.STRING, 3).string(guid === 'g1' ? original : '<en-note>Desktop edit</en-note>').stop();
					break;
				}
				case 'updateNote': {
					const sent = args.get(2) as Map<number, unknown>;
					writes.push([sent.get(1), sent.get(2), sent.get(3)]);
					w.field(T.STRUCT, 0).field(T.I64, 7).i64(500).field(T.I32, 10).i32(42).stop();
					break;
				}
				case 'getSyncState':
					w.field(T.STRUCT, 0).field(T.I32, 3).i32(42).stop();
					break;
				case 'findNotesMetadata':
					w.field(T.STRUCT, 0).field(T.LIST, 3).byte(T.STRUCT).i32(2);
					w.field(T.STRING, 1).string('g1').field(T.STRING, 2).string('Edited title').field(T.I64, 7).i64(500).stop();
					w.field(T.STRING, 1).string('g2').field(T.STRING, 2).string('From desktop').stop().stop();
					break;
				case 'listNotebooks':
				case 'listTags':
					w.field(T.LIST, 0).byte(T.STRUCT).i32(0);
					break;
				default:
					throw new Error('Unexpected Evernote call: ' + name);
			}
			w.stop();
		});
		await route.fulfill({ contentType: 'application/x-thrift', body });
	});
	await seed(page, {
		notes: [note('g1', 'Edited title', '', { dirty: true, error: 'Previous upload failed', enml: null })],
		// Change 41 happened on another client before this device's upload received 42.
		extraLocalStorage: { en_notestore_url: url, en_update_count: '40' },
	});
	await expect(page.getByText('From desktop')).toBeVisible();
	await expect(page.locator('.dot.global.synced')).toBeVisible();
	expect(writes).toEqual([['g1', 'Edited title', original]]);
	expect(await readNotes(page)).toMatchObject([
		{ guid: 'g1', title: 'Edited title', enml: original, dirty: false },
		{ guid: 'g2', enml: '<en-note>Desktop edit</en-note>', dirty: false },
	]);
});
