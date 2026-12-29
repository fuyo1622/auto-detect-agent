package android.app;

import android.content.Context;

public class Notification {
  CharSequence title;
  CharSequence text;
  String opens;

  public static class Style {}

  public static class BigTextStyle extends Style {
    public BigTextStyle bigText(CharSequence text) {
      return this;
    }
  }

  public static class Builder {
    private final Notification n = new Notification();

    public Builder(Context context, String channel) {}

    public Builder setSmallIcon(int icon) {
      return this;
    }

    public Builder setContentTitle(CharSequence title) {
      n.title = title;
      return this;
    }

    public Builder setContentText(CharSequence text) {
      n.text = text;
      return this;
    }

    public Builder setStyle(Style style) {
      return this;
    }

    public Builder setContentIntent(PendingIntent intent) {
      n.opens = intent.intent.extra;
      return this;
    }

    public Builder setOngoing(boolean on) {
      return this;
    }

    public Builder setAutoCancel(boolean on) {
      return this;
    }

    public Builder setGroup(String key) {
      return this;
    }

    public Builder setGroupSummary(boolean on) {
      n.title = "heading";
      return this;
    }

    public Builder setGroupAlertBehavior(int how) {
      return this;
    }

    public Notification build() {
      return n;
    }
  }
}
