/// <reference types="vitest/config" />
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
	version: string;
};

export default defineConfig(({ mode }) => ({
	base: './',
	define: {
		__APP_VERSION__: JSON.stringify(pkg.version),
	},
	plugins: [{
		name: 'android-content-security-policy',
		apply: (_config, env) => env.mode === 'android',
		// Notes render as HTML in the WebView. Only packaged scripts may run with the bridge.
		transformIndexHtml: () => [{
			tag: 'meta',
			attrs: {
				'http-equiv': 'Content-Security-Policy',
				content: "script-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
			},
		}],
	}],
	build: {
		// Each client must be able to parse the bundle before it opens the editor.
		target: mode === 'android' ? 'chrome83' : 'safari14',
		modulePreload: { polyfill: false },
	},
	server: {
		// lets the dev build talk to Evernote without a CORS proxy:
		// leave "API base URL" empty in the settings screen
		proxy: {
			'/edam': { target: 'https://www.evernote.com', changeOrigin: true },
			'/shard': { target: 'https://www.evernote.com', changeOrigin: true },
		},
	},
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts'],
		coverage: {
			provider: 'v8',
			reporter: ['text-summary', 'lcov'],
			include: ['src/**'],
		},
	},
}));
