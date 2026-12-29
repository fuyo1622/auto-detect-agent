package android.app;

import android.content.Context;
import android.content.Intent;

public class PendingIntent {
  public final Intent intent;

  private PendingIntent(Intent intent) {
    this.intent = intent;
  }

  public static PendingIntent getActivity(Context context, int request, Intent intent, int flags) {
    return new PendingIntent(intent);
  }

  public static PendingIntent getForegroundService(Context context, int request, Intent intent, int flags) {
    return new PendingIntent(intent);
  }
}
