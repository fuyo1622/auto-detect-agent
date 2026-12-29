package android.app;

public class NotificationManager {
  public void createNotificationChannel(NotificationChannel channel) {}

  public void notify(int id, Notification n) {
    show("ONGOING", n);
  }

  public void notify(String tag, int id, Notification n) {
    show("MESSAGE", n);
  }

  public void cancel(int id) {
    Notification none = new Notification();
    none.title = "gone";
    show("ONGOING", none);
  }

  private static void show(String what, Notification n) {
    try {
      Class.forName("Phone").getMethod("say", String.class, String.class).invoke(null, what, n.title + " | " + n.text + " | " + n.opens);
    } catch (ReflectiveOperationException e) {
      throw new IllegalStateException(e);
    }
  }
}
