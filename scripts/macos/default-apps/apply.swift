#!/usr/bin/env swift

import AppKit
import Foundation
import UniformTypeIdentifiers

enum Mode {
	case apply
	case dryRun
	case check
	case help
}

struct TargetEntry {
	let raw: String
	let primaryType: UTType?
	let allTypes: [UTType]
}

struct Failure: Error {
	let target: String
	let reason: String
}

let zedBundleId = "dev.zed.Zed"
let zedDefaultPath = "/Applications/Zed.app"

func printUsage() {
	let message = """
		Usage: apply.swift [--dry-run | --check]

		Set Zed (dev.zed.Zed) as the default macOS application for code and config files
		using NSWorkspace.setDefaultApplication(at:toOpen:).

		Options:
		  --dry-run  Print resolved UTIs from zed-file-types.txt without modifying LaunchServices
		  --check    Verify current default handlers match Zed
		  -h, --help Show this help message
		"""
	print(message)
}

func parseMode(args: [String]) -> Result<Mode, Failure> {
	guard args.count <= 1 else {
		return .failure(Failure(target: "args", reason: "Too many arguments."))
	}
	guard let first = args.first else {
		return .success(.apply)
	}
	switch first {
	case "--dry-run":
		return .success(.dryRun)
	case "--check":
		return .success(.check)
	case "-h", "--help":
		return .success(.help)
	default:
		return .failure(Failure(target: first, reason: "Unknown option: \(first)"))
	}
}

func resolveZedURL() -> URL? {
	let fileManager = FileManager.default
	if fileManager.fileExists(atPath: zedDefaultPath) {
		return URL(fileURLWithPath: zedDefaultPath).standardizedFileURL
	}
	return NSWorkspace.shared
		.urlForApplication(withBundleIdentifier: zedBundleId)?
		.standardizedFileURL
}

func loadEntries(from configURL: URL) throws -> [String] {
	let content = try String(contentsOf: configURL, encoding: .utf8)
	return content
		.components(separatedBy: .newlines)
		.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
		.filter { !$0.isEmpty && !$0.hasPrefix("#") }
}

func resolveTarget(_ raw: String) -> TargetEntry {
	if raw.hasPrefix(".") {
		let ext = String(raw.dropFirst())
		let primary = UTType(filenameExtension: ext)
		// Avoid legacy short dynamic UTIs (e.g. dyn.age*) and non-document UTIs (e.g. orphan public.markdown).
		let declaredSecondary = UTType
			.types(tag: ext, tagClass: .filenameExtension, conformingTo: nil)
			.filter { !$0.isDynamic && $0.conforms(to: .data) }

		let combined = ([primary].compactMap { $0 }) + declaredSecondary
		let deduplicated = combined.reduce(into: [UTType]()) { acc, item in
			if !acc.contains(item) {
				acc.append(item)
			}
		}
		return TargetEntry(raw: raw, primaryType: primary, allTypes: deduplicated)
	}

	let utType = UTType(raw)
	return TargetEntry(raw: raw, primaryType: utType, allTypes: [utType].compactMap { $0 })
}

func setDefaultApp(zedURL: URL, contentType: UTType) -> Error? {
	let semaphore = DispatchSemaphore(value: 0)
	var capturedError: Error?
	NSWorkspace.shared.setDefaultApplication(at: zedURL, toOpen: contentType) { error in
		capturedError = error
		semaphore.signal()
	}
	semaphore.wait()
	return capturedError
}

func runDryRun(entries: [TargetEntry]) {
	entries.forEach { entry in
		let identifiers = entry.allTypes.map(\.identifier).joined(separator: ", ")
		let display = identifiers.isEmpty ? "<unregistered>" : identifiers
		print("\(entry.raw) -> \(display)")
	}
}

func runCheck(entries: [TargetEntry], zedURL: URL) -> Int32 {
	let activeEntries = entries.filter { !$0.allTypes.isEmpty }
	let mismatches: [Failure] = activeEntries.compactMap { entry in
		guard let primary = entry.primaryType else {
			return Failure(target: entry.raw, reason: "could not resolve primary UTType")
		}
		let currentURL = NSWorkspace.shared.urlForApplication(toOpen: primary)?.standardizedFileURL
		guard currentURL == zedURL else {
			let actual = currentURL?.path ?? "<none>"
			return Failure(target: entry.raw, reason: "expected \(zedURL.path), got \(actual)")
		}
		return nil
	}

	mismatches.forEach { failure in
		FileHandle.standardError.write(Data("MISMATCH \(failure.target): \(failure.reason)\n".utf8))
	}

	if !mismatches.isEmpty {
		let summary = "Checked \(activeEntries.count) rules: \(mismatches.count) mismatched.\n"
		FileHandle.standardError.write(Data(summary.utf8))
		return 1
	}

	print("Checked \(activeEntries.count) rules: all match \(zedURL.path).")
	return 0
}

func runApply(entries: [TargetEntry], zedURL: URL) -> Int32 {
	var seenIdentifiers = Set<String>()
	let uniquePairs: [(target: String, contentType: UTType)] = entries.flatMap { entry in
		entry.allTypes.compactMap { contentType in
			guard seenIdentifiers.insert(contentType.identifier).inserted else {
				return nil
			}
			return (target: entry.raw, contentType: contentType)
		}
	}

	let failures: [Failure] = uniquePairs.compactMap { pair in
		guard let error = setDefaultApp(zedURL: zedURL, contentType: pair.contentType) else {
			return nil
		}
		return Failure(
			target: "\(pair.target) (\(pair.contentType.identifier))",
			reason: error.localizedDescription
		)
	}

	failures.forEach { failure in
		FileHandle.standardError.write(Data("FAILED \(failure.target): \(failure.reason)\n".utf8))
	}

	if !failures.isEmpty {
		let summary = "Applied \(uniquePairs.count - failures.count)/\(uniquePairs.count) UTIs; \(failures.count) failed.\n"
		FileHandle.standardError.write(Data(summary.utf8))
		return 1
	}

	print("Applied \(uniquePairs.count) UTIs for \(zedBundleId) (\(zedURL.path)).")
	return 0
}

func main() -> Int32 {
	let modeResult = parseMode(args: Array(CommandLine.arguments.dropFirst()))
	let mode: Mode
	switch modeResult {
	case .success(let parsedMode):
		mode = parsedMode
	case .failure(let failure):
		FileHandle.standardError.write(Data("Error: \(failure.reason)\n".utf8))
		printUsage()
		return 1
	}

	if case .help = mode {
		printUsage()
		return 0
	}

	guard let zedURL = resolveZedURL() else {
		FileHandle.standardError.write(Data("Error: Zed (\(zedBundleId)) not found at \(zedDefaultPath).\n".utf8))
		return 1
	}

	let scriptURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
	let configURL = scriptURL.deletingLastPathComponent().appendingPathComponent("zed-file-types.txt")

	let rawEntries: [String]
	do {
		rawEntries = try loadEntries(from: configURL)
	} catch {
		FileHandle.standardError.write(Data("Error reading \(configURL.path): \(error.localizedDescription)\n".utf8))
		return 1
	}

	let entries = rawEntries.map(resolveTarget)

	switch mode {
	case .dryRun:
		runDryRun(entries: entries)
		return 0
	case .check:
		return runCheck(entries: entries, zedURL: zedURL)
	case .apply:
		return runApply(entries: entries, zedURL: zedURL)
	case .help:
		return 0
	}
}

exit(main())
