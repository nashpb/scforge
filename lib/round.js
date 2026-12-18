'use strict'
const { spawnSync } = require('child_process')
const { scanDiff } = require('./secrets')

const GATE_ORDER = ['lint', 'typecheck', 'test']
const MAX_FIX_ROUNDS = 3

// Runs gates cheapest first and stops at the first red one. Empty commands are skipped.
// tailLines: output lines kept per gate (gates.tail_lines).
function runGates(commands, cwd, tailLines = 20) {
  const results = []
  for (const name of GATE_ORDER) {
    if (!commands[name]) continue
    const t0 = Date.now()
    const p = spawnSync(commands[name], { cwd, shell: true, encoding: 'utf8' })
    const code = p.status === null ? 1 : p.status
    results.push({ name, code, ms: Date.now() - t0, tail: ((p.stdout || '') + (p.stderr || '')).trim().split('\n').slice(-tailLines).join('\n') })
    if (code !== 0) return { ok: false, results }
  }
  return { ok: true, results }
}

// Next step after a gate run. A fix round needs new evidence: the same failure twice escalates.
function decide(gates, state) {
  if (gates.ok) return { next: 'judge', state }
  const failure = gates.results[gates.results.length - 1]
  const key = `${failure.name}:${failure.tail}`
  if (state.fixRounds >= MAX_FIX_ROUNDS || state.seen.includes(key)) return { next: 'escalate', state }
  return { next: 'fix', state: { fixRounds: state.fixRounds + 1, seen: [...state.seen, key] } }
}

// * stays inside one directory, ** spans any, and **/ also matches zero directories.
const globToRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  .replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*')
  .replace(/\u0001/g, '(?:.*/)?').replace(/\0/g, '.*') + '$')

// Files changed after the red commit that sit under a locked (test) glob.
function lockedViolations(changed, lockedGlobs) {
  const res = lockedGlobs.map(globToRe)
  return changed.filter(f => res.some(r => r.test(f)))
}

// Pre-commit refusals for a staged diff. Reasons never carry secret values. No redChanged = locked check skipped.
function guardReasons({ diff, redChanged, lockedGlobs, maxLines }) {
  const reasons = []
  const findings = scanDiff(diff)
  if (findings.length) reasons.push({ reason: 'secrets', findings })
  const locked = redChanged ? lockedViolations(redChanged, lockedGlobs) : []
  if (locked.length) reasons.push({ reason: 'locked', files: locked })
  const lines = diff.split('\n').filter(l => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l)).length
  if (lines > maxLines) reasons.push({ reason: 'size', lines, max: maxLines })
  return reasons
}

// Only a pass verdict flips passes; returns a copy.
function flipPasses(features, verdict) {
  return {
    ...features,
    features: features.features.map(f => (f.id === verdict.feature && verdict.verdict === 'pass' ? { ...f, passes: true } : f)),
  }
}

// Machine-parsed verdict must be plain data; persona voice never belongs here.
function checkVerdict(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return ['verdict must be a JSON object']
  const errs = []
  if (typeof v.feature !== 'string' || !v.feature) errs.push('feature must be a non-empty string')
  if (!['pass', 'fail', 'andon'].includes(v.verdict)) errs.push('verdict must be pass|fail|andon')
  if ('items' in v && !Array.isArray(v.items)) errs.push('items must be an array')
  return errs
}

module.exports = { runGates, decide, lockedViolations, guardReasons, flipPasses, checkVerdict, MAX_FIX_ROUNDS }
