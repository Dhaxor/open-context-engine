package com.opencontextengine.trace;

import com.google.zxing.*;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;

final class QrCode {
  static String read(byte[] image, int width, int height) {
    PlanarYUVLuminanceSource y =
        new PlanarYUVLuminanceSource(image, width, height, 0, 0, width, height, false);
    for (LuminanceSource source : new LuminanceSource[] {y, y.invert()}) {
      try {
        return new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(source))).getText();
      } catch (ReaderException ignored) {
      }
    }
    return null;
  }
}
