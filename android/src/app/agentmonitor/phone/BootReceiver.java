package app.agentmonitor.phone;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** After the phone or the app was restarted: listen again, if notifications are on. */
public class BootReceiver extends BroadcastReceiver {
  @Override
  public void onReceive(Context context, Intent intent) {
    if (new Settings(context).token() != null) context.startForegroundService(new Intent(context, PushService.class));
  }
}
