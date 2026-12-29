package app.agentmonitor.phone;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.IOException;
import java.io.OutputStream;

/**
 * Shows the pages of the user's own PC, the same ones a browser gets. Pages of other sites open in the browser. The
 * page can ask the app for two things a web view lacks (Bridge): notifications, and saving a file it made.
 */
public class MainActivity extends Activity {
  /** Where on the page a notification leads, like "/#c=...". */
  static final String PATH = "path";
  /** Which notification it was. */
  static final String TAG = "tag";
  private static final int FILES = 1;
  private static final int NOTIFY = 2;

  private Settings settings;
  private FrameLayout root;
  private WebView web;
  private View message;
  private ValueCallback<Uri[]> chooser;
  /** The PC's page is the one on screen: only that one may use the bridge. */
  private volatile boolean ownPage;
  private boolean started;

  @Override
  protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    settings = new Settings(this);
    root = new FrameLayout(this);
    setContentView(root);
    if (settings.origin() == null) showSetup();
    else openPage(pathOf(getIntent()));
    if (saved == null) {
      openLink(getIntent());
      if (getIntent().hasExtra(TAG)) PushService.opened(this, getIntent().getStringExtra(TAG));
    }
    if (settings.token() != null) startForegroundService(new Intent(this, PushService.class));
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    if (intent.hasExtra(TAG)) PushService.opened(this, intent.getStringExtra(TAG));
    if (intent.getData() != null) openLink(intent);
    else if (settings.origin() != null && intent.hasExtra(PATH)) {
      String path = pathOf(intent);
      if (web == null || message != null || !"/".equals(path)) openPage(path); // else just stay on the page
    }
  }

  @Override
  protected void onStart() {
    super.onStart();
    started = true;
    if (web == null && message == null) openPage("/"); // the web view's process ended in the background
  }

  @Override
  protected void onStop() {
    started = false;
    super.onStop();
  }

  /** Light or dark: the page follows by itself, the bars around it don't. */
  @Override
  @SuppressWarnings("deprecation") // what replaces these came after Android 10
  public void onConfigurationChanged(Configuration now) {
    super.onConfigurationChanged(now);
    Window window = getWindow();
    int page = getColor(R.color.page);
    window.setBackgroundDrawable(new ColorDrawable(page));
    window.setStatusBarColor(page);
    window.setNavigationBarColor(page);
    int light = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
    window.getDecorView().setSystemUiVisibility(getResources().getBoolean(R.bool.light_bars) ? light : 0);
    if (web != null) web.setBackgroundColor(page);
  }

  @Override
  protected void onDestroy() {
    if (web != null) web.destroy();
    super.onDestroy();
  }

  @Override
  public void onBackPressed() {
    if (web != null && message == null && web.canGoBack()) web.goBack();
    else super.onBackPressed();
  }

  /** Other apps can start this one too: a path never leaves the PC's own page. */
  private static String pathOf(Intent intent) {
    String path = intent.getStringExtra(PATH);
    return path != null && path.startsWith("/#") ? path : "/";
  }

  /** agentmonitor://open?url=... can come from any page or app, so a computer the app doesn't know yet needs a yes. */
  private void openLink(Intent intent) {
    Uri link = intent.getData();
    String address = link == null || !link.isHierarchical() ? null : link.getQueryParameter("url");
    String origin = address == null ? null : settings.originOf(address);
    if (origin == null) return;
    String hash = Uri.parse(address).getEncodedFragment();
    String path = hash == null ? "/" : "/#" + hash;
    if (origin.equals(settings.origin())) {
      openPage(path);
      return;
    }
    new AlertDialog.Builder(this)
        .setTitle(R.string.other_title)
        .setMessage(getString(R.string.other_text, origin))
        .setNegativeButton(R.string.no, null)
        .setPositiveButton(R.string.yes, (d, w) -> useComputer(origin, path))
        .show();
  }

  private void useComputer(String origin, String path) {
    stopService(new Intent(this, PushService.class));
    settings.setOrigin(origin);
    openPage(path);
  }

  // ---------------------------------------------------------------- the page

  private void openPage(String path) {
    hideMessage();
    if (web == null) {
      // Test builds only: test/e2e/android.mjs works the page through this.
      WebView.setWebContentsDebuggingEnabled((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
      web = new WebView(this);
      WebSettings s = web.getSettings();
      s.setJavaScriptEnabled(true);
      s.setDomStorageEnabled(true);
      s.setAllowFileAccess(false);
      s.setAllowContentAccess(false);
      s.setUserAgentString(s.getUserAgentString() + " AgentMonitorApp");
      web.setBackgroundColor(getColor(R.color.page));
      web.setWebViewClient(new Pages());
      web.setWebChromeClient(new Chooser());
      web.addJavascriptInterface(new Bridge(), "AgentMonitorApp");
      root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }
    web.setVisibility(View.VISIBLE);
    web.loadUrl(settings.origin() + path);
  }

  private boolean isOwn(Uri uri) {
    String origin = settings.origin();
    return origin != null && origin.equals(settings.originOf(uri.toString()));
  }

  private final class Pages extends WebViewClient {
    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
      Uri uri = request.getUrl();
      if (isOwn(uri)) return false;
      String scheme = uri.getScheme();
      if (request.isForMainFrame() && ("https".equals(scheme) || "http".equals(scheme) || "mailto".equals(scheme))) {
        try {
          startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
          // no browser
        }
      }
      return true;
    }

    @Override
    public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
      ownPage = isOwn(Uri.parse(url));
    }

    @Override
    public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
      if (request.isForMainFrame()) showUnreachable();
    }

    /** Android ends the web view's own process when memory is short. Unanswered, that ends the app with its connection. */
    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
      root.removeView(view);
      view.destroy();
      web = null;
      ownPage = false;
      if (started && message == null) openPage("/");
      return true;
    }
  }

  private final class Chooser extends WebChromeClient {
    @Override
    public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> done, FileChooserParams params) {
      if (chooser != null) chooser.onReceiveValue(null);
      chooser = done;
      // Not params.createIntent(): that offers only files of the first type. Names like ".md" can't be asked for, so then
      // every file is offered, and the page checks what it gets.
      String[] types = params.getAcceptTypes();
      boolean known = types.length > 0;
      for (String type : types) known &= type.contains("/");
      Intent intent = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
      intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
      if (known) intent.putExtra(Intent.EXTRA_MIME_TYPES, types);
      try {
        startActivityForResult(intent, FILES);
      } catch (ActivityNotFoundException e) {
        chooser = null;
        return false;
      }
      return true;
    }
  }

  @Override
  protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    if (request != FILES || chooser == null) return;
    Uri[] picked = null;
    if (result == RESULT_OK && data != null) {
      if (data.getClipData() != null) {
        picked = new Uri[data.getClipData().getItemCount()];
        for (int i = 0; i < picked.length; i++) picked[i] = data.getClipData().getItemAt(i).getUri();
      } else if (data.getData() != null) {
        picked = new Uri[] {data.getData()};
      }
    }
    chooser.onReceiveValue(picked);
    chooser = null;
  }

  // ---------------------------------------------------------------- what the page may ask for

  @Override
  public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
    super.onRequestPermissionsResult(request, permissions, results);
    boolean yes = request == NOTIFY && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
    if (yes && web != null) web.evaluateJavascript("dispatchEvent(new Event('agentmonitor:may-notify'))", null);
  }

  /** Called by the page (web/app.js, web/ws/api.js), on a thread of the web view. */
  private final class Bridge {
    /** "yes", "no", or "asking": then the page hears about a yes with an event. */
    @JavascriptInterface
    public String mayNotify() {
      if (!ownPage) return "no";
      if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
        // Android asks at most twice; after that only its settings help.
        if (settings.asked() && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) return "no";
        settings.setAsked();
        runOnUiThread(() -> requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, NOTIFY));
        return "asking";
      }
      return getSystemService(NotificationManager.class).areNotificationsEnabled() ? "yes" : "no";
    }

    @JavascriptInterface
    public void listen(String token) {
      if (!ownPage || token == null || token.isEmpty()) return;
      settings.setToken(token);
      runOnUiThread(() -> {
        startForegroundService(new Intent(MainActivity.this, PushService.class));
        askForBattery();
      });
    }

    @JavascriptInterface
    public void stop() {
      if (!ownPage) return;
      settings.setToken(null);
      runOnUiThread(() -> stopService(new Intent(MainActivity.this, PushService.class)));
    }

    @JavascriptInterface
    public void save(String name, String mime, String base64) {
      if (!ownPage) return;
      String text;
      try {
        write(name, mime, Base64.decode(base64, Base64.DEFAULT));
        text = getString(R.string.saved, name);
      } catch (IOException | RuntimeException e) {
        text = getString(R.string.not_saved);
      }
      String shown = text;
      runOnUiThread(() -> Toast.makeText(MainActivity.this, shown, Toast.LENGTH_LONG).show());
    }
  }

  private void write(String name, String mime, byte[] bytes) throws IOException {
    ContentValues v = new ContentValues();
    v.put(MediaStore.Downloads.DISPLAY_NAME, name);
    if (mime != null && !mime.isEmpty()) v.put(MediaStore.Downloads.MIME_TYPE, mime);
    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
    if (uri == null) throw new IOException("no place for it");
    try (OutputStream out = getContentResolver().openOutputStream(uri)) {
      if (out == null) throw new IOException("no place for it");
      out.write(bytes);
    }
  }

  /** While the phone sleeps, Android cuts the network of apps that aren't exempt from its battery saving. */
  @SuppressWarnings("BatteryLife")
  private void askForBattery() {
    if (getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName())) return;
    try {
      startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())));
    } catch (ActivityNotFoundException e) {
      // some phones have no such question
    }
  }

  // ---------------------------------------------------------------- the app's own two screens

  private void showSetup() {
    EditText address = new EditText(this);
    address.setHint(R.string.setup_hint);
    address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
    address.setSingleLine(true);
    if (settings.origin() != null) address.setText(settings.origin());
    Button open = button(R.string.setup_open, () -> {
      String typed = address.getText().toString().trim();
      String origin = settings.originOf(typed.contains("://") ? typed : "https://" + typed);
      if (origin == null) address.setError(getString(R.string.setup_bad));
      else useComputer(origin, "/");
    });
    showMessage(text(R.string.setup_title, 24), text(R.string.setup_text, 16), address, open);
  }

  private void showUnreachable() {
    showMessage(text(R.string.unreachable, 16), button(R.string.retry, () -> openPage("/")), button(R.string.change, this::showSetup));
  }

  private void showMessage(View... views) {
    hideMessage();
    if (web != null) web.setVisibility(View.GONE);
    LinearLayout list = new LinearLayout(this);
    list.setOrientation(LinearLayout.VERTICAL);
    list.setGravity(Gravity.CENTER_VERTICAL);
    int space = Math.round(24 * getResources().getDisplayMetrics().density);
    list.setPadding(space, space, space, space);
    for (View v : views) {
      LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
      p.bottomMargin = space / 2;
      list.addView(v, p);
    }
    message = list;
    root.addView(list, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
  }

  private void hideMessage() {
    if (message != null) root.removeView(message);
    message = null;
  }

  private TextView text(int id, int size) {
    TextView t = new TextView(this);
    t.setText(id);
    t.setTextSize(size);
    return t;
  }

  private Button button(int id, Runnable action) {
    Button b = new Button(this);
    b.setText(id);
    b.setOnClickListener(v -> action.run());
    return b;
  }
}
