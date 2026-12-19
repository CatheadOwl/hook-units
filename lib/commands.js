// Command implementations of the hook-units CLI. Human output is English; --json prints the
// shapes of docs/spec/cli.md §4. Exit codes follow §3: 0 ok, 1 bad manifest or check errors,
// 2 conflicts after a write.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { loadProfile, profileIds } from './profile.js'
import { validateManifest } from './validate.js'
import { cliPath, loadConfig } from './paths.js'
import { converge as convergeRegistry, land, listState, retract, resolveUnit } from './land.js'

const WRITE_GUARD = '[--allow-real-carriers]'

// Schema ids of the JSON reports an orchestrator pins. A consumer pins the
// number and refuses another. A rename or a changed meaning bumps the number,
// while an added field does not.
const CONVERGE_REPORT = 'hook-units/converge-report@1'
const LIST_REPORT = 'hook-units/list-report@1'
const LAND_REPORTS = {
  plan: 'hook-units/plan-report@1',
  apply: 'hook-units/apply-report@1',
  remove: 'hook-units/remove-report@1',
}

const COMMANDS = {
  check: {
    usage: 'hook-units check <manifest...> [--host <id>]... [--json]',
    description: 'Validate every unit of the manifests against the target hosts. Writes nothing.',
    options: { host: { type: 'string', multiple: true }, json: { type: 'boolean' } },
  },
  plan: {
    usage: 'hook-units plan <manifest...> [--host <id>]... [--scope user|project] [--project <dir>] [--json]',
    description: 'Show the adds, updates, removals and conflicts a run of apply would cause. Writes nothing.',
    options: landOptions({ 'dry-run': { type: 'boolean', default: true } }),
  },
  apply: {
    usage: `hook-units apply <manifest...> [--host <id>]... [--scope user|project] [--project <dir>] [--dry-run] ${WRITE_GUARD} [--json]`,
    description:
      'Register the manifests and land their units on the target hosts. Carriers outside the temp directory are refused unless --allow-real-carriers is given.',
    options: landOptions({ 'dry-run': { type: 'boolean' }, 'allow-real-carriers': { type: 'boolean' } }),
  },
  remove: {
    usage: `hook-units remove <manifest...> [--host <id>]... [--scope user|project] [--project <dir>] ${WRITE_GUARD} [--json]`,
    description:
      'Unregister the manifests and retract their units. Works from the registry record; the manifest files may be broken or gone.',
    options: landOptions({ 'allow-real-carriers': { type: 'boolean' } }),
  },
  converge: {
    usage: `hook-units converge [--host <id>]... [--scope user|project] [--project <dir>] [--dry-run] ${WRITE_GUARD} [--json]`,
    description:
      'Re-apply every registered manifest with its recorded hosts, scope and project. One write run under one lock; the filters only narrow which installs are touched. A missing or unreadable manifest is an error verdict for its install and removes nothing.',
    options: landOptions({ 'dry-run': { type: 'boolean' }, 'allow-real-carriers': { type: 'boolean' } }),
  },
  list: {
    usage: 'hook-units list [--host <id>]... [--scope user|project] [--project <dir>] [--json]',
    description: 'Report, per unit, the desired, live and receipt state. Writes nothing. Without --scope every registered install is listed.',
    options: {
      host: { type: 'string', multiple: true },
      scope: { type: 'string' },
      project: { type: 'string' },
      json: { type: 'boolean' },
    },
  },
  profile: {
    usage: 'hook-units profile <id> [--json]',
    description: 'Print one host profile.',
    options: { json: { type: 'boolean' } },
  },
  exec: {
    usage: 'hook-units exec --host <id> --unit <id>',
    description: 'Runtime entry registered on hosts. Never writes anything.',
    options: { host: { type: 'string' }, unit: { type: 'string' } },
    hidden: true,
  },
}

function landOptions(extra) {
  return {
    host: { type: 'string', multiple: true },
    scope: { type: 'string' },
    project: { type: 'string' },
    json: { type: 'boolean' },
    ...extra,
  }
}

class UsageError extends Error {}

export async function run(argv, io) {
  const out = (text) => io.stdout.write(`${text}\n`)
  const err = (text) => io.stderr.write(`${text}\n`)
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    out(usageText(argv.length === 0))
    return 0
  }
  if (argv[0] === 'help') {
    out(usageText(false))
    return 0
  }
  const name = argv[0]
  const spec = COMMANDS[name]
  if (!spec) {
    err(`hook-units: unknown command "${name}"\n\n${usageText(true)}`)
    return 1
  }
  let parsed
  try {
    parsed = parseArgs({ args: argv.slice(1), options: spec.options, allowPositionals: true, strict: true })
  } catch (error) {
    err(`hook-units ${name}: ${error.message}\n\n${spec.usage}`)
    return 1
  }
  const view = { out, err, stdin: io.stdin, stdout: io.stdout, stderr: io.stderr }
  try {
    return await dispatch(name, spec, parsed, view)
  } catch (error) {
    if (error instanceof UsageError) {
      err(`hook-units ${name}: ${error.message}\n\n${spec.usage}`)
      return 1
    }
    err(`hook-units ${name}: ${error.message}`)
    return 1
  }
}

async function dispatch(name, spec, parsed, io) {
  const flags = parsed.values
  if (name === 'exec') {
    if (!flags.host || !flags.unit) throw new UsageError('--host and --unit are both required')
    const { runShim } = await import('./runtime/index.js')
    return runShim({
      host: flags.host,
      unitId: flags.unit,
      profile: loadProfile(flags.host),
      resolveUnit,
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
    })
  }
  if (name === 'profile') {
    const [id] = parsed.positionals
    if (!id) throw new UsageError('a host id is required')
    const profile = loadProfile(id)
    io.out(JSON.stringify(profile, null, flags.json ? 0 : 2))
    return 0
  }
  if (name === 'converge') {
    // Converge takes no manifest paths: the registry is the input. --host,
    // --scope and --project are filters over the install entries, so there is
    // no default scope or default host set here (cli spec section 2).
    const config = loadConfig()
    const filterScope = flags.scope ?? null
    if (filterScope != null && filterScope !== 'user' && filterScope !== 'project') {
      throw new UsageError('--scope must be "user" or "project"')
    }
    if (flags.project != null && filterScope !== 'project') throw new UsageError('--project needs --scope project')
    const filterProject = filterScope === 'project' ? path.resolve(flags.project ?? process.cwd()) : null
    const known = profileIds()
    const unknown = (flags.host ?? []).filter((id) => !known.includes(id))
    if (unknown.length > 0) throw new UsageError(`unknown host "${unknown[0]}"; known hosts: ${known.join(', ')}`)
    const ctx = {
      cliPath: cliPath(),
      nodePath: process.execPath,
      anchors: config.anchors ?? {},
      allowRealCarriers: Boolean(flags['allow-real-carriers']),
    }
    const result = convergeRegistry({
      ctx,
      dryRun: Boolean(flags['dry-run']),
      hosts: flags.host ?? null,
      scope: filterScope,
      project: filterProject,
    })
    const exit = result.fatal ? 1 : result.conflicts.length > 0 ? 2 : 0
    printConverge(result, flags.json, io, exit)
    return exit
  }
  const config = loadConfig()
  const scope = flags.scope ?? 'user'
  if (scope !== 'user' && scope !== 'project') throw new UsageError('--scope must be "user" or "project"')
  const project = scope === 'project' ? path.resolve(flags.project ?? process.cwd()) : undefined
  const hosts = resolveHosts(flags.host, config, scope)
  const profiles = hosts.map(loadProfile)
  const ctx = {
    cliPath: cliPath(),
    nodePath: process.execPath,
    anchors: config.anchors ?? {},
    allowRealCarriers: Boolean(flags['allow-real-carriers']),
  }
  if (name === 'list') {
    const rows = listState({ profiles, scope: flags.scope ? scope : undefined, project: flags.scope === 'project' ? project : undefined, ctx })
    if (flags.json) io.out(JSON.stringify({ schema: LIST_REPORT, rows }))
    else printRows(rows, io.out)
    return 0
  }
  if (name === 'remove') {
    // Removal works from the registry record alone: the manifest file may be
    // broken or gone (registry-and-merge section 5).
    const files = parsed.positionals.map((given) => path.resolve(given))
    if (files.length === 0) throw new UsageError('at least one manifest path is required')
    const result = retract({ manifests: files.map((file) => ({ path: file, manifest: null })), profiles, scope, project, ctx })
    printResult(result, flags.json, io, LAND_REPORTS.remove)
    if (result.fatal) return 1
    return result.conflicts.length > 0 ? 2 : 0
  }
  const manifests = loadManifests(parsed.positionals)
  if (manifests.bad.length > 0) {
    // A manifest that cannot be read is reported in the shape of the command.
    printVerdicts(manifests.bad, flags.json, io, name === 'check' ? null : LAND_REPORTS[name])
    return 1
  }
  if (manifests.good.length === 0) throw new UsageError('at least one manifest path is required')
  if (name === 'check') {
    const verdicts = manifests.good.flatMap(({ manifest }) => validateManifest(manifest, { profiles, scope, anchors: ctx.anchors }).verdicts)
    printVerdicts(verdicts, flags.json, io, null)
    return verdicts.some((v) => v.level === 'error') ? 1 : 0
  }
  const options = { manifests: manifests.good, profiles, scope, project, ctx }
  const result = land({ ...options, dryRun: Boolean(flags['dry-run']) })
  printResult(result, flags.json, io, LAND_REPORTS[name])
  if (result.fatal) return 1
  return result.conflicts.length > 0 ? 2 : 0
}

// The hosts a run targets: --host when given, else the configured hosts, else
// every profile that has a carrier for this scope (cli spec section 2).
function resolveHosts(requested, config, scope) {
  const known = profileIds()
  const ids =
    requested && requested.length > 0
      ? requested
      : Array.isArray(config.hosts) && config.hosts.length > 0
        ? config.hosts
        : known.filter((id) => Boolean(loadProfile(id).config?.carriers?.[scope]))
  const unknown = ids.filter((id) => !known.includes(id))
  if (unknown.length > 0) throw new UsageError(`unknown host "${unknown[0]}"; known hosts: ${known.join(', ')}`)
  return [...new Set(ids)]
}

function loadManifests(positionals) {
  const good = []
  const bad = []
  for (const given of positionals) {
    const file = path.resolve(given)
    let manifest
    try {
      manifest = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      bad.push({ unit: file, host: '*', level: 'error', code: 'schema-invalid', message: `cannot read manifest: ${error.message}` })
      continue
    }
    good.push({ path: file, manifest })
  }
  return { good, bad }
}

// `report` selects the --json shape: landing commands carry their schema id
// plus empty changes and conflicts, check carries verdicts only (cli spec
// section 4).
function printVerdicts(verdicts, json, io, report) {
  if (json) {
    io.out(JSON.stringify(report != null ? { schema: report, verdicts, changes: [], conflicts: [] } : { verdicts }))
    return
  }
  for (const v of verdicts) io.out(`${v.level.padEnd(7)} ${v.code.padEnd(22)} ${v.unit}${v.host && v.host !== '*' ? ` @${v.host}` : ''}: ${v.message}`)
  const errors = verdicts.filter((v) => v.level === 'error').length
  const warnings = verdicts.filter((v) => v.level === 'warning').length
  io.out(`${verdicts.length} verdict(s): ${errors} error, ${warnings} warning`)
}

function printResult(result, json, io, report) {
  if (json) {
    io.out(JSON.stringify({ schema: report, verdicts: result.verdicts, changes: result.changes, conflicts: result.conflicts }))
    return
  }
  printVerdicts(result.verdicts, false, io, null)
  for (const c of result.changes) io.out(`${c.action.padEnd(7)} ${c.unit} @${c.host} (${c.scope})`)
  for (const c of result.conflicts) io.out(`conflict ${c.kind} ${c.unit} @${c.host} (${c.scope}): ${c.message}`)
  io.out(`${result.changes.length} change(s), ${result.conflicts.length} conflict(s)${result.dryRun ? ' (dry run)' : ''}`)
}

// converge output (cli spec section 4): --json carries run-level verdicts,
// per-install results in the apply shape, and a summary an orchestrator can
// map to attention. Human output is one indented block per install.
function printConverge(result, json, io, exitCode) {
  const results = result.results ?? []
  const installs = result.installs ?? 0
  const withErrors = results.filter((r) => r.verdicts.some((v) => v.level === 'error')).length
  const withConflicts = results.filter((r) => r.conflicts.length > 0).length
  const dry = result.dryRun ? ' (dry run)' : ''
  if (json) {
    io.out(
      JSON.stringify({
        schema: CONVERGE_REPORT,
        verdicts: result.verdicts,
        results: results.map((r) => ({
          manifest: r.manifest,
          scope: r.scope,
          ...(r.project != null ? { project: r.project } : {}),
          hosts: r.hosts,
          verdicts: r.verdicts,
          changes: r.changes,
          conflicts: r.conflicts,
        })),
        summary: { installs, withErrors, withConflicts, exitCode },
      }),
    )
    return
  }
  if (results.length === 0) {
    if (result.verdicts.length > 0) printVerdicts(result.verdicts, false, io, true)
    if (result.fatal) io.out(`converge: run refused, 0 install(s) processed`)
    else io.out(`no matching registered installs; nothing to converge`)
    return
  }
  for (const [index, one] of results.entries()) {
    const where = one.project != null ? ` in ${one.project}` : ''
    io.out(`[${index + 1}/${results.length}] ${one.manifest} (${one.scope}${where}; hosts: ${one.hosts.join(', ')})`)
    for (const v of one.verdicts) {
      io.out(`  ${v.level.padEnd(7)} ${v.code.padEnd(22)} ${v.unit}${v.host && v.host !== '*' ? ` @${v.host}` : ''}: ${v.message}`)
    }
    for (const c of one.changes) io.out(`  ${c.action.padEnd(7)} ${c.unit} @${c.host} (${c.scope})`)
    for (const c of one.conflicts) io.out(`  conflict ${c.kind} ${c.unit} @${c.host} (${c.scope}): ${c.message}`)
    io.out(`  ${one.changes.length} change(s), ${one.conflicts.length} conflict(s)${one.dryRun ? ' (dry run)' : ''}`)
  }
  io.out(`converge: ${installs} install(s) processed, ${withErrors} with errors, ${withConflicts} with conflicts${dry}`)
}

function printRows(rows, out) {
  for (const row of rows) {
    out(`${row.unit} @${row.host} (${row.scope})  desired=${row.desired ? 'yes' : 'no'} live=${row.live ? 'yes' : 'no'} base=${row.base ? 'yes' : 'no'}  ${row.state}${row.note ? `  (${row.note})` : ''}`)
  }
}

function usageText(short) {
  const lines = [short ? 'usage: hook-units <command> [options]' : 'hook-units — declare a hook once, deliver it to any host', '']
  for (const [name, spec] of Object.entries(COMMANDS)) {
    if (spec.hidden) continue
    lines.push(short ? `  ${name.padEnd(8)} ${spec.description}` : `${spec.usage}\n    ${spec.description}\n`)
  }
  if (short) lines.push('', 'run "hook-units help" for the full usage of every command')
  lines.push('')
  return lines.join('\n')
}

export { usageText }
