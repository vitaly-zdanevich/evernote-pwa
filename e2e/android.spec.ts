import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { HttpOptions } from '@capacitor/core';
import { parse } from 'acorn';
import { T, ThriftReader, ThriftWriter } from '../src/thrift';
import type { TStruct } from '../src/thrift';

const token = 'mock-android-token';
const shard = 'https://shard.evernote.com/shard/s12/notestore';

/** Mock the native bridge at its wire boundary. The packaged UI still builds and reads real Thrift. */
function nativePost(plugin: string, method: string, options: HttpOptions, update?: (note: TStruct) => number) {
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
			reply.field(T.STRING, 2).string('Android note').field(T.STRING, 3).string('<en-note>From the shard</en-note>').stop();
			break;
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

/** Install the native HTTP mock on each WebView launch, leaving the note cache intact. */
async function installBridge(page: Page, update?: (note: TStruct) => number): Promise<void> {
	await page.exposeFunction('mockNativePost', (plugin: string, method: string, options: HttpOptions) =>
		nativePost(plugin, method, options, update));
	await page.addInitScript(() => {
		Object.assign(window, {
			androidBridge: {},
			Capacitor: {
				PluginHeaders: [{ name: 'CapacitorHttp', methods: [{ name: 'post', rtype: 'promise' }] }],
				nativePromise: (window as Window & { mockNativePost?: typeof nativePost }).mockNativePost,
			},
		});
	});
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
