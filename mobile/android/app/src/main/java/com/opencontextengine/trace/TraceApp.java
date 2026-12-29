package com.opencontextengine.trace;

import android.app.*;
import android.content.*;
import android.os.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// Only the main thread owns pairing state. One IO worker serializes calls on
// the wire. Superseded callbacks cannot repaint a new device's session.
public final class TraceApp extends Application {
  final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService io = Executors.newSingleThreadExecutor();
  private final Runnable poll = () -> request("state", null, false);
  Phone phone;
  Phone.State state;
  long expires;
  long deadline;
  boolean pending, deciding;
  String issue = "";
  String message = "";
  private String lastNotice = "";
  private Runnable listener;
  Monitor service;

  void observe(Runnable draw) {
    listener = draw;
    if (draw == null) {
      if (service == null) main.removeCallbacks(poll);
      else later(0);
      return;
    }
    if (service != null) service.dismiss();
    paint();
    if (phone != null) later(0);
  }

  void connect(Phone approved) {
    if (phone != null) return;
    phone = approved;
    state = null;
    issue = message = "";
    deadline = SystemClock.elapsedRealtime() + 15000;
    request("join", null, false);
  }

  void decide(String ticket, boolean allow) {
    if (deciding
        || state == null
        || state.edit == null
        || !ticket.equals(state.edit.optString("ticket"))
        || !issue.isEmpty()) return;
    if (pending) {
      // Keep this ticket: if a refresh changed the proposal, discard the tap.
      Phone original = phone;
      main.postDelayed(
          () -> {
            if (original == phone && listener != null) decide(ticket, allow);
          },
          100);
    } else request("decide", ticket, allow);
  }

  void startMonitoring() {
    if (state != null && state.monitor && service == null)
      startForegroundService(new Intent(this, Monitor.class));
  }

  void stopMonitoring() {
    if (service != null) stopService(new Intent(this, Monitor.class));
  }

  void leave(String note) {
    main.removeCallbacks(poll);
    stopMonitoring();
    Phone old = phone;
    phone = null;
    pending = deciding = false;
    state = null;
    message = note;
    issue = "";
    lastNotice = "";
    deadline = expires = 0;
    if (old != null) io.execute(old::leave);
    paint();
  }

  void paint() {
    if (listener != null) listener.run();
  }

  void later(long ms) {
    main.removeCallbacks(poll);
    if (phone != null && (listener != null || service != null)) main.postDelayed(poll, ms);
  }

  private void request(String op, String ticket, boolean allow) {
    final Phone client = phone;
    if (client == null || pending) return;
    if (SystemClock.elapsedRealtime() >= deadline) {
      leave("Access expired. Request a new link from Studio.");
      return;
    }
    main.removeCallbacks(poll);
    pending = true;
    deciding = "decide".equals(op);
    if (deciding || state == null) paint();
    io.execute(
        () -> {
          try {
            Phone.State fresh;
            if ("join".equals(op)) fresh = client.join();
            else if ("decide".equals(op)) fresh = client.decide(ticket, allow);
            else fresh = client.read();
            main.post(
                () -> {
                  if (phone != client) return;
                  boolean decision = deciding;
                  pending = deciding = false;
                  state = fresh;
                  issue = "";
                  if (decision) message = "Decision received";
                  if (fresh.edit != null) message = "";
                  long now = SystemClock.elapsedRealtime();
                  expires = now + fresh.duration;
                  deadline = fresh.monitor ? expires : Math.min(expires, now + 25000);
                  String next = fresh.noticeIdentity();
                  if (!fresh.monitor) stopMonitoring();
                  else if (service != null)
                    service.update(fresh.notice(), listener == null, !next.equals(lastNotice));
                  lastNotice = next;
                  paint();
                  later(Math.min(fresh.duration, listener == null ? 10000 : 2200));
                });
          } catch (Exception error) {
            main.post(
                () -> {
                  if (phone != client) return;
                  if ("join".equals(op)
                      || error instanceof Phone.Closed
                      || error instanceof Phone.Invalid) {
                    leave("Access ended or the link is invalid. Pair again in Studio.");
                    return;
                  }
                  if (deciding)
                    message =
                        error instanceof Phone.Changed
                            ? "The file changed. Review it on your computer."
                            : "Decision unconfirmed. Check Studio before retrying.";
                  pending = deciding = false;
                  // Discard the old state to avoid showing stale approvals while offline.
                  state = null;
                  issue = "Reconnecting… Decisions are unavailable.";
                  paint();
                  later(error instanceof Phone.Changed ? 0 : 3500);
                });
          }
        });
  }
}
