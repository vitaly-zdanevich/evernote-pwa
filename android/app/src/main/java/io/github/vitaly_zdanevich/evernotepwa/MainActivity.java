package io.github.vitaly_zdanevich.evernotepwa;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

/** Hosts the bundled notes UI and its native HTTP bridge. */
public class MainActivity extends BridgeActivity {
	@Override
	protected void onCreate(Bundle savedInstanceState) {
		registerPlugin(ImageExportPlugin.class);
		super.onCreate(savedInstanceState);
		EdgeToEdge.enable(this);
		// Let a swipe reveal the hidden status bar briefly without leaving immersive mode.
		WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView())
			.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
	}
}
