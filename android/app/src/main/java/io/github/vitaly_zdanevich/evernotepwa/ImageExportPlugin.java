package io.github.vitaly_zdanevich.evernotepwa;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.util.concurrent.TimeUnit;

/** Export one note image through Android's document picker or share sheet. */
@CapacitorPlugin(name = "ImageExport")
public class ImageExportPlugin extends Plugin {
	private File staged;
	private String mime;

	private File directory() {
		return new File(getContext().getCacheDir(), "image-exports");
	}

	/** Receivers can read asynchronously. Keep recent shares available until a later export. */
	private File newImage(String type) throws IOException {
		File dir = directory();
		Files.createDirectories(dir.toPath());
		long cutoff = System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1);
		File[] old = dir.listFiles();
		if (old != null) {
			for (File file : old) if (file.lastModified() < cutoff) file.delete();
		}
		String extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(type);
		return File.createTempFile("Evernote-", "." + (extension != null ? extension : "img"), dir);
	}

	/** Capacitor runs plugin calls serially off the UI thread. Offset zero starts a new export. */
	@PluginMethod
	public void write(PluginCall call) {
		int offset = call.getInt("offset", -1);
		String type = call.getString("mime", "");
		String data = call.getString("data", "");
		if (!type.matches("image/[a-zA-Z0-9.+-]+") || data.isEmpty()) {
			call.reject("Expected image data");
			return;
		}
		try {
			if (offset == 0) {
				if (staged != null) staged.delete();
				mime = type;
				staged = newImage(type);
			}
			if (staged == null || staged.length() != offset || !type.equals(mime)) {
				call.reject("Unexpected image chunk");
				return;
			}
			try (FileOutputStream out = new FileOutputStream(staged, true)) {
				out.write(Base64.decode(data, Base64.DEFAULT));
			}
			call.resolve();
		} catch (IOException | IllegalArgumentException e) {
			if (staged != null) staged.delete();
			staged = null;
			call.reject("Could not prepare image", e);
		}
	}

	/** Only the cache filename needs to survive activity recreation while the picker is open. */
	@PluginMethod
	public void save(PluginCall call) {
		File image = staged;
		staged = null;
		if (image == null) {
			call.reject("Missing image");
			return;
		}
		call.getData().put("name", image.getName());
		Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
			.addCategory(Intent.CATEGORY_OPENABLE)
			.setType(mime)
			.putExtra(Intent.EXTRA_TITLE, image.getName());
		bridge.executeOnMainThread(() -> {
			try {
				startActivityForResult(call, intent, "onDestination");
			} catch (RuntimeException e) {
				image.delete();
				call.reject("Could not open document picker", e);
			}
		});
	}

	/** Copy the original bytes to the chosen document off the main thread. Back cancels quietly. */
	@ActivityCallback
	private void onDestination(PluginCall call, ActivityResult result) {
		if (call == null) return;
		File image = new File(directory(), call.getString("name"));
		bridge.execute(() -> {
			try {
				if (result.getResultCode() == Activity.RESULT_CANCELED) {
					call.resolve(new JSObject().put("saved", false));
					return;
				}
				Uri uri = result.getData() == null ? null : result.getData().getData();
				if (result.getResultCode() != Activity.RESULT_OK || uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) {
					call.reject("Missing document");
					return;
				}
				try (OutputStream out = getContext().getContentResolver().openOutputStream(uri)) {
					if (out == null) throw new IOException("Could not open document");
					Files.copy(image.toPath(), out);
				}
				call.resolve(new JSObject().put("saved", true));
			} catch (IOException | RuntimeException e) {
				call.reject("Could not save image", e);
			} finally {
				image.delete();
			}
		});
	}

	/** Give the chosen app temporary read access to this image, with no note text or URL. */
	@PluginMethod
	public void share(PluginCall call) {
		File image = staged;
		staged = null;
		if (image == null) {
			call.reject("Missing image");
			return;
		}
		String type = mime;
		bridge.executeOnMainThread(() -> {
			try {
				Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", image);
				Intent send = new Intent(Intent.ACTION_SEND)
					.setType(type)
					.putExtra(Intent.EXTRA_STREAM, uri)
					.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
				send.setClipData(ClipData.newRawUri("Image", uri));
				getActivity().startActivity(Intent.createChooser(send, null));
				call.resolve();
			} catch (RuntimeException e) {
				image.delete();
				call.reject("Could not open share sheet", e);
			}
		});
	}
}
