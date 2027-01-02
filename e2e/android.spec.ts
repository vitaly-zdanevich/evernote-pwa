import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { HttpOptions } from '@capacitor/core';
import { parse } from 'acorn';
import { T, ThriftReader, ThriftWriter } from '../src/thrift';
import type { TStruct } from '../src/thrift';

const token = 'mock-android-token';
const shard = 'https://shard.evernote.com/shard/s12/notestore';
const photo = '<en-media type="image/png" hash="0123456789abcdef0123456789abcdef"/>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
type Download = () => Uint8Array | null;
type ImageChunk = { mime: string; offset: number; data: string };
type ImageExport = (method: string, options: ImageChunk) => unknown;

/** Mock the native bridge at its wire boundary. The packaged UI still builds and reads real Thrift. */
function nativePost(plugin: string, method: string, options: HttpOptions, update?: (note: TStruct) => number, download?: Download) {
	expect([plugin, method]).toEqual(['CapacitorHttp', 'post']);
	expect(options.dataType).toBe('file');
	const message = new ThriftReader(Buffer.from(options.data, 'base64'));
	const { name, seqid } = message.messageBegin();
	const args = message.struct();
	expect(args.get(1)).toBe(token);
	expect(options.url).toBe(name === 'getUserUrls' ? 'https://www.evernote.com/edam/user' : shard);

	const reply = new ThriftWriter();
	reply.i32(0x80010002 | 0).string(name).i32(seqid);
	switch (name) {
		case 'getUserUrls':
			reply.field(T.STRUCT, 0).field(T.STRING, 1).string(shard).stop();
			break;
		case 'getSyncState':
			reply.field(T.STRUCT, 0).field(T.I32, 3).i32(1).stop();
			break;
		case 'findNotesMetadata': {
			const filter = args.get(2) as TStruct;
			if (filter.has(3)) {
				expect(filter.get(3)).toBe('tag:mytag');
				reply.field(T.STRUCT, 0).field(T.LIST, 3).byte(T.STRUCT).i32(1);
				reply.field(T.STRING, 1).string('tagged').field(T.STRING, 2).string('Tagged result');
				reply.field(T.LIST, 12).byte(T.STRING).i32(1).string('tag1').stop().stop();
				break;
			}
			reply.field(T.STRUCT, 0).field(T.LIST, 3).byte(T.STRUCT).i32(1);
			reply.field(T.STRING, 1).string('n1').field(T.STRING, 2).string('Android note').stop().stop();
			break;
		}
		case 'getNote':
			reply.field(T.STRUCT, 0).field(T.STRING, 1).string('n1');
			reply.field(T.STRING, 2).string('Android note').field(T.STRING, 3)
				.string(download ? `<en-note><div>${photo}Caption</div></en-note>` : '<en-note>From the shard</en-note>').stop();
			break;
		case 'getResourceByHash':
			expect(args.get(2)).toBe('n1');
			reply.field(T.STRUCT, 0).field(T.STRING, 1).string('resource').field(T.STRING, 4).string('image/png').stop();
			break;
		case 'getResourceData': {
			expect(args.get(2)).toBe('resource');
			expect(options.disableRedirects).toBe(true);
			const bytes = download!();
			if (!bytes) return { status: 503, data: '' };
			reply.field(T.STRING, 0).binary(bytes);
			break;
		}
		case 'updateNote': {
			const status = update!(args.get(2) as TStruct);
			if (status !== 200) return { status, data: '' };
			reply.field(T.STRUCT, 0).field(T.I64, 7).i64(Date.now()).field(T.I32, 10).i32(2).stop();
			break;
		}
		case 'listNotebooks':
			reply.field(T.LIST, 0).byte(T.STRUCT).i32(0);
			break;
		case 'listTags':
			reply.field(T.LIST, 0).byte(T.STRUCT).i32(1);
			reply.field(T.STRING, 1).string('tag1').field(T.STRING, 2).string('MyTag').stop();
			break;
		default:
			throw new Error('Unexpected Evernote call: ' + name);
	}
	return { status: 200, data: Buffer.from(reply.stop().bytes()).toString('base64') };
}

/** Install native mocks on each WebView launch, leaving the note cache intact. */
async function installBridge(page: Page, update?: (note: TStruct) => number, download?: Download, imageExport?: ImageExport): Promise<void> {
	await page.exposeFunction('mockNativePost', (plugin: string, method: string, options: unknown) =>
		plugin === 'ImageExport' ? imageExport!(method, options as ImageChunk) :
			nativePost(plugin, method, options as HttpOptions, update, download));
	await page.addInitScript((canExport) => {
		const headers = [{ name: 'CapacitorHttp', methods: [{ name: 'post', rtype: 'promise' }] }];
		if (canExport) headers.push({ name: 'ImageExport', methods: ['write', 'save', 'share'].map((name) => ({ name, rtype: 'promise' })) });
		Object.assign(window, {
			androidBridge: {},
			Capacitor: {
				PluginHeaders: headers,
				nativePromise: (window as Window & { mockNativePost?: typeof nativePost }).mockNativePost,
			},
		});
	}, Boolean(imageExport));
}

test('the packaged scripts use syntax supported by WebView 83', () => {
	// A logical assignment in the bundle used to stop this WebView before it opened the editor.
	const assets = new URL('../dist-android/assets/', import.meta.url);
	const scripts = readdirSync(assets).filter((name) => name.endsWith('.js'));
	expect(scripts.length).toBeGreaterThan(0);
	for (const name of scripts) {
		const code = readFileSync(new URL(name, assets), 'utf8');
		expect(() => parse(code, { ecmaVersion: 2020, sourceType: 'module' }), name).not.toThrow();
	}
});

test('immersive mode hides only the status bar by default and remembers the Android setting', async ({ page }) => {
	const calls: unknown[] = [];
	await page.exposeFunction('systemBarCall', (plugin: string, method: string, options: unknown) => {
		calls.push([plugin, method, options]);
	});
	await page.addInitScript(() => {
		// Simulate upgrading an installation with settings saved before immersive mode existed.
		if (!localStorage.getItem('en_settings')) {
			localStorage.setItem('en_settings', JSON.stringify({ token: '', apiBase: 'https://old-proxy.invalid' }));
		}
		Object.assign(window, {
			androidBridge: {},
			Capacitor: {
				PluginHeaders: [{ name: 'SystemBars', methods: ['hide', 'show'].map((name) => ({ name, rtype: 'promise' })) }],
				nativePromise: (window as Window & { systemBarCall?: unknown }).systemBarCall,
			},
		});
	});
	await page.route('https://api.github.com/**', (route) => route.fulfill({ json: [] }));
	await page.goto('/');
	const hide = ['SystemBars', 'hide', { bar: 'StatusBar' }];
	const show = ['SystemBars', 'show', { bar: 'StatusBar' }];
	await expect.poll(() => calls).toEqual([hide]);
	await page.getByRole('link', { name: 'Settings', exact: true }).first().click();
	const immersive = page.getByRole('checkbox', { name: /Immersive mode/ });
	await expect(immersive).toBeChecked();
	await immersive.uncheck();
	await expect.poll(() => calls).toEqual([hide, show]);
	await page.reload();
	await expect(immersive).not.toBeChecked();
	await expect.poll(() => calls).toEqual([hide, show, show]);
	await immersive.check();
	await expect.poll(() => calls).toEqual([hide, show, show, hide]);
	await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
	await expect.poll(() => calls).toEqual([hide, show, show, hide, hide]);
	expect(await page.evaluate(() => JSON.parse(localStorage.getItem('en_settings')!))).toMatchObject({
		token: '', apiBase: 'https://old-proxy.invalid', immersiveMode: true,
	});
});

test('a missing SystemBars bridge leaves the Android editor usable and the preference unchanged', async ({ page }) => {
	await installBridge(page);
	await page.route('https://api.github.com/**', (route) => route.fulfill({ json: [] }));
	await page.goto('/');
	await page.getByRole('link', { name: 'Settings', exact: true }).first().click();
	const immersive = page.getByRole('checkbox', { name: /Immersive mode/ });
	await expect(immersive).toBeChecked();
	await immersive.click();
	await expect(page.getByText('Could not change immersive mode. Try again.')).toBeVisible();
	await expect(immersive).toBeChecked();
	await expect(immersive).toBeEnabled();
	expect(await page.evaluate(() => localStorage.getItem('en_settings'))).toBeNull();
	await page.getByRole('link', { name: 'Back' }).click();
	await page.getByRole('button', { name: 'New note' }).click();
	await expect(page.locator('.body')).toBeEditable();
});

test('saves a token and opens a note from the direct Android shard', async ({ page }) => {
	await installBridge(page);
	await page.addInitScript(() => {
		localStorage.setItem('en_settings', JSON.stringify({ token: '', apiBase: 'https://old-proxy.invalid' }));
	});
	await page.route('https://api.github.com/**', (route) => route.fulfill({ json: [] }));
	await page.goto('/');
	await page.getByRole('link', { name: 'Settings', exact: true }).first().click();
	await expect(page.getByLabel('API base URL')).toHaveCount(0);
	await page.getByLabel('Evernote token').fill(token);
	await page.getByRole('button', { name: 'Save' }).click();
	await page.getByText('Android note').click();
	await expect(page.locator('.body')).toHaveText('From the shard');
});

test('Android retries a failed image, preserves its ENML and reopens it from the cache', async ({ page }) => {
	let attempts = 0;
	const uploads: unknown[] = [];
	await installBridge(page, (note) => {
		uploads.push(note.get(3));
		return 200;
	}, () => ++attempts === 1 ? null : png);
	await page.addInitScript((token) => localStorage.setItem('en_settings', JSON.stringify({ token })), token);
	await page.goto('/');
	await page.getByText('Android note').click();
	const retry = page.getByRole('button', { name: 'Image unavailable. Retry' });
	await expect(retry).toBeVisible();
	expect(uploads).toHaveLength(0);
	await page.getByLabel('Note title').fill('Renamed');
	await expect.poll(() => uploads.length).toBe(1);
	expect(uploads[0]).toContain(photo + 'Caption');
	expect(uploads[0]).not.toContain('Retry');
	await retry.click();
	const image = page.locator('.body img');
	await expect(image).toHaveJSProperty('naturalWidth', 1);
	await expect(page.locator('.body')).toContainText('Caption');
	await expect(retry).toHaveCount(0);
	await page.reload();
	await expect(image).toHaveJSProperty('naturalWidth', 1);
	expect(attempts).toBe(2);
	expect(uploads).toHaveLength(1);
});

test('Android saves and shares the original offline image without editing the note', async ({ page }) => {
	const bytes = Buffer.concat([png, Buffer.alloc(300_000, 0xff)]);
	let downloads = 0;
	let staged = Buffer.alloc(0);
	const exports: string[] = [];
	const uploads: unknown[] = [];
	await installBridge(page, (note) => {
		uploads.push(note.get(3));
		return 200;
	}, () => {
		downloads++;
		return bytes;
	}, (method, options) => {
		if (method === 'write') {
			expect(options.mime).toBe('image/png');
			expect(options.offset).toBe(staged.length);
			const chunk = Buffer.from(options.data, 'base64');
			expect(chunk.length).toBeLessThan(bytes.length);
			staged = Buffer.concat([staged, chunk]);
			return;
		}
		expect(staged.equals(bytes)).toBe(true);
		staged = Buffer.alloc(0);
		exports.push(method);
		if (method === 'save') return { saved: true };
	});
	await page.addInitScript((token) => localStorage.setItem('en_settings', JSON.stringify({ token })), token);
	await page.goto('/');
	await page.getByText('Android note').click();
	await expect(page.locator('.body img')).toHaveJSProperty('naturalWidth', 1);
	await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false, configurable: true }));
	await page.reload();
	const save = page.getByRole('button', { name: 'Save image' });
	const share = page.getByRole('button', { name: 'Share image' });
	await expect(save).toHaveText('💾');
	await expect(share).toHaveText('');
	await share.locator('svg').click();
	await expect.poll(() => exports).toEqual(['share']);
	await save.click();
	await expect(page.getByText('Image saved.')).toBeVisible();
	expect(exports).toEqual(['share', 'save']);
	expect(downloads).toBe(1);
	await page.getByRole('button', { name: 'ENML' }).click();
	await expect(page.locator('.enml-view pre')).toHaveText(`<en-note><div>${photo}Caption</div></en-note>`);
	await page.goBack();
	await page.evaluate(() => Reflect.deleteProperty(navigator, 'onLine'));
	await page.getByLabel('Note title').fill('Renamed');
	await expect.poll(() => uploads.length).toBe(1);
	expect(uploads[0]).toMatch(/<en-note><div><en-media hash="[0-9a-f]+" type="image\/png"\/>Caption<\/div><\/en-note>$/);
});

test('Android allows a retry after a failed export and quietly cancels a save on a new photo', async ({ page }) => {
	let saves = 0;
	await installBridge(page, undefined, undefined, (method) => {
		if (method === 'save') {
			if (++saves === 1) throw new Error('No space');
			return { saved: false };
		}
	});
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await page.locator('input[type=file]').setInputFiles({ name: 'tiny.png', mimeType: 'image/png', buffer: png });
	const save = page.getByRole('button', { name: 'Save image' });
	await save.click();
	await expect(page.getByText('Could not save image. Try again.')).toBeVisible();
	await save.click();
	await expect.poll(() => saves).toBe(2);
	await expect(page.locator('.image-actions [role=status]')).toBeEmpty();
	await expect(save).toBeEnabled();
});

test('Android shows the ENML sent to Evernote and Back returns to the same editor', async ({ page }) => {
	const writes: TStruct[] = [];
	await installBridge(page, (note) => {
		writes.push(note);
		return 200;
	});
	await page.addInitScript((token) => localStorage.setItem('en_settings', JSON.stringify({ token })), token);
	await page.goto('/');
	await page.getByText('Android note').click();
	const button = page.getByRole('button', { name: 'ENML' });
	const source = page.getByRole('dialog', { name: 'Raw ENML' }).locator('pre');
	await button.click();
	await expect(source).toHaveText('<en-note>From the shard</en-note>');
	await page.goBack();
	await expect(button).toBeVisible();
	expect(writes).toHaveLength(0);
	const body = page.locator('.body[contenteditable]');
	await body.fill('New & edited');
	await button.click();
	await expect(source).toContainText('New &amp; edited');
	await expect.poll(() => writes.length).toBe(1);
	expect(await source.textContent()).toBe(writes[0].get(3));
	await page.goBack();
	await expect(body).toHaveText('New & edited');
	await expect(page.locator('.dot.global.synced')).toBeVisible();
});

test('the Android search field sends a tag filter and clears back to the recent list', async ({ page }) => {
	await installBridge(page);
	await page.addInitScript((token) => localStorage.setItem('en_settings', JSON.stringify({ token })), token);
	await page.goto('/');
	const titles = page.locator('.notes .t');
	await expect(titles).toHaveText(['Android note']);
	const input = page.getByRole('searchbox');
	await input.fill('t mytag');
	await expect(titles).toHaveText(['Tagged result']);
	await expect(page.locator('.notes .sub')).toHaveText(['MyTag']);
	await expect(input).toBeFocused();
	await input.clear();
	await expect(titles).toHaveText(['Android note']);
});

for (const action of ['pull to refresh', 'relaunch'] as const) {
	test(`${action} uploads an offline edit without another keystroke`, async ({ page }) => {
		const writes: TStruct[] = [];
		await installBridge(page, (note) => {
			writes.push(note);
			return action === 'relaunch' && writes.length === 1 ? 503 : 200;
		});
		await page.addInitScript((token) => {
			localStorage.setItem('en_settings', JSON.stringify({ token }));
		}, token);
		await page.goto('/');
		await page.getByText('Android note').click();
		const body = page.locator('.body[contenteditable]');
		await expect(body).toHaveText('From the shard');
		// Restore connectivity without an online event so only the gesture or launch can start the upload.
		await page.evaluate(() => Object.defineProperty(navigator, 'onLine', { value: false, configurable: true }));
		await body.fill('Edited offline');
		await page.getByRole('link', { name: 'Back' }).click();
		const row = page.getByRole('link', { name: /Android note/ });
		await expect(row.locator('.dot.syncing')).toBeVisible();
		expect(writes).toHaveLength(0);

		if (action === 'pull to refresh') {
			await page.evaluate(() => Reflect.deleteProperty(navigator, 'onLine'));
			const touch = await page.context().newCDPSession(page);
			await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 65 }] });
			await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 100, y: 180 }] });
			await expect(page.getByText('Release to refresh')).toBeVisible();
			await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		} else {
			await page.reload();
			await expect(row.getByText('Evernote HTTP 503')).toBeVisible();
			await page.getByRole('button', { name: 'Refresh' }).click();
		}
		await expect(page.locator('.dot.global.synced')).toBeVisible();
		await expect(row.locator('.dot')).toHaveCount(0);
		expect(writes).toHaveLength(action === 'relaunch' ? 2 : 1);
		for (const sent of writes) {
			expect(sent.get(1)).toBe('n1');
			expect(sent.get(3)).toContain('Edited offline');
		}
	});
}
