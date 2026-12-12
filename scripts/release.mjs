#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  PLUGIN_ID,
  validateCatalog,
} from './lib/catalog-contract.mjs'
import { formatSyncReport, syncHarnesses } from './sync-harnesses.mjs'

const DEFAULT_CATALOG_ROOT = resolve(import.meta.dirname, '..')
const INVENTORY_END_MARKER = '\n}\n\nexport function readJson'

const usage = `Usage:
  node scripts/release.mjs <patch|minor|major|X.Y.Z> [--summary "<text>"] [--note "<text>"] [--no-push] [--no-sync] [--allow-branch] [--apply]

Cuts a validated ${PLUGIN_ID} release:
  1. Updates Claude, Codex, and Antigravity plugin manifests, README.md, and RELEASE_INVENTORY
  2. Runs npm test, git diff --check, and available harness validators (claude, agy)
  3. Commits the release and creates the immutable tag ${PLUGIN_ID}--v<version>
  4. Pushes the branch and tag to origin (unless --no-push)
  5. Syncs all detected local harnesses via scripts/sync-harnesses.mjs (unless --no-sync)

Omit --apply to perform a read-only preflight.`

function fail(message) {
  throw new Error(message)
}

function assert(condition, message) {
  if (!condition) fail(message)
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  assert(match, `Invalid semantic version: ${version}`)
  return match.slice(1).map(Number)
}

function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

export function bumpVersion(currentVersion, bump) {
  const [major, minor, patch] = parseSemver(currentVersion)
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  if (bump === 'major') return `${major + 1}.0.0`
  parseSemver(bump)
  assert(compareSemver(bump, currentVersion) > 0,
    `Target version ${bump} must be greater than current version ${currentVersion}`)
  return bump
}

function defaultRunCommand(command, args, { cwd, env, allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: env ?? { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) {
    if (result.error.code === 'ENOENT' && allowFailure) {
      return { status: null, stdout: '', stderr: result.error.message, error: result.error }
    }
    throw result.error
  }
  if (!allowFailure && result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
    fail(`${command} ${args.join(' ')} failed${details ? `:\n${details}` : ''}`)
  }
  return result
}

function formatCommentLines(text, indent = '  ', width = 98) {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const lines = []
  let current = `${indent}//`
  for (const word of words) {
    if (current.length + 1 + word.length > width && current !== `${indent}//`) {
      lines.push(current)
      current = `${indent}// ${word}`
    } else {
      current = `${current} ${word}`
    }
  }
  if (current !== `${indent}//`) lines.push(current)
  return lines.join('\n')
}

function formatInventoryEntry({ version, note, skills, explicitOnly }) {
  const comment = formatCommentLines(`${version} ${note}`)
  const formatList = (items) => items.map((item) => `      '${item}',`).join('\n')
  return [
    comment,
    `  '${version}': {`,
    '    skills: [',
    formatList(skills),
    '    ],',
    '    explicitOnly: [',
    formatList(explicitOnly),
    '    ],',
    '  },',
  ].join('\n')
}

function updateReadmeVersion(text, pluginId, currentVersion, nextVersion) {
  const tagPattern = new RegExp(`${escapeRegExp(pluginId)}--v${escapeRegExp(currentVersion)}\\b`, 'g')
  const installPattern = new RegExp(`Install release \`${escapeRegExp(currentVersion)}\``, 'g')
  const currentPattern = new RegExp(`Current version: \`${escapeRegExp(currentVersion)}\``, 'g')

  assert(tagPattern.test(text), `README.md is missing release tag ${pluginId}--v${currentVersion}`)
  assert(installPattern.test(text), `README.md is missing "Install release \`${currentVersion}\`"`)
  assert(currentPattern.test(text), `README.md is missing "Current version: \`${currentVersion}\`"`)

  return text
    .replace(tagPattern, `${pluginId}--v${nextVersion}`)
    .replace(installPattern, `Install release \`${nextVersion}\``)
    .replace(currentPattern, `Current version: \`${nextVersion}\``)
}

function updateCatalogContract(text, { version, note, skills, explicitOnly }) {
  const existingPattern = new RegExp(`'${escapeRegExp(version)}':\\s*\\{`)
  assert(!existingPattern.test(text),
    `scripts/lib/catalog-contract.mjs already defines RELEASE_INVENTORY['${version}']`)
  const markerIndex = text.indexOf(INVENTORY_END_MARKER)
  assert(markerIndex !== -1, 'Cannot locate RELEASE_INVENTORY closing brace in scripts/lib/catalog-contract.mjs')
  const insertion = `\n${formatInventoryEntry({ version, note, skills, explicitOnly })}`
  return `${text.slice(0, markerIndex)}${insertion}${text.slice(markerIndex)}`
}

export function planReleaseEdits(catalogRoot, { pluginId = PLUGIN_ID, bump, summary, note }) {
  const snapshot = validateCatalog(catalogRoot, { pluginId })
  const currentVersion = snapshot.version
  const nextVersion = bumpVersion(currentVersion, bump)
  const previousTag = `${pluginId}--v${currentVersion}`
  const releaseTag = `${pluginId}--v${nextVersion}`

  const antigravityPath = resolve(snapshot.pluginRoot, '.antigravity-plugin', 'plugin.json')
  assert(existsSync(antigravityPath), `Missing Antigravity manifest: ${antigravityPath}`)

  const manifestPaths = [
    `plugins/${pluginId}/.claude-plugin/plugin.json`,
    `plugins/${pluginId}/.codex-plugin/plugin.json`,
    `plugins/${pluginId}/.antigravity-plugin/plugin.json`,
  ]
  const edits = []
  for (const relativePath of manifestPaths) {
    const fullPath = resolve(catalogRoot, relativePath)
    const original = readFileSync(fullPath, 'utf8')
    const parsed = JSON.parse(original)
    parsed.version = nextVersion
    edits.push({
      relativePath,
      fullPath,
      original,
      updated: `${JSON.stringify(parsed, null, 2)}\n`,
    })
  }

  const readmePath = resolve(catalogRoot, 'README.md')
  const readmeOriginal = readFileSync(readmePath, 'utf8')
  edits.push({
    relativePath: 'README.md',
    fullPath: readmePath,
    original: readmeOriginal,
    updated: updateReadmeVersion(readmeOriginal, pluginId, currentVersion, nextVersion),
  })

  const contractPath = resolve(catalogRoot, 'scripts', 'lib', 'catalog-contract.mjs')
  const contractOriginal = readFileSync(contractPath, 'utf8')
  const inventoryNote = note?.trim()
    || (summary?.trim() ? `ships ${summary.trim().replace(/\.$/, '')}.` : 'updates skills and release metadata.')
  edits.push({
    relativePath: 'scripts/lib/catalog-contract.mjs',
    fullPath: contractPath,
    original: contractOriginal,
    updated: updateCatalogContract(contractOriginal, {
      version: nextVersion,
      note: inventoryNote,
      skills: snapshot.skills,
      explicitOnly: snapshot.explicitOnly,
    }),
  })

  return {
    pluginId,
    currentVersion,
    nextVersion,
    previousTag,
    releaseTag,
    skills: snapshot.skills,
    explicitOnly: snapshot.explicitOnly,
    edits,
  }
}

function commandExists(command, runCommand, cwd, env) {
  const probe = runCommand(command, ['--version'], { cwd, env, allowFailure: true })
  return probe.error?.code !== 'ENOENT' && probe.status === 0
}

function listTestFiles(catalogRoot) {
  const testDir = resolve(catalogRoot, 'scripts', 'test')
  return readdirSync(testDir)
    .filter((entry) => entry.endsWith('.test.mjs'))
    .sort()
    .map((entry) => `scripts/test/${entry}`)
}

function runReleaseValidations({ catalogRoot, pluginId, runCommand, env }) {
  const passed = []

  const testFiles = listTestFiles(catalogRoot)
  assert(testFiles.length > 0, 'No test files found under scripts/test')
  runCommand(process.execPath, ['--test', ...testFiles], { cwd: catalogRoot, env })
  passed.push(`Catalog and installer test suite passed (${testFiles.length} test files)`)

  runCommand('git', ['diff', '--check'], { cwd: catalogRoot, env })
  passed.push('git diff --check passed')

  if (commandExists('claude', runCommand, catalogRoot, env)) {
    runCommand('claude', ['plugin', 'validate', '.', '--strict'], { cwd: catalogRoot, env })
    runCommand('claude', ['plugin', 'validate', `plugins/${pluginId}`, '--strict'], { cwd: catalogRoot, env })
    passed.push('claude plugin validate --strict passed for marketplace and plugin')
  }

  if (commandExists('agy', runCommand, catalogRoot, env)) {
    runCommand('agy', ['plugin', 'validate', `plugins/${pluginId}`, '--strict'], { cwd: catalogRoot, env })
    passed.push('agy plugin validate --strict passed for plugin')
  }

  return passed
}

function buildCommitMessage({ pluginId, nextVersion, summary, commits, validations }) {
  const title = summary?.trim()
    ? `Release ${pluginId} ${nextVersion} with ${summary.trim()}`
    : `Release ${pluginId} ${nextVersion}`
  const sections = [title]
  if (commits.length > 0) {
    sections.push(`Changes since previous release:\n${commits.map((line) => `- ${line}`).join('\n')}`)
  }
  sections.push(`Validation:\n${validations.map((line) => `- ${line}`).join('\n')}`)
  return sections.join('\n\n')
}

export function releaseCatalog(options, dependencies = {}) {
  const pluginId = options.pluginId ?? options.plugin ?? PLUGIN_ID
  assert(pluginId === PLUGIN_ID, `Only ${PLUGIN_ID} is currently supported`)
  assert(typeof options.bump === 'string' && options.bump.length > 0,
    `Version bump (<patch|minor|major|X.Y.Z>) is required\n\n${usage}`)

  const catalogRoot = realpathSync(resolve(dependencies.catalogRoot ?? DEFAULT_CATALOG_ROOT))
  const remote = options.remote ?? 'origin'
  const apply = options.apply === true
  const push = options.push !== false
  const sync = options.sync !== false
  const allowBranch = options.allowBranch === true
  const env = dependencies.env ?? process.env
  const runCommand = dependencies.runCommand ?? defaultRunCommand
  const syncRunner = dependencies.syncHarnesses ?? syncHarnesses

  const git = (args, extra = {}) => runCommand('git', args, { cwd: catalogRoot, env, ...extra })

  const topLevel = git(['rev-parse', '--show-toplevel']).stdout.trim()
  assert(realpathSync(topLevel) === catalogRoot, `Release must run from the Git repository root: ${catalogRoot}`)

  const status = git(['status', '--porcelain=v1', '--untracked-files=all']).stdout.trim()
  assert(status === '', 'Working tree must be clean before releasing; commit or stash changes first')

  const branchProbe = git(['symbolic-ref', '--short', 'HEAD'], { allowFailure: true })
  assert(branchProbe.status === 0, 'Cannot release from a detached HEAD')
  const branch = branchProbe.stdout.trim()
  if (!allowBranch) {
    assert(branch === 'main', `Release must run from main (found ${branch}); pass --allow-branch to override`)
  }

  const plan = planReleaseEdits(catalogRoot, {
    pluginId,
    bump: options.bump,
    summary: options.summary,
    note: options.note,
  })

  const existingLocalTag = git(['rev-parse', '--verify', '--quiet', `refs/tags/${plan.releaseTag}`], {
    allowFailure: true,
  })
  assert(existingLocalTag.status !== 0, `Release tag already exists locally: ${plan.releaseTag}`)

  let commits = []
  const previousTagProbe = git(['rev-parse', '--verify', '--quiet', `refs/tags/${plan.previousTag}`], {
    allowFailure: true,
  })
  if (previousTagProbe.status === 0) {
    const count = Number(git(['rev-list', '--count', `${plan.previousTag}..HEAD`]).stdout.trim())
    assert(count > 0, `No new commits since ${plan.previousTag}; nothing to release`)
    const log = git(['log', '--format=%s (%h)', `${plan.previousTag}..HEAD`]).stdout.trim()
    commits = log ? log.split(/\r?\n/) : []
  }

  if (push) {
    const remoteProbe = git(['remote', 'get-url', remote], { allowFailure: true })
    assert(remoteProbe.status === 0, `Git remote "${remote}" is not configured (use --no-push to skip pushing)`)
    const remoteTagProbe = git(['ls-remote', '--tags', remote, `refs/tags/${plan.releaseTag}`])
    assert(remoteTagProbe.stdout.trim() === '',
      `Release tag ${plan.releaseTag} already exists on remote "${remote}"`)
  }

  if (!apply) {
    const harnessPreview = sync
      ? syncRunner({
        pluginId,
        releaseTag: plan.releaseTag,
        source: catalogRoot,
        check: true,
      }, { catalogRoot, homeRoot: dependencies.homeRoot, env, runCommand })
      : null
    return {
      applied: false,
      branch,
      remote: push ? remote : null,
      ...plan,
      commits,
      validations: [],
      commitSha: null,
      syncReport: harnessPreview,
    }
  }

  let validations = []
  try {
    for (const edit of plan.edits) writeFileSync(edit.fullPath, edit.updated, 'utf8')
    validations = runReleaseValidations({ catalogRoot, pluginId, runCommand, env })
  } catch (error) {
    for (const edit of plan.edits) writeFileSync(edit.fullPath, edit.original, 'utf8')
    throw error
  }

  const commitMessage = buildCommitMessage({
    pluginId,
    nextVersion: plan.nextVersion,
    summary: options.summary,
    commits,
    validations,
  })
  git(['add', '--', ...plan.edits.map((edit) => edit.relativePath)])
  git(['commit', '-m', commitMessage])
  const commitSha = git(['rev-parse', 'HEAD']).stdout.trim()
  git(['tag', plan.releaseTag])

  if (push) {
    git(['push', remote, 'HEAD', plan.releaseTag])
  }

  let syncReport = null
  if (sync) {
    syncReport = syncRunner({
      pluginId,
      releaseTag: plan.releaseTag,
      source: catalogRoot,
      apply: true,
    }, { catalogRoot, homeRoot: dependencies.homeRoot, env, runCommand })
    assert(syncReport.inSync,
      `Release ${plan.releaseTag} was created, but harness sync did not finish cleanly:\n${formatSyncReport(syncReport)}`)
  }

  return {
    applied: true,
    branch,
    remote: push ? remote : null,
    ...plan,
    commits,
    validations,
    commitSha,
    syncReport,
  }
}

export function parseArguments(argv) {
  let bump = null
  const values = {}
  const switches = new Set()
  const valueFlags = new Set(['--summary', '--note', '--plugin', '--remote'])
  const switchFlags = new Set(['--apply', '--no-push', '--no-sync', '--allow-branch', '--help'])

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (valueFlags.has(token)) {
      assert(values[token] === undefined, `Duplicate option: ${token}`)
      const value = argv[index + 1]
      assert(value && !value.startsWith('--'), `Missing value for ${token}`)
      values[token] = value
      index += 1
    } else if (switchFlags.has(token)) {
      assert(!switches.has(token), `Duplicate option: ${token}`)
      switches.add(token)
    } else if (!token.startsWith('--')) {
      assert(bump === null, `Unexpected extra argument: ${token}`)
      bump = token
    } else {
      fail(`Unknown option: ${token}\n\n${usage}`)
    }
  }

  if (switches.has('--help')) return { help: true }
  assert(bump !== null, `Version bump (<patch|minor|major|X.Y.Z>) is required\n\n${usage}`)

  return {
    bump,
    summary: values['--summary'],
    note: values['--note'],
    pluginId: values['--plugin'] ?? PLUGIN_ID,
    remote: values['--remote'] ?? 'origin',
    push: !switches.has('--no-push'),
    sync: !switches.has('--no-sync'),
    allowBranch: switches.has('--allow-branch'),
    apply: switches.has('--apply'),
  }
}

export function formatReleaseReport(result) {
  const lines = [
    result.applied
      ? `Released ${result.releaseTag} (${result.commitSha.slice(0, 7)})`
      : `Release preflight: ${result.previousTag} -> ${result.releaseTag} (dry-run; rerun with --apply)`,
    `Branch: ${result.branch}${result.remote ? ` -> ${result.remote}` : ' (no push)'}`,
    `Files: ${result.edits.map((edit) => edit.relativePath).join(', ')}`,
  ]
  if (result.commits.length > 0) {
    lines.push('Commits included:')
    for (const commit of result.commits) lines.push(`  - ${commit}`)
  }
  if (result.validations.length > 0) {
    lines.push('Validations:')
    for (const check of result.validations) lines.push(`  - ${check}`)
  }
  if (result.syncReport) {
    lines.push(formatSyncReport(result.syncReport))
  }
  return lines.join('\n')
}

function runCli() {
  try {
    const options = parseArguments(process.argv.slice(2))
    if (options.help) {
      console.log(usage)
      return
    }
    const result = releaseCatalog(options)
    console.log(formatReleaseReport(result))
  } catch (error) {
    console.error(`agent-workflow release: ${error.message}`)
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] ? realpathSync(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) runCli()
