import SwiftUI
import Combine
import UserNotifications
import BackgroundTasks
import AVFoundation
import VisionKit
import Vision

private let refreshID = "com.opencontextengine.trace.refresh"
private let alertID = "trace.private.progress"

@MainActor final class SessionModel: ObservableObject {
    let phone = PhoneController()
    @Published var hint: String?
    private var visible = false
    private let center = UNUserNotificationCenter.current()
    private let scheduler = BGTaskScheduler.shared

    init() {
        phone.update = { [weak self] in
            guard let self else { return }
            self.objectWillChange.send()
            if !self.phone.following { self.clearAlerts() }
        }
    }

    func activate() {
        visible = true
        clearAlerts()
        phone.checkTime()
    }

    func hide() {
        visible = false
        schedule()
    }

    private func clearAlerts() {
        scheduler.cancel(taskRequestWithIdentifier: refreshID)
        center.removeDeliveredNotifications(withIdentifiers: [alertID])
        center.removePendingNotificationRequests(withIdentifiers: [alertID])
    }

    func setAlerts(_ follow: Bool) async {
        hint = nil
        if !follow { phone.follow(false); return }
        guard phone.state?.monitor == true else { return }
        let client = phone.connection
        do {
            let allowed = try await center.requestAuthorization(options: [.alert, .sound])
            guard let client, phone.connection == client, phone.checkTime() else { return }
            guard allowed else {
                hint = "Enable notifications in Settings to receive background alerts."
                return
            }
            phone.follow(true)
            if !visible { schedule() }
        } catch {
            guard phone.connection == client else { return }
            hint = "Unable to enable alerts. Check notification settings."
        }
    }

    private func schedule() {
        guard !visible, phone.following, phone.seconds > 45 else { return }
        scheduler.cancel(taskRequestWithIdentifier: refreshID)
        let request = BGAppRefreshTaskRequest(identifier: refreshID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 40)
        do { try scheduler.submit(request) }
        catch { hint = "Background refresh is unavailable. Open Trace for updates." }
    }

    func refreshInBackground() async {
        guard !visible, phone.following else { return }
        defer { schedule() }
        guard !Task.isCancelled, let status = await phone.poll(),
              !Task.isCancelled, !visible, phone.following, phone.checkTime() else { return }
        let content = UNMutableNotificationContent()
        content.title = "Trace"
        content.body = status
        content.sound = .default
        try? await center.add(UNNotificationRequest(identifier: alertID, content: content, trigger: nil))
        if visible || !phone.following { clearAlerts() }
    }
}

@main @MainActor struct TracePhoneApp: App {
    @StateObject private var model = SessionModel()
    var body: some Scene {
        WindowGroup {
            PhoneScreen(model: model).preferredColorScheme(.dark)
        }
        .backgroundTask(.appRefresh(refreshID)) { await model.refreshInBackground() }
    }
}

private struct QRReader: UIViewControllerRepresentable {
    let deliver: (String?) -> Void
    @MainActor final class Reader: NSObject, DataScannerViewControllerDelegate {
        var deliver: ((String?) -> Void)?
        init(_ deliver: @escaping (String?) -> Void) { self.deliver = deliver }
        func accept(_ link: String?) {
            let callback = deliver
            deliver = nil
            callback?(link)
        }
        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            for item in addedItems {
                if case .barcode(let code) = item, let link = code.payloadStringValue {
                    accept(link)
                    return
                }
            }
        }
        func dataScanner(_ dataScanner: DataScannerViewController,
                         becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            accept(nil)
        }
    }
    func makeCoordinator() -> Reader { Reader(deliver) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                               recognizesMultipleItems: false, isHighlightingEnabled: true)
        let delegate = context.coordinator
        scanner.delegate = delegate
        Task { @MainActor in
            do { try scanner.startScanning() }
            catch { delegate.accept(nil) }
        }
        return scanner
    }
    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Reader) {
        coordinator.deliver = nil
        controller.stopScanning()
    }
}

private struct TraceButton: ButtonStyle {
    var primary = false
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 48)
            .contentShape(Rectangle())
            .foregroundStyle(primary ? Palette.void : Palette.ink)
            .background(primary ? Palette.prompt : Palette.lift, in: RoundedRectangle(cornerRadius: 12))
            .opacity(!enabled ? 0.5 : configuration.isPressed ? 0.78 : 1)
    }
}

private extension View {
    func surface() -> some View {
        padding(16).frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.panel, in: RoundedRectangle(cornerRadius: 12))
    }
}

@MainActor private struct PhoneScreen: View {
    @Environment(\.scenePhase) private var phase
    @ObservedObject var model: SessionModel
    @State private var reading = false
    @State private var invitation: Invitation?
    @State private var scanned: String?
    @State private var edit: PhoneStatus.Change?
    private var phone: PhoneController { model.phone }

    var body: some View {
        ZStack {
            Palette.void.ignoresSafeArea()
            if phase == .active {
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        brand
                        if let hint = model.hint { notice(hint) }
                        if let origin = phone.origin { session(origin) }
                        else { pair }
                    }
                    .frame(maxWidth: 560, alignment: .leading)
                    .padding(24)
                    .frame(maxWidth: .infinity)
                    .foregroundStyle(Palette.ink)
                    .privacySensitive()
                }
                .id(phone.state?.edit?.ticket ?? phone.state?.headline ?? phone.origin)
            }
        }
        .tint(Palette.prompt)
        .task(id: phase) {
            if phase == .active {
                model.activate()
                while !Task.isCancelled {
                    _ = await phone.poll()
                    try? await Task.sleep(for: .milliseconds(2200))
                }
            } else if phase == .background {
                reading = false
                scanned = nil
                edit = nil
                invitation = nil
                model.hide()
            }
        }
        .onChange(of: phone.state?.edit?.ticket) { ticket in
            if edit?.ticket != ticket { edit = nil }
        }
        .sheet(isPresented: $reading, onDismiss: {
            if let value = scanned { check(value) }
            scanned = nil
        }) {
            NavigationStack {
                QRReader { code in
                    if code == nil { model.hint = "Camera unavailable. Paste a Studio invitation." }
                    scanned = code
                    reading = false
                }
                .navigationTitle("Scan the Studio QR code")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { reading = false }
                    }
                }
            }
        }
        .alert("Request access?", isPresented: isPresent($invitation), presenting: invitation) { link in
            Button("Cancel", role: .cancel) { invitation = nil }
            Button("Request access") {
                model.hint = nil
                Task { await phone.connect(link) }
            }
        } message: { link in
            Text(verbatim: link.origin + "\n\nContinue only if this address matches Studio.")
        }
        .alert("Apply this change?", isPresented: isPresent($edit), presenting: edit) { change in
            Button("Cancel", role: .cancel) { edit = nil }
            Button("Allow once") { Task { await phone.decide(change.ticket, allow: true) } }
        } message: { change in Text(verbatim: change.path) }
    }

    private func isPresent<T>(_ value: Binding<T?>) -> Binding<Bool> {
        Binding(get: { value.wrappedValue != nil }, set: { if !$0 { value.wrappedValue = nil } })
    }

    private var brand: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                ForEach([20, 14, 8], id: \.self) { size in
                    Rectangle().fill(Palette.prompt).frame(width: CGFloat(size), height: 4)
                }
            }.accessibilityHidden(true)
            Text("Trace").font(.headline)
            Spacer()
            if phone.state != nil {
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    let n = phone.seconds
                    Text(n >= 60 ? "\((n + 59) / 60) min left" : "\(n) s left")
                        .monospacedDigit().font(.subheadline).foregroundStyle(Palette.ink2)
                }
            }
        }
    }

    private func title(_ value: String) -> some View {
        Text(verbatim: value).font(.title.bold()).accessibilityAddTraits(.isHeader)
    }
    private func info(_ value: String) -> some View {
        Text(verbatim: value).foregroundStyle(Palette.ink2).fixedSize(horizontal: false, vertical: true)
    }
    private func notice(_ value: String) -> some View {
        Text(verbatim: value).foregroundStyle(Palette.warn).fixedSize(horizontal: false, vertical: true)
    }

    private func check(_ text: String) {
        do { invitation = try Invitation(text); model.hint = nil }
        catch { model.hint = "Invalid invitation. Create a new link in Phone access." }
    }

    @ViewBuilder private var pair: some View {
        VStack(alignment: .leading, spacing: 8) {
            title("Follow a session")
            info("Open Phone access in Studio and create an invitation for the session you want to follow.")
        }
        if let message = phone.message { notice(message) }
        VStack(alignment: .leading, spacing: 8) {
            Text("01     Read the code").font(.headline)
            info("Scan the QR or paste the link. Confirm the server address on this phone.").font(.subheadline)
            Text("02     Match the digits").font(.headline).padding(.top, 8)
            info("Choose what to share and how long access lasts on your computer.").font(.subheadline)
        }.surface()
        VStack(spacing: 12) {
            Button("Scan QR code") {
                Task {
                    guard DataScannerViewController.isSupported,
                          await AVCaptureDevice.requestAccess(for: .video),
                          DataScannerViewController.isAvailable else {
                        model.hint = "Camera unavailable. Paste a Studio invitation instead."
                        return
                    }
                    guard phase != .background && phone.origin == nil else { return }
                    reading = true
                }
            }
            .buttonStyle(TraceButton(primary: true))
            Text("Have a link instead?").font(.subheadline).foregroundStyle(Palette.ink2)
            PasteButton(payloadType: String.self) { links in
                if let link = links.first { check(link) }
            }.buttonStyle(TraceButton())
            info("Links are single use. Access ends when you disconnect or the timer runs out.").font(.subheadline)
        }
    }

    @ViewBuilder private func session(_ origin: String) -> some View {
        if let now = phone.state {
            if now.active { progress(now) }
            else {
                VStack(alignment: .leading, spacing: 8) {
                    title("Compare codes")
                    info("Approve in Studio only when both screens show these same six digits.")
                }
                let digits = now.code ?? ""
                Text(String(digits.prefix(3)) + "  " + String(digits.suffix(3)))
                    .font(.system(.title, design: .monospaced, weight: .bold)).tracking(3)
                    .accessibilityLabel(digits.map(String.init).joined(separator: " "))
                    .foregroundStyle(Palette.prompt).frame(maxWidth: .infinity).surface()
            }
        } else if let issue = phone.issue {
            title("Connection lost")
            notice(issue)
        } else {
            title("Requesting access…")
            ProgressView().tint(Palette.prompt)
        }
        if let text = phone.message { notice(text) }
        VStack(alignment: .leading, spacing: 12) {
            info(origin).font(.subheadline)
            Button(phone.state?.active == true ? "Disconnect" : "Cancel request") {
                model.hint = nil
                phone.leave()
            }.buttonStyle(TraceButton())
        }
    }

    @ViewBuilder private func progress(_ now: PhoneStatus) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            title(now.headline)
            if now.monitor == true { info("Progress only · monitoring available").font(.subheadline) }
            else {
                info((now.edits == true ? "Single edits" : "Progress") +
                     (now.answers == true ? " · shared replies" : " · replies hidden")).font(.subheadline)
            }
        }
        if let change = now.edit { proposal(change) }
        if now.desktop == true { notice("This request needs a decision on your computer.") }
        if let work = now.work {
            VStack(alignment: .leading, spacing: 12) {
                metric("Task", work.stage, work.needsReview ? Palette.warn : Palette.ink)
                if work.passed + work.failed > 0 {
                    metric("Checks passed", "\(work.passed) / \(work.passed + work.failed)",
                           work.failed > 0 ? Palette.warn : Palette.ok)
                    if work.failed > 0 { metric("Failed", String(work.failed), Palette.del) }
                } else { info("No final check results yet.").font(.subheadline) }
            }.surface()
        }
        VStack(alignment: .leading, spacing: 12) {
            metric("Turn", String(now.turn ?? 0), Palette.prompt)
            metric("Tool calls", String(now.tools ?? 0))
            if let failed = now.failed, failed > 0 { metric("Tool errors", String(failed), Palette.warn) }
            metric("Changes", String(now.changes ?? 0))
            metric("Tokens", String((now.input ?? 0) + (now.output ?? 0)))
        }.surface()
        if now.monitor == true {
            VStack(alignment: .leading, spacing: 12) {
                Text("Private alerts").font(.headline)
                info("When iOS allows background refresh, Trace can check progress and send status alerts. Alerts can be delayed. Keep this app open in the background.").font(.subheadline)
                Button(phone.following ? "Stop background alerts" : "Follow in background") {
                    Task { await model.setAlerts(!phone.following) }
                }.buttonStyle(TraceButton())
            }
        }
        if let answer = now.answer, !answer.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("Latest reply").font(.headline)
                Text(verbatim: answer).fixedSize(horizontal: false, vertical: true)
            }
        }
        if let activity = now.activity, !activity.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("Latest activity").font(.headline)
                ForEach(Array(activity.prefix(10).enumerated()), id: \.offset) { row in info("•  " + row.element) }
            }
        }
    }

    private func metric(_ key: String, _ value: String, _ color: Color = Palette.ink) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                info(key)
                Spacer(minLength: 4)
                Text(verbatim: value).foregroundStyle(color).fontWeight(.medium)
            }.fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 4) {
                info(key)
                Text(verbatim: value).foregroundStyle(color).fontWeight(.medium)
            }
        }.monospacedDigit().accessibilityElement(children: .combine)
    }

    @ViewBuilder private func proposal(_ change: PhoneStatus.Change) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: change.path).font(.headline)
            Text("Before").font(.subheadline.bold()).foregroundStyle(Palette.del)
            Text(verbatim: change.before).font(.system(.subheadline, design: .monospaced))
            Text("After").font(.subheadline.bold()).foregroundStyle(Palette.ok)
            Text(verbatim: change.after.isEmpty ? "(remove selected text)" : change.after)
                .font(.system(.subheadline, design: .monospaced))
            info("Only this replacement in the displayed file can be allowed.").font(.subheadline)
        }.environment(\.layoutDirection, .leftToRight).surface()
        VStack(spacing: 12) {
            Button(phone.sending ? "Sending…" : "Allow this edit") { edit = change }
                .buttonStyle(TraceButton(primary: true))
            Button("Decline") { Task { await phone.decide(change.ticket, allow: false) } }
                .buttonStyle(TraceButton())
        }.disabled(phone.sending)
    }
}
