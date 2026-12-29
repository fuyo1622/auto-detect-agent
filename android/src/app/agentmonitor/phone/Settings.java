package app.agentmonitor.phone;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.net.Uri;

/** What the app remembers, in its private storage: the PC's address, and while notifications are on, the phone's access. */
final class Settings {
  private final Context context;
  private final SharedPreferences prefs;

  Settings(Context context) {
    this.context = context;
    prefs = context.getSharedPreferences("app", Context.MODE_PRIVATE);
  }

  /** Like https://my-pc.example.ts.net, without a slash at the end. */
  String origin() {
    return prefs.getString("origin", null);
  }

  void setOrigin(String origin) {
    prefs.edit().putString("origin", origin).remove("token").remove("last").apply();
  }

  String token() {
    return prefs.getString("token", null);
  }

  void setToken(String token) {
    prefs.edit().putString("token", token).apply();
  }

  /** The number of the last message, so that the PC sends only what came after it. */
  String last() {
    return prefs.getString("last", null);
  }

  void setLast(String id) {
    prefs.edit().putString("last", id).apply();
  }

  boolean asked() {
    return prefs.getBoolean("asked", false);
  }

  void setAsked() {
    prefs.edit().putBoolean("asked", true).apply();
  }

  /** The origin of an address, or null if the app must not open it. Only test builds may go without https. */
  String originOf(String address) {
    Uri uri = Uri.parse(address.trim());
    String host = uri.getHost();
    boolean test = (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    boolean allowed = "https".equals(uri.getScheme()) || (test && "http".equals(uri.getScheme()));
    if (!allowed || host == null || host.isEmpty() || uri.getUserInfo() != null) return null;
    return uri.getScheme() + "://" + host + (uri.getPort() == -1 ? "" : ":" + uri.getPort());
  }
}
