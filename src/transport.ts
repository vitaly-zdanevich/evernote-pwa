/** Vite removes the native HTTP client from the browser build. */
export const isAndroidBuild = import.meta.env.MODE === 'android';

/** Give the native HTTP client the canonical HTTPS URL of an Evernote endpoint. */
export function evernoteHttpsUrl(value: string): string | undefined {
	try {
		const url = new URL(value);
		const trustedHost = url.hostname === 'evernote.com' || url.hostname.endsWith('.evernote.com');
		if (url.protocol === 'https:' && trustedHost && !url.username && !url.password && !url.port) return url.href;
	} catch {
		// Old browser settings may contain a relative path.
	}
	return undefined;
}

/** Post a Thrift message or a URL-encoded resource request and read its binary reply. */
export async function postEvernote(
	url: string,
	body: Uint8Array<ArrayBuffer> | string,
): Promise<Pick<Response, 'ok' | 'status' | 'arrayBuffer'>> {
	const headers = { 'Content-Type': typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/x-thrift' };
	if (!isAndroidBuild) return fetch(url, { method: 'POST', headers, body });
	const endpoint = evernoteHttpsUrl(url);
	if (!endpoint) throw new Error('Expected an Evernote HTTPS URL');

	const [{ CapacitorHttp }, { fromByteArray, toByteArray }] = await Promise.all([
		import('@capacitor/core'), import('base64-js'),
	]);
	const { status, data } = await CapacitorHttp.post({
		url: endpoint,
		headers,
		...(typeof body === 'string' ? { data: body } : { data: fromByteArray(body), dataType: 'file' }),
		responseType: 'arraybuffer',
		disableRedirects: true,
	});
	return {
		status,
		ok: status >= 200 && status < 300,
		// Android wraps base64 lines. The decoder allocates a fresh byte array.
		arrayBuffer: async () => toByteArray(data.replace(/\s/g, '')).buffer as ArrayBuffer,
	};
}
