'use strict'
// Assert-based self-check: schema validator, every resolver rule, generator, uninstall, worktree root.
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execFileSync } = require('child_process')
const { validate } = require('../lib/schema')
const { resolve } = require('../lib/resolve')
const { generate, uninstall } = require('../lib/generate')
const { factoryRoot } = require('../lib/paths')
const { detect, parseDevices, parseSimulators } = require('../lib/detect')
const offline = { devices: () => [], simulators: () => [], xcodeSchemes: () => [] }
const { findPack, loadPack, loadPreset } = require('../lib/pack')

const pluginDir = path.resolve(__dirname, '..')
const schema = JSON.parse(fs.readFileSync(path.join(pluginDir, 'config.schema.json'), 'utf8'))
const preset = JSON.parse(fs.readFileSync(path.join(pluginDir, 'presets', 'lite.json'), 'utf8'))
const FIX = path.join(__dirname, 'fixtures', 'packs', 'demo')
const tmpBase = process.env.SCFORGE_TEST_TMP || os.tmpdir()

let passed = 0
function t(title, fn) {
  try {
    fn()
    passed++
    console.log(`ok   ${title}`)
  } catch (e) {
    process.exitCode = 1
    console.error(`FAIL ${title}\n     ${e.message.split('\n').join('\n     ')}`)
  }
}

const res = user => resolve(user, { schema, preset })
const rules = r => r.fixes.map(f => f.rule)
const mkdir = () => fs.mkdtempSync(path.join(tmpBase, 'nw-'))
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), text)
}
const get = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const has = (root, rel) => fs.existsSync(path.join(root, rel))
function listFiles(root, dir = '') {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(d => {
    const rel = path.posix.join(dir, d.name)
    return d.isDirectory() ? listFiles(root, rel) : [rel]
  })
}
const snapshot = root => Object.fromEntries(listFiles(root).map(f => [f, get(root, f)]))
function gen(root, user = {}, opts = {}) {
  const r = res(user)
  assert.deepStrictEqual(r.errors, [])
  return generate(root, r.config, { pluginDir, ...opts })
}

// schema
t('schema: empty config and the lite preset are valid', () => {
  assert.deepStrictEqual(validate(schema, {}), [])
  assert.deepStrictEqual(validate(schema, preset), [])
})
t('schema: unknown key, bad enum and bad range are rejected', () => {
  assert.match(validate(schema, { parallel: { features: 2 } })[0], /unknown key/)
  assert.match(validate(schema, { roles: { sde: { effort: 'ultra' } } })[0], /must be one of/)
  assert.match(validate(schema, { compact: { threshold_pct: 0 } })[0], />= 1/)
  assert.match(validate(schema, { compact: { threshold_pct: 101 } })[0], /<= 100/)
  assert.match(validate(schema, { autonomy: { boundary: 'merge-main' } })[0], /must be one of/)
})

// resolver rules
t('resolver: invalid config returns errors and no config', () => {
  const r = res({ preset: 'max' })
  assert.strictEqual(r.config, null)
  assert.ok(r.errors.length)
})
t('resolver: precedence is user over preset over defaults', () => {
  const r = res({ roles: { sde: { effort: 'high' } } })
  assert.strictEqual(r.config.roles.sde.effort, 'high')
  assert.strictEqual(r.config.roles.sde.model, 'sonnet')
  assert.strictEqual(r.config.git.auto_commit, true)
  assert.strictEqual(r.config.autonomy.boundary, 'feature-branch')
})
t('resolver rule team-mode: team becomes subagent', () => {
  const r = res({ roles: { sde: { mode: 'team' } } })
  assert.strictEqual(r.config.roles.sde.mode, 'subagent')
  assert.ok(rules(r).includes('team-mode'))
})
t('resolver rule required-role: planner, sde and judge cannot be disabled', () => {
  const r = res({ roles: { planner: { enabled: false } } })
  assert.strictEqual(r.config.roles.planner.enabled, true)
  assert.ok(rules(r).includes('required-role'))
})
t('resolver rule judge-model: judge moves off the sde model', () => {
  assert.ok(!rules(res({})).includes('judge-model'))
  const r = res({ roles: { sde: { model: 'opus' } } })
  assert.strictEqual(r.config.roles.judge.model, 'sonnet')
  assert.ok(rules(r).includes('judge-model'))
  const both = res({ roles: { sde: { model: 'haiku' }, judge: { model: 'haiku' } } })
  assert.strictEqual(both.config.roles.judge.model, 'opus')
})
t('resolver rule red-test-sde: noted only while the sdet is off', () => {
  assert.ok(rules(res({})).includes('red-test-sde'))
  assert.ok(!rules(res({ roles: { sdet: { enabled: true } } })).includes('red-test-sde'))
  assert.ok(!rules(res({ gates: { red_test_first: false } })).includes('red-test-sde'))
})
t('resolver rule no-test-gate: warns while the test command is empty', () => {
  assert.ok(rules(res({})).includes('no-test-gate'))
  assert.ok(!rules(res({ gates: { commands: { test: 'npm test' } } })).includes('no-test-gate'))
})
t('resolver rule reviewer-disabled: warns when light review has no reviewer', () => {
  assert.ok(!rules(res({})).includes('reviewer-disabled'))
  assert.ok(rules(res({ roles: { 'code-reviewer': { enabled: false } } })).includes('reviewer-disabled'))
  assert.ok(!rules(res({ review: { level: 'none' }, roles: { 'code-reviewer': { enabled: false } } })).includes('reviewer-disabled'))
})

// persona, theme, mascot
t('persona, theme and mascot defaults', () => {
  const c = res({}).config
  assert.deepStrictEqual(c.persona, { level: 'off', protect_payload: true, override_rules: false })
  assert.strictEqual(c.theme, 'normal')
  assert.strictEqual(c.mascot, 'normal')
})
t('persona, theme and mascot reject bad values', () => {
  assert.ok(res({ persona: { level: 'loud' } }).errors.length)
  assert.ok(res({ persona: { extra: 1 } }).errors.length)
  assert.ok(res({ persona: { protect_payload: 'yes' } }).errors.length)
  assert.ok(res({ theme: 'Bad Name' }).errors.length)
  assert.ok(res({ mascot: 'Bad Name' }).errors.length)
})
t('resolver rule persona-needs-theme: persona off without a theme', () => {
  const r = res({ persona: { level: 'soft' } })
  assert.ok(rules(r).includes('persona-needs-theme'))
  assert.strictEqual(r.config.persona.level, 'off')
  const ok = res({ persona: { level: 'soft' }, theme: 'demo' })
  assert.ok(!rules(ok).includes('persona-needs-theme'))
  assert.strictEqual(ok.config.persona.level, 'soft')
  assert.ok(!rules(res({})).includes('persona-needs-theme'))
})
t('resolver rule override-needs-hard: override only with hard persona', () => {
  const r = res({ persona: { level: 'soft', override_rules: true }, theme: 'demo' })
  assert.ok(rules(r).includes('override-needs-hard'))
  assert.strictEqual(r.config.persona.override_rules, false)
  const n = res({ persona: { override_rules: true } })
  assert.ok(rules(n).includes('override-needs-hard'))
  const h = res({ persona: { level: 'hard', override_rules: true }, theme: 'demo' })
  assert.ok(!rules(h).includes('override-needs-hard'))
  assert.strictEqual(h.config.persona.override_rules, true)
})
t('resolver rule mascot-pack: noted for any non-normal mascot', () => {
  assert.ok(rules(res({ mascot: 'demo' })).includes('mascot-pack'))
  assert.ok(!rules(res({})).includes('mascot-pack'))
})

// generator
const SEED_MD = '# Mine\n\nproject rules\n'
const SEED_IGNORE = 'node_modules\n'
const SEED_SETTINGS = { permissions: { allow: ['Bash(ls)'] } }
function seeded() {
  const root = mkdir()
  put(root, 'CLAUDE.md', SEED_MD)
  put(root, '.gitignore', SEED_IGNORE)
  put(root, '.claude/settings.local.json', JSON.stringify(SEED_SETTINGS, null, 2) + '\n')
  return root
}

t('generate: writes agents, settings, CLAUDE.md block, ignore line and manifest', () => {
  const root = seeded()
  const { warnings } = gen(root)
  for (const role of ['planner', 'sde', 'judge', 'build-fixer']) assert.ok(has(root, `.claude/agents/scforge-${role}.md`), role)
  assert.ok(!has(root, '.claude/agents/scforge-sdet.md'))
  assert.ok(!has(root, '.claude/agents/scforge-release.md'))
  assert.ok(warnings.some(w => w.includes('code-reviewer')))
  const sde = get(root, '.claude/agents/scforge-sde.md')
  assert.match(sde, /^---\nname: scforge-sde\n/)
  assert.match(sde, /\nmodel: sonnet\n/)
  assert.match(sde, /generated by scforge/)
  assert.match(get(root, '.claude/agents/scforge-judge.md'), /\nmodel: opus\n/)
  assert.ok(!/autoCompactWindow/.test(sde))
  gen(root, { roles: { sde: { compact: { window: 627472 } } } })
  assert.match(get(root, '.claude/agents/scforge-sde.md'), /\nautoCompactWindow: 627472\n/)
  gen(root)
  const settings = JSON.parse(get(root, '.claude/settings.local.json'))
  assert.strictEqual(settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '70')
  assert.deepStrictEqual(settings.permissions, SEED_SETTINGS.permissions)
  const md = get(root, 'CLAUDE.md')
  assert.ok(md.startsWith(SEED_MD))
  assert.match(md, /<!-- scforge:start -->\n@\.scforge\/CLAUDE\.factory\.md\n<!-- scforge:end -->\n$/)
  assert.strictEqual(get(root, '.gitignore'), 'node_modules\n.scforge/\n')
  assert.ok(has(root, '.scforge/generated.json'))
  assert.ok(has(root, '.scforge/CLAUDE.factory.md'))
})
t('generate: a second run changes nothing', () => {
  const root = seeded()
  gen(root)
  const before = snapshot(root)
  const again = gen(root)
  assert.deepStrictEqual(again.actions, [])
  assert.deepStrictEqual(snapshot(root), before)
})
t('generate: dry run writes nothing', () => {
  const root = seeded()
  const before = snapshot(root)
  const { actions } = gen(root, {}, { dryRun: true })
  assert.ok(actions.length > 0)
  assert.deepStrictEqual(snapshot(root), before)
})
t('generate: refuses to overwrite a file it did not generate and writes nothing', () => {
  const root = seeded()
  put(root, '.claude/agents/scforge-sde.md', 'mine\n')
  const before = snapshot(root)
  assert.throws(() => gen(root), /not generated by scforge/)
  assert.deepStrictEqual(snapshot(root), before)
})
t('generate: disabling a role removes only its generated file', () => {
  const root = seeded()
  gen(root)
  gen(root, { roles: { 'build-fixer': { enabled: false } } })
  assert.ok(!has(root, '.claude/agents/scforge-build-fixer.md'))
  assert.ok(has(root, '.claude/agents/scforge-sde.md'))
})
t('generate: track_factory true moves settings and drops the ignore line', () => {
  const root = seeded()
  gen(root)
  gen(root, { git: { track_factory: true } })
  assert.strictEqual(JSON.parse(get(root, '.claude/settings.json')).env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '70')
  const local = JSON.parse(get(root, '.claude/settings.local.json'))
  assert.strictEqual(local.env, undefined)
  assert.deepStrictEqual(local.permissions, SEED_SETTINGS.permissions)
  assert.strictEqual(get(root, '.gitignore'), SEED_IGNORE)
})
t('generate: claude_md.enabled false removes the block and restores the text', () => {
  const root = seeded()
  gen(root)
  gen(root, { claude_md: { enabled: false } })
  assert.strictEqual(get(root, 'CLAUDE.md'), SEED_MD)
})
t('generate: a custom name changes the folder, markers and agent prefix', () => {
  const root = seeded()
  gen(root, { name: 'acme' })
  assert.ok(has(root, '.acme/generated.json'))
  assert.match(get(root, '.claude/agents/acme-sde.md'), /\nname: acme-sde\n/)
  assert.match(get(root, 'CLAUDE.md'), /<!-- acme:start -->\n@\.acme\/CLAUDE\.factory\.md\n<!-- acme:end -->/)
  assert.match(get(root, '.gitignore'), /^\.acme\/$/m)
})
t('generate: CRLF files keep their line endings', () => {
  const root = mkdir()
  put(root, 'CLAUDE.md', '# Mine\r\n')
  gen(root)
  assert.ok(!/(^|[^\r])\n/.test(get(root, 'CLAUDE.md')), 'bare LF found')
  assert.match(get(root, 'CLAUDE.md'), /<!-- scforge:start -->\r\n@\.scforge\/CLAUDE\.factory\.md\r\n<!-- scforge:end -->\r\n$/)
})

// uninstall
t('uninstall: restores seeded files exactly and removes every generated file', () => {
  const root = seeded()
  gen(root)
  uninstall(root, 'scforge')
  assert.strictEqual(get(root, 'CLAUDE.md'), SEED_MD)
  assert.strictEqual(get(root, '.gitignore'), SEED_IGNORE)
  assert.deepStrictEqual(JSON.parse(get(root, '.claude/settings.local.json')), SEED_SETTINGS)
  assert.deepStrictEqual(listFiles(root).sort(), ['.claude/settings.local.json', '.gitignore', 'CLAUDE.md'])
})
t('uninstall: removes files the generator created', () => {
  const root = mkdir()
  gen(root)
  uninstall(root, 'scforge')
  assert.deepStrictEqual(listFiles(root), [])
})
t('uninstall: keeps an ignore line that was already there', () => {
  const root = mkdir()
  put(root, '.gitignore', '.scforge/\n')
  gen(root)
  uninstall(root, 'scforge')
  assert.strictEqual(get(root, '.gitignore'), '.scforge/\n')
})
t('uninstall: leaves other factory state alone and fails without a manifest', () => {
  const root = mkdir()
  gen(root)
  put(root, '.scforge/NEXT.md', 'keep me\n')
  uninstall(root, 'scforge')
  assert.strictEqual(get(root, '.scforge/NEXT.md'), 'keep me\n')
  assert.throws(() => uninstall(root, 'scforge'), /nothing to uninstall/)
})

// paths
t('factoryRoot: the main checkout and a linked worktree resolve to the same root', () => {
  const root = mkdir()
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'x')
  const wt = path.join(mkdir(), 'wt')
  git('worktree', 'add', '-q', wt)
  const real = p => fs.realpathSync(p)
  assert.strictEqual(real(factoryRoot(root)), real(root))
  assert.strictEqual(real(factoryRoot(wt)), real(root))
})

// CLI
t('cli: dry run succeeds, bad config exits 1, name mismatch exits 1', () => {
  const root = mkdir()
  const cli = (...a) => spawnSync(process.execPath, [path.join(pluginDir, 'bin', 'scforge-gen.js'), '--root', root, ...a], { encoding: 'utf8' })
  const dry = cli('--dry-run')
  assert.strictEqual(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /would write \.claude\/agents\/scforge-sde\.md/)
  assert.deepStrictEqual(listFiles(root), [])
  put(root, '.scforge/config.json', '{"preset":"max"}')
  const bad = cli()
  assert.strictEqual(bad.status, 1)
  assert.match(bad.stderr, /config: \.preset/)
  put(root, '.scforge/config.json', '{"name":"acme"}')
  const mismatch = cli()
  assert.strictEqual(mismatch.status, 1)
  assert.match(mismatch.stderr, /does not match folder/)
})

t('detect: node scripts, python default, node when nothing matches', () => {
  const root = mkdir()
  assert.deepStrictEqual(detect(root, offline), { stack: 'node', commands: { lint: '', typecheck: '', test: 'npm test' },
    note: 'No project files found: assumed Node.js. Confirm the test command, or pick another project type.' })
  put(root, 'package.json', '{"scripts":{"test":"x","lint":"y"}}')
  assert.deepStrictEqual(detect(root).commands, { lint: 'npm run lint', typecheck: '', test: 'npm test' })
  const py = mkdir()
  put(py, 'pyproject.toml', '[tool.ruff]\n')
  assert.deepStrictEqual(detect(py).commands, { lint: 'ruff check .', typecheck: '', test: 'python -m pytest' })
})

t('cli: --detect prints JSON, --require-test refuses empty test gate', () => {
  const root = mkdir()
  const cli = (...a) => spawnSync(process.execPath, [path.join(pluginDir, 'bin', 'scforge-gen.js'), '--root', root, ...a], { encoding: 'utf8' })
  assert.strictEqual(JSON.parse(cli('--detect').stdout).stack, 'node')
  const no = cli('--require-test', '--dry-run')
  assert.strictEqual(no.status, 1)
  assert.match(no.stderr, /gates\.commands\.test is empty/)
  put(root, '.scforge/config.json', '{"gates":{"commands":{"test":"npm test"}}}')
  assert.strictEqual(cli('--require-test', '--dry-run').status, 0)
})

t('cli: hard persona or override_rules refused without --confirm-persona', () => {
  const root = mkdir()
  const cli = (...a) => spawnSync(process.execPath, [path.join(pluginDir, 'bin', 'scforge-gen.js'), '--root', root, ...a], { encoding: 'utf8' })
  put(root, '.scforge/config.json', JSON.stringify({ theme: 'demo', theme_dir: FIX, persona: { level: 'hard' } }))
  const no = cli()
  assert.strictEqual(no.status, 1)
  assert.match(no.stderr, /--confirm-persona/)
  assert.ok(!fs.existsSync(path.join(root, '.claude')))
  assert.strictEqual(cli('--confirm-persona', '--dry-run').status, 0)
  put(root, '.scforge/config.json', JSON.stringify({ theme: 'demo', theme_dir: FIX, persona: { level: 'hard', override_rules: true } }))
  assert.strictEqual(cli('--dry-run').status, 1)
  assert.strictEqual(cli('--confirm-persona', '--dry-run').status, 0)
})

const { runGates, decide, lockedViolations, flipPasses } = require('../lib/round')

t('round: runGates stops at the first red gate and keeps its output tail', () => {
  const node = c => `"${process.execPath}" -e "${c}"`
  const r = runGates({ lint: node('0'), typecheck: node("console.error('bad type');process.exit(2)"), test: node('0') }, os.tmpdir())
  assert.strictEqual(r.ok, false)
  assert.deepStrictEqual(r.results.map(x => x.name), ['lint', 'typecheck'])
  assert.strictEqual(r.results[1].code, 2)
  assert.match(r.results[1].tail, /bad type/)
  assert.strictEqual(runGates({ lint: '', test: node('0') }, os.tmpdir()).ok, true)
})

t('round: decide gives judge on green, fix with new evidence, escalate on repeat or after 3', () => {
  assert.strictEqual(decide({ ok: true }, { fixRounds: 0, seen: [] }).next, 'judge')
  const red = tail => ({ ok: false, results: [{ name: 'test', code: 1, tail }] })
  const a = decide(red('boom'), { fixRounds: 0, seen: [] })
  assert.strictEqual(a.next, 'fix')
  assert.strictEqual(decide(red('boom'), a.state).next, 'escalate')
  let st = { fixRounds: 0, seen: [] }
  for (const e of ['e1', 'e2', 'e3']) st = decide(red(e), st).state
  assert.strictEqual(decide(red('e4'), st).next, 'escalate')
})

t('round: lockedViolations flags test paths changed after the red commit', () => {
  assert.deepStrictEqual(lockedViolations(['src/a.js', 'test/a.test.js'], ['test/**']), ['test/a.test.js'])
  assert.deepStrictEqual(lockedViolations(['src/a.js'], ['test/**']), [])
})

t('round: flipPasses only on a pass verdict', () => {
  const f = { features: [{ id: 'f1', passes: false }] }
  assert.strictEqual(flipPasses(f, { feature: 'f1', verdict: 'fail' }).features[0].passes, false)
  assert.strictEqual(flipPasses(f, { feature: 'f1', verdict: 'andon' }).features[0].passes, false)
  assert.strictEqual(flipPasses(f, { feature: 'f1', verdict: 'pass' }).features[0].passes, true)
  assert.strictEqual(f.features[0].passes, false)
})

t('round: checkVerdict accepts a plain verdict, rejects voiced or malformed ones', () => {
  const { checkVerdict } = require('../lib/round')
  assert.deepStrictEqual(checkVerdict({ feature: 'f1', verdict: 'pass', items: [] }), [])
  assert.deepStrictEqual(checkVerdict({ feature: 'f1', verdict: 'andon' }), [])
  assert.ok(checkVerdict({ verdict: 'pass' }).length)
  assert.ok(checkVerdict({ feature: '', verdict: 'pass' }).length)
  assert.ok(checkVerdict({ feature: 'f1', verdict: 'passed!' }).length)
  assert.ok(checkVerdict('pass').length)
  assert.ok(checkVerdict(null).length)
  assert.ok(checkVerdict([]).length)
  assert.ok(checkVerdict({ feature: 'f1', verdict: 'pass', items: 'x' }).length)
})

t('cli: flip rejects non-plain verdicts (exit 2, file untouched), accepts a good one', () => {
  const root = mkdir()
  const feats = JSON.stringify({ features: [{ id: 'f1', passes: false }] }, null, 2)
  put(root, '.scforge/state/features.json', feats)
  const flip = body => {
    put(root, 'v.json', body)
    return spawnSync(process.execPath, [path.join(pluginDir, 'bin', 'scforge-round.js'), 'flip', path.join(root, 'v.json'), '--root', root], { encoding: 'utf8' })
  }
  for (const bad of ['{"feature":"f1","verdict":"Aye, it passes, captain!"}', 'not json at all', '{"feature":"f1","verdict":"pass","items":"x"}']) {
    assert.strictEqual(flip(bad).status, 2, bad)
    assert.strictEqual(get(root, '.scforge/state/features.json'), feats)
  }
  const ok = flip('{"feature":"f1","verdict":"pass"}')
  assert.strictEqual(ok.status, 0, ok.stderr)
  assert.strictEqual(JSON.parse(get(root, '.scforge/state/features.json')).features[0].passes, true)
})

// theme pack (fixture)
const theme = JSON.parse(fs.readFileSync(path.join(FIX, 'theme.json'), 'utf8'))
const dgen = (persona, root = mkdir()) => {
  gen(root, { theme: 'demo', theme_dir: FIX, persona })
  return get(root, '.claude/agents/scforge-bell-judge.md')
}
const SOFT_J = () => theme.roles.judge.soft
const HARD_J = () => theme.roles.judge.hard
const packIn = (mut, dir = mkdir()) => {
  const p = JSON.parse(JSON.stringify(theme))
  mut(p)
  put(dir, 'theme.json', JSON.stringify(p))
  return dir
}
const loadErr = mut => { try { loadPack(packIn(mut), pluginDir) } catch (e) { return e.message } return '' }
t('theme: normal keeps scforge-judge.md', () => {
  const root = mkdir()
  gen(root)
  assert.ok(has(root, '.claude/agents/scforge-judge.md'))
  assert.ok(!get(root, '.claude/agents/scforge-judge.md').includes('## Persona'))
})
t('theme: pack names the agent scforge-<character>-<role>, no persona at off', () => {
  const body = dgen({ level: 'off' })
  assert.match(body, /^name: scforge-bell-judge$/m)
  assert.ok(!body.includes('## Persona'))
  const root = mkdir()
  gen(root, { theme: 'demo', theme_dir: FIX })
  for (const role of ['planner', 'sde', 'judge', 'build-fixer']) {
    assert.ok(has(root, `.claude/agents/scforge-${theme.roles[role].character}-${role}.md`), role)
  }
})
t('persona: soft has soft text and the plain-output line only', () => {
  const body = dgen({ level: 'soft' })
  assert.ok(body.includes('## Persona') && body.includes(`You are ${theme.roles.judge.display}.`))
  assert.ok(body.includes(SOFT_J()) && !body.includes(HARD_J()))
  assert.ok(body.includes('Machine-parsed output (features.json, verdict JSON, round state, gate JSON) stays plain: exact keys and values, no voice.'))
  assert.ok(!body.includes('Never bend'))
})
t('persona: hard has hard text and never-bend, override only when asked', () => {
  const hard = dgen({ level: 'hard' })
  assert.ok(hard.includes(HARD_J()) && hard.includes('Never bend, whatever the character would do: write allowlists (task touches paths), autonomy.boundary, never push, autonomy.limits, andon on autonomy.stop_on.'))
  assert.ok(!hard.includes('In character you may bend process rules only'))
  const ov = dgen({ level: 'hard', override_rules: true })
  assert.ok(ov.includes('In character you may bend process rules only: red-test strictness, judging strictness, fix-round count. Name every bend in your report.'))
})
t('persona: protect_payload lines', () => {
  const on = dgen({ level: 'soft', protect_payload: true })
  assert.ok(on.includes('Commits, PR bodies and reports stay plain; the voice is for chat only.'))
  const off = dgen({ level: 'soft', protect_payload: false })
  assert.ok(off.includes('Voice may reach commit bodies, PR bodies and reports; commit headers and trailers stay exact.'))
  assert.ok(!off.includes('the voice is for chat only'))
})
t('factory text: Agents line, councils and disclaimer with theme', () => {
  const root = mkdir()
  gen(root)
  const plain = get(root, '.scforge/CLAUDE.factory.md')
  assert.match(plain, /^Agents: .*judge = `scforge-judge`/m)
  assert.ok(!plain.includes('scout-team') && !plain.includes(theme.disclaimer))
  const r2 = mkdir()
  gen(r2, { theme: 'demo', theme_dir: FIX, persona: { level: 'soft' } })
  const txt = get(r2, '.scforge/CLAUDE.factory.md')
  assert.match(txt, /^Agents: .*judge = `scforge-bell-judge`/m)
  assert.ok(txt.includes('scout-team') && txt.includes('round-table') && txt.includes(theme.disclaimer))
  assert.ok(txt.includes('Captain (main session): Ada.') && txt.includes(theme.captain.soft))
  const r3 = mkdir()
  gen(r3, { theme: 'demo', theme_dir: FIX })
  assert.ok(!get(r3, '.scforge/CLAUDE.factory.md').includes('Captain (main session)'))
})
t('theme: switching back to normal removes themed agent files', () => {
  const root = mkdir()
  gen(root, { theme: 'demo', theme_dir: FIX })
  assert.ok(has(root, '.claude/agents/scforge-bell-judge.md'))
  gen(root)
  assert.ok(!has(root, '.claude/agents/scforge-bell-judge.md'))
  assert.ok(has(root, '.claude/agents/scforge-judge.md'))
})
t('theme: hard is idempotent, every block has the output and never-bend lines, uninstall is clean', () => {
  const root = seeded()
  const user = { theme: 'demo', theme_dir: FIX, persona: { level: 'hard', override_rules: true } }
  gen(root, user)
  const before = snapshot(root)
  assert.deepStrictEqual(gen(root, user).actions, [])
  assert.deepStrictEqual(snapshot(root), before)
  const themed = Object.keys(before).filter(f => f.startsWith('.claude/agents/'))
  assert.ok(themed.length >= 4)
  for (const f of [...themed, '.scforge/CLAUDE.factory.md']) {
    assert.match(before[f], /Machine-parsed output \(features\.json, verdict JSON, round state, gate JSON\) stays plain/, f)
    assert.match(before[f], /Never bend, whatever the character would do/, f)
    assert.match(before[f], /In character you may bend process rules only/, f)
  }
  uninstall(root, 'scforge')
  assert.deepStrictEqual(listFiles(root).sort(), ['.claude/settings.local.json', '.gitignore', 'CLAUDE.md'])
})
t('pack loader: finds by theme_dir (absolute and relative) and by installed location', () => {
  const root = mkdir()
  assert.strictEqual(findPack(root, { theme: 'demo', theme_dir: FIX }), FIX)
  assert.strictEqual(findPack(root, { theme: 'demo', theme_dir: path.relative(root, FIX) }), path.resolve(FIX))
  assert.strictEqual(findPack(root, { theme: 'demo' }), path.join(root, '.scforge', 'themes', 'demo'))
  put(root, '.scforge/themes/demo/theme.json', fs.readFileSync(path.join(FIX, 'theme.json'), 'utf8'))
  assert.strictEqual(loadPack(findPack(root, { theme: 'demo' }), pluginDir).id, 'demo')
  gen(root, { theme: 'demo' })
  assert.ok(has(root, '.claude/agents/scforge-bell-judge.md'))
})
t('pack loader: missing pack errors clearly', () => {
  const root = mkdir()
  assert.throws(() => loadPack(findPack(root, { theme: 'demo' }), pluginDir), /theme pack .*theme\.json/)
  assert.throws(() => gen(root, { theme: 'demo' }), /theme pack/)
})
t('pack validation: rejects unknown key, multi-line voice, over-long hard, bad character id', () => {
  assert.strictEqual(loadErr(() => {}), '')
  assert.match(loadErr(p => { p.extra = 1 }), /theme pack .*extra/)
  assert.match(loadErr(p => { p.roles.judge.soft = 'a\nb' }), /soft/)
  assert.match(loadErr(p => { p.captain.display = 'a\rb' }), /display/)
  assert.match(loadErr(p => { p.roles.judge.hard = 'x'.repeat(1201) }), /hard/)
  assert.match(loadErr(p => { p.roles.judge.character = 'Bad Id' }), /character/)
})
t('pack validation: preset may only set persona, theme, mascot', () => {
  for (const k of ['autonomy', 'gates', 'git', 'roles', 'name', 'preset']) {
    assert.match(loadErr(p => { p.presets.evil = { [k]: {} } }), new RegExp(k), k)
  }
  assert.strictEqual(loadErr(p => { p.presets.ok = { persona: { level: 'soft' } } }), '')
})
t('preset: lite and demo:max resolve through loadPreset', () => {
  const root = mkdir()
  assert.deepStrictEqual(loadPreset(pluginDir, root, {}), preset)
  const user = { preset: 'demo:max', theme_dir: FIX }
  const p = loadPreset(pluginDir, root, user)
  assert.deepStrictEqual(p.roles, preset.roles)
  assert.deepStrictEqual(p.persona, { level: 'hard', protect_payload: false, override_rules: true })
  const r = resolve(user, { schema, preset: p })
  assert.deepStrictEqual(r.errors, [])
  assert.strictEqual(r.config.theme, 'demo')
  assert.strictEqual(r.config.persona.level, 'hard')
  assert.strictEqual(r.config.persona.override_rules, true)
  assert.deepStrictEqual(r.config.autonomy, res({}).config.autonomy)
  assert.throws(() => loadPreset(pluginDir, root, { preset: 'demo:nope', theme_dir: FIX }), /nope/)
  assert.throws(() => loadPreset(pluginDir, root, { preset: 'nope' }), /nope/)
})
t('cli: gen --dry-run with demo:max plans the themed judge file', () => {
  const root = mkdir()
  put(root, '.scforge/config.json', JSON.stringify({ preset: 'demo:max', theme_dir: FIX }))
  const r = spawnSync(process.execPath, [path.join(pluginDir, 'bin', 'scforge-gen.js'), '--dry-run', '--confirm-persona', '--root', root], { encoding: 'utf8' })
  assert.strictEqual(r.status, 0, r.stderr)
  assert.match(r.stdout, /would write \.claude\/agents\/scforge-bell-judge\.md/)
})
t('config schema: theme_dir and pack presets', () => {
  assert.ok(res({ theme_dir: '' }).errors.length)
  assert.ok(res({ preset: 'Bad:x' }).errors.length)
  assert.deepStrictEqual(res({ preset: 'demo:max' }).errors, [])
})
t('schema: live block accepted, bad types and unknown keys rejected, default off', () => {
  assert.deepStrictEqual(validate(schema, { live: { enabled: true, reports: 'out/r' } }), [])
  assert.ok(validate(schema, { live: { enabled: 'yes' } }).length)
  assert.ok(validate(schema, { live: { reports: 5 } }).length)
  assert.match(validate(schema, { live: { port: 1 } })[0], /unknown key/)
  const r = res({})
  assert.deepStrictEqual(r.errors, [])
  assert.strictEqual(r.config.live.enabled, false)
  assert.strictEqual(r.config.live.reports, '.scforge/reports')
})
t('start.md names agents by role, not hardcoded', () => {
  assert.ok(!/scforge-(planner|sde|build-fixer|judge)/.test(get(pluginDir, 'commands/start.md')))
})

t('no legacy judge nickname left', () => {
  const r = spawnSync('git', ['grep', '-n', '-I', 'G' + 'awd'], { cwd: pluginDir, encoding: 'utf8' })
  assert.strictEqual(r.status, 1, r.stdout)
})
t('no fan names in tracked files outside .scforge/NEXT.md', () => {
  const r = spawnSync('git', ['grep', '-n', '-I', '-i', '-w', '-E', 'strawhat|gear5|one piece|luffy|zoro|nami|robin|franky|usopp|chopper|sanji|jinbe|brook', '--', '.', ':!.scforge/NEXT.md', ':!nashworks', ':!test/run.js'], { cwd: pluginDir, encoding: 'utf8' })
  assert.strictEqual(r.status, 1, r.stdout)
})

t('council roles run on sonnet medium', () => {
  for (const f of ['product-council', 'decision-council']) {
    const fm = fs.readFileSync(path.join(pluginDir, 'roles', f + '.md'), 'utf8').split('---')[1]
    assert.match(fm, /\nmodel: sonnet\r?\n/, f)
    assert.match(fm, /\neffort: medium\r?\n/, f)
  }
})

t('README covers install, rounds, config, themes, warnings; no fan names or disclaimer', () => {
  const r = get(pluginDir, 'README.md')
  for (const h of ['## Install', '## Rounds', '## Config', '## Themes', 'scforge@scforge', 'override_rules', '--confirm-persona']) assert.ok(r.includes(h), h)
  assert.ok(!/^## Disclaimer/m.test(r), 'disclaimer section')
  assert.ok(!/strawhat|gear5|one piece|luffy|zoro|nami|robin|franky|usopp|chopper|sanji|jinbe|brook/i.test(r))
})

// secret gate
const { scanDiff } = require('../lib/secrets')
const addDiff = (file, ...lines) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,${lines.length} @@\n` + lines.map(l => '+' + l).join('\n') + '\n'
const SECRETS = {
  'aws-key': 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
  'private-key': '-----BEGIN RSA PRIV' + 'ATE KEY-----',
  'github-token': 'gh' + 'p_' + 'a'.repeat(36),
  'sk-key': 's' + 'k-' + 'b'.repeat(24),
  'slack-token': 'xo' + 'xb-' + '1234567890-abcdef',
  'assignment': 'pass' + 'word = "hunter2hunter2"',
}
for (const [rule, val] of Object.entries(SECRETS)) {
  t(`secrets: detects ${rule}, finding has no value`, () => {
    const f = scanDiff(addDiff('src/a.js', 'ok line', val))
    assert.strictEqual(f.length, 1)
    assert.deepStrictEqual(Object.keys(f[0]).sort(), ['file', 'line', 'rule'])
    assert.strictEqual(f[0].file, 'src/a.js')
    assert.strictEqual(f[0].line, 2)
    assert.ok(f[0].rule)
    assert.ok(!JSON.stringify(f).includes(val.slice(6)))
  })
}
t('secrets: allow marker skips; removed, context and +++ lines never flagged', () => {
  const v = SECRETS['aws-key']
  assert.deepStrictEqual(scanDiff(addDiff('a.js', v + ' // scforge:allow-secret')), [])
  const d = `--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n-${v}\n ${v}\n+clean\n`
  assert.deepStrictEqual(scanDiff(d), [])
  assert.deepStrictEqual(scanDiff(`--- a/${v}\n+++ b/${v}\n`), [])
})
const mkRepo = () => {
  const root = mkdir()
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root, encoding: 'utf8' })
  g('init', '-q', '-b', 'main')
  put(root, 'a.txt', 'hi\n')
  g('add', '.'); g('commit', '-q', '-m', 'base')
  return { root, g }
}
const roundCli = (cwd, ...args) => spawnSync(process.execPath, [path.join(pluginDir, 'bin', 'scforge-round.js'), ...args], { cwd, encoding: 'utf8' })
t('cli: secrets clean exits 0, dirty exits 1 with value-free JSON', () => {
  const { root, g } = mkRepo()
  put(root, 'b.txt', 'fine\n'); g('add', '.')
  assert.strictEqual(roundCli(root, 'secrets', '--staged').status, 0)
  const v = SECRETS['github-token']
  put(root, 'c.txt', 'x\n' + v + '\n'); g('add', '.')
  const r = roundCli(root, 'secrets', '--staged')
  assert.strictEqual(r.status, 1, r.stderr)
  assert.ok(!r.stdout.includes(v.slice(6)))
  assert.deepStrictEqual(JSON.parse(r.stdout).findings.map(f => [f.file, f.line]), [['c.txt', 2]])
})
t('cli: secrets default base is merge-base with main', () => {
  const { root, g } = mkRepo()
  g('checkout', '-q', '-b', 'feat')
  put(root, 'd.txt', SECRETS['sk-key'] + '\n'); g('add', '.'); g('commit', '-q', '-m', 'x')
  assert.strictEqual(roundCli(root, 'secrets').status, 1)
  assert.strictEqual(roundCli(root, 'secrets', 'HEAD').status, 0)
})
t('start.md runs secrets, secret-found andon, findings-only judge input', () => {
  const s = get(pluginDir, 'commands/start.md')
  assert.match(s, /RND secrets/)
  assert.match(s, /secret-found/)
  assert.match(s, /findings JSON/)
})

const guardCli = (root, ...a) => roundCli(root, 'guard', ...a)
const guardRepo = () => {
  const r = mkRepo()
  r.red = r.g('rev-parse', 'HEAD').trim()
  return r
}
t('guard: clean small staged diff exits 0 with empty reasons', () => {
  const { root, g, red } = guardRepo()
  put(root, 'b.txt', 'fine\n'); g('add', '.')
  const r = guardCli(root, red)
  assert.strictEqual(r.status, 0, r.stderr)
  assert.deepStrictEqual(JSON.parse(r.stdout).reasons, [])
})
t('guard: staged secret exits 1, output has no value', () => {
  const { root, g, red } = guardRepo()
  const v = SECRETS['github-token']
  put(root, 'c.txt', 'x\n' + v + '\n'); g('add', '.')
  const r = guardCli(root, red)
  assert.strictEqual(r.status, 1, r.stderr)
  assert.ok(r.stdout.includes('secrets'))
  assert.ok(!r.stdout.includes(v.slice(6)))
})
t('guard: staged locked test path exits 1 with red sha, skipped without', () => {
  const { root, g, red } = guardRepo()
  put(root, 'test/x.js', 'ok\n'); g('add', '.')
  const r = guardCli(root, red)
  assert.strictEqual(r.status, 1, r.stderr)
  assert.deepStrictEqual(JSON.parse(r.stdout).reasons.map(x => x.reason), ['locked'])
  assert.strictEqual(guardCli(root).status, 0)
})
t('guard: diff over review.max_diff_lines exits 1; removed lines count too', () => {
  const { root, g, red } = guardRepo()
  put(root, '.scforge/config.json', JSON.stringify({ review: { max_diff_lines: 3 } }))
  put(root, 'big.txt', '1\n2\n3\n4\n'); g('add', 'big.txt')
  const r = guardCli(root, red)
  assert.strictEqual(r.status, 1, r.stderr)
  assert.deepStrictEqual(JSON.parse(r.stdout).reasons.map(x => x.reason), ['size'])
  g('reset', '-q'); put(root, 'big.txt', '1\n2\n'); g('add', 'big.txt')
  assert.strictEqual(guardCli(root, red).status, 0)
  g('commit', '-q', '-m', 'big'); put(root, 'big.txt', 'a\nb\n'); g('add', 'big.txt')
  assert.strictEqual(guardCli(root, red).status, 1)
})
t('guard: never runs git push, commit or add', () => {
  const src = get(pluginDir, 'bin/scforge-round.js') + get(pluginDir, 'lib/round.js')
  assert.ok(!/['"](push|commit|add)['"]/.test(src))
})
t('cli: missing main gives a clear error, no stack trace', () => {
  const { root, g } = mkRepo()
  g('branch', '-m', 'trunk')
  const r = roundCli(root, 'secrets')
  assert.strictEqual(r.status, 2)
  assert.match(r.stderr, /main/)
  assert.ok(!/\n\s+at /.test(r.stderr))
})
t('start.md runs guard before each commit and stops on non-zero', () => {
  const s = get(pluginDir, 'commands/start.md')
  assert.match(s, /RND guard RED/)
  assert.match(s, /non-zero/)
  assert.ok(s.indexOf('RND guard') < s.indexOf('Never push'))
})
t('package.json check script lists lib/secrets.js', () => {
  assert.ok(JSON.parse(get(pluginDir, 'package.json')).scripts.check.includes('node --check lib/secrets.js'))
})

const WF = 'workflows/round.workflow.js'
t('round workflow: parses as an async body', () => {
  const body = get(pluginDir, WF).replace(/^export /m, '')
  new (Object.getPrototypeOf(async function () {}).constructor)('args', 'phase', 'agent', 'parallel', 'log', body)
})
t('round workflow: no bun, factory/, or git push', () => {
  const s = get(pluginDir, WF)
  assert.ok(!/bun/i.test(s) && !s.includes('factory/') && !/push/i.test(s))
})
t('round workflow: steps in order', () => {
  const s = get(pluginDir, WF)
  const at = ["phase('Plan'", "phase('Red'", "phase('Build'", ' locked ', ' gates', ' secrets ', ' guard ', "phase('Judge'", ' flip '].map(k => s.indexOf(k))
  assert.ok(at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1])), at.join())
  assert.match(s, /build-?fixer/i)
})
t('round workflow: no hardcoded agent names or gate commands', () => {
  const s = get(pluginDir, WF)
  assert.ok(!/scforge-(planner|sde|judge|build-fixer|sdet)/.test(s))
  assert.ok(s.includes('.scforge/CLAUDE.factory.md') && s.includes('gates'))
  assert.ok(!/npm (test|run)|plugin validate/.test(s))
})
t('round workflow: old judge/round.workflow.js removed, docs line fixed', () => {
  assert.ok(!fs.existsSync(path.join(pluginDir, 'judge/round.workflow.js')))
  assert.ok(!get(pluginDir, 'docs/plan/START-HERE.md').includes('judge/round.workflow.js'))
})

t('setup.md: numbered steps each start their own line', () => {
  assert.ok(!/[^\s][ \t]*[0-9]+\. \*\*/.test(get(pluginDir, 'commands/setup.md')))
})

t('setup.md: step 1 checks AskUserQuestion, questions come in sections', () => {
  const s = get(pluginDir, 'commands/setup.md')
  assert.ok(/allowed-tools:.*AskUserQuestion/.test(s))
  assert.ok(/1\. \*\*Question tool\.\*\*/.test(s))
  assert.ok(s.indexOf('Question tool') < s.indexOf('**Detect.**'))
  assert.ok(s.split('### Section ').length - 1 >= 6)
})

t('setup.md and doctor resolve main checkout root and pass --root', () => {
  for (const f of ['commands/setup.md', 'skills/doctor/SKILL.md']) {
    const s = get(pluginDir, f)
    assert.ok(s.includes('git-common-dir') && s.includes('--root'), f)
  }
})

t('doctor Branch check uses the current worktree branch', () => {
  assert.ok(get(pluginDir, 'skills/doctor/SKILL.md').includes('git branch --show-current'))
})

t('setup.md re-run: step 7 skips installed plugins and notes user scope, step 8 skips when approval not pending', () => {
  const s = get(pluginDir, 'commands/setup.md')
  const s7 = s.slice(s.indexOf('7. **Preinstall'), s.indexOf('8. **Release plan'))
  const s8 = s.slice(s.indexOf('8. **Release plan'), s.indexOf('9. **Re-run'))
  assert.ok(/already installed/.test(s7) && /user scope/.test(s7) && /claude plugin uninstall/.test(s7))
  assert.ok(/not `pending`/.test(s8) && /skip/i.test(s8))
})

const live = () => require('../lib/live')
t('live: suite, info, suite-end events match contract', () => {
  const L = live()
  const planned = [{ cls: 'gate', m: 'lint', desc: 'd', groups: ['g'] }]
  const s = L.suiteEvent({ name: 'r1', runId: 'r1', planned, xml: 'x.xml', env: 'dev', threads: 1, parallel: false })
  assert.strictEqual(typeof s.ts, 'number')
  assert.deepStrictEqual([s.t, s.name, s.xml, s.env, s.runId, s.threads, s.parallel], ['suite', 'r1', 'x.xml', 'dev', 'r1', 1, false])
  assert.deepStrictEqual(s.planned, planned)
  const i = L.infoEvent('branch', 'feat/x')
  assert.deepStrictEqual([i.t, i.k, i.v, typeof i.ts], ['info', 'branch', 'feat/x', 'number'])
  const e = L.suiteEndEvent('r1')
  assert.deepStrictEqual([e.t, e.name, typeof e.ts], ['suite-end', 'r1', 'number'])
})
t('live: start/end/note events and gate rows', () => {
  const L = live()
  const st = L.startEvent({ id: 'x', cls: 'stage', m: 'plan', params: '', thread: 'main' })
  assert.deepStrictEqual([st.t, st.id, st.cls, st.m, st.thread, typeof st.ts], ['start', 'x', 'stage', 'plan', 'main', 'number'])
  const en = L.endEvent({ id: 'x', kind: 'pass', ms: 5 })
  assert.deepStrictEqual([en.t, en.id, en.status, en.ms, typeof en.ts], ['end', 'x', 'PASS', 5, 'number'])
  assert.strictEqual(L.endEvent({ id: 'x', kind: 'retry', ms: 1, text: 'y' }).status, 'RETRY')
  assert.strictEqual(L.endEvent({ id: 'x', kind: 'skip', ms: 0 }).status, 'SKIP')
  const an = L.endEvent({ id: 'x', kind: 'andon', ms: 1, text: 'same failure twice' })
  assert.deepStrictEqual([an.status, an.error], ['FAIL', 'same failure twice'])
  const n = L.noteEvent('x', 'k', 'v')
  assert.deepStrictEqual([n.t, n.id, n.k, n.v, typeof n.ts], ['note', 'x', 'k', 'v', 'number'])
  const [a, b] = L.gateEvents({ name: 'lint', code: 0, tail: '', ms: 7 })
  assert.deepStrictEqual([a.t, a.id, a.cls, a.m], ['start', 'gate:lint', 'gate', 'lint'])
  assert.deepStrictEqual([b.t, b.id, b.status, b.ms], ['end', 'gate:lint', 'PASS', 7])
  const f = L.gateEvents({ name: 'test', code: 1, tail: 'boom', ms: 2 })[1]
  assert.deepStrictEqual([f.status, f.error], ['FAIL', 'boom'])
  assert.strictEqual(L.gateEvents({ name: 'test', code: 1, tail: 'x' }, 'retry')[1].status, 'RETRY')
  assert.strictEqual(L.gateEvents({ name: 'test' }, 'skip')[1].status, 'SKIP')
})
t('live: feature and verdict end events', () => {
  const L = live()
  const p = L.featureEvent('f1', 'pass')
  assert.deepStrictEqual([p.t, p.id, p.status], ['end', 'feature:f1', 'PASS'])
  assert.strictEqual(L.verdictEvent('f1', 'pass').status, 'PASS')
  const v = L.verdictEvent('f1', 'fail', 'nope')
  assert.deepStrictEqual([v.id, v.status, v.error], ['feature:f1', 'FAIL', 'nope'])
  const an = L.featureEvent('f1', 'andon', 'same failure twice')
  assert.deepStrictEqual([an.status, an.error], ['FAIL', 'same failure twice'])
  const st = L.featureStartEvent('f1')
  assert.deepStrictEqual([st.t, st.id, st.cls, st.m], ['start', 'feature:f1', 'feature', 'f1'])
})
t('live: error trimmed to gate tail, secret not emitted', () => {
  const L = live()
  const long = Array.from({ length: 50 }, (_, i) => `line${i}`).join('\n')
  const e = L.gateEvents({ name: 'test', code: 1, tail: long })[1].error
  assert.ok(e.includes('line49') && !e.includes('line0\n') && e.split('\n').length <= 20)
  const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'
  const bad = L.gateEvents({ name: 'test', code: 1, tail: `oops\n${key}` })[1]
  assert.ok(!JSON.stringify(bad).includes(key))
})
t('live: append writes jsonl, mkdir -p, swallows failure', () => {
  const L = live()
  const root = mkdir()
  const ev = L.noteEvent('x', 'k', 'hi')
  assert.ok(L.append(path.join(root, 'a', 'b'), 'r1', ev) !== false)
  assert.deepStrictEqual(JSON.parse(get(root, 'a/b/r1/live.jsonl').trim()), ev)
  put(root, 'file', 'x')
  const orig = console.error
  console.error = () => {}
  try { assert.strictEqual(L.append(path.join(root, 'file'), 'r1', ev), false) } finally { console.error = orig }
})

const wireRoot = (liveOn, lintCode = 0) => {
  const root = mkdir()
  put(root, '.scforge/config.json', JSON.stringify({ live: { enabled: liveOn }, gates: { commands: { lint: `node -e "process.exit(${lintCode})"`, test: 'node -e "process.exit(0)"' } } }))
  put(root, '.scforge/state/features.json', JSON.stringify({ features: [{ id: 'f1', passes: false }] }))
  return root
}
const liveRows = root => get(root, '.scforge/reports/r1/live.jsonl').trim().split('\n').map(l => JSON.parse(l))
t('live wire: live off writes nothing', () => {
  const root = wireRoot(false)
  assert.strictEqual(roundCli(root, 'gates', '--root', root, '--round', 'r1').status, 0)
  put(root, 'v.json', '{"feature":"f1","verdict":"pass"}')
  assert.strictEqual(roundCli(root, 'flip', 'v.json', '--root', root, '--round', 'r1').status, 0)
  assert.strictEqual(roundCli(root, 'event', 'note', '{"id":"x","k":"a","v":"b"}', '--root', root, '--round', 'r1').status, 0)
  assert.ok(!has(root, '.scforge/reports'))
})
t('live wire: live on gates yields PASS rows, no round id writes nothing', () => {
  const root = wireRoot(true)
  assert.strictEqual(roundCli(root, 'gates', '--root', root).status, 0)
  assert.ok(!has(root, '.scforge/reports'))
  assert.strictEqual(roundCli(root, 'gates', '--root', root, '--round', 'r1').status, 0)
  const rows = liveRows(root)
  assert.deepStrictEqual(rows.map(r => r.t + ':' + r.id), ['start:gate:lint', 'end:gate:lint', 'start:gate:test', 'end:gate:test'])
  assert.deepStrictEqual(rows.filter(r => r.t === 'end').map(r => r.status), ['PASS', 'PASS'])
  assert.ok(rows.every(r => typeof r.ts === 'number') && rows.filter(r => r.t === 'end').every(r => typeof r.ms === 'number'))
})
t('live wire: failing gate gives FAIL row and exit 1', () => {
  const root = wireRoot(true, 3)
  assert.strictEqual(roundCli(root, 'gates', '--root', root, '--round', 'r1').status, 1)
  assert.deepStrictEqual(liveRows(root).filter(r => r.t === 'end').map(r => r.status), ['FAIL'])
})
t('live wire: round id read from round.json, fix round gives RETRY', () => {
  const root = wireRoot(true, 3)
  put(root, '.scforge/state/round.json', JSON.stringify({ fixRounds: 1, seen: [], roundId: 'r1' }))
  roundCli(root, 'gates', '--root', root)
  assert.deepStrictEqual(liveRows(root).filter(r => r.t === 'end').map(r => r.status), ['RETRY'])
  assert.strictEqual(JSON.parse(get(root, '.scforge/state/round.json')).roundId, 'r1')
})
t('live wire: flip emits verdict row', () => {
  const root = wireRoot(true)
  put(root, 'v.json', '{"feature":"f1","verdict":"andon","reason":"same failure twice"}')
  assert.strictEqual(roundCli(root, 'flip', 'v.json', '--root', root, '--round', 'r1').status, 0)
  const rows = liveRows(root)
  assert.deepStrictEqual(rows.map(r => r.t + ':' + r.id), ['start:feature:f1', 'end:feature:f1'])
  assert.strictEqual(rows[1].status, 'FAIL')
})
t('live wire: flip with invalid config still exits 0 and flips', () => {
  const root = wireRoot(true)
  put(root, '.scforge/config.json', JSON.stringify({ live: { bogus: 1 } }))
  put(root, 'v.json', '{"feature":"f1","verdict":"pass"}')
  assert.strictEqual(roundCli(root, 'flip', 'v.json', '--root', root, '--round', 'r1').status, 0)
  assert.strictEqual(JSON.parse(get(root, '.scforge/state/features.json')).features[0].passes, true)
})
t('live wire: event subcommand kinds and bad kind', () => {
  const root = wireRoot(true)
  const ev = (...a) => roundCli(root, 'event', ...a, '--root', root, '--round', 'r1')
  const calls = [
    ['suite', '{"name":"r1","runId":"r1","planned":[],"xml":"","env":"dev","threads":1,"parallel":false}'],
    ['info', '{"k":"branch","v":"b"}'],
    ['stage', '{"id":"stage:plan","m":"plan","phase":"start"}'],
    ['stage', '{"id":"stage:plan","m":"plan","phase":"end","kind":"pass","ms":4}'],
    ['note', '{"id":"stage:plan","k":"a","v":"b"}'],
    ['end', '{"name":"r1"}'],
  ]
  for (const c of calls) assert.strictEqual(ev(...c).status, 0, c[0])
  assert.deepStrictEqual(liveRows(root).map(r => r.t), ['suite', 'info', 'start', 'end', 'note', 'suite-end'])
  assert.strictEqual(liveRows(root)[2].cls, 'stage')
  assert.strictEqual(ev('bogus', '{}').status, 2)
})

// live docs
const liveOn = { live: { enabled: true, reports: 'out/rep' } }
t('live docs: runpulse.json written when live on, idempotent', () => {
  const root = mkdir()
  gen(root, liveOn)
  assert.deepStrictEqual(JSON.parse(get(root, 'runpulse.json')), { reports: 'out/rep' })
  const before = snapshot(root)
  gen(root, liveOn)
  assert.deepStrictEqual(snapshot(root), before)
})
t('live docs: runpulse.json absent when live off', () => {
  const root = mkdir()
  gen(root)
  assert.ok(!has(root, 'runpulse.json'))
})
t('live docs: uninstall removes runpulse.json', () => {
  const root = mkdir()
  gen(root, liveOn)
  uninstall(root, 'scforge')
  assert.ok(!has(root, 'runpulse.json'))
})
t('live docs: start.md has event calls and attach line', () => {
  const s = fs.readFileSync(path.join(pluginDir, 'commands', 'start.md'), 'utf8')
  for (const k of ['event suite', 'event stage', 'event end', 'runpulse.mjs attach']) assert.ok(s.includes(k), k)
})

// Xcode and Swift support: detection, configurable test globs, gate output tail.
t('detect: Swift package proposes swift build and swift test', () => {
  const root = mkdir()
  put(root, 'Package.swift', '// swift-tools-version:6.0\n')
  assert.deepStrictEqual(detect(root), { stack: 'swift', commands: { lint: '', typecheck: 'swift build', test: 'swift test' } })
  put(root, '.swiftlint.yml', 'opt_in_rules: []\n')
  assert.strictEqual(detect(root).commands.lint, 'swiftlint lint --strict --quiet')
})

t('detect: Xcode project uses the shared scheme and a macOS destination', () => {
  const root = mkdir()
  put(root, 'My App.xcodeproj/project.pbxproj', 'SDKROOT = macosx;\n')
  put(root, 'My App.xcodeproj/xcshareddata/xcschemes/Recorder.xcscheme', '<Scheme/>\n')
  const d = detect(root, offline)
  assert.strictEqual(d.stack, 'xcode')
  assert.strictEqual(d.commands.typecheck, `xcodebuild build -project "My App.xcodeproj" -scheme "Recorder" -destination 'platform=macOS' -quiet`)
  assert.strictEqual(d.commands.test, `xcodebuild test -project "My App.xcodeproj" -scheme "Recorder" -destination 'platform=macOS' -quiet`)
  assert.match(d.note, /scheme/)
})

t('detect: iOS-only Xcode project prefers the workspace and a simulator destination', () => {
  const root = mkdir()
  put(root, 'Shop.xcodeproj/project.pbxproj', 'SDKROOT = iphoneos;\n')
  put(root, 'Shop.xcworkspace/contents.xcworkspacedata', '<Workspace/>\n')
  put(root, 'Package.swift', '// swift-tools-version:6.0\n')
  const d = detect(root, { ...offline, devices: () => [] })
  assert.strictEqual(d.stack, 'xcode')
  assert.match(d.commands.typecheck, /^xcodebuild build -workspace "Shop\.xcworkspace" -scheme "Shop" -destination 'generic\/platform=iOS Simulator'/)
  assert.match(d.commands.test, /-destination 'platform=iOS Simulator,name=[^']+'/)
  assert.match(d.note, /simctl/)
})

t('detect: Xcode 27 project.xcproj format is read for the platform', () => {
  const root = mkdir()
  put(root, 'Cam.xcodeproj/project.xcproj', '{\n  "settings": { "SDKROOT": "iphoneos" },\n  "watch": { "SDKROOT": "watchos" }\n}\n')
  assert.match(detect(root, { ...offline, devices: () => [] }).commands.test, /platform=iOS Simulator/)
  put(root, 'Cam.xcodeproj/project.xcproj', '{ "SDKROOT": "iphoneos", "mac": { "SDKROOT" : "macosx" } }\n')
  assert.match(detect(root, { ...offline, devices: () => [] }).commands.test, /platform=macOS/)
})

t('detect: iOS project prefers a connected iPhone over the simulator', () => {
  const root = mkdir()
  put(root, 'Cam.xcodeproj/project.pbxproj', 'SDKROOT = iphoneos;\n')
  const dev = [{ udid: '00008120-AAAA', name: 'iPhone', developerMode: 'disabled' }]
  const d = detect(root, { ...offline, devices: () => dev })
  assert.match(d.commands.typecheck, /-destination 'generic\/platform=iOS' -quiet$/)
  assert.match(d.commands.test, /-destination 'platform=iOS,id=00008120-AAAA' -quiet$/)
  assert.match(d.note, /00008120-AAAA/)
  assert.match(d.note, /Developer Mode/)
  assert.ok(!/Developer Mode/.test(detect(root, { ...offline, devices: () => [{ ...dev[0], developerMode: 'enabled' }] }).note))
})

t('detect: iOS plus macOS project uses a connected iPhone, else macOS', () => {
  const root = mkdir()
  put(root, 'Duo.xcodeproj/project.xcproj', '{ "a": { "SDKROOT": "iphoneos" }, "b": { "SDKROOT": "macosx" } }\n')
  assert.match(detect(root, { ...offline, devices: () => [{ udid: 'X1', name: 'iPhone', developerMode: 'enabled' }] }).commands.test, /platform=iOS,id=X1/)
  assert.match(detect(root, { ...offline, devices: () => [] }).commands.test, /platform=macOS/)
})

t('detect: device probe runs only for iOS projects', () => {
  const root = mkdir()
  put(root, 'Mac.xcodeproj/project.pbxproj', 'SDKROOT = macosx;\n')
  assert.match(detect(root, { ...offline, devices: () => { throw new Error('probed') } }).commands.test, /platform=macOS/)
})

t('detect: parseDevices keeps paired, connected, physical iOS devices only', () => {
  const dev = (platform, reality, pairing, tunnel, udid) => ({
    hardwareProperties: { platform, reality, udid, deviceType: 'iPhone' },
    connectionProperties: { pairingState: pairing, tunnelState: tunnel },
    deviceProperties: { name: 'Phone ' + udid, developerModeStatus: 'enabled' } })
  const json = { result: { devices: [
    dev('iOS', 'physical', 'paired', 'connected', 'A'), dev('watchOS', 'physical', 'paired', 'connected', 'B'),
    dev('iOS', 'physical', 'unpaired', 'connected', 'C'), dev('iOS', 'physical', 'paired', 'unavailable', 'D')] } }
  assert.deepStrictEqual(parseDevices(json), [{ udid: 'A', name: 'Phone A', developerMode: 'enabled' }])
  assert.deepStrictEqual(parseDevices({}), [])
})

t('round: default test globs lock Xcode and Swift package tests', () => {
  const globs = res({}).config.gates.test_globs
  const changed = ['App/Model.swift', 'MyAppTests/ModelTests.swift', 'MyAppUITests/LaunchTests.swift', 'Tests/CoreTests/ParserTests.swift',
    'Sub/KitTests/A.swift', 'Sources/Kit/FooTests.swift', 'test/a.js', 'tests/b.py', 'c.test.js', 'web/d.spec.ts']
  assert.deepStrictEqual(lockedViolations(changed, globs), changed.slice(1))
})

t('round: ** followed by / also matches zero directories', () => {
  assert.deepStrictEqual(lockedViolations(['a.test.js', 'x/a.test.js', 'a.js'], ['**/*.test.*']), ['a.test.js', 'x/a.test.js'])
})

t('resolve: empty gates.test_globs is restored to defaults with a fix', () => {
  const r = res({ gates: { test_globs: [] } })
  assert.ok(r.config.gates.test_globs.includes('tests/**'))
  assert.ok(rules(r).includes('test-globs-empty'))
  assert.deepStrictEqual(res({ gates: { test_globs: ['spec/**'] } }).config.gates.test_globs, ['spec/**'])
})

t('round: runGates keeps gates.tail_lines lines of output (default 20)', () => {
  const node = c => `"${process.execPath}" -e "${c}"`
  const many = node('for(let i=0;i<100;i++)console.log(i);process.exit(1)')
  assert.strictEqual(runGates({ test: many }, os.tmpdir()).results[0].tail.split('\n').length, 20)
  assert.strictEqual(runGates({ test: many }, os.tmpdir(), 60).results[0].tail.split('\n').length, 60)
  assert.strictEqual(res({}).config.gates.tail_lines, 20)
})

t('guard: Xcode test target edited after the red commit is refused by default', () => {
  const { root, g, red } = guardRepo()
  put(root, 'MyAppTests/ModelTests.swift', 'import Testing\n'); g('add', '.')
  const r = guardCli(root, red)
  assert.strictEqual(r.status, 1, r.stderr)
  assert.deepStrictEqual(JSON.parse(r.stdout).reasons.map(x => x.reason), ['locked'])
})

t('locked: uses gates.test_globs from config', () => {
  const { root, g, red } = guardRepo()
  put(root, '.scforge/config.json', JSON.stringify({ gates: { test_globs: ['spec/**'] } }))
  put(root, 'spec/a.rb', 'x\n'); g('add', 'spec'); g('commit', '-q', '-m', 'spec')
  const r = roundCli(root, 'locked', red)
  assert.strictEqual(r.status, 1, r.stderr)
  assert.deepStrictEqual(JSON.parse(r.stdout).violations, ['spec/a.rb'])
})

t('sdet writes only to the configured test paths', () => {
  const s = get(pluginDir, 'agents/sdet.md')
  assert.match(s, /gates\.test_globs/)
  assert.ok(!/Write only under `tests\/`/.test(s))
})

t('detect: Xcode reports scheme and destination choices', () => {
  const root = mkdir()
  put(root, 'Duo.xcodeproj/project.xcproj', '{ "a": { "SDKROOT": "iphoneos" }, "b": { "SDKROOT": "macosx" } }\n')
  put(root, 'Duo.xcodeproj/xcshareddata/xcschemes/Duo.xcscheme', '<Scheme/>\n')
  const d = detect(root, { devices: () => [{ udid: 'U1', name: 'Phone', developerMode: 'enabled' }],
    simulators: () => ['iPhone 18'], xcodeSchemes: () => ['Duo', 'Duo Mac'] })
  assert.deepStrictEqual(d.xcode.schemes, ['Duo', 'Duo Mac'])
  assert.strictEqual(d.xcode.scheme, 'Duo')
  assert.strictEqual(d.xcode.container, '-project "Duo.xcodeproj"')
  assert.deepStrictEqual(d.xcode.destinations.map(x => x.destination),
    ['platform=iOS,id=U1', 'platform=iOS Simulator,name=iPhone 18', 'platform=macOS'])
  assert.strictEqual(d.xcode.destination, 'platform=iOS,id=U1')
  assert.match(d.xcode.destinations[0].label, /Phone/)
})

t('detect: an available simulator replaces the iPhone 17 guess', () => {
  const root = mkdir()
  put(root, 'Shop.xcodeproj/project.pbxproj', 'SDKROOT = iphoneos;\n')
  const d = detect(root, { ...offline, simulators: () => ['iPhone 18 Pro'] })
  assert.match(d.commands.test, /-destination 'platform=iOS Simulator,name=iPhone 18 Pro'/)
  assert.ok(!/iPhone 17/.test(d.note))
})

t('detect: --type xcode with scheme and destination builds the gate commands', () => {
  const root = mkdir()
  put(root, 'Duo.xcodeproj/project.pbxproj', 'SDKROOT = iphoneos;\n')
  const go = (destination) => detect(root, { ...offline, type: 'xcode', scheme: 'Duo Mac', destination })
  assert.strictEqual(go('platform=macOS').commands.test, `xcodebuild test -project "Duo.xcodeproj" -scheme "Duo Mac" -destination 'platform=macOS' -quiet`)
  assert.match(go('platform=iOS,id=Z9').commands.typecheck, /-destination 'generic\/platform=iOS' -quiet$/)
  assert.match(go('platform=iOS Simulator,name=iPad Air').commands.typecheck, /-destination 'generic\/platform=iOS Simulator' -quiet$/)
  assert.strictEqual(go('platform=iOS,id=Z9').xcode.destination, 'platform=iOS,id=Z9')
})

t('detect: --type forces a stack; impossible or unknown types throw', () => {
  const root = mkdir()
  put(root, 'Duo.xcodeproj/project.pbxproj', 'SDKROOT = macosx;\n')
  assert.deepStrictEqual(detect(root, { ...offline, type: 'node' }).commands, { lint: '', typecheck: '', test: 'npm test' })
  assert.throws(() => detect(mkdir(), { ...offline, type: 'xcode' }), /no \.xcodeproj or \.xcworkspace/)
  assert.throws(() => detect(root, { ...offline, type: 'cobol' }), /type must be one of node, xcode/)
})

t('detect: parseSimulators keeps available iPhones, newest runtime first', () => {
  const json = { devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ name: 'iPhone 16', isAvailable: true }],
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [{ name: 'iPhone 18', isAvailable: true }, { name: 'iPad Air', isAvailable: true }, { name: 'iPhone 18 Pro', isAvailable: false }],
    'com.apple.CoreSimulator.SimRuntime.watchOS-12-0': [{ name: 'Apple Watch', isAvailable: true }] } }
  assert.deepStrictEqual(parseSimulators(json), ['iPhone 18', 'iPhone 16'])
  assert.deepStrictEqual(parseSimulators({}), [])
})

t('cli: --detect --type xcode --scheme --destination prints commands; bad type exits 1', () => {
  const root = mkdir()
  put(root, 'Duo.xcodeproj/project.pbxproj', 'SDKROOT = macosx;\n')
  const cli = (...a) => spawnSync(process.execPath, [path.join(pluginDir, 'bin', 'scforge-gen.js'), '--root', root, ...a],
    { encoding: 'utf8', env: { ...process.env, SCFORGE_NO_PROBE: '1' } })
  const r = cli('--detect', '--type', 'xcode', '--scheme', 'Duo', '--destination', 'platform=macOS')
  assert.strictEqual(r.status, 0, r.stderr)
  assert.strictEqual(JSON.parse(r.stdout).commands.test, `xcodebuild test -project "Duo.xcodeproj" -scheme "Duo" -destination 'platform=macOS' -quiet`)
  const bad = cli('--detect', '--type', 'cobol')
  assert.strictEqual(bad.status, 1)
  assert.match(bad.stderr, /type must be one of/)
})

t('schema: project.type, project.xcode.scheme and destination', () => {
  assert.deepStrictEqual(validate(schema, { project: { type: 'xcode', xcode: { scheme: 'Duo', destination: 'platform=macOS' } } }), [])
  assert.ok(validate(schema, { project: { type: 'cobol' } }).length)
})

t('setup.md: project type question and Xcode section', () => {
  const s = get(pluginDir, 'commands/setup.md')
  for (const k of ['project.type', '--type', 'project.xcode.scheme', 'project.xcode.destination', 'xcodebuild -list', 'xcode-select -p', 'Developer Mode', 'assumed Node.js', 'npm init -y'])
    assert.ok(s.includes(k), k)
})

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
