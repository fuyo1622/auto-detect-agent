package android.content;

public class Intent {
  public String action;
  /** Where on the page it leads. */
  public String extra;

  public Intent(Context context, Class<?> target) {}

  public Intent setAction(String action) {
    this.action = action;
    return this;
  }

  public String getAction() {
    return action;
  }

  public Intent putExtra(String name, String value) {
    if (name.equals("path")) extra = value;
    return this;
  }

  public Intent addFlags(int flags) {
    return this;
  }
}
