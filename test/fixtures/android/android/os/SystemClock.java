package android.os;

public class SystemClock {
  /** Time the phone has slept, set by the test. */
  public static volatile long asleep;

  public static long elapsedRealtime() {
    return System.nanoTime() / 1_000_000 + asleep;
  }
}
