package com.opencontextengine.trace;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.ImageFormat;
import android.hardware.camera2.*;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.os.*;
import android.util.Size;
import android.view.*;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.function.Consumer;

// The preview never leaves this process. Decode the luminance plane on a
// worker, one image at a time, and release the camera as the dialog closes.
final class Scan implements AutoCloseable, SurfaceHolder.Callback {
  private final Activity host;
  private final Handler ui = new Handler(Looper.getMainLooper());
  private final HandlerThread thread = new HandlerThread("TraceQR");
  private final Consumer<String> found;
  private final Runnable failed;
  private CameraDevice device;
  private CameraCaptureSession stream;
  private ImageReader reader;
  private long next;
  private boolean closed;
  private Handler worker;
  private String id;
  private Size resolution;
  private final CameraManager cameras;

  Scan(Activity host, Consumer<String> found, Runnable failed) {
    this.host = host;
    this.found = found;
    this.failed = failed;
    cameras = host.getSystemService(CameraManager.class);
  }

  SurfaceView preview() throws CameraAccessException {
    for (String candidate : cameras.getCameraIdList()) {
      CameraCharacteristics info = cameras.getCameraCharacteristics(candidate);
      Integer side = info.get(CameraCharacteristics.LENS_FACING);
      if (side == null || side != CameraCharacteristics.LENS_FACING_BACK) continue;
      StreamConfigurationMap map = info.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
      if (map == null) continue;
      Size[] sizes = map.getOutputSizes(ImageFormat.YUV_420_888);
      Size[] display = map.getOutputSizes(SurfaceHolder.class);
      if (sizes == null || display == null) continue;
      for (Size size : sizes) {
        if (size.getWidth() > 1280
            || size.getHeight() > 960
            || size.getWidth() < 480
            || !Arrays.asList(display).contains(size)) continue;
        if (resolution == null
            || size.getWidth() * size.getHeight()
                > resolution.getWidth() * resolution.getHeight()) {
          resolution = size;
          id = candidate;
        }
      }
      if (id != null) break;
    }
    if (id == null) throw new IllegalStateException("No compatible camera");
    thread.start();
    worker = new Handler(thread.getLooper());
    SurfaceView preview =
        new SurfaceView(host) {
          @Override
          protected void onMeasure(int w, int h) {
            int wide = MeasureSpec.getSize(w);
            float aspect = (float) resolution.getWidth() / resolution.getHeight();
            int tall =
                (int)
                    (wide
                        * (getResources().getConfiguration().orientation
                                == Configuration.ORIENTATION_PORTRAIT
                            ? aspect
                            : 1 / aspect));
            int limit = (int) (getResources().getDisplayMetrics().heightPixels * 0.58);
            if (tall > limit) {
              wide = wide * limit / tall;
              tall = limit;
            }
            setMeasuredDimension(wide, tall);
          }
        };
    preview.getHolder().setFixedSize(resolution.getWidth(), resolution.getHeight());
    preview.getHolder().addCallback(this);
    return preview;
  }

  private void onFrame(ImageReader source) {
    if (SystemClock.elapsedRealtime() < next) {
      try (Image dropped = source.acquireLatestImage()) {
      } catch (IllegalStateException ignored) {
      }
      return;
    }
    next = SystemClock.elapsedRealtime() + 150;
    try (Image frame = source.acquireLatestImage()) {
      if (frame == null) return;
      int w = frame.getWidth(), h = frame.getHeight();
      Image.Plane y = frame.getPlanes()[0];
      ByteBuffer data = y.getBuffer();
      byte[] pixels = new byte[w * h];
      int offset = data.position();
      for (int i = 0; i < h; ++i) {
        data.position(offset + i * y.getRowStride());
        data.get(pixels, i * w, w);
      }
      String value = QrCode.read(pixels, w, h);
      if (value != null)
        ui.post(
            () -> {
              if (!closed) found.accept(value);
            });
    } catch (RuntimeException ignored) {
      // Closing the camera can invalidate a pending frame.
    }
  }

  private void error() {
    if (!closed) failed.run();
  }

  @Override
  public void surfaceCreated(SurfaceHolder holder) {
    if (closed) return;
    if (host.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
      error();
      return;
    }
    try {
      reader =
          ImageReader.newInstance(
              resolution.getWidth(), resolution.getHeight(), ImageFormat.YUV_420_888, 3);
      reader.setOnImageAvailableListener(this::onFrame, worker);
      cameras.openCamera(
          id,
          new CameraDevice.StateCallback() {
            @Override
            public void onOpened(CameraDevice camera) {
              if (closed) {
                camera.close();
                return;
              }
              device = camera;
              try {
                Surface preview = holder.getSurface(), frames = reader.getSurface();
                CaptureRequest.Builder builder =
                    camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                builder.addTarget(preview);
                builder.addTarget(frames);
                camera.createCaptureSession(
                    Arrays.asList(preview, frames),
                    new CameraCaptureSession.StateCallback() {
                      @Override
                      public void onConfigured(CameraCaptureSession session) {
                        if (closed) {
                          session.close();
                          return;
                        }
                        stream = session;
                        try {
                          session.setRepeatingRequest(builder.build(), null, ui);
                        } catch (Exception ex) {
                          error();
                        }
                      }

                      @Override
                      public void onConfigureFailed(CameraCaptureSession session) {
                        error();
                      }
                    },
                    ui);
              } catch (Exception ex) {
                error();
              }
            }

            @Override
            public void onDisconnected(CameraDevice camera) {
              camera.close();
              error();
            }

            @Override
            public void onError(CameraDevice camera, int reason) {
              camera.close();
              error();
            }
          },
          ui);
    } catch (Exception ex) {
      error();
    }
  }

  @Override
  public void surfaceDestroyed(SurfaceHolder holder) {
    close();
  }

  @Override
  public void surfaceChanged(SurfaceHolder h, int format, int width, int height) {}

  @Override
  public void close() {
    if (closed) return;
    closed = true;
    if (stream != null) stream.close();
    if (device != null) device.close();
    if (reader != null) reader.close();
    thread.quitSafely();
  }
}
