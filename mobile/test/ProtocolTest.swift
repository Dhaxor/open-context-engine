import Foundation

@main struct ProtocolTest {
    static func line(_ text: String) {
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
    }

    @MainActor static func main() async throws {
        let tail = "/#invite=" + String(repeating:"a",count:43)
        for url in ["http://trace.invalid","http://localhost:123","https://account@host","http://127.0.0.1:99999","https://host/path","https://host?user","https://host:0","https://host#fragment","https://..bad","file:///tmp/demo"] {
            precondition((try? Invitation(url+tail)) == nil)
        }
        let remote = try Invitation("https://trace.invalid"+tail)
        precondition(remote.origin == "https://trace.invalid")
        for (field, bad) in [("turn", -1), ("tools", 1_000_000_001), ("changes", Int.max), ("input", 1_000_000_000_001)] {
            var data: [String: Any] = ["state": "active", "turn": 1, "serverTime": 20, "until": 60,
                                       "answers": false, "edits": false]
            data[field] = bad
            let bytes = try JSONSerialization.data(withJSONObject: data)
            let invalid = try JSONDecoder().decode(PhoneStatus.self, from: bytes)
            do {
                try invalid.validate(join: false)
                fatalError("Accepted invalid status count")
            } catch LinkError.invalid {}
        }
        for index in 0..<6 {
            if index==3 {
                let controller = PhoneController()
                await controller.connect(try Invitation(readLine() ?? ""))
                precondition(controller.state?.code?.count == 6)
                controller.follow(true)
                precondition(!controller.following)
                line("joined")
                precondition(readLine()=="continue")
                let first=await controller.poll()
                precondition(first==nil && controller.state?.work?.passed==2)
                controller.follow(true)
                precondition(controller.following)
                line("follow")
                precondition(readLine()=="blocked")
                let notice=await controller.poll()
                precondition(notice=="A task needs attention.")
                let again=await controller.poll()
                precondition(again==nil)
                let completion=controller.leave()
                precondition(!controller.following && controller.state == nil)
                await completion?.value
                line("left")
                continue
            }
            let client = try TracePhone(Invitation(readLine() ?? ""))
            if index >= 4 {
                do { _ = try await client.join(); fatalError("Redirect or oversized response accepted") }
                catch LinkError.response { continue }
            }
            let joined=try await client.join()
            precondition(!joined.active && joined.code?.count==6)
            line("joined")
            precondition(readLine()=="continue")
            let state=try await client.read()
            precondition(state.active && state.turn==5)
            if index==0 {
                let edit=state.edit!
                precondition(state.edits==true && state.monitor != true && edit.after=="value=2")
                precondition(state.notice?.contains("decision")==true)
                let done=try await client.decide(edit.ticket,allow:true)
                precondition(done.edit==nil && done.desktop==false)
                do { _ = try await client.decide(edit.ticket,allow:true); fatalError("Replay accepted") }
                catch LinkError.changed {}
            } else if index==1 {
                precondition(state.monitor==true && state.edits==false && state.answers==false && state.edit==nil)
                precondition(state.headline=="Ready for review" && state.work?.passed==2)
                precondition(state.notice?.contains("checks")==true)
            } else {
                precondition(state.edit?.after=="value=2")
                do { _ = try await client.decide(state.edit!.ticket,allow:true); fatalError("Stale edit accepted") }
                catch LinkError.changed {}
            }
            await client.leave()
            line("left")
        }
        line("passed")
    }
}
