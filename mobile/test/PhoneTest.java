package com.opencontextengine.trace;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.Collections;
import org.json.JSONObject;

// Invites travel on stdin. No logging, arguments or persistent test credentials.
public final class PhoneTest {
  static void check(boolean ok) {
    if (!ok) throw new AssertionError("Unexpected phone state");
  }

  public static void main(String[] args) throws Exception {
    String tail = "/#invite=" + String.join("", Collections.nCopies(43, "a"));
    for (String base :
        new String[] {
          "http://trace.invalid",
          "http://localhost:123",
          "https://account@host",
          "http://127.0.0.1:99999",
          "https://host/path",
          "https://host?user",
          "https://host:0",
          "https://host#fragment",
          "https://..bad",
          "file:///tmp/demo"
        }) {
      try {
        new Phone(base + tail);
        throw new AssertionError("Untrusted invitation");
      } catch (Phone.Invalid ok) {
      }
    }
    check(new Phone("https://trace.invalid" + tail).origin.equals("https://trace.invalid"));
    JSONObject payload =
        new JSONObject()
            .put("state", "active")
            .put("serverTime", 30)
            .put("until", 60)
            .put("turn", 1)
            .put("edits", false)
            .put("answers", false)
            .put("monitor", true)
            .put("phase", "idle");
    String first = new Phone.State(payload, false).noticeIdentity();
    check(!first.isEmpty() && first.equals(new Phone.State(payload, false).noticeIdentity()));
    check(!first.equals(new Phone.State(payload.put("turn", 2), false).noticeIdentity()));
    check(
        new Phone.State(
                    payload.put("input", 1_000_000_000_000L).put("output", 1_000_000_000_000L),
                    false)
                .tokens
            == 2_000_000_000_000L);
    for (String name :
        new String[] {"turn", "input", "output", "changes", "tools", "failed", "work"}) {
      for (Object bad : new Object[] {-1, 0.2, "1", Long.MAX_VALUE}) {
        JSONObject copy = new JSONObject(payload.toString());
        copy.put(name, name.equals("work") ? new JSONObject().put("passed", bad) : bad);
        try {
          new Phone.State(copy, false);
          throw new AssertionError("Accepted invalid count");
        } catch (Phone.Invalid ok) {
        }
      }
    }
    // Exercise the application decoder, both camera polarities and a non-QR frame.
    String text = "https://trace.invalid" + tail;
    com.google.zxing.common.BitMatrix bitmap =
        new com.google.zxing.qrcode.QRCodeWriter()
            .encode(text, com.google.zxing.BarcodeFormat.QR_CODE, 420, 420);
    byte[] y = new byte[420 * 420];
    check(QrCode.read(y, 420, 420) == null);
    for (int i = 0; i < y.length; i++) y[i] = bitmap.get(i % 420, i / 420) ? 0 : (byte) 255;
    check(text.equals(QrCode.read(y, 420, 420)));
    for (int i = 0; i < y.length; i++) y[i] = (byte) (~y[i]);
    check(text.equals(QrCode.read(y, 420, 420)));
    BufferedReader input =
        new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    for (int i = 0; i < 5; i++) {
      Phone phone = new Phone(input.readLine());
      if (i >= 3) {
        try {
          phone.join();
          throw new AssertionError("Accepted redirect or oversized response");
        } catch (Phone.Invalid ok) {
        }
        continue;
      }
      Phone.State joined = phone.join();
      check(joined.code.matches("[0-9]{6}"));
      check(!joined.active);
      System.out.println("joined");
      check("continue".equals(input.readLine()));
      Phone.State live = phone.read();
      check(live.active && live.turn == 5);
      if (i == 0) {
        check(live.edits && !live.monitor && live.edit != null);
        check(live.notice().contains("decision"));
        check("value=2".equals(live.edit.getString("after")));
        String ticket = live.edit.getString("ticket");
        Phone.State approved = phone.decide(ticket, true);
        check(approved.edit == null && !approved.desktop);
        try {
          phone.decide(ticket, true);
          throw new AssertionError("Replay succeeded");
        } catch (Phone.Changed ok) {
        }
      } else if (i == 1) {
        check(live.monitor && live.edit == null && !live.edits && !live.answers);
        check("Ready for review".equals(live.headline()) && live.work.getInt("passed") == 2);
        check(live.notice().contains("checks"));
      } else {
        check("value=2".equals(live.edit.getString("after")));
        try {
          phone.decide(live.edit.getString("ticket"), true);
          throw new AssertionError("Stale edit succeeded");
        } catch (Phone.Changed ok) {
        }
      }
      phone.leave();
      System.out.println("left");
    }
    System.out.println("passed");
  }
}
