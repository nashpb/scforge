'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const read = (root, f) => {
  try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null }
}
const list = dir => {
  try { return fs.readdirSync(dir).sort() } catch { return [] }
}

// Paired, connected, physical iOS devices from `devicectl list devices` JSON.
function parseDevices(json) {
  const all = (json && json.result && json.result.devices) || []
  return all.filter(d => {
    const h = d.hardwareProperties || {}
    const c = d.connectionProperties || {}
    return h.platform === 'iOS' && h.reality === 'physical' && c.pairingState === 'paired' && c.tunnelState === 'connected'
  }).map(d => ({
    udid: d.hardwareProperties.udid,
    name: (d.deviceProperties && d.deviceProperties.name) || d.hardwareProperties.deviceType,
    developerMode: d.deviceProperties && d.deviceProperties.developerModeStatus,
  }))
}

// Asks devicectl for connected devices. No Xcode, no device or any error: none.
function connectedDevices() {
  if (process.platform !== 'darwin') return []
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scforge-dev-'))
  try {
    const out = path.join(dir, 'devices.json')
    execFileSync('xcrun', ['devicectl', 'list', 'devices', '--json-output', out], { stdio: 'ignore', timeout: 15000 })
    return parseDevices(JSON.parse(fs.readFileSync(out, 'utf8')))
  } catch {
    return []
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Xcode at the repo root: workspace before project, first shared scheme (else the container name).
// A project with iOS targets tests on a connected iPhone. Without one: macOS when it also has macOS
// targets, a simulator when it is iOS-only, macOS for everything else.
// Scheme, simulator and device are guesses for setup to confirm.
function xcode(root, devices) {
  const entries = list(root)
  const ws = entries.find(f => f.endsWith('.xcworkspace'))
  const proj = entries.find(f => f.endsWith('.xcodeproj'))
  if (!ws && !proj) return null
  const container = ws ? `-workspace "${ws}"` : `-project "${proj}"`
  const schemes = [proj, ws].filter(Boolean)
    .flatMap(c => list(path.join(root, c, 'xcshareddata', 'xcschemes')))
    .filter(f => f.endsWith('.xcscheme')).map(f => f.slice(0, -'.xcscheme'.length))
  const scheme = schemes[0] || (ws || proj).replace(/\.(xcworkspace|xcodeproj)$/, '')
  // project.pbxproj writes SDKROOT = iphoneos; Xcode 27's project.xcproj writes "SDKROOT": "iphoneos".
  const settings = proj ? ['project.pbxproj', 'project.xcproj'].map(f => read(root, path.join(proj, f)) || '').join('\n') : ''
  const sdk = name => new RegExp(`SDKROOT"?\\s*[=:]\\s*"?${name}\\b`).test(settings)
  const ios = sdk('iphoneos')
  const mac = sdk('macosx')
  const cmd = (action, dest) => `xcodebuild ${action} ${container} -scheme "${scheme}" -destination '${dest}' -quiet`
  const lint = fs.existsSync(path.join(root, '.swiftlint.yml')) ? 'swiftlint lint --strict --quiet' : ''
  const tail = 'Consider gates.tail_lines 80.'
  const device = ios ? devices()[0] : undefined
  if (!device && (!ios || mac)) {
    return { stack: 'xcode', commands: { lint, typecheck: cmd('build', 'platform=macOS'), test: cmd('test', 'platform=macOS') },
      note: `Guessed scheme "${scheme}": check with xcodebuild -list. ${tail}` }
  }
  if (device) {
    const devMode = device.developerMode && device.developerMode !== 'enabled'
      ? ` Developer Mode is ${device.developerMode} on it: turn it on in Settings > Privacy & Security > Developer Mode, or tests cannot launch.` : ''
    return { stack: 'xcode', commands: { lint, typecheck: cmd('build', 'generic/platform=iOS'), test: cmd('test', `platform=iOS,id=${device.udid}`) },
      note: `Guessed scheme "${scheme}": check with xcodebuild -list. Tests run on the connected "${device.name}" (${device.udid}); the id belongs to this Mac's device, so change it on another machine. The test target needs a signing team.${devMode} ${tail}` }
  }
  return { stack: 'xcode', commands: { lint, typecheck: cmd('build', 'generic/platform=iOS Simulator'), test: cmd('test', 'platform=iOS Simulator,name=iPhone 17') },
    note: `Guessed scheme "${scheme}" and simulator "iPhone 17" (no iPhone connected): check with xcodebuild -list and xcrun simctl list devices available. ${tail}` }
}

// Guesses gates.commands from marker files. A guess is a proposal: setup shows it to the user.
// opts.devices lists connected iOS devices (default: devicectl); asked only for an iOS-only Xcode project.
function detect(root, { devices = connectedDevices } = {}) {
  const pkg = read(root, 'package.json')
  if (pkg) {
    const scripts = (JSON.parse(pkg).scripts) || {}
    const pm = fs.existsSync(path.join(root, 'pnpm-lock.yaml')) ? 'pnpm' : fs.existsSync(path.join(root, 'yarn.lock')) ? 'yarn' : 'npm'
    const run = s => (s in scripts ? `${pm} run ${s}` : '')
    return {
      stack: 'node',
      commands: {
        lint: run('lint'),
        typecheck: run('typecheck') || (fs.existsSync(path.join(root, 'tsconfig.json')) ? 'npx tsc --noEmit' : ''),
        test: 'test' in scripts ? (pm === 'npm' ? 'npm test' : `${pm} test`) : ''
      }
    }
  }
  const pyproject = read(root, 'pyproject.toml') || ''
  if (pyproject || read(root, 'requirements.txt') || read(root, 'setup.py')) {
    return {
      stack: 'python',
      commands: {
        lint: /\[tool\.ruff/.test(pyproject) ? 'ruff check .' : '',
        typecheck: /\[tool\.mypy/.test(pyproject) ? 'mypy .' : '',
        test: 'python -m pytest'
      }
    }
  }
  if (read(root, 'go.mod')) return { stack: 'go', commands: { lint: 'go vet ./...', typecheck: '', test: 'go test ./...' } }
  if (read(root, 'Cargo.toml')) return { stack: 'rust', commands: { lint: 'cargo clippy', typecheck: 'cargo check', test: 'cargo test' } }
  const xc = xcode(root, devices)
  if (xc) return xc
  if (read(root, 'Package.swift') !== null) {
    const lint = fs.existsSync(path.join(root, '.swiftlint.yml')) ? 'swiftlint lint --strict --quiet' : ''
    return { stack: 'swift', commands: { lint, typecheck: 'swift build', test: 'swift test' } }
  }
  return { stack: 'unknown', commands: { lint: '', typecheck: '', test: '' } }
}

module.exports = { detect, parseDevices }
