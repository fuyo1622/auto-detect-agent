package android.app;

import android.content.Context;

public class Service extends Context {
  public volatile boolean ended;

  public void onCreate() {}

  public void onDestroy() {}

  public final void startForeground(int id, Notification n, int type) {
    getSystemService(NotificationManager.class).notify(id, n);
  }

  public final void stopForeground(int how) {}

  public final void stopSelf() {
    if (ended) return;
    ended = true;
    onDestroy();
  }
}
