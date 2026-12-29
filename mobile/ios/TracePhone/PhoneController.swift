import Foundation

// One foreground reader, plus a refresh when iOS grants a background slot.
// In-flight replies cannot renew a disconnected or replaced session.
@MainActor final class PhoneController {
    private(set) var state: PhoneStatus?
    private(set) var origin: String?
    private(set) var issue: String?
    private(set) var message: String?
    private(set) var sending = false
    private(set) var following = false
    private var busy = false
    private var lastNotice: String?
    private var phone: TracePhone?
    private(set) var connection: UUID?
    private var until = ContinuousClock.now
    private var deadline = ContinuousClock.now
    var update: () -> Void = {}

    var seconds: Int {
        let left = ContinuousClock.now.duration(to: until).components
        return max(0, Int(left.seconds) + (left.attoseconds > 0 ? 1 : 0))
    }

    func connect(_ invitation: Invitation) async {
        guard origin == nil else { return }
        let client = TracePhone(invitation)
        phone = client
        connection = UUID()
        origin = invitation.origin
        issue = nil
        message = nil
        busy = true
        deadline = .now + .seconds(15)
        update()
        do {
            let pair = try await client.join()
            guard phone === client else { return }
            _ = accept(pair)
        } catch {
            if phone === client { leave("The invitation is invalid or expired. Pair again in Studio.") }
        }
    }

    // Any privileged view expires after a short absence. Only Studio's
    // explicit progress-only grant can survive a background interval.
    @discardableResult func checkTime() -> Bool {
        guard phone != nil else { return false }
        if ContinuousClock.now >= deadline {
            leave("Access expired. Request a new link from Studio.")
            return false
        }
        return true
    }

    func follow(_ enabled: Bool) {
        if !enabled || state?.monitor == true {
            following = enabled
            update()
        }
    }

    func poll() async -> String? {
        guard let client = phone, !busy, checkTime() else { return nil }
        busy = true
        do {
            let fresh = try await client.read()
            guard phone === client else { return nil }
            return accept(fresh)
        } catch {
            if phone === client { onFailure(error) }
            return nil
        }
    }

    func decide(_ id: String, allow: Bool) async {
        guard state?.edit?.ticket == id, !sending, let client = phone else { return }
        sending = true
        update()
        // If a poll was in progress, recheck the ticket from its response.
        while busy && phone === client {
            try? await Task.sleep(for: .milliseconds(75))
            if Task.isCancelled { sending = false; update(); return }
        }
        guard phone === client else { return }
        guard state?.edit?.ticket == id, checkTime() else {
            sending = false
            update()
            return
        }
        busy = true
        do {
            let result = try await client.decide(id, allow: allow)
            guard phone === client else { return }
            sending = false
            message = "Decision received"
            _ = accept(result)
        } catch {
            if phone === client { onFailure(error) }
        }
    }

    @discardableResult func leave(_ text: String = "Disconnected") -> Task<Void, Never>? {
        let previous = phone
        phone = nil
        connection = nil
        origin = nil
        state = nil
        issue = nil
        message = text
        following = false
        lastNotice = nil
        busy = false
        sending = false
        update()
        guard let previous else { return nil }
        return Task { await previous.leave() }
    }

    private func accept(_ fresh: PhoneStatus) -> String? {
        busy = false
        issue = nil
        state = fresh
        if fresh.edit != nil { message = nil }
        let now = ContinuousClock.now
        until = now + .milliseconds(fresh.until - fresh.serverTime)
        deadline = fresh.monitor == true ? until : min(until, now + .seconds(25))
        if fresh.monitor != true { following = false }
        let notice = fresh.notice
        let identity = notice.map { "\(fresh.turn ?? 0):\($0)" }
        let changed = lastNotice != identity
        lastNotice = identity
        update()
        return following && changed ? notice : nil
    }

    private func onFailure(_ error: Error) {
        switch error {
        case LinkError.invalid, LinkError.disconnected, LinkError.response, is DecodingError:
            leave("Access ended. Pair again in Studio.")
            return
        case LinkError.changed:
            message = "The request changed. Review it on your computer."
        default:
            if sending { message = "Decision unconfirmed. Check Studio before retrying." }
        }
        busy = false
        sending = false
        state = nil
        issue = "Reconnecting… Decisions are unavailable."
        update()
    }
}
