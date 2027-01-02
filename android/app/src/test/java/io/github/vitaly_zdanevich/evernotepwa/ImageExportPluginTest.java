package io.github.vitaly_zdanevich.evernotepwa;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Looper;
import android.util.Base64;
import com.getcapacitor.CapConfig;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowWebView;

/** Run the real Capacitor plugin, intent callbacks and FileProvider on simulated Android 15. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class ImageExportPluginTest {
	private MainActivity activity;
	private ImageExportPlugin plugin;

	/** Robolectric has no WebView service worker controller. */
	public static class TestActivity extends MainActivity {
		@Override protected void load() {
			config = new CapConfig.Builder(this).setResolveServiceWorkerRequests(false).create();
			super.load();
		}
	}

	/** Capture the native reply in place of a WebView. */
	private static class Call extends PluginCall {
		final CompletableFuture<JSObject> reply = new CompletableFuture<>();

		Call(String method, JSObject args) {
			super(null, "ImageExport", "test", method, args);
		}

		@Override public void resolve() { reply.complete(null); }
		@Override public void resolve(JSObject result) { reply.complete(result); }
		@Override public void reject(String message, String code, Exception cause, JSObject data) {
			reply.completeExceptionally(new AssertionError(message, cause));
		}
	}

	@Before
	public void prepareImage() {
		PackageInfo webView = new PackageInfo();
		webView.packageName = "com.android.webview";
		webView.versionName = "130.0";
		ShadowWebView.setCurrentWebViewPackage(webView);
		activity = Robolectric.buildActivity(TestActivity.class).setup().get();
		plugin = (ImageExportPlugin) activity.getBridge().getPlugin("ImageExport").getInstance();
		for (int offset : new int[] {0, 2}) {
			byte[] bytes = {(byte) offset, (byte) 255};
			Call chunk = new Call("write", new JSObject().put("mime", "image/png").put("offset", offset)
				.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)));
			plugin.write(chunk);
			chunk.reply.join();
		}
	}

	@Test
	public void sharesOnlyTheSelectedFileWithReadAccess() throws Exception {
		Call call = new Call("share", new JSObject());
		plugin.share(call);
		shadowOf(Looper.getMainLooper()).idle();
		call.reply.get(5, TimeUnit.SECONDS);
		Intent chooser = shadowOf(activity).getNextStartedActivity();
		assertEquals(Intent.ACTION_CHOOSER, chooser.getAction());
		Intent send = chooser.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class);
		assertEquals(Intent.ACTION_SEND, send.getAction());
		assertEquals("image/png", send.getType());
		assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, send.getFlags());
		assertFalse(send.hasExtra(Intent.EXTRA_TEXT));
		Uri uri = send.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
		assertEquals("content", uri.getScheme());
		assertEquals(uri, send.getClipData().getItemAt(0).getUri());
		try (InputStream in = activity.getContentResolver().openInputStream(uri)) {
			assertArrayEquals(new byte[] {0, -1, 2, -1}, in.readAllBytes());
		}
	}

	/** Return a mock document picker result through the activity's registered callback. */
	private boolean pick(int result, Intent destination) throws Exception {
		Call call = new Call("save", new JSObject());
		plugin.save(call);
		shadowOf(Looper.getMainLooper()).idle();
		Intent picker = shadowOf(activity).getNextStartedActivityForResult().intent;
		assertEquals(Intent.ACTION_CREATE_DOCUMENT, picker.getAction());
		assertEquals("image/png", picker.getType());
		assertTrue(picker.getStringExtra(Intent.EXTRA_TITLE).endsWith(".png"));
		shadowOf(activity).receiveResult(picker, result, destination);
		return call.reply.get(5, TimeUnit.SECONDS).getBoolean("saved");
	}

	@Test
	public void writesTheOriginalBytesToTheChosenDocument() throws Exception {
		Uri uri = Uri.parse("content://documents/image.png");
		ByteArrayOutputStream bytes = new ByteArrayOutputStream();
		shadowOf(activity.getContentResolver()).registerOutputStream(uri, bytes);
		assertTrue(pick(Activity.RESULT_OK, new Intent().setData(uri)));
		assertArrayEquals(new byte[] {0, -1, 2, -1}, bytes.toByteArray());
	}

	@Test
	public void cancellingThePickerDoesNotReportSuccess() throws Exception {
		assertFalse(pick(Activity.RESULT_CANCELED, null));
	}
}
