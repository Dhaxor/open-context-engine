package com.opencontextengine.trace;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONObject;

// Single session, short-lived credentials held only in process memory.
// The QR payload is never a URL to open. Only these four fixed POST routes
// exist and each reply is bounded, including replies to one-time decisions.
final class Phone {
  static final class Closed extends IOException {}

  static final class Changed extends IOException {}

  static final class Invalid extends IOException {}

  private static final Pattern LINK =
      Pattern.compile(
          "(http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}|https://(?:[a-z0-9](?:[a-z0-9.-]{0,185}[a-z0-9])?|\\[[0-9a-f:]+\\])(?::[1-9][0-9]{0,4})?)/#invite=([a-zA-Z0-9_-]{43})");
  final String origin;
  private String invite;
  private String key;
  private String ticket;
  private boolean closed;

  Phone(String text) throws Invalid {
    if (text == null || text.length() > 272) throw new Invalid();
    Matcher match = LINK.matcher(text.trim());
    if (!match.matches()) throw new Invalid();
    origin = match.group(1);
    invite = match.group(2);
    try {
      URI uri = URI.create(origin);
      if (uri.getPort() > 65535 || uri.getHost() == null || origin.contains(".."))
        throw new Invalid();
    } catch (IllegalArgumentException e) {
      throw new Invalid();
    }
  }

  static final class State {
    final boolean active, monitor, desktop, edits, answers;
    final long duration;
    final String code, phase, answer;
    final int calls, changes, turn, failed;
    final long tokens;
    final JSONObject edit, work;
    final String[] activity;

    // optInt/optLong also coerce strings, truncate fractions and wrap large values.
    // Accept only integral JSON numbers that are safe to add and render.
    private static long count(JSONObject r, String name, long limit) throws Invalid {
      Object value = r.opt(name);
      if (value == null) return 0;
      if (!(value instanceof Number)) throw new Invalid();
      Number n = (Number) value;
      if (n.longValue() < 0 || n.longValue() > limit || n.doubleValue() != n.longValue())
        throw new Invalid();
      return n.longValue();
    }

    private static int count(JSONObject r, String name) throws Invalid {
      return (int) count(r, name, 1_000_000_000);
    }

    State(JSONObject r, boolean joining) throws Exception {
      long now = count(r, "serverTime", 9_007_199_254_740_991L),
          until = count(r, "until", 9_007_199_254_740_991L);
      if (now <= 0 || until <= now || until - now > 3601000) throw new Invalid();
      duration = until - now;
      active = "active".equals(r.optString("state"));
      code = r.optString("code", "");
      if (joining || !active) {
        if (active
            || r.has("edit")
            || r.has("answer")
            || r.has("work")
            || (!joining && (!"pending".equals(r.optString("state")) || r.has("key"))))
          throw new Invalid();
        if (!code.matches("[0-9]{6}")) throw new Invalid();
      }
      if (active
          && (joining || !r.has("turn") || !r.has("answers") || !r.has("edits") || r.has("key")))
        throw new Invalid();
      phase = r.optString("phase", "");
      monitor = active && r.optBoolean("monitor");
      desktop = active && r.optBoolean("desktop");
      edits = active && r.getBoolean("edits");
      answers = active && r.getBoolean("answers");
      calls = count(r, "tools");
      failed = count(r, "failed");
      changes = count(r, "changes");
      turn = count(r, "turn");
      tokens = count(r, "input", 1_000_000_000_000L) + count(r, "output", 1_000_000_000_000L);
      edit = r.optJSONObject("edit");
      work = r.optJSONObject("work");
      if (work != null) {
        count(work, "passed");
        count(work, "failed");
      }
      answer = r.optString("answer", "");
      if ((monitor && (answers || edits)) || (!answers && !answer.isEmpty())) throw new Invalid();
      if (edit != null
          && (!edits
              || !edit.getString("ticket").matches("[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
              || edit.getString("path").isEmpty()
              || edit.getString("before").isEmpty()
              || !edit.has("after")
              || edit.getLong("until") <= now)) throw new Invalid();
      org.json.JSONArray lines = r.optJSONArray("activity");
      activity = new String[lines == null ? 0 : Math.min(10, lines.length())];
      for (int i = 0; i < activity.length; i++) activity[i] = lines.getString(i);
    }

    boolean needsReview() {
      return desktop || edit != null || (work != null && work.optBoolean("needsReview"));
    }

    String stage() {
      return work == null ? "" : work.optString("stage");
    }

    String headline() {
      if (!active) return "Compare codes";
      if (edit != null) return "Review one edit";
      if (needsReview()) return "Open Studio to review";
      switch (stage()) {
        case "ready":
          return "Ready for review";
        case "checking":
          return "Running checks";
        case "repairing":
          return "Repairing a failure";
        case "blocked":
          return "Needs attention";
        case "cancelled":
          return "Task cancelled";
        case "paused":
          return "Task paused";
        case "queued":
          return "Waiting to start";
      }
      if (work != null) return "Working";
      switch (phase) {
        case "idle":
          return "Up to date";
        case "interrupted":
          return "Interrupted";
        case "thinking":
          return "Thinking";
        default:
          return "Working";
      }
    }

    String noticeIdentity() {
      String text = notice();
      return text.isEmpty() ? "" : turn + ":" + text;
    }

    String notice() {
      if (!active) return "";
      if (needsReview()) return "A decision is waiting in Trace.";
      if ("blocked".equals(stage())) return "A task needs attention.";
      if ("ready".equals(stage())) return "Task checks are ready for review.";
      if ("paused".equals(stage())) return "A task is paused.";
      return work == null && phase.equals("idle") && turn > 0 ? "The current turn finished." : "";
    }
  }

  synchronized State join() throws Exception {
    if (invite == null || closed) throw new Closed();
    String once = invite;
    invite = null;
    JSONObject reply =
        post("join", new JSONObject().put("device", "Trace on Android").put("invite", once));
    State state = new State(reply, true);
    if (!reply.getString("key").matches("[a-zA-Z0-9_-]{43}")) throw new Invalid();
    key = reply.getString("key");
    return state;
  }

  synchronized State read() throws Exception {
    return result("state", new JSONObject());
  }

  synchronized State decide(String value, boolean allow) throws Exception {
    if (ticket == null || !ticket.equals(value)) throw new Changed();
    return result(
        "decide", new JSONObject().put("ticket", value).put("decision", allow ? "allow" : "deny"));
  }

  private State result(String route, JSONObject args) throws Exception {
    if (closed || key == null) throw new Closed();
    ticket = null;
    State fresh = new State(post(route, args), false);
    if (fresh.edit != null) ticket = fresh.edit.getString("ticket");
    return fresh;
  }

  synchronized void leave() {
    closed = true;
    ticket = invite = null;
    if (key != null)
      try {
        post("leave", new JSONObject());
      } catch (Exception ignored) {
      }
    key = null;
  }

  private JSONObject post(String route, JSONObject args) throws Exception {
    HttpURLConnection c = (HttpURLConnection) new URL(origin + "/" + route).openConnection();
    c.setRequestMethod("POST");
    c.setUseCaches(false);
    c.setInstanceFollowRedirects(false);
    c.setDoOutput(true);
    c.setConnectTimeout(5000);
    c.setReadTimeout(6000);
    c.setRequestProperty("Origin", origin);
    c.setRequestProperty("Content-Type", "application/json");
    if (key != null) c.setRequestProperty("Authorization", "Bearer " + key);
    byte[] bytes = args.toString().getBytes(StandardCharsets.UTF_8);
    c.setFixedLengthStreamingMode(bytes.length);
    try {
      try (OutputStream stream = c.getOutputStream()) {
        stream.write(bytes);
      }
      int code = c.getResponseCode();
      if (code == 401 || code == 403) {
        closed = true;
        key = null;
        throw new Closed();
      }
      if (code == 409) throw new Changed();
      if (code != 200 || !"application/json".equals(c.getContentType())) throw new Invalid();
      try (InputStream input = c.getInputStream();
          ByteArrayOutputStream all = new ByteArrayOutputStream()) {
        byte[] buffer = new byte[4096];
        int read;
        while ((read = input.read(buffer)) != -1) {
          if (all.size() + read > 131072) throw new Invalid();
          all.write(buffer, 0, read);
        }
        return new JSONObject(all.toString("UTF-8"));
      }
    } finally {
      c.disconnect();
    }
  }
}
