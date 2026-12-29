package app.agentmonitor.phone;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Notifications without a push service in between: a connection to the user's own PC that stays open. The PC tests it
 * every two minutes, and sends again what was missed when it breaks (Last-Event-ID).
 */
public class PushService extends Service {
  private static final String MESSAGES = "messages";
  private static final String CONNECTION = "connection";
  private static final int ONGOING = 1;
  private static final int MESSAGE = 2;
  private static final int HEADING = 3;
  private static final int SILENCE_MS = 5 * 60_000;
  private static final long FIRST_WAIT_MS = 5_000;
  private static final long LAST_WAIT_MS = 5 * 60_000;
  private static final String CHECK = "check";
  private static final long CHECK_MS = 15 * 60_000;

  private final Object pause = new Object();
  /** Connect without waiting. Guarded by pause. */
  private boolean hurry;
  private NotificationManager notifications;
  private ConnectivityManager network;
  private Thread worker;
  private volatile boolean stopped;
  private volatile HttpURLConnection connection;
  /** When the PC last said something, in time that also counts while the phone sleeps. */
  private volatile long heardAt;

  /** A connection made over the network from before would only be noticed as broken after minutes. */
  private final ConnectivityManager.NetworkCallback onNetwork = new ConnectivityManager.NetworkCallback() {
    @Override
    public void onAvailable(Network n) {
      again();
    }
  };

  @Override
  public void onCreate() {
    notifications = getSystemService(NotificationManager.class);
    NotificationChannel messages = new NotificationChannel(MESSAGES, getString(R.string.channel_messages), NotificationManager.IMPORTANCE_HIGH);
    NotificationChannel ongoing = new NotificationChannel(CONNECTION, getString(R.string.channel_connection), NotificationManager.IMPORTANCE_MIN);
    ongoing.setShowBadge(false);
    notifications.createNotificationChannel(messages);
    notifications.createNotificationChannel(ongoing);
    network = getSystemService(ConnectivityManager.class);
    network.registerDefaultNetworkCallback(onNetwork);
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    // Android wants this right after every start, also when the service stops itself again.
    try {
      if (Build.VERSION.SDK_INT >= 34) startForeground(ONGOING, ongoing(true), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
      else startForeground(ONGOING, ongoing(true));
    } catch (IllegalStateException e) { // restarted in the background by a phone that doesn't allow it: opening the app starts it again
      stopSelf();
      return START_NOT_STICKY;
    }
    if (new Settings(this).token() == null) {
      stopSelf();
      return START_NOT_STICKY;
    }
    checkLater();
    if (worker == null) {
      worker = new Thread(this::run, "push");
      worker.start();
    } else if (intent == null || !CHECK.equals(intent.getAction()) || SystemClock.elapsedRealtime() - heardAt > SILENCE_MS) {
      again();
    }
    return START_STICKY;
  }

  /** The waits in here stand still while the phone sleeps, so an alarm looks after the connection too. */
  private void checkLater() {
    PendingIntent check = PendingIntent.getForegroundService(this, 0, new Intent(this, PushService.class).setAction(CHECK), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    AlarmManager alarms = getSystemService(AlarmManager.class);
    if (stopped) alarms.cancel(check);
    else alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_MS, check);
  }

  @Override
  public void onDestroy() {
    synchronized (pause) {
      stopped = true;
    }
    stopForeground(STOP_FOREGROUND_REMOVE);
    notifications.cancel(ONGOING); // if the loop has just shown it again, Android would keep it for good
    network.unregisterNetworkCallback(onNetwork);
    checkLater();
    again();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }

  /** Ends the connection or the pause, whichever it is: the loop then connects at once. */
  private void again() {
    synchronized (pause) {
      hurry = true;
      pause.notifyAll();
    }
    HttpURLConnection c = connection;
    if (c != null) new Thread(c::disconnect).start(); // Android ends an app that does this on its main thread
  }

  private void run() {
    long wait = FIRST_WAIT_MS;
    while (!stopped) {
      try {
        int status = listen();
        if (status == 401 || status == 409) { // unpaired, or turned off on the PC
          new Settings(this).setToken(null);
          stopSelf();
          return;
        }
        if (status == 200) wait = FIRST_WAIT_MS;
      } catch (IOException | RuntimeException e) {
        // The PC sleeps, or there is no network: below. The other kind comes from a connection that again() closes while it
        // is being made, and would end the app.
      }
      synchronized (pause) {
        if (!hurry && !stopped) {
          status(false);
          try {
            pause.wait(wait);
          } catch (InterruptedException e) {
            return;
          }
        }
        wait = hurry ? FIRST_WAIT_MS : Math.min(wait * 2, LAST_WAIT_MS);
        hurry = false;
      }
    }
  }

  /** Not once the service has ended: nothing would take the notification away again. */
  private void status(boolean connected) {
    synchronized (pause) {
      if (!stopped) notifications.notify(ONGOING, ongoing(connected));
    }
  }

  /** Listens until the connection ends. Returns the PC's answer. */
  private int listen() throws IOException {
    Settings settings = new Settings(this);
    String token = settings.token();
    if (token == null) return 401;
    HttpURLConnection c = (HttpURLConnection) new URL(settings.origin() + "/api/push/stream").openConnection();
    connection = c;
    try {
      c.setInstanceFollowRedirects(false);
      c.setConnectTimeout(20_000);
      c.setReadTimeout(SILENCE_MS);
      c.setRequestProperty("Accept", "text/event-stream");
      c.setRequestProperty("Authorization", "Bearer " + token);
      if (settings.last() != null) c.setRequestProperty("Last-Event-ID", settings.last());
      int status = c.getResponseCode();
      if (status != 200) return status;
      heardAt = SystemClock.elapsedRealtime();
      status(true);
      BufferedReader in = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8));
      String id = null;
      String data = null;
      try {
        for (String line = in.readLine(); line != null && !stopped; line = in.readLine()) {
          heardAt = SystemClock.elapsedRealtime();
          if (line.startsWith("id: ")) id = line.substring(4);
          else if (line.startsWith("data: ")) data = line.substring(6);
          else if (line.isEmpty() && data != null) {
            show(data);
            if (id != null) settings.setLast(id);
            data = null;
          }
        }
      } catch (IOException e) {
        // broken: it was connected, so the next try may come soon
      }
      return status;
    } finally {
      connection = null;
      c.disconnect();
    }
  }

  private Notification ongoing(boolean connected) {
    return new Notification.Builder(this, CONNECTION)
        .setSmallIcon(R.drawable.ic_badge)
        .setContentTitle(getString(connected ? R.string.listening : R.string.waiting))
        .setContentIntent(open("/", null, 0))
        .setOngoing(true)
        .build();
  }

  private void show(String data) {
    try {
      JSONObject m = new JSONObject(data);
      String tag = m.optString("tag", "");
      if (tag.isEmpty()) tag = "m" + System.currentTimeMillis();
      String path = m.optString("url", "/");
      PendingIntent intent = open(path, tag, tag.hashCode() | 1);
      notifications.notify(tag, MESSAGE, new Notification.Builder(this, MESSAGES)
          .setSmallIcon(R.drawable.ic_badge)
          .setContentTitle(m.optString("title", getString(R.string.app_name)))
          .setContentText(m.optString("body", ""))
          .setStyle(new Notification.BigTextStyle().bigText(m.optString("body", "")))
          .setContentIntent(intent)
          .setAutoCancel(true)
          .setGroup(MESSAGES)
          .build());
      heading(this, intent);
    } catch (JSONException e) {
      // not a message of ours
    }
  }

  /**
   * What Android shows several messages under. Without one of ours it makes its own, and a tap there only opens the app:
   * ours leads to the newest message.
   */
  private static void heading(Context context, PendingIntent newest) {
    context.getSystemService(NotificationManager.class).notify(HEADING, new Notification.Builder(context, MESSAGES)
        .setSmallIcon(R.drawable.ic_badge)
        .setContentIntent(newest)
        .setGroup(MESSAGES)
        .setGroupSummary(true)
        .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
        .build());
  }

  /** The message with this tag was opened: it goes, and the heading leads to the newest of the others or goes too. */
  static void opened(Context context, String tag) {
    NotificationManager notifications = context.getSystemService(NotificationManager.class);
    notifications.cancel(tag, MESSAGE);
    StatusBarNotification newest = null;
    for (StatusBarNotification n : notifications.getActiveNotifications()) {
      if (n.getId() == MESSAGE && !tag.equals(n.getTag()) && (newest == null || n.getPostTime() > newest.getPostTime())) newest = n;
    }
    if (newest == null) notifications.cancel(HEADING);
    else heading(context, newest.getNotification().contentIntent);
  }

  private PendingIntent open(String path, String tag, int request) {
    Intent intent = new Intent(this, MainActivity.class).putExtra(MainActivity.PATH, path).putExtra(MainActivity.TAG, tag).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    return PendingIntent.getActivity(this, request, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
  }
}
