import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { fetchNoteStoreUrl, fetchResourceBlob } from '../src/evernote';
import { T, ThriftReader, ThriftWriter } from '../src/thrift';
import { postEvernote } from '../src/transport';

// Exercise the APK build of the transport with the same JSON boundary as the native plugin.
const { post } = vi.hoisted(() => {
	vi.stubEnv('MODE', 'android');
	return { post: vi.fn() };
});
vi.mock('@capacitor/core', () => ({ CapacitorHttp: { post } }));
afterEach(() => post.mockReset());
afterAll(() => vi.unstubAllEnvs());

const shard = 'https://shard.evernote.com/shard/s12/notestore';

describe('Android Evernote transport', () => {
	it('preserves binary uploads and replies across bridge chunks', async () => {
		const bytes = Uint8Array.from({ length: 160000 }, (_, i) => i % 256);
		const data = Buffer.from(bytes).toString('base64');
		post.mockResolvedValue({ status: 200, data: data.replace(/.{76}/g, '$&\n') });
		const reply = await postEvernote(shard, bytes);
		expect(post).toHaveBeenCalledWith({
			url: shard, headers: { 'Content-Type': 'application/x-thrift' },
			dataType: 'file', data, responseType: 'arraybuffer', disableRedirects: true,
		});
		expect(Buffer.from(await reply.arrayBuffer()).equals(bytes)).toBe(true);
	});

	it('downloads binary attachments from NoteStore without using the redirecting web endpoint', async () => {
		const reply = new ThriftWriter();
		reply.i32(0x80010002 | 0).string('getResourceData').i32(1);
		reply.field(T.STRING, 0).binary(Uint8Array.of(0, 255, 128)).stop();
		post.mockResolvedValue({ status: 200, data: Buffer.from(reply.bytes()).toString('base64') });
		const blob = await fetchResourceBlob(shard, 'a&b+c', 'res-1', 'audio/mpeg');
		expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			url: shard, headers: { 'Content-Type': 'application/x-thrift' },
			dataType: 'file', responseType: 'arraybuffer', disableRedirects: true,
		}));
		const request = new ThriftReader(Buffer.from(post.mock.calls[0][0].data, 'base64'));
		expect(request.messageBegin().name).toBe('getResourceData');
		expect(request.struct()).toEqual(new Map([[1, 'a&b+c'], [2, 'res-1']]));
		expect(blob.type).toBe('audio/mpeg');
		expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([0, 255, 128]));
	});

	it('surfaces native HTTP errors before decoding binary data', async () => {
		post.mockResolvedValue({ status: 401, data: 'unauthorized' });
		await expect(fetchResourceBlob(shard, 'tok', 'res-1', 'image/png')).rejects.toThrow('Evernote HTTP 401');
	});

	it('keeps text readable in a binary resource call that returned an EDAM error', async () => {
		const reply = new ThriftWriter();
		reply.i32(0x80010002 | 0).string('getResourceData').i32(1);
		reply.field(T.STRUCT, 2).field(T.I32, 1).i32(3).field(T.STRING, 2).string('resource').stop().stop();
		post.mockResolvedValue({ status: 200, data: Buffer.from(reply.bytes()).toString('base64') });
		await expect(fetchResourceBlob(shard, 'tok', 'res-1', 'image/png')).rejects.toThrow('Permission denied: resource');
	});

	it('ignores a saved proxy and rejects an off-site NoteStore from discovery', async () => {
		const reply = new ThriftWriter();
		reply.i32(0x80010002 | 0).string('getUserUrls').i32(1);
		reply.field(T.STRUCT, 0).field(T.STRING, 1).string('https://proxy.example/shard/s1/notestore').stop().stop();
		post.mockResolvedValue({ status: 200, data: Buffer.from(reply.bytes()).toString('base64') });
		await expect(fetchNoteStoreUrl('https://old-proxy.example', 'token')).rejects.toThrow('Invalid Evernote note store URL');
		expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: 'https://www.evernote.com/edam/user' }));
	});

	it.each(['https://evernote.com.example.org/shard/s1', 'http://www.evernote.com/edam/user', '/shard/s1'])(
		'rejects untrusted or relative destinations before posting a token to %s', async (url) => {
			await expect(postEvernote(url, 'auth=token')).rejects.toThrow('Evernote HTTPS URL');
			expect(post).not.toHaveBeenCalled();
		},
	);
});
