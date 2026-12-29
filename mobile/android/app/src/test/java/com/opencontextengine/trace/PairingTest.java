package com.opencontextengine.trace;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.Manifest;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.pm.PackageManager;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlertDialog;
import org.robolectric.shadows.ShadowToast;

/** No Studio listener, camera or clipboard. Never sends the synthetic invitation. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = {26, 36})
public class PairingTest {
  private static final String ORIGIN = "https://review.example.invalid";
  private static final String LINK = ORIGIN + "/#invite=" + "a".repeat(43);

  private static <T extends View> T find(View v, Class<T> type, String label) {
    if (type.isInstance(v) && (label == null || label.contentEquals(((TextView) v).getText())))
      return type.cast(v);
    if (v instanceof ViewGroup) {
      ViewGroup group = (ViewGroup) v;
      for (int i = 0; i < group.getChildCount(); i++) {
        T hit = find(group.getChildAt(i), type, label);
        if (hit != null) return hit;
      }
    }
    return null;
  }

  private static JSONObject active(boolean edits) throws Exception {
    return new JSONObject()
        .put("serverTime", 1000)
        .put("until", 91000)
        .put("state", "active")
        .put("phase", "running")
        .put("edits", edits)
        .put("answers", false)
        .put("tools", 5)
        .put("turn", 2);
  }

  // Install an in-memory status only after onStart. No join, listener, or network request.
  private static TraceApp display(MainActivity screen, JSONObject status) throws Exception {
    TraceApp app = (TraceApp) screen.getApplication();
    app.phone = new Phone(LINK);
    app.state = new Phone.State(status, false);
    app.deadline = app.expires = SystemClock.elapsedRealtime() + app.state.duration;
    app.paint();
    return app;
  }

  @Test
  public void monitorShowsCheckOutcomesWithoutReplyOrApprovalActions() throws Exception {
    try (var session = Robolectric.buildActivity(MainActivity.class)) {
      MainActivity screen = session.setup().get();
      View root = screen.findViewById(android.R.id.content);
      JSONObject work = new JSONObject().put("stage", "blocked").put("passed", 7).put("failed", 2);
      TraceApp app = display(screen, active(false).put("monitor", true).put("work", work));
      assertNotNull(find(root, TextView.class, "Needs attention"));
      assertNotNull(find(root, TextView.class, "7 / 9"));
      assertNotNull(find(root, TextView.class, "Progress only · monitoring available"));
      assertNull(find(root, TextView.class, "Latest reply"));
      assertNull(find(root, Button.class, "Allow this edit"));
      assertNull(find(root, Button.class, "Decline"));
      assertTrue(find(root, Button.class, "Follow in background").isEnabled());
      assertNull(app.service);
      find(root, Button.class, "Disconnect").performClick();
      assertNull(app.phone);
      assertNull(find(root, TextView.class, "7 / 9"));
      assertNotNull(find(root, TextView.class, "Follow a session"));
    }
  }

  @Test
  public void replacingAnEditClosesItsPromptAndOfflineClearsCode() throws Exception {
    try (var session = Robolectric.buildActivity(MainActivity.class)) {
      MainActivity screen = session.setup().get();
      View root = screen.findViewById(android.R.id.content);
      String first = "d3588b19-d13c-43e5-8674-2ee335af8951";
      JSONObject edit =
          new JSONObject()
              .put("path", "orders.ts")
              .put("before", "total -= count")
              .put("after", "total += count")
              .put("ticket", first)
              .put("until", 30000);
      TraceApp app = display(screen, active(true).put("edit", edit));
      assertNotNull(find(root, TextView.class, "Review one edit"));
      assertNull(find(root, Button.class, "Follow in background"));
      assertEquals(
          View.TEXT_DIRECTION_LTR, find(root, TextView.class, "total += count").getTextDirection());
      find(root, Button.class, "Allow this edit").performClick();
      AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
      assertTrue(dialog.isShowing());
      assertEquals(
          "orders.ts", ((TextView) dialog.findViewById(android.R.id.message)).getText().toString());
      assertFalse(app.deciding);
      JSONObject next =
          new JSONObject(edit.toString())
              .put("ticket", "9be3ae0d-b982-4f1a-ae39-8cbe7dbe4920")
              .put("path", "refunds.ts")
              .put("after", "");
      app.state = new Phone.State(active(true).put("edit", next), false);
      app.paint();
      assertFalse(dialog.isShowing());
      assertNull(find(root, TextView.class, "orders.ts"));
      assertNotNull(find(root, TextView.class, "(remove selected text)"));
      app.decide(first, true);
      assertFalse(app.pending);
      find(root, Button.class, "Allow this edit").performClick();
      AlertDialog retry = ShadowAlertDialog.getLatestAlertDialog();
      assertTrue(retry.isShowing());
      app.state = null;
      app.issue = "Reconnecting… Decisions are unavailable.";
      app.paint();
      assertFalse(retry.isShowing());
      assertNull(find(root, TextView.class, "refunds.ts"));
      assertNull(find(root, Button.class, "Allow this edit"));
      assertNotNull(find(root, TextView.class, "Connection lost"));
      assertFalse(app.pending);
    }
  }

  @Test
  public void compareDigitsAreRemovedAfterAccessExpiresWhileAway() throws Exception {
    try (var session = Robolectric.buildActivity(MainActivity.class)) {
      MainActivity screen = session.setup().get();
      View root = screen.findViewById(android.R.id.content);
      JSONObject waiting =
          new JSONObject()
              .put("serverTime", 1000)
              .put("until", 30000)
              .put("state", "pending")
              .put("code", "007520");
      TraceApp app = display(screen, waiting);
      TextView digits = find(root, TextView.class, "007  520");
      assertNotNull(digits);
      assertEquals("0 0 7 5 2 0", digits.getContentDescription().toString());
      assertNull(find(root, Button.class, "Allow this edit"));
      session.pause().stop();
      app.deadline = SystemClock.elapsedRealtime();
      session.restart().start().resume().visible();
      assertNull(app.phone);
      assertNull(find(root, TextView.class, "007  520"));
      assertNotNull(find(root, TextView.class, "Follow a session"));
    }
  }

  @Test
  public void firstLaunchAndCameraDenialAllowManualPairing() {
    try (var session = Robolectric.buildActivity(MainActivity.class)) {
      MainActivity screen = session.setup().get();
      View root = screen.findViewById(android.R.id.content);
      assertNotEquals(
          0, screen.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE);
      assertNotNull(find(root, TextView.class, "Follow a session"));
      assertTrue(find(root, Button.class, "Scan QR code").isEnabled());
      assertNull(find(root, Button.class, "Disconnect"));
      assertNull(ShadowAlertDialog.getLatestAlertDialog());

      screen.onRequestPermissionsResult(
          1,
          new String[] {Manifest.permission.CAMERA},
          new int[] {PackageManager.PERMISSION_DENIED});
      assertEquals(
          "Camera access is off. Paste the link instead.", ShadowToast.getTextOfLatestToast());
      EditText field = find(root, EditText.class, null);
      assertFalse(field.isSaveEnabled());
      field.setText("https://example.invalid/not-a-pairing-link");
      find(root, Button.class, "Review link").performClick();
      assertEquals("This is not a Studio invitation.", ShadowToast.getTextOfLatestToast());
      assertEquals("", field.getText().toString());
      assertNull(((TraceApp) screen.getApplication()).phone);
    }
  }

  @Test
  @Config(qualifiers = "ldrtl")
  public void linkIsReviewedLocallyAndCancelledOnBackground() {
    try (var session = Robolectric.buildActivity(MainActivity.class)) {
      MainActivity screen = session.setup().get();
      View root = screen.findViewById(android.R.id.content);
      EditText field = find(root, EditText.class, null);
      Button review = find(root, Button.class, "Review link");
      field.setText(LINK);
      review.performClick();
      AlertDialog prompt = ShadowAlertDialog.getLatestAlertDialog();
      assertTrue(prompt.isShowing());
      assertNotEquals(
          0, prompt.getWindow().getAttributes().flags & WindowManager.LayoutParams.FLAG_SECURE);
      TextView message = prompt.findViewById(android.R.id.message);
      assertTrue(message.getText().toString().startsWith(ORIGIN + "\n"));
      assertFalse(message.getText().toString().contains("#invite"));
      shadowOf(Looper.getMainLooper()).idle();
      assertEquals(View.TEXT_DIRECTION_LTR, message.getTextDirection());
      assertEquals("", field.getText().toString());
      assertNull(((TraceApp) screen.getApplication()).phone);
      prompt.getButton(DialogInterface.BUTTON_NEGATIVE).performClick();
      shadowOf(Looper.getMainLooper()).idle();
      assertFalse(prompt.isShowing());

      field.setText(LINK);
      review.performClick();
      AlertDialog second = ShadowAlertDialog.getLatestAlertDialog();
      assertTrue(second.isShowing());
      session.pause().stop();
      assertFalse(second.isShowing());
      session.restart().start().resume().visible();
      assertNull(((TraceApp) screen.getApplication()).phone);
      assertEquals("", find(root, EditText.class, null).getText().toString());
    }
  }
}
