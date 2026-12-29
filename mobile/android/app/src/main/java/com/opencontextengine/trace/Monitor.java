package com.opencontextengine.trace;

import android.Manifest;
import android.app.*;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.IBinder;

public final class Monitor extends Service {
  private TraceApp app;
  private NotificationManager manager;
  private static final String WATCH = "trace.watch", EVENTS = "trace.attention";

  private Notification note(String channel, String title, String body) {
    Intent open =
        new Intent(this, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
    PendingIntent tap =
        PendingIntent.getActivity(
            this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    Notification.Builder builder =
        new Notification.Builder(this, channel)
            .setContentTitle(title)
            .setContentText(body)
            .setSmallIcon(R.drawable.mark)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(tap)
            .setOnlyAlertOnce(channel.equals(WATCH))
            .setAutoCancel(channel.equals(EVENTS));
    if (WATCH.equals(channel)) {
      Intent stop = new Intent(this, Monitor.class).setAction("trace.stop");
      builder.addAction(
          new Notification.Action.Builder(
                  null,
                  "Disconnect",
                  PendingIntent.getService(this, 1, stop, PendingIntent.FLAG_IMMUTABLE))
              .build());
    }
    return builder.build();
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int id) {
    app = (TraceApp) getApplication();
    manager = getSystemService(NotificationManager.class);
    manager.createNotificationChannel(
        new NotificationChannel(WATCH, "Session monitoring", NotificationManager.IMPORTANCE_LOW));
    manager.createNotificationChannel(
        new NotificationChannel(
            EVENTS, "Decisions and results", NotificationManager.IMPORTANCE_DEFAULT));
    startForeground(6, note(WATCH, "Following Trace", "Progress only · ends automatically"));
    if (intent != null && "trace.stop".equals(intent.getAction())) {
      app.leave("Disconnected");
      stopSelf();
    } else if (app.state == null || !app.state.monitor || app.phone == null) {
      stopSelf();
    } else {
      app.service = this;
      app.paint();
      app.later(0);
    }
    return START_NOT_STICKY;
  }

  void dismiss() {
    manager.cancel(7);
  }

  void update(String notice, boolean hidden, boolean changed) {
    if (!manager.areNotificationsEnabled()
        || (Build.VERSION.SDK_INT >= 33
            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED)) {
      stopSelf();
      return;
    }
    if (!changed) return;
    if (!hidden || notice.isEmpty()) {
      dismiss();
      return;
    }
    try {
      manager.notify(7, note(EVENTS, "Trace", notice));
    } catch (SecurityException revoked) {
      stopSelf();
    }
  }

  @Override
  public void onTimeout(int id, int type) {
    stopSelf();
  }

  @Override
  public void onDestroy() {
    if (app != null && app.service == this) {
      app.service = null;
      if (manager != null) manager.cancel(7);
      app.paint();
    }
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }
}
