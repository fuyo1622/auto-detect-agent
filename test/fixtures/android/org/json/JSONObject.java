package org.json;

import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Only what a message is: an object whose texts are read by name. */
public class JSONObject {
  private static final Pattern TEXT = Pattern.compile("\"(\\w+)\":\"((?:[^\"\\\\]|\\\\.)*)\"");
  private final Map<String, String> texts = new HashMap<>();

  public JSONObject(String json) throws JSONException {
    if (!json.startsWith("{") || !json.endsWith("}")) throw new JSONException(json);
    for (Matcher m = TEXT.matcher(json); m.find(); ) texts.put(m.group(1), m.group(2).replace("\\n", "\n").replace("\\\"", "\"").replace("\\\\", "\\"));
  }

  public String optString(String name, String other) {
    return texts.getOrDefault(name, other);
  }
}
