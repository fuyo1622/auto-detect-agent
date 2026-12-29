package android.content;

import android.app.AlarmManager;
import android.app.NotificationManager;
import android.net.ConnectivityManager;
import java.lang.reflect.Field;
import java.lang.reflect.Proxy;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

public class Context {
  private static final Map<String, Object> SAVED = new ConcurrentHashMap<>();
  public static final SharedPreferences PREFS = prefs();

  public SharedPreferences getSharedPreferences(String name, int mode) {
    return PREFS;
  }

  public <T> T getSystemService(Class<T> type) {
    if (type == NotificationManager.class) return type.cast(new NotificationManager());
    if (type == ConnectivityManager.class) return type.cast(new ConnectivityManager());
    if (type == AlarmManager.class) return type.cast(new AlarmManager());
    throw new IllegalArgumentException(type.getName());
  }

  /** The name of the text instead of the text. */
  public final String getString(int id) {
    try {
      for (Field f : Class.forName("app.agentmonitor.phone.R$string").getFields()) if (f.getInt(null) == id) return f.getName();
    } catch (ReflectiveOperationException e) {
      throw new IllegalStateException(e);
    }
    throw new IllegalArgumentException("no text " + id);
  }

  private static SharedPreferences prefs() {
    ClassLoader loader = Context.class.getClassLoader();
    Object[] editor = new Object[1];
    editor[0] = Proxy.newProxyInstance(loader, new Class<?>[] {SharedPreferences.Editor.class}, (p, method, a) -> {
      if (method.getName().equals("apply")) return null;
      if (method.getName().equals("remove") || a[1] == null) SAVED.remove((String) a[0]);
      else SAVED.put((String) a[0], a[1]);
      return p;
    });
    return (SharedPreferences) Proxy.newProxyInstance(loader, new Class<?>[] {SharedPreferences.class}, (p, method, a) ->
        method.getName().equals("edit") ? editor[0] : SAVED.getOrDefault((String) a[0], a[1]));
  }
}
