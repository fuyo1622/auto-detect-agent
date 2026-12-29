package android.net;

public class ConnectivityManager {
  public static volatile NetworkCallback callback;

  public static class NetworkCallback {
    public void onAvailable(Network network) {}
  }

  /** Like Android: tells at once about the network there is. */
  public void registerDefaultNetworkCallback(NetworkCallback c) {
    callback = c;
    new Thread(() -> c.onAvailable(null)).start();
  }

  public void unregisterNetworkCallback(NetworkCallback c) {
    callback = null;
  }
}
