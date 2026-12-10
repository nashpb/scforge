'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const TYPES = ['node', 'xcode', 'swift', 'python', 'go', 'rust']

const read = (root, f) => {
  try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null }
}
const list = dir => {
  try { return fs.readdirSync(dir).sort() } catch { return [] }
}
const has = (root, f) => fs.existsSync(path.join(root, f))
const swiftlint = root => (has(root, '.swiftlint.yml') ? 'swiftlint lint --strict --quiet' : '')

// --- Probes: ask the machine, never the repo. Any failure, no Xcode or SCFORGE_NO_PROBE means nothing found.
const probing = () => process.platform === 'darwin' && !process.env.SCFORGE_NO_PROBE

function xcrunJson(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scforge-probe-'))
  try {
    const out = path.join(dir, 'out.json')
    execFileSync('xcrun', [...args, out], { stdio: 'ignore', timeout: 15000 })
    return JSON.parse(fs.readFileSync(out, 'utf8'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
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

// Available iPhone simulator names from `simctl list devices available -j`, newest iOS runtime first.
function parseSimulators(json) {
  const runtimes = (json && json.devices) || {}
  const version = k => (k.match(/\.iOS-([\d-]+)$/) || [])[1]
  const parts = k => version(k).split('-').map(Number)
  const cmp = (a, b) => {
    const [x, y] = [parts(a), parts(b)]
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) - (x[i] || 0)
    return 0
  }
  const names = Object.keys(runtimes).filter(version).sort(cmp)
    .flatMap(k => runtimes[k].filter(d => d.isAvailable !== false && /^iPhone/.test(d.name)).map(d => d.name))
  return [...new Set(names)]
}

function connectedDevices() {
  if (!probing()) return []
  try { return parseDevices(xcrunJson(['devicectl', 'list', 'devices', '--json-output'])) } catch { return [] }
}

function availableSimulators() {
  if (!probing()) return []
  try {
    const out = execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] })
    return parseSimulators(JSON.parse(out))
  } catch { return [] }
}

// Every scheme xcodebuild sees, shared or not. Can take seconds on a big project.
function xcodebuildSchemes(root, container) {
  if (!probing()) return []
  try {
    const flag = container.endsWith('.xcworkspace') ? '-workspace' : '-project'
    const out = execFileSync('xcodebuild', ['-list', '-json', flag, container], { cwd: root, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] })
    const j = JSON.parse(out)
    return (j.workspace || j.project || {}).schemes || []
  } catch { return [] }
}

// --- One detector per project type. Each returns null when the repo is not that type.

function node(root, { fallback } = {}) {
  const pkg = read(root, 'package.json')
  if (!pkg && !fallback) return null
  if (!pkg) {
    return { stack: 'node', commands: { lint: '', typecheck: '', test: 'npm test' },
      note: 'No project files found: assumed Node.js. Confirm the test command, or pick another project type.' }
  }
  const scripts = (JSON.parse(pkg).scripts) || {}
  const pm = has(root, 'pnpm-lock.yaml') ? 'pnpm' : has(root, 'yarn.lock') ? 'yarn' : 'npm'
  const run = s => (s in scripts ? `${pm} run ${s}` : '')
  return {
    stack: 'node',
    commands: {
      lint: run('lint'),
      typecheck: run('typecheck') || (has(root, 'tsconfig.json') ? 'npx tsc --noEmit' : ''),
      test: 'test' in scripts ? (pm === 'npm' ? 'npm test' : `${pm} test`) : ''
    }
  }
}

function python(root) {
  const pyproject = read(root, 'pyproject.toml') || ''
  if (!pyproject && !read(root, 'requirements.txt') && !read(root, 'setup.py')) return null
  return {
    stack: 'python',
    commands: {
      lint: /\[tool\.ruff/.test(pyproject) ? 'ruff check .' : '',
      typecheck: /\[tool\.mypy/.test(pyproject) ? 'mypy .' : '',
      test: 'python -m pytest'
    }
  }
}

const go = root => (read(root, 'go.mod') ? { stack: 'go', commands: { lint: 'go vet ./...', typecheck: '', test: 'go test ./...' } } : null)
const rust = root => (read(root, 'Cargo.toml') ? { stack: 'rust', commands: { lint: 'cargo clippy', typecheck: 'cargo check', test: 'cargo test' } } : null)
const swift = root => (read(root, 'Package.swift') !== null
  ? { stack: 'swift', commands: { lint: swiftlint(root), typecheck: 'swift build', test: 'swift test' } } : null)

// The build gate needs no concrete device: derive a generic destination from the test destination.
const buildDestination = d => (/^platform=iOS Simulator\b/.test(d) ? 'generic/platform=iOS Simulator'
  : /^platform=iOS\b/.test(d) ? 'generic/platform=iOS' : d)

// Xcode at the repo root: workspace before project. Reports every scheme and destination it finds so
// setup can offer them; the first of each is the guess. Destination order: connected iPhone, then
// simulator (iOS targets), then macOS (macOS targets, or no iOS target). A mixed iOS + macOS project
// with no phone puts macOS first, because it needs no simulator.
function xcode(root, opts) {
  const entries = list(root)
  const ws = entries.find(f => f.endsWith('.xcworkspace'))
  const proj = entries.find(f => f.endsWith('.xcodeproj'))
  if (!ws && !proj) return null
  const name = ws || proj
  const container = `${ws ? '-workspace' : '-project'} "${name}"`
  const shared = [proj, ws].filter(Boolean)
    .flatMap(c => list(path.join(root, c, 'xcshareddata', 'xcschemes')))
    .filter(f => f.endsWith('.xcscheme')).map(f => f.slice(0, -'.xcscheme'.length))
  const probed = (opts.xcodeSchemes || (() => xcodebuildSchemes(root, name)))()
  const schemes = [...new Set([...shared, ...probed])]
  if (!schemes.length) schemes.push(name.replace(/\.(xcworkspace|xcodeproj)$/, ''))

  // project.pbxproj writes SDKROOT = iphoneos; Xcode 27's project.xcproj writes "SDKROOT": "iphoneos".
  const settings = proj ? ['project.pbxproj', 'project.xcproj'].map(f => read(root, path.join(proj, f)) || '').join('\n') : ''
  const sdk = s => new RegExp(`SDKROOT"?\\s*[=:]\\s*"?${s}\\b`).test(settings)
  const ios = sdk('iphoneos')
  const mac = sdk('macosx') || !ios

  const destinations = []
  const devices = ios ? (opts.devices || connectedDevices)() : []
  for (const d of devices) destinations.push({ label: `${d.name} (connected, ${d.udid})`, destination: `platform=iOS,id=${d.udid}`, device: d })
  let simGuess = false
  if (ios) {
    const sims = (opts.simulators || availableSimulators)()
    simGuess = !sims.length
    for (const s of simGuess ? ['iPhone 17'] : sims.slice(0, 3)) {
      destinations.push({ label: `${s} simulator${simGuess ? ' (guess, none installed)' : ''}`, destination: `platform=iOS Simulator,name=${s}` })
    }
  }
  if (mac) destinations.push({ label: 'My Mac', destination: 'platform=macOS' })
  if (ios && mac && !devices.length) destinations.unshift(destinations.pop())

  const scheme = opts.scheme || schemes[0]
  const destination = opts.destination || destinations[0].destination
  const cmd = (action, dest) => `xcodebuild ${action} ${container} -scheme "${scheme}" -destination '${dest}' -quiet`

  const picked = destinations.find(x => x.destination === destination)
  const notes = [opts.scheme ? '' : `Guessed scheme "${scheme}": check with xcodebuild -list.`]
  if (picked && picked.device) {
    notes.push(`Tests run on the connected "${picked.device.name}" (${picked.device.udid}); the id belongs to this Mac's device, so change it on another machine. The test target needs a signing team.`)
    if (picked.device.developerMode && picked.device.developerMode !== 'enabled') {
      notes.push(`Developer Mode is ${picked.device.developerMode} on it: turn it on in Settings > Privacy & Security > Developer Mode, or tests cannot launch.`)
    }
  }
  if (simGuess && destination === 'platform=iOS Simulator,name=iPhone 17') {
    notes.push('Guessed simulator "iPhone 17" (no iPhone connected, none installed): check with xcrun simctl list devices available.')
  }
  notes.push('Consider gates.tail_lines 80.')

  return {
    stack: 'xcode',
    commands: { lint: swiftlint(root), typecheck: cmd('build', buildDestination(destination)), test: cmd('test', destination) },
    note: notes.filter(Boolean).join(' '),
    xcode: { container, schemes, scheme, destinations: destinations.map(({ label, destination: dest }) => ({ label, destination: dest })), destination }
  }
}

const DETECTORS = { node, xcode, swift, python, go, rust }
const AUTO_ORDER = ['node', 'python', 'go', 'rust', 'xcode', 'swift']

// Guesses the project type and its gates.commands. A guess is a proposal: setup shows it to the user.
// Auto order: node (package.json), python, go, rust, xcode, swift package; nothing found means Node.js.
// opts.type forces a type; opts.scheme and opts.destination pin the Xcode choices.
// opts.devices, opts.simulators and opts.xcodeSchemes replace the machine probes (tests).
function detect(root, opts = {}) {
  if (opts.type) {
    if (!TYPES.includes(opts.type)) throw new Error(`type must be one of ${TYPES.join(', ')}`)
    const r = DETECTORS[opts.type](root, { ...opts, fallback: true })
    if (!r) throw new Error(opts.type === 'xcode' ? `no .xcodeproj or .xcworkspace at ${root}` : `no ${opts.type} project at ${root}`)
    return r
  }
  for (const t of AUTO_ORDER) {
    const r = DETECTORS[t](root, opts)
    if (r) return r
  }
  return node(root, { fallback: true })
}

module.exports = { detect, parseDevices, parseSimulators, buildDestination, TYPES }
