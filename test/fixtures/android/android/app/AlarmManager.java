package android.app;

public class AlarmManager {
  public static volatile PendingIntent next;

  public void setAndAllowWhileIdle(int type, long at, PendingIntent what) {
    next = what;
  }

  public void cancel(PendingIntent what) {
    next = null;
  }
}
