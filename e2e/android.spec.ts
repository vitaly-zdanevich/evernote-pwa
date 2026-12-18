import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { HttpOptions } from '@capacitor/core';
import { parse } from 'acorn';
import { T, ThriftReader, ThriftWriter } from '../src/thrift';

const token = 'mock-android-token';
const shard = 'https://shard.evernote.com/shard/s12/notestore';

/** Mock the native bridge at its wire boundary. The packaged UI still builds and reads real Thrift. */
function nativePost(plugin: string, method: string, options: HttpOptions) {
	expect([plugin, method]).toEqual(['CapacitorHttp', 'post']);
	expect(options.dataType).toBe('file');
	const message = new ThriftReader(Buffer.from(options.data, 'base64'));
	const { name, seqid } = message.messageBegin();
	expect(message.struct().get(1)).toBe(token);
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
		case 'findNotesMetadata':
			reply.field(T.STRUCT, 0).field(T.LIST, 3).byte(T.STRUCT).i32(1);
			reply.field(T.STRING, 1).string('n1').field(T.STRING, 2).string('Android note').stop().stop();
			break;
		case 'getNote':
			reply.field(T.STRUCT, 0).field(T.STRING, 1).string('n1');
			reply.field(T.STRING, 2).string('Android note').field(T.STRING, 3).string('<en-note>From the shard</en-note>').stop();
			break;
		case 'listNotebooks':
		case 'listTags':
			reply.field(T.LIST, 0).byte(T.STRUCT).i32(0);
			break;
		default:
			throw new Error('Unexpected Evernote call: ' + name);
	}
	return { status: 200, data: Buffer.from(reply.stop().bytes()).toString('base64') };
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
	await page.exposeFunction('mockNativePost', nativePost);
	await page.addInitScript(() => {
		Object.assign(window, {
			androidBridge: {},
			Capacitor: {
				PluginHeaders: [{ name: 'CapacitorHttp', methods: [{ name: 'post', rtype: 'promise' }] }],
				nativePromise: (window as Window & { mockNativePost?: typeof nativePost }).mockNativePost,
			},
		});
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
