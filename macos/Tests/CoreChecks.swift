import Foundation

@main struct CoreChecks {
    static var count = 0
    static var failures = 0
    static func expect(_ condition: @autoclosure () -> Bool, _ reason: String) {
        count += 1
        if !condition() { failures += 1; fputs("FAIL: \(reason)\n", stderr) }
    }
    static func main() async {
        if await ListenerKeeper.runIfRequested() { return }
        do {
            try await run()
            if failures != 0 { exit(1) }
        } catch LauncherError.message(let message) {
            fputs("FAIL: \(message)\n", stderr)
            exit(1)
        } catch {
            fputs("FAIL: \(error)\n", stderr)
            exit(1)
        }
    }

    static func run() async throws {
        try fixtureProcessChecks()
        if CommandLine.arguments.dropFirst().first == "--fixture-process-checks" {
            print("Swift fixture process checks: \(count) passed, 0 failed")
            return
        }
        let fm = FileManager.default
        let home = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: home) }
        // Run before the unit checks: the CLI exits while its detached server
        // stays alive. A new inspection has no launcher PID from the first run.
        fputs("Swift core checks: relaunch lifecycle\n", stderr)
        try await relaunch(home)
        fputs("Swift core checks: process, HTTP and launcher assertions\n", stderr)
        expect(Server.executablePath(Int(getpid())) != nil, "native process path lookup uses the SDK path bound")
        expect(Server.executablePath(-1) == nil, "native process path lookup refuses a missing PID")
        expect(Server.processArguments(-1) == nil, "native argument lookup refuses a missing PID")
        func argumentBytes(_ arguments: [String]) -> [UInt8] {
            var count = Int32(arguments.count)
            return withUnsafeBytes(of: &count) { Array($0) } + Array(("/saved/bun\0\0" + arguments.joined(separator: "\0") + "\0ENV=ignored\0").utf8)
        }
        let argv = ["/fixture/bun", "/fixture/server.js", "argument with spaces", ""]
        expect(Server.decodeArguments(argumentBytes(argv)) == argv, "native argument decoder preserves boundaries, spaces and empty arguments")
        expect(Server.decodeArguments([0, 0, 0, 0]) == nil && Server.decodeArguments([2, 0, 0, 0, 1]) == nil,
            "native argument decoder refuses empty and truncated records")
        for arguments in [["/fixture/bun", "/fixture/server.js"], ["/fixture/bun", "--bun", "/fixture/server.js"]] {
            expect(Server.runs(arguments: arguments, bun: "/fixture/bun", script: "/fixture/server.js"), "installed entry point has its own argument")
        }
        for arguments in [["/fixture/bun /fixture/server.js", "/foreign.js"], ["/fixture/bun", "/foreign.js", "/fixture/server.js"], ["/other/bun", "/fixture/server.js"], []] {
            expect(!Server.runs(arguments: arguments, bun: "/fixture/bun", script: "/fixture/server.js"), "forged argv0 and argument decoys refuse")
        }
        expect(Version("1.4.0")! > Version("1.3.3")!, "numeric version order")
        expect(Version("1.10.0")! > Version("1.9.9")!, "multi-digit version")
        expect(Version("bad") == nil && Version("1.2") == nil, "invalid versions")
        expect(Server.classify(status: 204, marker: "1", key: nil) == .ready(nil), "health marker")
        expect(Server.classify(status: 204, marker: nil, key: nil) == .busy, "foreign HEAD")
        expect(Server.classify(status: 200, marker: "1", key: nil) == .busy, "wrong status")
        expect(Server.classify(status: 403, marker: nil, key: nil) == .busy, "unmatched access key")
        let vanished = ListenerCheck(owned: false, verified: false, description: "?", reason: "empty lsof", absent: true)
        expect(Server.listenerDecision(vanished, recheck: .free) == .wait, "a listener that exits after HEAD keeps startup waiting")
        let hiddenRechecks: [Probe?] = [nil, .busy, .waiting, .ready(nil), .accessUnavailable("1.11.0")]
        for recheck in hiddenRechecks {
            expect(Server.listenerDecision(vanished, recheck: recheck) == .refuseOtherUser, "an unlisted listener that still answers or times out retains the other-user refusal")
        }
        let foreignOwner = ListenerCheck(owned: false, verified: false, description: "foreign", reason: "different uid")
        let unverified = ListenerCheck(owned: true, verified: false, description: "foreign", reason: "ancestry refused")
        let proven = ListenerCheck(owned: true, verified: true, description: "bun", reason: "verified")
        expect(proven.canOpen && !foreignOwner.canOpen && !unverified.canOpen, "Open existing is reserved for an owned verified installation")
        for listener in [foreignOwner, unverified] {
            expect(Server.existingKey(.ready("fixture"), listener: listener) == nil, "an untrusted manual open never gets a key")
        }
        for probe in [Probe.busy, .waiting, .free, .accessUnavailable("2.0.0"), .ready(nil)] {
            expect(Server.existingKey(probe, listener: proven) == nil, "a refused or absent key is never reused by the button")
        }
        expect(Server.existingKey(.ready("fixture"), listener: proven) == "fixture", "a freshly accepted saved key may open the verified instance")
        let namedRechecks: [Probe?] = [nil, .free, .busy, .waiting]
        for recheck in namedRechecks {
            expect(Server.listenerDecision(foreignOwner, recheck: recheck) == .refuseOtherUser, "a named foreign owner always retains its refusal")
            expect(Server.listenerDecision(unverified, recheck: recheck) == .refuseOwner, "a named unverified listener always retains owner guidance")
            expect(Server.listenerDecision(proven, recheck: recheck) == .wait, "a verified booting listener retains its readiness wait")
        }
        expect(Server.stoppedAfter(.waiting, listener: proven) == 8, "a slow answer from the verified server is not a stop, and a hung server still surfaces")
        for probe in [Probe.free, .busy, .accessUnavailable("2.0.0")] {
            expect(Server.stoppedAfter(probe, listener: proven) == 2, "only a missing answer earns a verified server more monitor probes")
        }
        for listener in [vanished, foreignOwner, unverified] {
            expect(Server.stoppedAfter(.waiting, listener: listener) == 2, "a silent port without the verified server stops after two probes")
        }
        let unreadableListener = ListenerCheck(owned: false, verified: false, description: "?", reason: "lsof could not run")
        expect(Server.listenerDecision(unreadableListener, recheck: .free) == .refuseOtherUser, "failure to run lsof does not prove an absent listener")
        let longCommand = String(repeating: "довгий аргумент ", count: 4000)
        let processRows = [42: "42 43 /fixture/bun /fixture/server.js \(longCommand)", 43: "43 1 /fixture/bun /fixture/cli.mjs"]
        var requested: [Int] = []
        let verified = await Server.verifyAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs") { pid in
            requested.append(pid); return processRows[pid]
        }
        expect(verified && requested == [42, 43], "long Unicode process commands retain identity and query only needed PIDs")
        let genuineArguments = [42: ["/fixture/bun", "/fixture/server.js"], 43: ["/fixture/bun", "/fixture/cli.mjs"]]
        let bounded = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs",
            readExecutable: { _ in "/fixture/bun" }, readArguments: { genuineArguments[$0] }) { processRows[$0] }
        expect(bounded.verified, "real argument boundaries accept installed Viewer and CLI")
        for target in [42, 43] {
            var spoofed = genuineArguments
            spoofed[target] = [genuineArguments[target]!.joined(separator: " "), "/foreign.mjs"]
            let refused = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs",
                readExecutable: { _ in "/fixture/bun" }, readArguments: { spoofed[$0] }) { processRows[$0] }
            expect(!refused.verified, "each forged argv0 refuses even when every ps row matches")
        }
        let missingArguments = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs",
            readArguments: { _ in nil }) { processRows[$0] }
        expect(!missingArguments.verified && missingArguments.reason.contains("arguments unavailable"), "unreadable arguments fail closed")
        for target in [42, 43] {
            var currentArguments = genuineArguments
            let replacedArguments = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs",
                readExecutable: { pid in
                    if pid == target { currentArguments[pid] = ["/fixture/bun", "/foreign.mjs"] }
                    return "/fixture/bun"
                }, readArguments: { currentArguments[$0] }) { processRows[$0] }
            expect(!replacedArguments.verified && replacedArguments.reason.contains("changed"), "Viewer and CLI arguments replaced across executable awaits refuse independently")
        }
        let foreignCLI = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs",
            readExecutable: { $0 == 42 ? "/fixture/bun" : "/foreign/bun" }, readArguments: { genuineArguments[$0] }) { processRows[$0] }
        expect(!foreignCLI.verified && foreignCLI.reason.contains("CLI executable"), "a foreign CLI executable cannot borrow genuine argument strings")
        let hostRows = [42: "42 43 /fixture/bun /fixture/runtime-host.mjs", 43: "43 1 /fixture/bun /fixture/cli.mjs"]
        let verifiedHost = await Server.verifyAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
            runtimeHost: "/fixture/runtime-host.mjs", cli: "/fixture/cli.mjs") { hostRows[$0] }
        expect(verifiedHost, "runtime host stable listener follows its installed release and CLI ancestry")
        for script in ["/fixture/server.js", "/fixture/runtime-host.mjs"] {
            let orphan = [42: "42 1 /fixture/bun \(script)"]
            let detached = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
                runtimeHost: "/fixture/runtime-host.mjs", cli: "/fixture/cli.mjs", recorded: true, readExecutable: { _ in "/fixture/bun" }) { orphan[$0] }
            expect(detached.verified, "kernel-proven installed orphan survives the CLI: \(detached.reason)")
            let unrecorded = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
                runtimeHost: "/fixture/runtime-host.mjs", cli: "/fixture/cli.mjs", readExecutable: { _ in "/fixture/bun" }) { orphan[$0] }
            expect(!unrecorded.verified && unrecorded.reason.contains("no launcher"), "a same-Bun copied title without a recorded birth identity receives no trust")
            let executables: [String?] = [nil, "/foreign/bun", "/fixture/bun-similar"]
            for executable in executables {
                let decoy = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
                    runtimeHost: "/fixture/runtime-host.mjs", cli: "/fixture/cli.mjs", readExecutable: { _ in executable }) { orphan[$0] }
                expect(!decoy.verified && decoy.reason.contains("executable"), "a copied title or unreadable executable never proves an orphan")
            }
        }
        for command in ["/foreign/python /fixture/bun /fixture/server.js", "/fixture/bun /fixture/server.js.foreign", "/fixture/bun /foreign.js /fixture/server.js"] {
            let decoy = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
                cli: "/fixture/cli.mjs", readExecutable: { _ in "/fixture/bun" }) { _ in "42 1 \(command)" }
            expect(!decoy.verified, "even a kernel-proven Bun cannot borrow a Viewer argument path")
        }
        var identityReads = 0
        let changedExecutable = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
            cli: "/fixture/cli.mjs", readExecutable: { _ in "/fixture/bun" }) { _ in
            identityReads += 1
            return identityReads == 1 ? "42 1 /fixture/bun /fixture/server.js" : "42 1 /foreign/server"
        }
        expect(!changedExecutable.verified && changedExecutable.reason.contains("changed during"), "a changed identity after the executable await refuses reuse")
        for listener in ["/foreign/python /foreign/http.py", "/fixture/python /foreign/http.py"] {
            let borrowed = [42: "42 43 \(listener)", 43: "43 44 /fixture/bun /fixture/runtime-host.mjs", 44: "44 1 /fixture/bun /fixture/cli.mjs"]
            let result = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
                runtimeHost: "/fixture/runtime-host.mjs", cli: "/fixture/cli.mjs") { borrowed[$0] }
            expect(!result.verified && result.reason.contains("listener PID does not run"), "foreign HTTP listener cannot inherit Viewer/runtime-host ancestry")
        }
        let foreignHost = [42: "42 43 /foreign/bun /fixture/runtime-host.mjs", 43: "43 1 /fixture/bun /fixture/cli.mjs"]
        let refusedHost = await Server.verifyAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js",
            runtimeHost: "/fixture/runtime-host.mjs", cli: "/fixture/cli.mjs") { foreignHost[$0] }
        expect(!refusedHost, "a foreign runtime host cannot borrow the installed CLI ancestry")
        for rows in [[42: "42 1 /foreign/server"], [42: "42 43 /fixture/bun /fixture/server.js", 43: "43 42 /unrelated"], [42: "99 1 /fixture/bun /fixture/server.js /fixture/cli.mjs"], [:]] {
            let refused = await Server.verifyAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs") { rows[$0] }
            expect(!refused, "foreign, cyclic, changed and missing process identities refuse reuse")
        }
        // macOS spells one file /tmp/... and /private/tmp/...; Bun reports a
        // resolved path while the app names the path it was given.
        expect(Server.comparablePath("/private/tmp/h/bun /private/var/f/server.js") == "/tmp/h/bun /var/f/server.js", "private aliases compare as one path")
        expect(Server.comparablePath("/fixture/private/tmp/bun") == "/fixture/private/tmp/bun", "only a leading private alias is folded")
        let aliasRows = [42: "42 43 /private/tmp/h/bun --bun /private/tmp/h/server.js", 43: "43 1 /tmp/h/bun /tmp/h/cli.mjs --no-open"]
        let aliased = await Server.explainAncestry(listenerPID: 42, bun: "/tmp/h/bun", server: "/tmp/h/server.js", cli: "/private/tmp/h/cli.mjs") { aliasRows[$0] }
        expect(aliased.verified, "listener verifies across /private aliases (\(aliased.reason))")
        let renamedLauncher = [42: "42 43 /fixture/bun /fixture/server.js", 43: "43 1 node-supervisor"]
        let ownLauncher = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs", launcherPID: 43) { renamedLauncher[$0] }
        expect(ownLauncher.verified, "the CLI process this app started is the launcher by identity")
        let otherLauncher = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs", launcherPID: 77) { renamedLauncher[$0] }
        expect(!otherLauncher.verified && otherLauncher.reason.contains("no launcher"), "another process ID never stands in for the launcher (\(otherLauncher.reason))")
        for command in ["/foreign/python /fixture/bun /fixture/server.js", "/fixture/bun /fixture/server.js.foreign", "/fixture/bun /foreign.js /fixture/server.js"] {
            let rows = [42: "42 43 \(command)", 43: "43 1 /fixture/bun /fixture/cli.mjs"]
            let impostor = await Server.verifyAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs") { rows[$0] }
            expect(!impostor, "decoy argument paths cannot prove a Viewer")
        }
        let foreignViewer = [42: "42 43 /foreign/bun /fixture/server.js", 43: "43 1 /fixture/bun /fixture/cli.mjs"]
        let ownForeign = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs", launcherPID: 43) { foreignViewer[$0] }
        expect(!ownForeign.verified && ownForeign.reason.contains("listener PID does not run"), "the app's own launcher does not vouch for a foreign Viewer (\(ownForeign.reason))")
        let unreadable = await Server.explainAncestry(listenerPID: 42, bun: "/fixture/bun", server: "/fixture/server.js", cli: "/fixture/cli.mjs") { _ in nil }
        expect(!unreadable.verified && unreadable.reason.contains("process 42 unreadable"), "an unreadable listener names its guard (\(unreadable.reason))")
        let listing = Server.listingProcesses("lsof: WARNING: can't stat() fixture\np42\ncbun\nu501\nf9\np77\ncbun\nu502\nf9\n")
        expect(listing.count == 2 && listing[0].pid == 42 && listing[0].uid == "501" && listing[1].pid == 77 && listing[1].uid == "502", "every listing process keeps its own owner")
        let otherUID = String(getuid() + 1)
        for output in ["p42\ncbun\nu\(otherUID)\n", "p42\ncbun\nu\(getuid())\np77\ncbun\nu\(otherUID)\n", "p42\ncbun\n"] {
            let refused = await Server.listener(environment: [:], readListing: { (0, output) })
            expect(!refused.owned && !refused.verified && !refused.canOpen && refused.reason.contains("owner is not uid"), "another or missing uid refuses before installation checks and never offers Open existing")
        }
        do {
            let process = Process(); process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            process.arguments = ["-c", "import sys; print('ready', flush=True); sys.stdin.read()", String(repeating: "x", count: 40000), "перевірка"]
            let input = Pipe(), output = Pipe(); process.standardInput = input; process.standardOutput = output
            try process.run()
            defer { try? input.fileHandleForWriting.close(); _ = FixtureProcess.stop(process) }
            let ready = try FixtureProcess.readyLine(output, named: "long-argv Python process")
            expect(ready == Data("ready".utf8), "owned process is ready before reading its identity")
            let row = await Server.processRow(Int(process.processIdentifier), environment: ["LC_ALL": "en_US.UTF-8"])
            expect(row?.split(whereSeparator: \.isWhitespace).first == Substring(String(process.processIdentifier)) && row!.utf8.count > 32768 && row!.contains("перевірка"), "real targeted ps preserves PID and Unicode beyond diagnostic tail limits")
        }
        let absent = try Installations.discover(home)
        expect(absent == nil, "fresh account needs confirmation")
        let root = Installations.runtime(home)
        let bun = root.appendingPathComponent("bun/bin/bun")
        let package = root.appendingPathComponent("packages/node_modules/delegatus-cli")
        try fm.createDirectory(at: bun.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("#!/bin/sh\nexit 0\n".utf8).write(to: bun)
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: bun.path)
        for file in ["bin/cli.mjs", "dist/standalone/server.js", "dist/runtime-host.mjs"] {
            let destination = package.appendingPathComponent(file)
            try fm.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data().write(to: destination)
        }
        try Data("{\"name\":\"delegatus-cli\",\"version\":\"2.0.0\"}".utf8).write(to: package.appendingPathComponent("package.json"))
        let privateInstall = try Installations.discover(home)
        expect(privateInstall?.bun == bun, "private install with spaces")
        let state = home.appendingPathComponent("custom-state")
        let releaseID = Installations.installID(package)
        // The CLI hashes the package root's real path; a home reached through a
        // symlink (as /tmp reaches /private/tmp) names the same release record.
        let alias = home.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
        try fm.createSymbolicLink(at: alias, withDestinationURL: home)
        defer { try? fm.removeItem(at: alias) }
        let aliasPackage = alias.appendingPathComponent("Library/Application Support/Delegatus/Runtime/packages/node_modules/delegatus-cli")
        expect(Installations.realPath(aliasPackage) == Installations.realPath(package) && !Installations.realPath(package).contains(alias.lastPathComponent),
            "real path resolves the alias (\(Installations.realPath(aliasPackage)))")
        expect(Installations.installID(aliasPackage) == releaseID, "an aliased home keeps the CLI's install id")
        let activePackage = home.appendingPathComponent(".cache/delegatus/self-update/\(releaseID)/releases/npm-2.1.0/node_modules/delegatus-cli")
        for file in ["dist/standalone/server.js", "dist/runtime-host.mjs"] {
            let destination = activePackage.appendingPathComponent(file)
            try fm.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data().write(to: destination)
        }
        try Data("{\"name\":\"delegatus-cli\",\"version\":\"2.1.0\"}".utf8).write(to: activePackage.appendingPathComponent("package.json"))
        let pointer = state.appendingPathComponent("self-update/release-\(releaseID).json")
        try fm.createDirectory(at: pointer.deletingLastPathComponent(), withIntermediateDirectories: true)
        let published = ["kind": "package", "version": "2.1.0", "sha": String(repeating: "a", count: 40), "baseVersion": "2.0.0", "dir": activePackage.path]
        try JSONSerialization.data(withJSONObject: published).write(to: pointer)
        let resolvedPackage = Installations.serverPackageRoot(home: home, environment: ["LLV_STATE_DIR": state.path], install: privateInstall!)
        expect(resolvedPackage.standardizedFileURL.path == activePackage.standardizedFileURL.path, "process verification follows the validated installed release pointer (actual: \(resolvedPackage.path), expected: \(activePackage.path))")
        try Data("{\"name\":\"delegatus-cli\",\"version\":\"1.11.0\"}".utf8).write(to: package.appendingPathComponent("package.json"))
        var legacyBasePointer = published; legacyBasePointer["baseVersion"] = "1.11.0"
        try JSONSerialization.data(withJSONObject: legacyBasePointer).write(to: pointer)
        expect(Installations.legacyVersion(home: home, environment: ["LLV_STATE_DIR": state.path], install: privateInstall!) == nil, "a modern active package never inherits its legacy base CLI's root fallback")
        try JSONSerialization.data(withJSONObject: published).write(to: pointer)
        for version in ["1.11.0", "2.0.0", "1.11.0-rc.1", "invalid", "0.9.0"] {
            try Data("{\"name\":\"delegatus-cli\",\"version\":\"\(version)\"}".utf8).write(to: package.appendingPathComponent("package.json"))
            let legacy = Installations.legacyVersion(home: home, environment: [:], install: privateInstall!)
            expect(legacy == (version == "1.11.0" ? version : nil), "only a stable active v1 package enables legacy readiness")
        }
        try Data("{\"name\":\"foreign\",\"version\":\"1.11.0\"}".utf8).write(to: package.appendingPathComponent("package.json"))
        expect(Installations.legacyVersion(home: home, environment: [:], install: privateInstall!) == nil, "a version without package identity never enables fallback")
        try Data("{\"name\":\"delegatus-cli\",\"version\":\"2.0.0\"}".utf8).write(to: package.appendingPathComponent("package.json"))
        var untrustedPointer = published; untrustedPointer["dir"] = home.appendingPathComponent("foreign-package").path
        try JSONSerialization.data(withJSONObject: untrustedPointer).write(to: pointer)
        expect(Installations.serverPackageRoot(home: home, environment: ["LLV_STATE_DIR": state.path], install: privateInstall!).standardizedFileURL.path == package.standardizedFileURL.path, "release pointer cannot redirect process verification outside the private release tree")
        let service = Installations.serviceFile(home)
        try fm.createDirectory(at: service.deletingLastPathComponent(), withIntermediateDirectories: true)
        let serviceObject: [String: Any] = ["Label": "org.delegatus.server", "ProgramArguments": [bun.path, package.appendingPathComponent("bin/cli.mjs").path, "--no-open", "--port", "8898"], "EnvironmentVariables": ["LLV_STATE_DIR": home.appendingPathComponent("custom-state").path, "XDG_CONFIG_HOME": home.appendingPathComponent("custom-config").path]]
        let plist = try PropertyListSerialization.data(fromPropertyList: serviceObject, format: .xml, options: 0)
        let xml = String(decoding: plist, as: UTF8.self).replacingOccurrences(of: "<plist", with: Installations.marker + "\n<plist")
        try Data(xml.utf8).write(to: service)
        let owned = try Installations.discover(home)
        expect(owned?.service == service, "owned login service wins discovery")
        expect(owned?.environment["LLV_STATE_DIR"] == home.appendingPathComponent("custom-state").path, "captured service state")
        let direct = Installations.withoutService(owned!)
        expect(direct.service == nil && direct.bun == owned?.bun && direct.cli == owned?.cli, "login removal keeps selected installation")
        expect(direct.environment["LLV_STATE_DIR"] == owned?.environment["LLV_STATE_DIR"] && direct.environment["XDG_CONFIG_HOME"] == owned?.environment["XDG_CONFIG_HOME"], "login removal keeps state and key roots")
        let env = Installations.childEnvironment(home: home, install: owned, language: "uk")
        expect(env["LLV_STATE_DIR"] == owned?.environment["LLV_STATE_DIR"], "service settings reach child")
        try Data(xml.replacingOccurrences(of: Installations.marker, with: "<!-- foreign -->").utf8).write(to: service)
        do { _ = try Installations.discover(home); expect(false, "foreign service must refuse") } catch { expect(true, "foreign service refused") }
        try fm.removeItem(at: service)
        let config = home.appendingPathComponent(".config/delegatus")
        try fm.createDirectory(at: config, withIntermediateDirectories: true)
        let key = String(repeating: "a", count: 32)
        try Data((key + "\n").utf8).write(to: config.appendingPathComponent("token"))
        expect(Server.key(home: home, environment: [:]) == key, "key file resolution")
        let probeInstall = Installation(bun: bun, cli: package.appendingPathComponent("bin/cli.mjs"))
        let authMarker = home.appendingPathComponent("probe-auth-received")
        for mode in ["open", "key", "unauthorized", "foreign", "redirect", "not-found"] {
            let child = Process(); child.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            child.arguments = ["macos/Tests/ProbeServer.py"]; child.environment = ["PROBE_MODE": mode, "PROBE_AUTH_FILE": authMarker.path]
            let pipe = Pipe(); child.standardOutput = pipe
            try child.run()
            defer { _ = FixtureProcess.stop(child) }
            let data = try FixtureProcess.readyLine(pipe, named: "HTTP \(mode) fixture")
            let port = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            guard let number = Int(port), (1...65535).contains(number),
                  let address = URL(string: "http://127.0.0.1:\(number)") else { fatalError("fixture port") }
            let result = await Server.probe(home: home, environment: [:], install: probeInstall, address: address)
            if mode == "not-found" {
                expect(result == .busy && !fm.fileExists(atPath: authMarker.path), "foreign 404 receives no saved key")
            }
            if mode == "key" || mode == "unauthorized" {
                expect(result == .busy && !fm.fileExists(atPath: authMarker.path), "refusing listener receives no saved key")
                try fm.removeItem(at: config.appendingPathComponent("token"))
                let missing = await Server.probe(home: home, environment: [:], install: probeInstall, address: address)
                expect(missing == .busy, "missing key cannot reuse a protected server")
                try Data(String(repeating: "b", count: 32).utf8).write(to: config.appendingPathComponent("token"))
                let wrong = await Server.probe(home: home, environment: [:], install: probeInstall, address: address)
                expect(wrong == .busy, "wrong key cannot reuse a protected server")
                let environmentKey = await Server.probe(home: home, environment: ["LLV_TOKEN": key], install: probeInstall, address: address)
                expect(environmentKey == .busy && !fm.fileExists(atPath: authMarker.path), "unverified listener receives no environment key")
                let alternate = home.appendingPathComponent("alternate/agent-log-viewer")
                try fm.createDirectory(at: alternate, withIntermediateDirectories: true)
                try Data(key.utf8).write(to: alternate.appendingPathComponent("token"))
                let legacy = await Server.probe(home: home, environment: ["XDG_CONFIG_HOME": alternate.deletingLastPathComponent().path], install: probeInstall, address: address)
                expect(legacy == .busy && !fm.fileExists(atPath: authMarker.path), "unverified listener receives no legacy key")
                try Data(key.utf8).write(to: config.appendingPathComponent("token"))
            }
            expect(FixtureProcess.stop(child), "HTTP \(mode) fixture exits")
            expect(result == .busy, "unverified real HTTP \(mode) refuses even a copied marker")
            let free = await Server.probe(home: home, environment: [:], install: probeInstall, address: address)
            expect(free == .free, "closed fixture is free")
        }
        func refusal(_ result: MenuWindowLookup) -> String {
            if case .refused(let reason) = result { return reason }
            return ""
        }
        let menuRows: [[String: Any]] = [
            ["kCGWindowOwnerPID": 7, "kCGWindowLayer": 0, "kCGWindowNumber": 10],
            ["kCGWindowOwnerPID": 7, "kCGWindowLayer": 24, "kCGWindowNumber": 11],
            ["kCGWindowOwnerPID": 8, "kCGWindowLayer": 101, "kCGWindowNumber": 12, "kCGWindowOwnerName": "Other"],
            ["kCGWindowOwnerPID": 7, "kCGWindowLayer": 101, "kCGWindowNumber": 13],
        ]
        expect(MenuWindowLookup.select(menuRows, ownerPID: 7, menuLevel: 101) == .found(13), "menu capture takes the owned pop-up window, never the menu bar or another process")
        let bridged: [[String: Any]] = [["kCGWindowOwnerPID": NSNumber(value: 7), "kCGWindowLayer": NSNumber(value: 101), "kCGWindowNumber": NSNumber(value: 5)]]
        expect(MenuWindowLookup.select(bridged, ownerPID: 7, menuLevel: 101) == .found(5), "window-list numbers bridge from NSNumber")
        let layerRefusal = refusal(MenuWindowLookup.select(Array(menuRows.prefix(3)), ownerPID: 7, menuLevel: 101))
        expect(layerRefusal.hasPrefix("layer:") && layerRefusal.contains("0,24") && layerRefusal.contains("Other"), "menu capture names the layer guard, the owned layers and the foreign menu window")
        let ownerRefusal = refusal(MenuWindowLookup.select([menuRows[2]], ownerPID: 7, menuLevel: 101))
        expect(ownerRefusal.hasPrefix("owner:") && ownerRefusal.contains("Other"), "a foreign menu window is refused under the owner guard")
        expect(refusal(MenuWindowLookup.select([], ownerPID: 7, menuLevel: 101)).hasPrefix("owner:"), "an empty window list refuses under the owner guard")
        let unnumbered: [[String: Any]] = [["kCGWindowOwnerPID": 7, "kCGWindowLayer": 101]]
        expect(refusal(MenuWindowLookup.select(unnumbered, ownerPID: 7, menuLevel: 101)).hasPrefix("number:"), "an owned menu window without a number refuses under the number guard")
        let timed = try await Server.run("/bin/sleep", ["30"], environment: [:], timeout: 0.1)
        expect(timed.0 != 0, "bounded child probe exits")
        print("Swift core checks: \(count) passed, 0 failed")
    }

    static func fixtureProcessChecks() throws {
        func launch(_ script: String) throws -> (Process, Pipe) {
            let child = Process(), output = Pipe()
            child.executableURL = URL(fileURLWithPath: "/bin/sh")
            child.arguments = ["-c", script]
            child.standardOutput = output
            try child.run()
            return (child, output)
        }

        do {
            let (child, output) = try launch("printf '%05000d\\n' 0")
            defer { _ = FixtureProcess.stop(child) }
            let line = try FixtureProcess.readyLine(output, named: "split line")
            expect(line == Data(repeating: 48, count: 5000), "readiness reader assembles a complete line across reads")
        }
        do {
            let (child, output) = try launch(#"printf '%s\n' '{"pid":42,"port":12345,"cli":43}'"#)
            defer { _ = FixtureProcess.stop(child) }
            let handshake = try FixtureProcess.handshake(output, named: "complete handshake")
            expect(handshake.pid == 42 && handshake.port == 12345 && handshake.cli == 43, "a complete handshake preserves process identities and port")
        }
        for line in [#"{"pid":42"#, #"{"pid":42,"port":0,"cli":43}"#,
                     #"{"pid":42,"port":12345,"cli":0}"#, #"{"pid":42,"port":12345}"#] {
            let (child, output) = try launch("printf '%s\\n' '\(line)'")
            defer { _ = FixtureProcess.stop(child) }
            do {
                _ = try FixtureProcess.handshake(output, named: "invalid handshake")
                expect(false, "a broken handshake must fail")
            } catch LauncherError.message(let message) {
                expect(message == "invalid handshake: invalid process handshake",
                    "a broken handshake reports which fixture failed")
            }
        }
        for (script, failure) in [
            ("printf partial", "stdout closed before readiness line"),
            ("exec /bin/sleep 30", "timed out waiting for readiness line"),
            ("printf '%08200d\\n' 0", "oversized readiness line"),
        ] {
            let (child, output) = try launch(script)
            defer { _ = FixtureProcess.stop(child) }
            do {
                _ = try FixtureProcess.readyLine(output, named: "incomplete fixture", timeout: 1)
                expect(false, "incomplete readiness must fail")
            } catch LauncherError.message(let message) {
                expect(message == "incomplete fixture: \(failure)", "incomplete readiness names the fixture and cause")
            }
            expect(FixtureProcess.stop(child), "incomplete fixture exits")
        }
        do {
            // The launcher can exit while a second process still holds its
            // stdout open. EOF cannot signal failure in that topology.
            let output = Pipe()
            func launchWriter(_ command: String) throws -> Process {
                let child = Process()
                child.executableURL = URL(fileURLWithPath: "/bin/sh")
                child.arguments = ["-c", command]
                child.standardOutput = output.fileHandleForWriting
                try child.run()
                return child
            }
            let peer = try launchWriter("exec /bin/sleep 30")
            defer { _ = FixtureProcess.stop(peer) }
            let launcher = try launchWriter("exit 7")
            defer { _ = FixtureProcess.stop(launcher) }
            try output.fileHandleForWriting.close()
            expect(FixtureProcess.exited(launcher, within: 2) && launcher.terminationStatus == 7,
                "launcher exits before the readiness read")
            do {
                _ = try FixtureProcess.readyLine(output, named: "shared stdout", timeout: 1)
                expect(false, "the remaining writer must not keep the readiness read open")
            } catch LauncherError.message(let message) {
                expect(message == "shared stdout: timed out waiting for readiness line" && peer.isRunning,
                    "the read times out while a live peer still holds stdout")
            }
            expect(FixtureProcess.stop(peer), "the remaining writer exits")
        }
        do {
            // Trial the read with its deadline disabled. A separate owned
            // watchdog closes the writer so a broken read cannot hang CI.
            let output = Pipe()
            let peer = Process()
            peer.executableURL = URL(fileURLWithPath: "/bin/sh")
            peer.arguments = ["-c", "exec /bin/sleep 30"]
            peer.standardOutput = output.fileHandleForWriting
            try peer.run()
            try output.fileHandleForWriting.close()
            let watchdog = Process()
            watchdog.executableURL = URL(fileURLWithPath: "/bin/sh")
            watchdog.arguments = ["-c", "sleep 1; kill -TERM \(peer.processIdentifier)"]
            try watchdog.run()
            do {
                _ = try FixtureProcess.readyLine(output, named: "deadline-disabled trial", deadlineEnabled: false)
                expect(false, "deadline-disabled read must fail after the independent watchdog closes its writer")
            } catch LauncherError.message(let message) {
                expect(message == "deadline-disabled trial: stdout closed before readiness line",
                    "the independent watchdog releases the deadline-disabled read")
            }
            expect(FixtureProcess.exited(watchdog, within: 2), "independent read watchdog exits")
            expect(FixtureProcess.stop(peer) && peer.terminationStatus == SIGTERM,
                "independent read watchdog terminates and reaps its owned writer")
        }
        let (child, output) = try launch("trap '' TERM; printf 'ready\\n'; exec /bin/sleep 30")
        defer { _ = FixtureProcess.stop(child) }
        let line = try FixtureProcess.readyLine(output, named: "TERM-ignoring fixture")
        expect(line == Data("ready".utf8), "TERM-ignoring fixture reached its signal barrier")
        expect(FixtureProcess.stop(child, grace: 0.1) && child.terminationStatus == SIGKILL,
            "cleanup escalates and reaps a fixture that ignores TERM")
    }

    static func relaunch(_ home: URL) async throws {
        let fm = FileManager.default
        // Throw here so a failing lifecycle assertion still tears down its
        // recorded children before the test executable exits.
        func check(_ condition: Bool, _ reason: String) throws {
            count += 1
            if !condition { throw LauncherError.message(reason) }
        }
        let located = try await Server.run("/usr/bin/which", ["bun"], environment: ProcessInfo.processInfo.environment)
        let source = located.1.trimmingCharacters(in: .whitespacesAndNewlines)
        try check(located.0 == 0 && fm.isExecutableFile(atPath: source), "relaunch fixture needs the CI Bun")
        let root = home.appendingPathComponent("relaunch")
        let bun = root.appendingPathComponent("bun")
        let cli = root.appendingPathComponent("bin/cli.mjs")
        let server = root.appendingPathComponent("dist/standalone/server.js")
        for file in [cli, server, root.appendingPathComponent("dist/runtime-host.mjs")] {
            try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data().write(to: file)
        }
        try fm.copyItem(at: URL(fileURLWithPath: Installations.realPath(URL(fileURLWithPath: source))), to: bun)
        let fixtureExecutable = Installations.realPath(bun)
        let install = Installation(bun: bun, cli: cli)
        func stopDetachedViewer(_ receipt: URL) throws {
            guard let text = try? String(contentsOf: receipt, encoding: .utf8), let pid = Int32(text), pid > 1 else {
                throw LauncherError.message("detached fixture cleanup: missing or invalid PID receipt")
            }
            guard let generation = Server.listenerIdentity(Int(pid), install: install, package: root) else {
                if kill(pid, 0) != 0 && errno == ESRCH { return }
                throw LauncherError.message("detached fixture cleanup: PID receipt has no readable process generation")
            }
            func generationIsAlive() -> Bool {
                guard let current = Server.listenerIdentity(Int(pid), install: install, package: root) else { return false }
                return current.birth == generation.birth && getpgid(pid) == pid
                    && Server.executablePath(Int(pid)) == fixtureExecutable
            }
            guard generationIsAlive() else {
                throw LauncherError.message("detached fixture cleanup: PID receipt does not identify the owned Bun generation")
            }
            guard generationIsAlive() else { return }
            if kill(pid, SIGTERM) != 0 && errno != ESRCH && generationIsAlive() {
                throw LauncherError.message("detached fixture cleanup: SIGTERM failed (errno \(errno))")
            }
            let deadline = DispatchTime.now() + 2
            while generationIsAlive() && DispatchTime.now() < deadline { Thread.sleep(forTimeInterval: 0.01) }
            if generationIsAlive() {
                guard generationIsAlive() else { return }
                guard kill(pid, SIGKILL) == 0 || errno == ESRCH else {
                    if generationIsAlive() { throw LauncherError.message("detached fixture cleanup: SIGKILL failed (errno \(errno))") }
                    return
                }
                let killDeadline = DispatchTime.now() + 2
                while generationIsAlive() && DispatchTime.now() < killDeadline { Thread.sleep(forTimeInterval: 0.01) }
            }
            let reapDeadline = DispatchTime.now() + 2
            while kill(pid, 0) == 0 && DispatchTime.now() < reapDeadline { Thread.sleep(forTimeInterval: 0.01) }
            guard kill(pid, 0) != 0 && errno == ESRCH else {
                throw LauncherError.message("detached fixture cleanup: process \(pid) was not reaped after SIGKILL")
            }
        }
        var teardownErrors: [String] = []
        func attemptTeardowns(_ actions: [() throws -> Void]) -> [String] {
            teardownErrors.removeAll(keepingCapacity: true)
            for action in actions {
                do { try action() }
                catch { teardownErrors.append(String(describing: error)) }
            }
            return teardownErrors
        }
        func runTeardowns(_ actions: [() throws -> Void]) {
            let errors = attemptTeardowns(actions)
            for error in errors { expect(false, "fixture cleanup failed: \(error)") }
        }
        try Data(#"{"name":"delegatus-cli","version":"2.0.0"}"#.utf8).write(to: root.appendingPathComponent("package.json"))
        try Data(#"""
        import {existsSync,readFileSync,writeFileSync} from 'node:fs';
        import {join} from 'node:path';
        const phase=join(import.meta.dir,'../../phase'), auth=join(import.meta.dir,'../../auth');
        const server = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request) {
          const diagnostics = new URL(request.url).pathname !== '/';
          const mode=existsSync(phase)?readFileSync(phase,'utf8'):'open';
          if(request.headers.has('Authorization')) writeFileSync(auth,'received');
          if(mode==='key' && request.headers.get('Authorization')!=='Bearer '+'a'.repeat(32)) return new Response(null,{status:403});
          if(mode==='slow') await Bun.sleep(4000);
          if(mode==='not-found' && diagnostics) return new Response(null,{status:404});
          return new Response(null, {status:diagnostics?204:200,headers:diagnostics?{'x-delegatus-diagnostics':'1'}:{}});
        }});
        console.log(JSON.stringify({pid:process.pid,port:server.port,cli:process.ppid}));
        """#.utf8).write(to: server)
        try Data(#"""
        import {spawn} from 'node:child_process';
        import {writeFileSync} from 'node:fs';
        const child=spawn(process.execPath,[process.argv[1].replace('bin/cli.mjs','dist/standalone/server.js')],{detached:true,stdio:['ignore','inherit','inherit']});
        writeFileSync(process.argv[2],String(child.pid));
        process.stdin.resume();
        """#.utf8).write(to: cli)
        let env = ["HOME": home.path, "XDG_CONFIG_HOME": root.appendingPathComponent("config").path,
            "LLV_STATE_DIR": root.appendingPathComponent("state").path, "TMPDIR": fm.temporaryDirectory.path]
        let timeoutScript = root.appendingPathComponent("readiness-timeout.mjs")
        let timeoutReceipt = root.appendingPathComponent("readiness-timeout-pid")
        let timeoutReady = root.appendingPathComponent("readiness-timeout-ready")
        try Data("""
        import {spawn} from 'node:child_process';
        import {writeFileSync} from 'node:fs';
        const [receipt,ready]=process.argv.slice(2);
        writeFileSync(receipt,'');
        const child=spawn(process.execPath,['-e',`process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(receipt)},String(process.pid)),150);setInterval(()=>{},1000)`],{detached:true,stdio:'ignore'});
        process.stdin.resume();
        """.utf8).write(to: timeoutScript)
        let timeoutLauncher = Process(); timeoutLauncher.executableURL = bun
        timeoutLauncher.arguments = [timeoutScript.path, timeoutReceipt.path, timeoutReady.path]; timeoutLauncher.environment = env
        let timeoutOutput = Pipe(), timeoutInput = Pipe()
        timeoutLauncher.standardOutput = timeoutOutput; timeoutLauncher.standardInput = timeoutInput
        try timeoutLauncher.run()
        defer { runTeardowns([
            { guard FixtureProcess.stop(timeoutLauncher) else { throw LauncherError.message("timeout launcher did not exit") } },
            { try stopDetachedViewer(timeoutReceipt) },
        ]) }
        let readinessDeadline = DispatchTime.now() + 10
        var detachedPID: Int32?
        while DispatchTime.now() < readinessDeadline {
            let text = try? String(contentsOf: timeoutReceipt, encoding: .utf8)
            let candidate = text.flatMap { Int32($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            if let candidate, candidate > 1, fm.fileExists(atPath: timeoutReady.path),
               let identity = Server.listenerIdentity(Int(candidate), install: install, package: root),
               identity.bun == fixtureExecutable, getpgid(candidate) == candidate {
                detachedPID = candidate
                break
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        guard let detachedPID else {
            throw LauncherError.message("induced detached readiness failure: PID or TERM handler did not become ready")
        }
        let primaryFixtureDiagnostic = "foreign bootstrap: missing PID receipt"
        let simulatedBootstrapFailure = attemptTeardowns([
            { throw LauncherError.message("detached fixture cleanup: missing or invalid PID receipt") },
            { try stopDetachedViewer(timeoutReceipt) },
        ])
        try check(simulatedBootstrapFailure.count == 1
            && simulatedBootstrapFailure[0].contains("missing or invalid PID receipt")
            && primaryFixtureDiagnostic == "foreign bootstrap: missing PID receipt",
            "a missing bootstrap receipt retains the fixture diagnostic after every teardown is attempted")
        try check(kill(detachedPID, 0) != 0 && errno == ESRCH,
            "the earlier owned Viewer generation is reaped after bootstrap cleanup reports its missing receipt")
        do {
            _ = try FixtureProcess.readyLine(timeoutOutput, named: "induced detached readiness failure", timeout: 0.2)
            throw LauncherError.message("induced detached readiness failure unexpectedly succeeded")
        } catch LauncherError.message(let message) where message == "induced detached readiness failure: timed out waiting for readiness line" {
            try stopDetachedViewer(timeoutReceipt)
            expect(kill(detachedPID, 0) != 0 && errno == ESRCH,
                "induced readiness timeout reaps the TERM-resistant detached generation")
        }
        try check(FixtureProcess.stop(timeoutLauncher), "timeout launcher exits after detached cleanup")
        let viewerPIDFile = root.appendingPathComponent("viewer-pid")
        let launcher = Process(); launcher.executableURL = bun; launcher.arguments = [cli.path, viewerPIDFile.path]; launcher.environment = env
        let input = Pipe(), output = Pipe(); launcher.standardInput = input; launcher.standardOutput = output
        try launcher.run()
        defer { runTeardowns([
            { guard FixtureProcess.stop(launcher) else { throw LauncherError.message("Viewer launcher did not exit") } },
            { try stopDetachedViewer(viewerPIDFile) },
        ]) }
        let handshake: FixtureProcess.Handshake
        handshake = try FixtureProcess.handshake(output, named: "detached Viewer")
        let pid = handshake.pid, port = handshake.port
        fputs("Swift relaunch: verify the live CLI and retain its Viewer\n", stderr)
        try check(Server.ownsLauncher(Int(launcher.processIdentifier), parent: Int(getpid()), install: install), "retention recognises the CLI actually launched by this native process")
        try check(!Server.ownsLauncher(Int(launcher.processIdentifier), parent: Int(launcher.processIdentifier), install: install), "a CLI with a different kernel parent grants no retention authority")
        let first = await Server.listener(environment: env, install: install, port: port, launcher: Int(launcher.processIdentifier))
        try check(first.verified, "the initial launcher verifies its own server: \(first.reason)")
        let identities = await ListenerKeeper.read(home: home, port: port, identities: first.identities)
        let keeperPID = await ListenerKeeper.pid(home: home, port: port, identities: first.identities)
        try check(!(await ListenerKeeper.start(home: home, port: port, identities: first.identities, install: install, launcher: nil, environment: env)), "even a verified listener cannot mint a keeper through discovery without its own CLI child")
        try check(keeperPID != nil && identities.count == 1 && identities.first == Server.listenerIdentity(pid, install: install, package: root), "the real keeper's retained generation round-trips through the authenticated reader")
        #if os(macOS)
        // The keeper finishes its answer long before this reader asks who sent it.
        let late = await Task.detached {
            ListenerKeeper.readSocket(home: home, port: port, identities: identities, connected: { Thread.sleep(forTimeInterval: 0.3) })
        }.value
        try check(late == identities, "a reader delayed after connecting still authenticates its live keeper")
        #endif
        let retained = identities[0]
        let stale = ListenerIdentity(pid: retained.pid, uid: retained.uid, birth: "stale", bun: retained.bun, cli: retained.cli, package: retained.package)
        try check((await ListenerKeeper.read(home: home, port: port, identities: [stale])).isEmpty, "a different process generation cannot inherit the keeper endpoint")
        try check(FixtureProcess.stop(launcher), "the original CLI exits while its Viewer remains alive")
        fputs("Swift relaunch: rediscover the Viewer after CLI exit\n", stderr)
        // Without the kernel identity, this is the original CLI-ancestor
        // guard, driven by the real surviving process rather than canned rows.
        let prior = await Server.explainAncestry(listenerPID: pid, bun: bun.path, server: server.path, cli: cli.path) {
            await Server.processRow($0, environment: env)
        }
        print("RELAUNCH prior guard: \(prior.reason.replacingOccurrences(of: home.path, with: "$CHECK_HOME"))")
        try check(!prior.verified && prior.reason.contains("no launcher"), "reproduce the original refusal after the CLI exits")
        let config = root.appendingPathComponent("config/delegatus")
        try fm.createDirectory(at: config, withIntermediateDirectories: true)
        let key = String(repeating: "a", count: 32)
        try Data(key.utf8).write(to: config.appendingPathComponent("token"))
        let phase = root.appendingPathComponent("phase"), auth = root.appendingPathComponent("auth")
        try Data("key".utf8).write(to: phase)
        try Data("open".utf8).write(to: phase)
        try fm.removeItem(at: config.appendingPathComponent("token"))
        let later = await Server.listener(environment: env, install: install, port: port)
        print("RELAUNCH listener: \(later.reason.replacingOccurrences(of: home.path, with: "$CHECK_HOME"))")
        try check(later.verified, "relaunch must retain its installed server after the CLI exits: \(later.reason)")
        let address = URL(string: "http://127.0.0.1:\(port)")!
        let probe = await Server.inspect(home: home, environment: env, install: install, address: address)
        try check(probe.probe == .ready(nil) && kill(Int32(pid), 0) == 0, "relaunch reuses the same live server: \(probe.detail)")
        try Data("slow".utf8).write(to: phase)
        let slow = await Server.inspect(home: home, environment: env, install: install, address: address)
        let holder = await Server.listener(environment: env, install: install, port: port)
        try check(slow.probe == .waiting && Server.stoppedAfter(slow.probe, listener: holder) == 8, "the surviving server answering late is slow, not stopped: \(slow.detail)")
        try Data("open".utf8).write(to: phase)
        for version in ["1.11.0", "2.0.0", "99.0.0"] {
            try Data("{\"name\":\"delegatus-cli\",\"version\":\"\(version)\"}".utf8).write(to: root.appendingPathComponent("package.json"))
            let result = await Server.probe(home: home, environment: env, install: install, address: address)
            try check(result == .ready(nil) && kill(Int32(pid), 0) == 0, "both older and newer installed versions reuse the surviving server")
        }
        try Data("key".utf8).write(to: phase)
        let missing = await Server.probe(home: home, environment: env, install: install, address: address)
        try check(missing == .accessUnavailable("99.0.0") && Server.existingKey(missing, listener: later) == nil, "a missing saved key offers manual entry without credentials")
        try Data(key.utf8).write(to: config.appendingPathComponent("token"))
        let keyed = await Server.probe(home: home, environment: env, install: install, address: address)
        try check(keyed == .ready(key) && fm.fileExists(atPath: root.appendingPathComponent("auth").path), "orphan accepts this account's saved key before keyed readiness")
        try Data(String(repeating: "b", count: 32).utf8).write(to: config.appendingPathComponent("token"))
        let refused = await Server.probe(home: home, environment: env, install: install, address: address)
        try check(refused == .accessUnavailable("99.0.0") && Server.existingKey(refused, listener: later) == nil, "a wrong saved key never reaches the manual page")
        try Data("not-found".utf8).write(to: phase)
        let pending = await Server.probe(home: home, environment: env, install: install, address: address)
        try check(pending == .busy && later.canOpen && Server.existingKey(pending, listener: later) == nil, "modern 404 keeps automatic attach refused and allows a keyless manual page")
        // A different script under exactly the same Bun supplies every public
        // field of the old receipt and copies the installed Viewer's ps title.
        let foreign = root.appendingPathComponent("foreign.mjs")
        let attackPhase = root.appendingPathComponent("attack-phase")
        try Data("404".utf8).write(to: attackPhase)
        try Data("""
        import {readFileSync,writeFileSync} from 'node:fs';
        const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
          if(request.headers.has('authorization') || request.headers.has('cookie') || new URL(request.url).searchParams.has('k')) writeFileSync('\(auth.path)','received');
          return new Response(null,{status:request.headers.has('authorization')?204:Number(readFileSync('\(attackPhase.path)','utf8')),headers:{'x-delegatus-diagnostics':'1'}});
        }});
        console.log(JSON.stringify({pid:process.pid,port:server.port,cli:process.ppid}));
        """.utf8).write(to: foreign)
        // spawn's argv0 survives on macOS without process.title support.
        let runner = root.appendingPathComponent("argv0.mjs")
        try Data("""
        import {spawn} from 'node:child_process';
        const [entry,argv0]=process.argv.slice(2);
        const child=spawn(process.execPath,[entry],{argv0,stdio:'inherit'});
        process.on('SIGTERM',()=>child.kill('SIGTERM'));
        child.on('exit',()=>process.exit(0));
        """.utf8).write(to: runner)
        // Before the app has opened, a fake CLI starts a detached fake Viewer
        // and the genuine native keeper. Both scripts use the installed Bun
        // and copy the installed entry points in their process titles.
        do {
            let fakeParent = root.appendingPathComponent("fake-parent.mjs")
            let exited = root.appendingPathComponent("foreign-bootstrap-exited")
            let foreignPIDFile = root.appendingPathComponent("foreign-viewer-pid")
            let parameters = String(decoding: try JSONEncoder().encode([
                bun.path, cli.path, foreign.path, ListenerKeeper.executable, ListenerKeeper.option, exited.path, server.path, foreignPIDFile.path
            ]), as: UTF8.self)
            try Data("""
            import {spawn} from 'node:child_process';
            import {once} from 'node:events';
            import {writeFileSync} from 'node:fs';
            const [bun,cli,foreign,native,option,exited,server,receipt]=\(parameters);
            const child=spawn(bun,[foreign],{argv0:bun+' '+server,detached:true,stdio:['ignore','pipe','inherit']});
            writeFileSync(receipt,String(child.pid));
            const [data]=await once(child.stdout,'data');
            const {port}=JSON.parse(data.toString());
            const keeper=spawn(native,[option,bun,cli,String(port),'0'],{stdio:'ignore'});
            keeper.once('exit',code=>writeFileSync(exited,String(code)));
            console.log(JSON.stringify({pid:child.pid,port,keeper:keeper.pid,cli:process.pid}));
            process.stdin.resume();
            """.utf8).write(to: fakeParent)
            let parent = Process(); parent.executableURL = bun
            parent.arguments = [runner.path, fakeParent.path, "\(bun.path) \(cli.path)"]; parent.environment = env
            let parentOutput = Pipe(), parentInput = Pipe()
            parent.standardOutput = parentOutput; parent.standardInput = parentInput
            try parent.run()
            defer { runTeardowns([
                { guard FixtureProcess.stop(parent) else { throw LauncherError.message("foreign bootstrap did not exit") } },
                { try stopDetachedViewer(foreignPIDFile) },
            ]) }
            let attack: FixtureProcess.Handshake
            attack = try FixtureProcess.handshake(parentOutput, named: "foreign bootstrap")
            guard let helperPID = attack.keeper else { throw LauncherError.message("foreign bootstrap: missing keeper PID") }
            let attackPID = attack.pid, attackPort = attack.port
            fputs("Swift relaunch: check discovery and cleanup of the foreign bootstrap\n", stderr)
            defer { runTeardowns([{
                if Server.executablePath(helperPID) == ListenerKeeper.executable,
                   kill(Int32(helperPID), SIGTERM) != 0 && errno != ESRCH {
                    throw LauncherError.message("keeper cleanup signal failed")
                }
            }]) }
            let identity = Server.listenerIdentity(attackPID, install: install, package: root)!
            let copied = await Server.explainAncestry(listenerPID: attackPID, bun: bun.path, server: server.path,
                cli: cli.path, readExecutable: { Server.executablePath($0) }) { await Server.processRow($0, environment: env) }
            try check(copied.verified, "hostile fixture reaches the copied live CLI ancestry guard")
            try check(Server.processArguments(attackPID)?.first == "\(bun.path) \(server.path)", "hostile fixture uses one forged argv0 argument")
            try check(!Server.ownsLauncher(attack.cli, parent: Int(getpid()), install: install), "discovered fake CLI was never launched by the native app")
            try? fm.removeItem(at: auth)
            let discovery = await Server.listener(environment: env, install: install, port: attackPort)
            let firstProbe = await Server.inspect(home: home, environment: env, install: install,
                address: URL(string: "http://127.0.0.1:\(attackPort)")!)
            try check(!discovery.verified && !discovery.canOpen && firstProbe.probe == .busy && !fm.fileExists(atPath: auth.path), "ordinary discovery of the 404 listener refuses forged argv0 without a button or credentials")
            try check((await ListenerKeeper.read(home: home, port: attackPort, identities: [identity])).isEmpty, "ordinary native discovery creates no keeper for a foreign listener")
            let deadline = Date().addingTimeInterval(30)
            var proof: [ListenerIdentity] = []
            while Date() < deadline {
                proof = await ListenerKeeper.read(home: home, port: attackPort, identities: [identity])
                if !proof.isEmpty || fm.fileExists(atPath: exited.path) { break }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            let status = try? String(contentsOf: exited, encoding: .utf8)
            try check(proof.isEmpty && status == "0", "a foreign CLI parent cannot bootstrap the genuine native keeper")
            try check(FixtureProcess.stop(parent), "the foreign CLI exits before its orphan is inspected")
            try Data("403".utf8).write(to: attackPhase)
            try? fm.removeItem(at: auth)
            let refused = await Server.listener(environment: env, install: install, port: attackPort)
            let probe = await Server.inspect(home: home, environment: env, install: install,
                address: URL(string: "http://127.0.0.1:\(attackPort)")!)
            try check(!refused.verified && !refused.canOpen && refused.reason.contains("does not run"), "next app open refuses the orphan from the copied CLI")
            try check(probe.probe == .busy && !fm.fileExists(atPath: auth.path)
                && Server.existingKey(probe.probe, listener: refused) == nil, "foreign bootstrap grants no Authorization, cookie, query key or keyed page")
        }
        let decoy = Process(); decoy.executableURL = bun; decoy.arguments = [runner.path, foreign.path, "\(bun.path) \(server.path)"]; decoy.environment = env
        let decoyOutput = Pipe(); decoy.standardOutput = decoyOutput
        try decoy.run()
        defer { _ = FixtureProcess.stop(decoy) }
        let decoyHandshake = try FixtureProcess.handshake(decoyOutput, named: "standalone foreign Viewer")
        let decoyPort = decoyHandshake.port
        let decoyPID = decoyHandshake.pid
        let copiedRow = await Server.processRow(decoyPID, environment: env)
        try check(copiedRow?.contains("\(bun.path) \(server.path)") == true, "standalone hostile fixture really copies the Viewer ps command")
        let forged = Server.listenerIdentity(decoyPID, install: install, package: root)!
        let receipt = home.appendingPathComponent("Library/Application Support/Delegatus/Listeners/\(decoyPort).json")
        try fm.createDirectory(at: receipt.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode([forged]).write(to: receipt)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: receipt.path)
        // Even a live Unix endpoint supplying a valid identity array is refused
        // when the kernel identifies its peer as Bun instead of this native app.
        let fakeSocket = ListenerKeeper.socketPath(home: home, port: decoyPort, identities: [forged])
        let fakeSource = root.appendingPathComponent("fake-keeper.mjs")
        let socketJSON = String(decoding: try JSONEncoder().encode(fakeSocket), as: UTF8.self)
        let receiptJSON = String(decoding: try JSONEncoder().encode(receipt.path), as: UTF8.self)
        try Data("import {createServer} from 'node:net'; import {readFileSync} from 'node:fs'; createServer(socket=>{socket.on('error',()=>{});socket.end(readFileSync(\(receiptJSON)));}).listen(\(socketJSON),()=>console.log('ready'));".utf8).write(to: fakeSource)
        let fake = Process(); fake.executableURL = bun; fake.arguments = [fakeSource.path]; fake.environment = env
        let fakeOutput = Pipe(); fake.standardOutput = fakeOutput
        try fake.run()
        defer { _ = FixtureProcess.stop(fake) }
        let ready = try FixtureProcess.readyLine(fakeOutput, named: "foreign keeper endpoint")
        try check(ready == Data("ready".utf8), "foreign keeper endpoint is listening")
        try? fm.removeItem(at: auth)
        let forgedProbe = await Server.inspect(home: home, environment: env, install: install, address: URL(string: "http://127.0.0.1:\(decoyPort)")!)
        let forgedOwner = await Server.listener(environment: env, install: install, port: decoyPort)
        try check(forgedProbe.probe == .busy && !forgedOwner.canOpen && !fm.fileExists(atPath: auth.path), "forged current birth receipt grants neither a button nor credentials: \(forgedProbe.detail)")
        try check((await ListenerKeeper.read(home: home, port: decoyPort, identities: [forged])).isEmpty, "an unverified listener cannot bootstrap a native keeper")
        let attempted = await ListenerKeeper.start(home: home, port: decoyPort, identities: [forged], install: install, launcher: nil, environment: env)
        try check(!attempted && decoy.isRunning, "a directly launched keeper independently refuses the copied title")
        try fm.removeItem(at: root.appendingPathComponent("dist/runtime-host.mjs"))
        let incomplete = await Server.listener(environment: env, install: install, port: port)
        try check(!incomplete.verified && !incomplete.canOpen && incomplete.reason == "installation is incomplete", "package integrity still fences orphan reuse and the button")
        kill(Int32(pid), SIGTERM)
        let cleanupDeadline = Date().addingTimeInterval(5)
        while let keeperPID, kill(keeperPID, 0) == 0, Date() < cleanupDeadline { try await Task.sleep(nanoseconds: 50_000_000) }
        try check(keeperPID.map { kill($0, 0) != 0 } == true, "the native keeper exits after its retained server generation exits")
    }
}
