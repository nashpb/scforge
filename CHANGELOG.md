# Changelog

## [Unreleased]

### Added
- Project type detection: Node.js, Xcode, Swift package, Python, Go, Rust; Node.js when nothing matches (was `unknown`). Saved as `project.type`.
- `scforge-gen --detect --type T [--scheme S] [--destination D]` forces a type and builds Xcode gate commands from chosen values. Xcode detection lists every scheme (`xcodebuild -list`) and destination (connected iPhones, installed simulators, macOS).
- `/scforge:setup`: project type question, Xcode section (scheme, destination, `gates.tail_lines`), Xcode blockers (`xcode-select -p`, unreadable project) and to-dos (Developer Mode off, simulator not installed, Node with no `package.json`). `project.xcode.scheme` and `destination` are kept for re-runs.
- Xcode and Swift: `--detect` proposes `xcodebuild` gates for an Xcode project or workspace (shared scheme; a connected iPhone for projects with iOS targets, else macOS or the iOS Simulator) and `swift build`/`swift test` for a Swift package.
- `gates.test_globs`: configurable locked test paths; defaults now cover Xcode test targets and `*Tests.swift`. An empty list is restored to the defaults.
- `gates.tail_lines`: output lines a red gate keeps for the build-fixer (default 20).
- Live view: `live.enabled` and `live.reports` config, `runpulse.json` generated and uninstalled, `/scforge:start` emits RunPulse events. RunPulse is not bundled.

### Fixed
- Test-path lock missed Swift tests (`MyAppTests/`, `Tests/`), so edits there after the red commit passed the locked check and guard.
- A `**/` glob now also matches zero directories, so `**/*.test.*` locks `a.test.js` at the repo root.

## [0.1.0] - 2026-10-20

First release.

### Added
- Config keys for persona, theme and mascot, with resolver rules.
- Theme-pack mechanism: agent names and persona blocks come from external packs.
- Theme pack loader.
- `scforge-gen --confirm-persona` gate for hard persona and `override_rules`.
- Council roles run on sonnet medium.
- Secret gate, commit guard and round workflow.
- `scforge-round` flip rejects a non-plain verdict.

### Changed
- Renamed nashworks to scforge.

### Fixed
- Pack preset ids parsed by regex; bad preset names refused at load.
- Pack loader hardened.
- LF line endings restored on files converted to CRLF.
- Secrets step in round workflow and `start.md` scans from merge-base.

### Known gaps (moved to 0.2)
- Write-allowlist PreToolUse hook (allowlists are a prompt rule only).
- Eval suite in `evals/`.
- `setup_steps` and `init.sh` smoke test.
- `MISTAKES.md` postmortem file.
- `claude plugin validate .` warnings.
- Presets and a first external theme pack (separate repo).
- Config override for the rules that cannot be broken.

[0.1.0]: https://github.com/nashpb/scforge/releases/tag/v0.1.0
