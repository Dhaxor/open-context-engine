package com.opencontextengine.trace;

import static android.view.ViewGroup.LayoutParams.*;
import static com.opencontextengine.trace.R.color.*;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.*;
import android.os.*;
import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.util.Arrays;
import java.util.Objects;
import org.json.JSONObject;

/**
 * One time-limited connection. Repaint on content changes, leaving focus, the pending invitation
 * and the reader's scroll position alone during polls.
 */
public final class MainActivity extends Activity {
  private TraceApp app;
  private LinearLayout page;
  private ScrollView scroll;
  private AlertDialog popup;
  private Dialog scanner;
  private TextView time;
  private String visibleTicket = "";
  private Phone pendingPermission;
  private String lastPanel = "";
  private Phone connected;
  private int previous;
  private boolean painted;
  private boolean showing;

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    app = (TraceApp) getApplication();
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    scroll = new ScrollView(this);
    scroll.setFillViewport(true);
    scroll.setClipToPadding(false);
    scroll.setOnApplyWindowInsetsListener(
        (v, insets) -> {
          int edge = Math.max(0, (v.getWidth() - dp(600)) / 2);
          if (Build.VERSION.SDK_INT >= 30) {
            android.graphics.Insets safe =
                insets.getInsets(
                    WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout()
                        | WindowInsets.Type.ime());
            v.setPadding(
                Math.max(edge, safe.left), safe.top, Math.max(edge, safe.right), safe.bottom);
            return WindowInsets.CONSUMED;
          }
          v.setPadding(edge, 0, edge, 0);
          return insets;
        });
    if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
    page = column();
    page.setPadding(dp(24), dp(24), dp(24), dp(24));
    page.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
    scroll.addView(page, new ScrollView.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
    setContentView(scroll);
  }

  @Override
  protected void onStart() {
    super.onStart();
    showing = true;
    if (app.phone != null && SystemClock.elapsedRealtime() >= app.deadline)
      app.leave("Access expired. Pair again to continue.");
    app.observe(this::render);
  }

  @Override
  protected void onStop() {
    showing = false;
    app.observe(null);
    if (scanner != null) scanner.dismiss();
    if (popup != null) popup.dismiss();
    super.onStop();
  }

  private void render() {
    if (!showing) return;
    Phone.State s = app.state;
    String ticket = s != null && s.edit != null ? s.edit.optString("ticket") : "";
    String panel =
        app.phone == null
            ? "link"
            : s == null
                ? "connection"
                : !s.active ? "code" : ticket.isEmpty() ? "progress" : "edit";
    if (connected != app.phone || !visibleTicket.equals(ticket)) {
      if (popup != null) popup.dismiss();
      visibleTicket = ticket;
    }
    if (time != null) time.setText(remaining());
    int revision =
        Objects.hash(
            app.phone,
            app.issue,
            app.message,
            app.deciding,
            app.service,
            s == null
                ? null
                : Arrays.asList(
                    s.code,
                    s.phase,
                    s.headline(),
                    s.turn,
                    s.calls,
                    s.failed,
                    s.changes,
                    s.tokens,
                    s.work == null ? null : s.work.toString(),
                    s.edits,
                    s.answers,
                    s.monitor,
                    s.answer,
                    s.edit == null ? null : s.edit.toString(),
                    Arrays.hashCode(s.activity)));
    if (painted && revision == previous) return;
    boolean reset =
        !lastPanel.equals(panel) || connected != app.phone || !ticket.equals(lastTicket());
    int position = reset ? 0 : scroll.getScrollY();
    lastPanel = panel;
    connected = app.phone;
    page.setTag(ticket);
    previous = revision;
    painted = true;
    page.removeAllViews();
    time = null;
    LinearLayout bar = new LinearLayout(this);
    bar.setGravity(Gravity.CENTER_VERTICAL);
    ImageView mark = new ImageView(this);
    mark.setImageResource(R.drawable.mark);
    mark.setColorFilter(getColor(trace_prompt));
    bar.addView(mark, dp(24), dp(24));
    TextView word = text("Trace", 18, trace_ink, true);
    word.setPadding(dp(8), 0, 0, 0);
    bar.addView(word, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
    if (s != null) {
      time = text(remaining(), 14, trace_ink2, false);
      numeric(time);
      bar.addView(time);
    }
    place(page, bar, 0);
    if (app.phone == null) pairing();
    else {
      if (s == null) {
        title(app.issue.isEmpty() ? "Requesting access…" : "Connection lost");
        info(app.issue.isEmpty() ? "Waiting for Studio to reply." : app.issue);
      } else if (!s.active) {
        title(s.headline());
        info("Check both screens. Approve in Studio only if these six digits match.");
        LinearLayout code = group();
        TextView digits =
            text(s.code.substring(0, 3) + "  " + s.code.substring(3), 28, trace_prompt, true);
        digits.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        digits.setLetterSpacing(0.1f);
        digits.setContentDescription(String.join(" ", s.code.split("")));
        digits.setGravity(Gravity.CENTER);
        place(code, digits, 0);
      } else progress(s);
      if (!app.message.isEmpty()) notice(app.message);
      line(page, app.phone.origin, 14, trace_ink2, false, 24);
      action(
          page,
          s == null || !s.active ? "Cancel request" : "Disconnect",
          false,
          () -> app.leave("Disconnected"));
    }
    scroll.post(() -> scroll.scrollTo(0, position));
  }

  private String lastTicket() {
    return page.getTag() == null ? "" : (String) page.getTag();
  }

  private String remaining() {
    long seconds = Math.max(0, (app.expires - SystemClock.elapsedRealtime() + 999) / 1000);
    return seconds >= 60 ? ((seconds + 59) / 60) + " min left" : seconds + " s left";
  }

  private void pairing() {
    title("Follow a session");
    info(
        "Open Phone access in Studio and create an invitation for the session you want to follow.");
    if (!app.message.isEmpty()) notice(app.message);
    LinearLayout rules = group();
    line(rules, "01     Read the code", 16, trace_ink, true, 0);
    line(
        rules,
        "Scan the QR or paste the invitation. Confirm the server address on this phone.",
        14,
        trace_ink2,
        false,
        8);
    line(rules, "02     Match the digits", 16, trace_ink, true, 16);
    line(
        rules,
        "Choose what to share and how long access lasts on your computer.",
        14,
        trace_ink2,
        false,
        8);
    action(page, "Scan QR code", true, this::camera);
    EditText field = new EditText(this);
    field.setSingleLine();
    field.setTextSize(16);
    field.setInputType(
        InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_VARIATION_PASSWORD
            | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
    field.setFilters(new InputFilter[] {new InputFilter.LengthFilter(320)});
    field.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING | EditorInfo.IME_ACTION_DONE);
    field.setHint("Paste an invitation link");
    field.setHintTextColor(getColor(trace_ink2));
    field.setTextColor(getColor(trace_ink));
    field.setBackground(surface(trace_panel));
    field.setPadding(dp(16), dp(12), dp(16), dp(12));
    field.setSaveEnabled(false);
    field.setMinHeight(dp(48));
    place(page, field, 24);
    Runnable enter =
        () -> {
          String input = field.getText().toString();
          field.getText().clear();
          check(input);
        };
    field.setOnEditorActionListener(
        (v, id, e) -> {
          if (id == EditorInfo.IME_ACTION_DONE) {
            enter.run();
            return true;
          }
          return false;
        });
    action(page, "Review link", false, enter);
    line(
        page,
        "Links are single use. Access ends when you disconnect or the timer runs out.",
        14,
        trace_ink2,
        false,
        16);
  }

  private void progress(Phone.State s) {
    title(s.headline());
    String rights =
        s.monitor
            ? "Progress only · monitoring available"
            : (s.edits ? "Single edits" : "Progress")
                + (s.answers ? " · shared replies" : " · replies hidden");
    line(page, rights, 14, trace_ink2, false, 8);
    if (s.edit != null) edit(s.edit);
    if (s.desktop) notice("This request needs a decision on your computer.");
    if (s.work != null) {
      int passed = s.work.optInt("passed"), failed = s.work.optInt("failed");
      LinearLayout checks = group();
      row(checks, "Task", s.stage(), s.needsReview() ? trace_warn : trace_ink, 0);
      if (passed + failed > 0) {
        row(
            checks,
            "Checks passed",
            passed + " / " + (passed + failed),
            failed > 0 ? trace_warn : trace_ok,
            12);
        if (failed > 0) row(checks, "Failed", String.valueOf(failed), trace_del, 12);
      } else line(checks, "No final check results yet.", 14, trace_ink2, false, 8);
    }
    LinearLayout counts = group();
    row(counts, "Turn", Integer.toString(s.turn), trace_prompt, 0);
    row(counts, "Tool calls", Integer.toString(s.calls), trace_ink, 12);
    if (s.failed > 0) row(counts, "Tool errors", Integer.toString(s.failed), trace_warn, 12);
    row(counts, "Changes", Integer.toString(s.changes), trace_ink, 12);
    row(counts, "Tokens", Long.toString(s.tokens), trace_ink, 12);
    if (s.monitor) {
      boolean on = app.service != null;
      line(page, "Private alerts", 18, trace_ink, true, 24);
      info(
          on
              ? "Following in the background. Only status alerts appear on your lock screen."
              : "Keep checking progress in the background until access expires. Alerts hide file"
                  + " names, replies and code.");
      action(
          page,
          on ? "Stop background alerts" : "Follow in background",
          false,
          () -> {
            if (on) app.stopMonitoring();
            else if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
              pendingPermission = app.phone;
              requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 2);
            } else monitor();
          });
    }
    if (!s.answer.isEmpty()) {
      line(page, "Latest reply", 18, trace_ink, true, 24);
      line(page, s.answer, 16, trace_ink, false, 8);
    }
    if (s.activity.length > 0) {
      line(page, "Latest activity", 18, trace_ink, true, 24);
      for (String event : s.activity) line(page, "•  " + event, 16, trace_ink2, false, 8);
    }
  }

  private void edit(JSONObject edit) {
    String path = edit.optString("path"), ticket = edit.optString("ticket");
    LinearLayout box = group();
    line(box, path, 16, trace_ink, true, 0);
    code(box, "Before", edit.optString("before"), trace_del);
    code(box, "After", edit.optString("after"), trace_ok);
    line(
        box,
        "Only this replacement in the displayed file can be allowed.",
        14,
        trace_ink2,
        false,
        16);
    action(
            page,
            app.deciding ? "Sending…" : "Allow this edit",
            true,
            () -> confirm("Apply this change?", path, "Allow once", () -> app.decide(ticket, true)))
        .setEnabled(!app.deciding);
    action(page, "Decline", false, () -> app.decide(ticket, false)).setEnabled(!app.deciding);
  }

  private void code(LinearLayout box, String label, String source, int tint) {
    line(box, label, 14, tint, true, 16);
    TextView t =
        line(box, source.isEmpty() ? "(remove selected text)" : source, 14, trace_ink, false, 4);
    t.setTypeface(Typeface.MONOSPACE);
    t.setTextDirection(View.TEXT_DIRECTION_LTR);
  }

  private void monitor() {
    try {
      if (!getSystemService(NotificationManager.class).areNotificationsEnabled())
        throw new IllegalStateException();
      app.startMonitoring();
    } catch (RuntimeException ex) {
      toast("Enable notifications in Android settings to follow this session.");
    }
  }

  private void camera() {
    if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[] {Manifest.permission.CAMERA}, 1);
      return;
    }
    Dialog sheet = new Dialog(this);
    scanner = sheet;
    sheet.requestWindowFeature(Window.FEATURE_NO_TITLE);
    sheet.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    Runnable error =
        () -> {
          sheet.dismiss();
          toast("Camera unavailable. Paste a Studio invitation instead.");
        };
    Scan scan =
        new Scan(
            this,
            value -> {
              sheet.dismiss();
              check(value);
            },
            error);
    sheet.setOnDismissListener(
        d -> {
          scan.close();
          if (scanner == sheet) scanner = null;
        });
    try {
      LinearLayout body = column();
      body.setPadding(dp(16), dp(16), dp(16), dp(16));
      body.setGravity(Gravity.CENTER_HORIZONTAL);
      body.setBackgroundColor(getColor(trace_panel));
      line(body, "Scan the Studio QR code", 18, trace_ink, true, 0);
      place(body, scan.preview(), 12);
      action(body, "Cancel", false, sheet::dismiss);
      sheet.setContentView(body);
      sheet.show();
      sheet.getWindow().setLayout(MATCH_PARENT, WRAP_CONTENT);
    } catch (Exception e) {
      scan.close();
      error.run();
    }
  }

  @Override
  public void onRequestPermissionsResult(int code, String[] names, int[] grants) {
    super.onRequestPermissionsResult(code, names, grants);
    if (code == 2) {
      Phone requested = pendingPermission;
      pendingPermission = null;
      if (requested == null || requested != app.phone || app.state == null || !app.state.monitor)
        return;
    }
    if (grants.length == 0 || grants[0] != PackageManager.PERMISSION_GRANTED) {
      toast(
          code == 1
              ? "Camera access is off. Paste the link instead."
              : "Background alerts are off.");
      return;
    }
    if (code == 1 && app.phone == null) camera();
    if (code == 2) monitor();
  }

  private void check(String link) {
    try {
      Phone target = new Phone(link);
      confirm(
          "Request access?",
          target.origin + "\n\nOnly continue if this is the address shown in Studio.",
          "Request access",
          () -> app.connect(target));
    } catch (Phone.Invalid bad) {
      toast("This is not a Studio invitation.");
    }
  }

  private void confirm(String title, String body, String yes, Runnable proceed) {
    if (popup != null) popup.dismiss();
    popup =
        new AlertDialog.Builder(this)
            .setTitle(title)
            .setMessage(body)
            .setNegativeButton("Cancel", null)
            .setPositiveButton(yes, (d, i) -> proceed.run())
            .create();
    popup.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    popup.show();
    // The entire origin must be visible, even for hostnames with long labels.
    TextView message = popup.findViewById(android.R.id.message);
    if (message != null) message.setTextDirection(View.TEXT_DIRECTION_LTR);
  }

  private void toast(String message) {
    Toast.makeText(this, message, Toast.LENGTH_LONG).show();
  }

  private int dp(int n) {
    return Math.round(n * getResources().getDisplayMetrics().density);
  }

  private LinearLayout column() {
    LinearLayout l = new LinearLayout(this);
    l.setOrientation(LinearLayout.VERTICAL);
    return l;
  }

  private void place(LinearLayout parent, View view, int gap) {
    LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
    p.topMargin = dp(gap);
    parent.addView(view, p);
  }

  private GradientDrawable surface(int color) {
    GradientDrawable d = new GradientDrawable();
    d.setCornerRadius(dp(12));
    d.setColor(getColor(color));
    return d;
  }

  private LinearLayout group() {
    LinearLayout l = column();
    l.setBackground(surface(trace_panel));
    l.setPadding(dp(16), dp(16), dp(16), dp(16));
    place(page, l, 20);
    return l;
  }

  private TextView text(String label, int size, int tint, boolean emphasis) {
    TextView t = new TextView(this);
    t.setText(label);
    t.setTextColor(getColor(tint));
    t.setTextSize(size);
    if (emphasis) t.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    t.setLineSpacing(0, 1.12f);
    return t;
  }

  private TextView line(
      LinearLayout parent, String label, int size, int tint, boolean bold, int gap) {
    TextView t = text(label, size, tint, bold);
    place(parent, t, gap);
    return t;
  }

  private void title(String label) {
    TextView heading = line(page, label, 28, trace_ink, true, 32);
    if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
    heading.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
  }

  private void numeric(TextView t) {
    t.setFontFeatureSettings("tnum");
  }

  private void row(LinearLayout group, String key, String value, int tint, int gap) {
    LinearLayout l = new LinearLayout(this);
    l.setGravity(Gravity.CENTER_VERTICAL);
    l.addView(text(key, 16, trace_ink2, false), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
    TextView v = text(value, 16, tint, true);
    numeric(v);
    v.setGravity(Gravity.END);
    v.setMaxWidth(Math.round(getResources().getDisplayMetrics().widthPixels * 0.45f));
    l.addView(v);
    place(group, l, gap);
  }

  private void info(String label) {
    line(page, label, 16, trace_ink2, false, 8);
  }

  private void notice(String label) {
    TextView t = line(page, label, 16, trace_warn, true, 16);
    t.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
  }

  private Button action(LinearLayout parent, String label, boolean primary, Runnable action) {
    Button b = new Button(this);
    b.setText(label);
    b.setAllCaps(false);
    b.setTextSize(16);
    b.setMinHeight(dp(48));
    b.setPadding(dp(16), dp(12), dp(16), dp(12));
    b.setTextColor(getColor(primary ? trace_void : trace_ink));
    b.setBackground(
        new RippleDrawable(
            ColorStateList.valueOf(getColor(trace_ink2)),
            surface(primary ? trace_prompt : trace_lift),
            null));
    b.setOnClickListener(v -> action.run());
    place(parent, b, primary ? 20 : 12);
    return b;
  }
}
