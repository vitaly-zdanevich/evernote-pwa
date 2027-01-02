# Evernote PWA

View and edit your latest Evernote notes in the browser PWA or the Android app. Both clients share the editor, offline storage and sync logic.

**Live:** https://vitaly-zdanevich.github.io/evernote-pwa/

- Loads the **20 latest edited** notes.
- **Search** by title or content across your Evernote account. Like [evertui](https://github.com/vitaly-zdanevich/evertui), `n mynote` limits results to a notebook and `t mytag` requires that exact tag. `invoice n mynote` and `n mynote invoice` are equivalent. Combine filters with text, as in `invoice n "Work Projects" t paid`. Offline searches use cached notes, including pending edits.
- **Create notes** with the **+** button — works offline too; a new note reaches the server on its first edit, and untouched empty notes are quietly discarded.
- Simple editor: note title plus **bold**/*italic* buttons that appear when text is selected.
- Tap **ENML** beside the camera to read the note's raw XML, including attachment and checklist tags. The viewer shows the original source or your latest locally saved edit, even offline. Return to the editor with **Close**, Back or Escape.
- **Images** in notes are fetched lazily and cached in IndexedDB for offline reopening; other attachment types show a placeholder and survive edits untouched.
- **Tables** render with a visible cell grid (even old unstyled ones) and scroll horizontally when they are wider than the screen; they round-trip untouched on save, styles, colspans, colgroups and all.
- **Code blocks** (Evernote's `-en-codeblock`, plus clipped `pre`/`code`) render dark-gray in monospace; the proprietary style marker round-trips byte-for-byte.
- **Audio attachments** play in a native `<audio>` player (fetched and cached like images); the player is display-only and never touches the saved note.
- **Links are tappable** (they open in a new tab — inside a contenteditable a plain click only moves the caret) and headings h1–h4 render normally.
- **Checklists work**: `en-todo` renders as a real checkbox, toggling syncs like any edit; bullet and numbered lists render with compact indents and full nesting.
- **Add photos** with 📷 or by pasting: downscaled on-device to a ≤2048 px JPEG (which also keeps uploads under the Lambda 6 MB payload cap) and attached to the note as a resource.
- Each note shows its **notebook and tags** in the list and the editor; **tags are editable** in the editor (comma-separated — missing tags are created by the server automatically, an empty field removes all tags), and the **notebook is a native picker** over the cached notebook list — picking one moves the note on the next sync; new notes can be created straight into a chosen notebook.
- **Pull to refresh** or tap **↻** to upload pending edits and check for changes from Evernote. Opening the app also resumes uploads. One `getSyncState` call skips the download when the server has no changes.
- **Syncs after every edit** (1 s debounce). An orange dot beside a note means this device has an edit waiting for Evernote. The dot disappears when Evernote accepts it. A failed upload shows a red dot and the error beside the note, and retries automatically. The header dot turns green when sync finishes.
- **Offline**: the PWA caches its shell with a service worker. Android bundles the shell in the APK. Both cache notes locally and upload offline edits when the connection returns.
- Dark theme follows `prefers-color-scheme`, with a pure `#000` background (OLED-friendly).
- The browser build targets iOS 15 Safari and uses a small Thrift client with no runtime dependencies. Android sends the same Thrift messages using Capacitor's native HTTP client.

## Setup

1. Open the app → ⚙ Settings.
2. Paste your Evernote **token**. Evernote no longer issues new developer tokens, so reuse the token of an already-authorized app (for example one obtained through [Reeknote](https://github.com/vitaly-zdanevich/reeknote) or [evernote-backup](https://github.com/vzhd1701/evernote-backup)).
3. In the hosted PWA, set **API base URL** to your CORS proxy (below). In the Android app, save the token to connect directly to Evernote.

## Android

Open [Releases](https://github.com/vitaly-zdanevich/evernote-pwa/releases), expand **Assets**, and download the APK. Install it on Android 8.0 or later with Android System WebView 83 or newer. The app opens offline and connects directly to Evernote for notes, edits and attachments. Each client keeps its own token, cached notes and pending edits.

**Save or share an image** using the buttons below it. Tap 💾 to choose a file name and folder in the [Android file picker](https://developer.android.com/training/data-storage/shared/documents-files). Tap the green Share icon to send just the image to Telegram or another app through the [Android Sharesheet](https://developer.android.com/training/sharing/send). Both actions use the cached attachment and leave the note unchanged.

**Immersive mode** hides the Android status bar by default and leaves the navigation bar available. Swipe down from the top to check the time or Wi-Fi signal briefly. To keep the status bar visible, turn off **Settings → Immersive mode**. The change takes effect immediately and stays on this device.

For a local build, use Node.js 24 or later, JDK 21 and Android SDK Platform 37 with Build Tools 36.0.0. Set `ANDROID_HOME` to your SDK directory.

```sh
npm ci
npm run android:apk
(cd android && ./gradlew :app:testDebugUnitTest)  # simulate Android 15 with Robolectric
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Android requires matching signing keys to update an installed app and retain its data. Local builds reuse your Android debug key. To sign the default branch head and `v*` tags with the same key, set the repository secret `ANDROID_DEBUG_KEYSTORE_BASE64` to the base64 contents of your standard Android debug keystore (`~/.android/debug.keystore`). These builds stop before upload if the key is missing or invalid. Other builds use the runner's temporary debug key. [Android app signing](https://developer.android.com/studio/publish/app-signing) · [Capacitor Android](https://capacitorjs.com/docs/android) · [Native HTTP](https://capacitorjs.com/docs/apis/http)

## CORS proxy

The Evernote API does not send `Access-Control-Allow-Origin` headers, so a browser page cannot call it directly — this is a hard platform limitation for any static-hosted client. The app stays 100 % client-side; you just need a dumb path-preserving proxy that adds CORS headers. Deploy your own (do **not** use a public CORS proxy: your token would pass through it).

### Option A: AWS Lambda in Rust (included)

Free at this volume: the Lambda always-free tier is 1 M requests + 400 000 GB-seconds per month, and a personal notes app makes a few hundred sub-second 128 MB calls a day. The proxy lives in [`proxy/`](proxy/) (a ~150-line custom-runtime binary; CORS incl. the OPTIONS preflight is handled by the function URL itself, configured in [`infra/terraform/`](infra/terraform/)). It compiles for the native Lambda CPU: arm64 Graviton with `target-cpu=neoverse-n1`.

```sh
AWS_REGION=eu-central-1 ./scripts/deploy.sh    # build + terraform apply, prints the function URL
./scripts/show-logs.sh                         # CloudWatch logs (SINCE=3d, --follow supported)
```

`ALLOWED_ORIGIN` (default `https://vitaly-zdanevich.github.io`) restricts which web origin may call the proxy; `PACKAGE_ONLY=1` just builds the ZIP; `TF_STATE_BUCKET` switches Terraform to an S3 backend.

### Option B: Cloudflare Worker

```js
const CORS = {
	'Access-Control-Allow-Origin': 'https://vitaly-zdanevich.github.io',
	'Access-Control-Allow-Methods': 'POST, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type',
};

export default {
	async fetch(req) {
		const url = new URL(req.url);
		if (!url.pathname.startsWith('/edam/') && !url.pathname.startsWith('/shard/')) {
			return new Response('Not found', { status: 404 });
		}
		if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
		const res = await fetch('https://www.evernote.com' + url.pathname, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-thrift' },
			body: req.body,
		});
		return new Response(res.body, { status: res.status, headers: CORS });
	},
};
```

Put the worker URL (e.g. `https://evernote-cors.example.workers.dev`) into **Settings → API base URL**. The note-store URL returned by Evernote is rewritten onto the same base automatically.

## Development

```sh
npm ci
npm run dev        # Vite dev server; its proxy forwards /edam and /shard to Evernote,
                   # so the empty API base URL default works without a worker in dev
npm test           # vitest: Thrift protocol, EDAM decoding, ENML serializer, merge logic
npm run e2e        # Playwright against the real build: seeded IndexedDB fixtures, rendering
                   # regressions (headings, checkboxes, tables, code blocks), a mocked-Thrift
                   # sync round trip; chromium locally, chromium+webkit in CI
npm run lint
npm run typecheck
npm run build      # minified dist/ + generated service worker
npm run icons      # regenerate PNG icons/splashes from public/icons/icon.svg
```

## Deploy

The [Android workflow](https://github.com/vitaly-zdanevich/evernote-pwa/actions/workflows/android.yml) keeps each successful commit build under **Artifacts**. Each [release](https://github.com/vitaly-zdanevich/evernote-pwa/releases) has one APK. Branch prereleases use the pushed head and version releases use the tagged commit. If that build fails, publication stops. Pull request APKs are available under **Artifacts** only.

Web CI runs lint, typecheck, unit tests, Playwright and the PWA build on pushes to `main` and on pull requests. A push to `main` that changes `"version"` in `package.json` is deployed to GitHub Pages.

## Notes on sync semantics (proof of concept)

- Last write wins — no conflict detection against a newer server copy.
- Only guid/title/content are sent on update; Evernote keeps tags, resources and other note fields unchanged.
- Adding a photo replaces the note's resource list (existing resources are re-sent as guid stubs, which the service keeps); a resource attached from another client in that same moment could be lost.
- Non-image attachments (`en-media`) are shown as placeholders and round-trip untouched; the ENML serializer strips anything the DTD prohibits so saves are never rejected.
- Notes and images are cached in IndexedDB (images unreferenced by any cached note are pruned); the token lives in `localStorage`, on your device only.

## iOS

Open the app in Safari → Share → **Add to Home Screen**. Standalone mode, launch splash screens and safe-area insets are set up; the dark theme uses pure black.

## See my other Evernote related projects

- [geeknote](https://github.com/vitaly-zdanevich/geeknote) - Evernote CLI in Python.
- [reeknote](https://github.com/vitaly-zdanevich/reeknote) - Evernote CLI in Rust.
- [nixnote2](https://github.com/vitaly-zdanevich/nixnote2) - GUI client in C++, storing notes in SQLite.
- [evernote-linux-repackage](https://github.com/vitaly-zdanevich/evernote-linux-repackage) - the official Evernote client repackaged as a native Linux Electron bundle.
- [bot_telegram_evernote](https://gitlab.com/vitaly-zdanevich/bot_telegram_evernote) - Telegram bot that searches notes and replies with their content.
- [everpublich](https://github.com/vitaly-zdanevich/everpublich) - sync an Evernote notebook to a static Zola blog.
- [evernote-calendar](https://github.com/vitaly-zdanevich/evernote-calendar) - calendar for Evernote Web inside Evernote Web.
- [pinterest-saves-to-evernote](https://github.com/vitaly-zdanevich/pinterest-saves-to-evernote) - GitHub Action that saves Pinterest pins to Evernote.
- [wikipedia_diffs_to_evernote](https://github.com/vitaly-zdanevich/wikipedia_diffs_to_evernote) - sync Wikipedia edits to Evernote notes.
- [yandex-music-likes-to-evernote](https://github.com/vitaly-zdanevich/yandex-music-likes-to-evernote) - export liked Yandex Music tracks to Evernote notes.
- [userstyle black and minimal](https://gitlab.com/vitaly-zdanevich-styles/evernote) - dark minimal theme for Evernote Web.
- [evernote/hotkey](https://gitlab.com/vitaly-zdanevich-userscripts/evernote/hotkey) - userscript adding hotkeys to Evernote Web.
- [evernote-direct-link-opening-without-you-are-leaving](https://gitlab.com/vitaly-zdanevich-userscripts/evernote/evernote-direct-link-opening-without-you-are-leaving) - userscript that opens note links directly.
