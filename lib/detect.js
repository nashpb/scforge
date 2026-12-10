'use strict'
const fs = require('fs')
const path = require('path')

const read = (root, f) => {
  try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null }
}
const list = dir => {
  try { return fs.readdirSync(dir).sort() } catch { return [] }
}

// Xcode at the repo root: workspace before project, first shared scheme (else the container name),
// a simulator only when the project targets iOS and not macOS. Scheme and simulator are guesses.
function xcode(root) {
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
  const ios = sdk('iphoneos') && !sdk('macosx')
  const cmd = (action, dest) => `xcodebuild ${action} ${container} -scheme "${scheme}" -destination '${dest}' -quiet`
  return {
    stack: 'xcode',
    commands: {
      lint: fs.existsSync(path.join(root, '.swiftlint.yml')) ? 'swiftlint lint --strict --quiet' : '',
      typecheck: cmd('build', ios ? 'generic/platform=iOS Simulator' : 'platform=macOS'),
      test: cmd('test', ios ? 'platform=iOS Simulator,name=iPhone 17' : 'platform=macOS')
    },
    note: ios
      ? `Guessed scheme "${scheme}" and simulator "iPhone 17": check with xcodebuild -list and xcrun simctl list devices available. Consider gates.tail_lines 80.`
      : `Guessed scheme "${scheme}": check with xcodebuild -list. Consider gates.tail_lines 80.`
  }
}

// Guesses gates.commands from marker files. A guess is a proposal: setup shows it to the user.
function detect(root) {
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
  const xc = xcode(root)
  if (xc) return xc
  if (read(root, 'Package.swift') !== null) {
    const lint = fs.existsSync(path.join(root, '.swiftlint.yml')) ? 'swiftlint lint --strict --quiet' : ''
    return { stack: 'swift', commands: { lint, typecheck: 'swift build', test: 'swift test' } }
  }
  return { stack: 'unknown', commands: { lint: '', typecheck: '', test: '' } }
}

module.exports = { detect }
