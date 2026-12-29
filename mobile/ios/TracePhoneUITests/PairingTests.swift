import XCTest

// The launch screen works offline. It must not request permission to read
// the camera, clipboard or notifications until someone asks to use them.
final class PairingTests: XCTestCase {
    @MainActor func testLaunchAndReturnToPairing() {
        let app = XCUIApplication()
        app.launch()
        let title = app.staticTexts["Follow a session"]
        XCTAssertTrue(title.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["Scan QR code"].exists)
        XCTAssertTrue(app.alerts.count == 0)
        XCTAssertFalse(app.buttons["Allow this edit"].exists)
        XCTAssertFalse(app.buttons["Disconnect"].exists)
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = "Trace pairing"
        capture.lifetime = .keepAlways
        add(capture)
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Scan QR code"].isEnabled)
    }
}
