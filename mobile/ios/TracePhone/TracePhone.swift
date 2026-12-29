import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

enum LinkError: Error {
    case address, response, disconnected, changed, invalid
}

// An invitation points only to the dedicated companion origin. Never accept
// a Studio token, credentials, arbitrary routes or a cleartext LAN address.
struct Invitation {
    let origin: String
    let secret: String

    init(_ text: String) throws {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let marker = "/#invite="
        guard value.utf8.count < 272,
              let range = value.range(of: marker) else { throw LinkError.address }
        let raw = String(value[..<range.lowerBound])
        let token = String(value[range.upperBound...])
        guard Self.isSecret(token),
              raw.range(of: #"^(?:http://127\.0\.0\.1:[1-9][0-9]{0,4}|https://(?:[a-z0-9](?:[a-z0-9.-]{0,185}[a-z0-9])?|\[[a-f0-9:]+\])(?::[1-9][0-9]{0,4})?)$"#, options: .regularExpression) != nil,
              let parsed = URL(string: raw), parsed.host != nil, !raw.contains(".."),
              (parsed.port ?? 443) <= 65535, parsed.absoluteString == raw else { throw LinkError.address }
        origin = raw
        secret = token
    }

    static func isSecret(_ value: String) -> Bool {
        value.utf8.count == 43 && value.range(of: #"^[a-zA-Z0-9_-]{43}$"#, options: .regularExpression) != nil
    }
}

struct PhoneStatus: Decodable {
    struct Change: Decodable {
        let ticket, path, before, after: String
        let until: Int64
    }
    struct Work: Decodable {
        let stage: String
        let passed, failed: Int
        let needsReview: Bool
    }
    let state: String?
    let key, code: String?
    let serverTime, until: Int64
    let phase: String?
    let answers, edits, desktop, monitor: Bool?
    let tools, turn, failed, changes, input, output: Int?
    let activity: [String]?
    let edit: Change?
    let answer: String?
    let work: Work?
    var active: Bool { state == "active" }
    var duration: TimeInterval { max(0, Double(until - serverTime) / 1000) }
    var headline: String {
        if !active { return "Compare codes" }
        if edit != nil { return "Review one edit" }
        if desktop == true || work?.needsReview == true { return "Open Studio to review" }
        if let stage = work?.stage {
            switch stage {
            case "ready": return "Ready for review"
            case "checking": return "Running checks"
            case "repairing": return "Repairing a failure"
            case "blocked": return "Needs attention"
            case "cancelled": return "Task cancelled"
            case "paused": return "Task paused"
            case "queued": return "Waiting to start"
            default: return "Working"
            }
        }
        switch phase {
        case "idle": return "Up to date"
        case "interrupted": return "Interrupted"
        case "thinking": return "Thinking"
        default: return "Working"
        }
    }
    // Fixed copy only. A lock screen never receives model output or a filename.
    var notice: String? {
        guard active else { return nil }
        if edit != nil || desktop == true || work?.needsReview == true { return "A decision is waiting in Trace." }
        if work?.stage == "blocked" { return "A task needs attention." }
        if work?.stage == "ready" { return "Task checks are ready for review." }
        if work?.stage == "paused" { return "A task is paused." }
        if work == nil && phase == "idle" && (turn ?? 0) > 0 { return "The current turn finished." }
        return nil
    }

    func validate(join: Bool) throws {
        guard serverTime > 0, until > serverTime, until - serverTime <= 3_601_000 else { throw LinkError.invalid }
        if join || state == "pending" {
            guard !active, edit == nil, answer == nil, work == nil, (join || key == nil),
                  let code, code.utf8.count == 6, code.allSatisfy({ $0.isASCII && $0.isNumber }),
                  !join || Invitation.isSecret(key ?? "") else { throw LinkError.invalid }
        } else {
            guard active, key == nil, answers != nil, edits != nil, turn != nil,
                  !(monitor == true && (answers == true || edits == true)),
                  answer == nil || answers == true else { throw LinkError.invalid }
            for count in [turn, tools, failed, changes, work?.passed, work?.failed] {
                guard (0...1_000_000_000).contains(count ?? 0) else { throw LinkError.invalid }
            }
            for count in [input, output] {
                guard (0...1_000_000_000_000).contains(count ?? 0) else { throw LinkError.invalid }
            }
            if let edit {
                guard edits == true, UUID(uuidString: edit.ticket) != nil, !edit.path.isEmpty,
                      !edit.before.isEmpty, edit.until > serverTime else { throw LinkError.invalid }
            }
        }
    }
}

// Each request has a private, serial delegate queue. Stop receiving bytes
// as soon as the limit is hit, including chunked and compressed responses.
private final class Reply: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let limit = 131_072
    private let resume: CheckedContinuation<(Data, URLResponse), Error>
    private var data = Data()
    private var oversized = false

    init(_ resume: CheckedContinuation<(Data, URLResponse), Error>) {
        self.resume = resume
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        oversized = response.expectedContentLength > Int64(limit)
        completionHandler(oversized ? .cancel : .allow)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        guard chunk.count <= limit - data.count else {
            oversized = true
            dataTask.cancel()
            return
        }
        data.append(chunk)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { session.finishTasksAndInvalidate() }
        if oversized { resume.resume(throwing: LinkError.response) }
        else if let error { resume.resume(throwing: error) }
        else if let response = task.response { resume.resume(returning: (data, response)) }
        else { resume.resume(throwing: LinkError.response) }
    }
}

actor TracePhone {
    private let origin: String
    private var invite: String?
    private var key: String?
    private var ticket: String?
    private var disconnected = false
    private var busy = false
    private let configuration: URLSessionConfiguration

    init(_ link: Invitation) {
        origin = link.origin
        invite = link.secret
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 6
        config.timeoutIntervalForResource = 8
        config.httpShouldSetCookies = false
        configuration = config
    }

    func join() async throws -> PhoneStatus {
        guard let invite else { throw LinkError.invalid }
        self.invite = nil
        return try await status("join", ["invite": invite, "device": "Trace on iOS"])
    }
    func read() async throws -> PhoneStatus { try await status("state", [:]) }
    func decide(_ ticket: String, allow: Bool) async throws -> PhoneStatus {
        guard self.ticket == ticket, !busy else { throw LinkError.changed }
        self.ticket = nil
        return try await status("decide", ["ticket": ticket, "decision": allow ? "allow" : "deny"])
    }

    func leave() async {
        guard !disconnected else { return }
        disconnected = true
        ticket = nil
        if key != nil { _ = try? await post("leave", [:]) }
        key = nil
    }

    private func status(_ route: String, _ body: [String: String]) async throws -> PhoneStatus {
        guard !disconnected, (route == "join" || key != nil) else { throw LinkError.disconnected }
        guard !busy else { throw LinkError.changed }
        busy = true
        defer { busy = false }
        do {
            let data = try await post(route, body)
            guard !disconnected else { throw LinkError.disconnected }
            let result = try JSONDecoder().decode(PhoneStatus.self, from: data)
            try result.validate(join: route == "join")
            if route == "join" { key = result.key }
            ticket = result.edit?.ticket
            return result
        } catch {
            ticket = nil
            if case LinkError.disconnected = error { key = nil; disconnected = true }
            throw error
        }
    }

    private func post(_ route: String, _ body: [String: String]) async throws -> Data {
        guard let url = URL(string: origin + "/" + route) else { throw LinkError.address }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let key { request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response): (Data,URLResponse) = try await withCheckedThrowingContinuation { resume in
            let session = URLSession(configuration: configuration, delegate: Reply(resume), delegateQueue: nil)
            session.dataTask(with: request).resume()
        }
        guard let reply = response as? HTTPURLResponse, reply.url == url else { throw LinkError.response }
        if [401, 403].contains(reply.statusCode) { throw LinkError.disconnected }
        if reply.statusCode == 409 { throw LinkError.changed }
        guard reply.statusCode == 200, reply.mimeType == "application/json", data.count <= 131072 else {
            throw LinkError.response
        }
        return data
    }
}
