import android.app.NotificationManager;
import android.app.AlarmManager;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.os.SystemClock;
import app.agentmonitor.phone.PushService;
import java.io.BufferedReader;
import java.io.InputStreamReader;

/**
 * Runs the Android app's own PushService in plain Java, for test/live/android.mjs. Only Android itself is a stand-in
 * (the classes next to this one). Takes one command per line, and prints what the phone would show.
 */
public class Phone {
  public static void main(String[] args) throws Exception {
    Context.PREFS.edit().putString("origin", args[0]).apply();
    PushService service = null;
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
    for (String line = in.readLine(); line != null; line = in.readLine()) {
      String[] c = line.split(" ", 2);
      switch (c[0]) {
        case "token" -> Context.PREFS.edit().putString("token", c[1]).apply();
        case "start" -> { // also when it runs already, like opening the app does
          if (service == null || service.ended) {
            service = new PushService();
            service.onCreate();
          }
          service.onStartCommand(c.length > 1 ? new Intent(service, PushService.class).setAction(c[1]) : null, 0, 1);
        }
        case "stop" -> service.stopSelf();
        case "network" -> ConnectivityManager.callback.onAvailable(null);
        case "asleep" -> SystemClock.asleep += Long.parseLong(c[1]);
        case "state" -> say("STATE", "token=" + Context.PREFS.getString("token", null) + " alarm=" + (AlarmManager.next != null) + " stopped=" + service.ended);
        default -> throw new IllegalArgumentException(line);
      }
      say("OK", c[0]);
    }
    System.exit(0);
  }

  public static synchronized void say(String what, String text) {
    System.out.println(what + " " + text.replace("\n", "\\n"));
  }
}
