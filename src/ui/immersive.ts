import { getSettings, saveSettings } from '../store';
import { el } from './dom';

/** Default to immersive mode for new installations and upgrades from older versions. */
function immersiveModeEnabled(): boolean {
	return getSettings().immersiveMode ?? true;
}

/** Hide just the Android status bar. Leave the navigation buttons and gestures available. */
async function setImmersiveMode(enabled: boolean): Promise<void> {
	const { SystemBars, SystemBarType } = await import('@capacitor/core');
	const options = { bar: SystemBarType.StatusBar };
	if (enabled) await SystemBars.hide(options);
	else await SystemBars.show(options);
}

/** Reapply the preference after returning from another activity, such as the camera. */
export function restoreImmersiveMode(): void {
	// A missing bridge must never prevent the editor from opening.
	void setImmersiveMode(immersiveModeEnabled()).catch(() => undefined);
}

/** Apply this display preference immediately, independently of the account form. */
export function immersiveModeSetting(): HTMLElement {
	const toggle = el('input', { type: 'checkbox', checked: immersiveModeEnabled(), 'aria-describedby': 'immersive-hint' });
	const hint = 'Hide the status bar. Swipe down from the top to see it briefly.';
	const message = el('p', { id: 'immersive-hint', class: 'hint', role: 'status' }, hint);
	toggle.addEventListener('change', async () => {
		toggle.disabled = true;
		try {
			await setImmersiveMode(toggle.checked);
			saveSettings({ immersiveMode: toggle.checked });
			message.textContent = hint;
		} catch {
			toggle.checked = immersiveModeEnabled();
			message.textContent = 'Could not change immersive mode. Try again.';
		} finally {
			toggle.disabled = false;
		}
	});
	return el('div', { class: 'immersive' }, el('label', {}, toggle, 'Immersive mode'), message);
}
