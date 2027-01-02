import { el } from './dom';

/** Android stages one image at a time in the app's private cache. */
interface ImageExport {
	write(options: { mime: string; offset: number; data: string }): Promise<void>;
	save(): Promise<{ saved: boolean }>;
	share(): Promise<void>;
}

let plugin: ImageExport | undefined;
let exporting = false;

/** Export in bounded chunks. Only a completed document write should show a saved message. */
async function exportImage(blob: Blob, type: string, action: 'save' | 'share'): Promise<boolean> {
	const [{ registerPlugin }, { fromByteArray }] = await Promise.all([
		import('@capacitor/core'), import('base64-js'),
	]);
	plugin ??= registerPlugin<ImageExport>('ImageExport');
	const mime = (blob.type.startsWith('image/') ? blob.type : type).split(';')[0].trim().toLowerCase();
	const chunkSize = 256 * 1024;
	if (!blob.size) throw new Error('Empty image');
	for (let offset = 0; offset < blob.size; offset += chunkSize) {
		const bytes = await blob.slice(offset, offset + chunkSize).arrayBuffer();
		await plugin.write({ mime, offset, data: fromByteArray(new Uint8Array(bytes)) });
	}
	if (action === 'save') return (await plugin.save()).saved;
	await plugin.share();
	return false;
}

/** Keep an image and its controls together when deleting or moving it in the editor. */
export function withImageActions(img: HTMLImageElement, blob: Blob): HTMLElement {
	const save = el('button', { type: 'button', 'aria-label': 'Save image', title: 'Save image' }, '💾');
	const share = el('button', { type: 'button', 'aria-label': 'Share image', title: 'Share image' });
	// Android's connected dots remain recognizable across different emoji fonts.
	share.innerHTML = `<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
		<path d="M18 5L6 12L18 19" stroke="currentColor" stroke-width="2" fill="none"/>
		<circle cx="18" cy="5" r="3.5"/><circle cx="6" cy="12" r="3.5"/><circle cx="18" cy="19" r="3.5"/>
	</svg>`;
	const status = el('span', { role: 'status' });
	const actions = el('span', { class: 'image-actions' }, save, share, status);
	actions.addEventListener('click', (event) => {
		// An en-media can be inside a link. Only the image itself should open it.
		event.preventDefault();
		event.stopPropagation();
	});
	save.addEventListener('click', () => void run('save'));
	share.addEventListener('click', () => void run('share'));

	/** Serialize exports across the note, including while a picker is open. */
	async function run(action: 'save' | 'share'): Promise<void> {
		if (exporting) {
			status.textContent = 'Another image is being prepared. Try again shortly.';
			return;
		}
		exporting = save.disabled = share.disabled = true;
		status.textContent = 'Preparing image…';
		try {
			const saved = await exportImage(blob, img.dataset.enType ?? '', action);
			status.textContent = saved ? 'Image saved.' : '';
		} catch {
			status.textContent = action === 'save' ? 'Could not save image. Try again.' : 'Could not share image. Try again.';
		} finally {
			exporting = save.disabled = share.disabled = false;
		}
	}
	return el('span', { 'data-en-image': '', contenteditable: 'false' }, img, actions);
}
