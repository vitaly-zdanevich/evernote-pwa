import './style.css';
import { initStore } from './store';
import { isAndroidBuild } from './transport';
import * as sync from './sync';
import { initUi, rerender } from './ui/app';

function init(): void {
	// paint the shell immediately; notes appear when IndexedDB has loaded
	initUi();
	sync.init();
	void initStore().then(() => {
		rerender();
		void sync.refresh();
	});

	// Android loads its offline shell from the installed APK on each launch.
	if (!isAndroidBuild && import.meta.env.PROD && 'serviceWorker' in navigator) {
		// reload once when an update takes over, but never with unsaved edits
		let hadController = Boolean(navigator.serviceWorker.controller);
		navigator.serviceWorker.addEventListener('controllerchange', () => {
			if (hadController && !sync.busy()) location.reload();
			hadController = true;
		});
		navigator.serviceWorker.register(import.meta.env.BASE_URL + 'sw.js').catch(() => undefined);
	}
}

init();
