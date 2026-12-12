#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { spawnSync } from 'node:child_process'
import {
  CATALOG_REPOSITORY_URL,
  PLUGIN_ID,
  computeContentDigest,
  listSkillDirectories,
  readJson,
  validateCatalog,
} from './lib/catalog-contract.mjs'

const LOCK_SCHEMA_VERSION = 1
// Schema-2 locks declare their layout: a catalog root, or the global personal-skills layout.
const LAYOUT_LOCK_SCHEMA_VERSION = 2
const CLAUDE_LINK = { path: '.claude/skills', target: '../.agents/skills' }
// A direct installation's lock is schema 1 and never records this layout.
const DIRECT_LAYOUT = { type: 'direct' }
const GLOBAL_LAYOUT = { type: 'global' }

const usage = `Usage:
  node scripts/install-repository.mjs (--repo <root> | --global) --plugin agent-workflow-core --ref <tag> [--source <catalog>] --apply
  node scripts/install-repository.mjs (--repo <root> | --global) --plugin agent-workflow-core --check
  node scripts/install-repository.mjs (--repo <root> | --global) --plugin agent-workflow-core --ref <tag> [--source <catalog>] --update --apply
  node scripts/install-repository.mjs (--repo <root> | --global) --plugin agent-workflow-core --uninstall --apply

Add --catalog-root <repo-relative-directory> to manage resources in a catalog whose
setup owns agent discovery links. Supported by every repository operation.
Use --global instead of --repo to install personal Claude Code skills: one pinned
snapshot under ~/.agents/plugins and one link per skill in ~/.claude/skills.
Omit --apply from install, update, or uninstall to perform a read-only preflight.`

function fail(message) {
  throw new Error(message)
}

function assert(condition, message) {
  if (!condition) fail(message)
}

function pathType(path) {
  if (!existsSync(path) && !isSymbolicLink(path)) return 'missing'
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return 'symlink'
  if (stat.isDirectory()) return 'directory'
  if (stat.isFile()) return 'file'
  return 'other'
}

function isSymbolicLink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function run(command, args, { cwd, allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  if (!allowFailure && result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
    fail(`${command} ${args.join(' ')} failed${details ? `:\n${details}` : ''}`)
  }
  return result
}

function git(args, cwd) {
  return run('git', args, { cwd }).stdout.trim()
}

function validateGitRoot(input, label) {
  const path = realpathSync(resolve(input))
  assert(lstatSync(path).isDirectory(), `${label} is not a directory: ${path}`)
  const topLevel = git(['rev-parse', '--show-toplevel'], path)
  assert(realpathSync(topLevel) === path, `${label} must be the Git repository root: ${path}`)
  return path
}

function ensureImmutableReleaseTag(pluginId, releaseTag) {
  const escaped = pluginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert(new RegExp(`^${escaped}--v\\d+\\.\\d+\\.\\d+$`).test(releaseTag),
    `--ref must be an immutable ${pluginId} release tag, for example ${pluginId}--v0.1.0`)
}

function runCatalogContractTests(catalogRoot) {
  const result = run(process.execPath, ['--test', 'scripts/test/plugin-contract.test.mjs'], {
    cwd: catalogRoot,
    allowFailure: true,
  })
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
    fail(`Catalog contract tests failed before consumer preflight${output ? `:\n${output}` : ''}`)
  }
}

function prepareCatalogSource({ source, releaseTag, pluginId }) {
  let catalogRoot
  let temporaryRoot = null

  if (source) {
    catalogRoot = validateGitRoot(source, 'Catalog source')
    const status = git(['status', '--porcelain=v1', '--untracked-files=all'], catalogRoot)
    assert(status === '', 'Catalog --source must be a clean Git checkout')
  } else {
    temporaryRoot = mkdtempSync(join(tmpdir(), 'agent-workflow-catalog-'))
    catalogRoot = resolve(temporaryRoot, 'catalog')
    run('git', [
      'clone',
      '--quiet',
      '--depth', '1',
      '--single-branch',
      '--branch', releaseTag,
      CATALOG_REPOSITORY_URL,
      catalogRoot,
    ])
  }

  try {
    const commitSha = git(['rev-parse', 'HEAD'], catalogRoot)
    const taggedCommit = git(['rev-parse', `${releaseTag}^{commit}`], catalogRoot)
    assert(commitSha === taggedCommit,
      `Catalog checkout HEAD ${commitSha} does not match release tag ${releaseTag} (${taggedCommit})`)
    const snapshot = validateCatalog(catalogRoot, { pluginId, releaseTag })
    runCatalogContractTests(catalogRoot)
    return {
      ...snapshot,
      commitSha,
      releaseTag,
      cleanup() {
        if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true })
      },
    }
  } catch (error) {
    if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true })
    throw error
  }
}

function repositoryPaths(repositoryRoot, pluginId, catalogRoot) {
  if (catalogRoot !== undefined) {
    assert(typeof catalogRoot === 'string' && catalogRoot.length > 0,
      '--catalog-root must be a nonempty repository-relative directory')
    const parts = catalogRoot.split('/')
    assert(parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part)
      && !part.endsWith('.')
      && !['.git', '.agents', '.claude'].includes(part.toLowerCase())),
    '--catalog-root must be a safe repository-relative catalog directory')
  }
  const resourceRoot = catalogRoot ?? '.agents'
  return {
    root: repositoryRoot,
    layout: catalogRoot === undefined ? DIRECT_LAYOUT : { type: 'catalog', root: catalogRoot },
    catalogRoot,
    agents: resolve(repositoryRoot, resourceRoot),
    plugins: resolve(repositoryRoot, resourceRoot, 'plugins'),
    skills: resolve(repositoryRoot, resourceRoot, 'skills'),
    vendor: resolve(repositoryRoot, resourceRoot, 'plugins', pluginId),
    lock: resolve(repositoryRoot, resourceRoot, 'plugins', `${pluginId}.vendor.json`),
    claude: catalogRoot === undefined ? resolve(repositoryRoot, '.claude') : null,
  }
}

// The global layout keeps the direct layout's vendor tree and lock under the home directory, but
// links each skill into Claude Code's personal skills directory, which other skills share.
function globalPaths(homeRoot, pluginId) {
  return {
    root: homeRoot,
    layout: GLOBAL_LAYOUT,
    catalogRoot: undefined,
    agents: resolve(homeRoot, '.agents'),
    plugins: resolve(homeRoot, '.agents', 'plugins'),
    skills: resolve(homeRoot, '.claude', 'skills'),
    vendor: resolve(homeRoot, '.agents', 'plugins', pluginId),
    lock: resolve(homeRoot, '.agents', 'plugins', `${pluginId}.vendor.json`),
    claude: null,
  }
}

function resolveHomeRoot(input) {
  // os.homedir() returns HOME verbatim, so an empty or relative value would target the working directory.
  assert(typeof input === 'string' && isAbsolute(input),
    `Global installation requires an absolute home directory; HOME resolves to "${input}"`)
  assert(existsSync(input), `Home directory does not exist: ${input}`)
  const path = realpathSync(input)
  assert(lstatSync(path).isDirectory(), `Home directory is not a directory: ${path}`)
  return path
}

function resolveInstallationPaths(options, pluginId, dependencies = {}) {
  const repositoryRoot = options.repositoryRoot ?? options.repo
  if (options.global !== true) {
    assert(typeof repositoryRoot === 'string' && repositoryRoot.length > 0, '--repo <root> or --global is required')
    return repositoryPaths(validateGitRoot(repositoryRoot, 'Consumer repository'), pluginId, options.catalogRoot)
  }
  assert(repositoryRoot === undefined && options.catalogRoot === undefined,
    '--global cannot be combined with --repo or --catalog-root')
  const paths = globalPaths(resolveHomeRoot(dependencies.homeRoot ?? homedir()), pluginId)
  validateAnchors(paths)
  // Claude Code creates its user directory privately; never create it with default permissions.
  const claudeDirectory = dirname(paths.skills)
  assert(pathType(claudeDirectory) === 'directory',
    `Global installation requires an existing Claude Code user directory: ${claudeDirectory}. Start Claude Code once, then retry.`)
  return paths
}

function assertDefaultClaudeConfig(paths, env) {
  const configured = env.CLAUDE_CONFIG_DIR
  if (configured === undefined || configured === '') return
  const expected = realpathSync(dirname(paths.skills))
  let actual = null
  try {
    actual = realpathSync(resolve(configured))
  } catch {
    // A directory that does not resolve is not the default one either.
  }
  assert(actual === expected,
    `CLAUDE_CONFIG_DIR=${configured} makes Claude Code load personal skills from ${join(configured, 'skills')}, not ${paths.skills}. Global installation supports only the default ${expected}.`)
}

function ensureDirectoryOrMissing(path, label) {
  const type = pathType(path)
  assert(type === 'missing' || type === 'directory', `${label} must be a real directory; found ${type}: ${path}`)
}

function validateAnchors(paths) {
  // Check every ancestor, including missing ones; a symlink may not redirect a managed write, and
  // relative skill links would resolve against its target.
  for (const target of [paths.plugins, paths.skills, paths.claude].filter(Boolean)) {
    for (let path = target; path !== paths.root; path = dirname(path)) {
      ensurePathInside(paths.root, path)
      ensureDirectoryOrMissing(path, relative(paths.root, path))
    }
  }
}

function skillLinkRule(layout, pluginId) {
  if (layout.type === 'global') {
    return {
      prefix: '.claude/skills/',
      target: (name) => `../../.agents/plugins/${pluginId}/skills/${name}`,
    }
  }
  return {
    prefix: `${layout.type === 'catalog' ? layout.root : '.agents'}/skills/`,
    target: (name) => `../plugins/${pluginId}/skills/${name}`,
  }
}

function managedLinksForSkills(skills, pluginId, layout) {
  const rule = skillLinkRule(layout, pluginId)
  const links = skills.map((name) => {
    // Claude Code keeps skills synced from claude.ai in ~/.claude/skills/synced.
    assert(layout.type !== 'global' || name.toLowerCase() !== 'synced',
      'Skill name "synced" is reserved by Claude Code under ~/.claude/skills')
    return { path: `${rule.prefix}${name}`, target: rule.target(name) }
  })
  if (layout.type === 'direct') links.push(CLAUDE_LINK)
  return links.sort((left, right) => left.path.localeCompare(right.path, 'en'))
}

function describeLayout(layout) {
  if (isDeepStrictEqual(layout, DIRECT_LAYOUT)) return 'a repository installation (--repo)'
  if (isDeepStrictEqual(layout, GLOBAL_LAYOUT)) return 'a global installation (--global)'
  if (layout?.type === 'catalog' && typeof layout.root === 'string' && Object.keys(layout).length === 2) {
    return `a catalog installation (--catalog-root ${layout.root})`
  }
  return `an unrecognized layout ${JSON.stringify(layout)}`
}

function lockForSnapshot(snapshot, paths) {
  const direct = paths.layout.type === 'direct'
  return {
    schemaVersion: direct ? LOCK_SCHEMA_VERSION : LAYOUT_LOCK_SCHEMA_VERSION,
    ...(direct ? {} : { layout: paths.layout }),
    repositoryUrl: CATALOG_REPOSITORY_URL,
    pluginId: snapshot.codex.name,
    releaseTag: snapshot.releaseTag,
    commitSha: snapshot.commitSha,
    pluginVersion: snapshot.version,
    contentDigest: snapshot.digest,
    managedSymlinks: managedLinksForSkills(snapshot.skills, snapshot.codex.name, paths.layout),
  }
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function validateManagedLinkShape(link, pluginId, layout) {
  assert(link && typeof link.path === 'string' && typeof link.target === 'string',
    'Every managedSymlinks entry must contain string path and target fields')
  if (layout.type === 'direct' && link.path === CLAUDE_LINK.path) {
    assert(link.target === CLAUDE_LINK.target, '.claude/skills has an unexpected lock target')
    return
  }
  const rule = skillLinkRule(layout, pluginId)
  const name = link.path.startsWith(rule.prefix) ? link.path.slice(rule.prefix.length) : ''
  assert(/^[a-z0-9-]+$/.test(name), `Unsafe managed symlink path in lock: ${link.path}`)
  assert(link.target === rule.target(name),
    `Unexpected managed symlink target in lock: ${link.path} -> ${link.target}`)
}

function validateLock(lock, pluginId, paths) {
  assert(lock && typeof lock === 'object' && !Array.isArray(lock), 'Vendor lock must be a JSON object')
  assert([LOCK_SCHEMA_VERSION, LAYOUT_LOCK_SCHEMA_VERSION].includes(lock.schemaVersion),
    `Unsupported vendor lock schema: ${lock.schemaVersion}`)
  if (lock.schemaVersion === LOCK_SCHEMA_VERSION) {
    assert(lock.layout === undefined, 'Legacy vendor lock must not declare a layout')
  }
  // A schema-1 lock under a catalog root is a relocated direct snapshot. Verification checks its
  // actual catalog links, and only --update --apply migrates the lock.
  const legacyCatalog = paths.layout.type === 'catalog' && lock.schemaVersion === LOCK_SCHEMA_VERSION
  if (!legacyCatalog) {
    const recorded = lock.schemaVersion === LOCK_SCHEMA_VERSION ? DIRECT_LAYOUT : lock.layout
    assert(isDeepStrictEqual(recorded, paths.layout),
      `Vendor lock layout does not match this command: ${paths.lock} records ${describeLayout(recorded)}; this command manages ${describeLayout(paths.layout)}`)
  }
  const linkLayout = legacyCatalog ? DIRECT_LAYOUT : paths.layout
  assert(lock.repositoryUrl === CATALOG_REPOSITORY_URL, 'Vendor lock repository URL is not canonical')
  assert(lock.pluginId === pluginId, `Vendor lock plugin ID must be ${pluginId}`)
  assert(typeof lock.releaseTag === 'string', 'Vendor lock releaseTag is required')
  ensureImmutableReleaseTag(pluginId, lock.releaseTag)
  assert(lock.releaseTag === `${pluginId}--v${lock.pluginVersion}`,
    'Vendor lock tag and plugin version disagree')
  assert(/^[0-9a-f]{40}$/.test(lock.commitSha), 'Vendor lock commitSha must be an exact 40-character SHA')
  assert(/^sha256:[0-9a-f]{64}$/.test(lock.contentDigest), 'Vendor lock contentDigest must be SHA-256')
  assert(Array.isArray(lock.managedSymlinks), 'Vendor lock managedSymlinks must be an array')
  for (const link of lock.managedSymlinks) validateManagedLinkShape(link, pluginId, linkLayout)
  const sorted = [...lock.managedSymlinks].sort((left, right) => left.path.localeCompare(right.path, 'en'))
  assert(JSON.stringify(sorted) === JSON.stringify(lock.managedSymlinks),
    'Vendor lock managedSymlinks must be deterministic and sorted')
  assert(new Set(lock.managedSymlinks.map((link) => link.path)).size === lock.managedSymlinks.length,
    'Vendor lock contains duplicate managed symlink paths')
  assert(linkLayout.type !== 'direct' || lock.managedSymlinks.some((link) => link.path === CLAUDE_LINK.path),
    'Vendor lock must manage .claude/skills')
  return lock
}

function readVendorLock(paths, pluginId) {
  assert(pathType(paths.lock) === 'file', `Missing vendor lock: ${paths.lock}`)
  return validateLock(readJson(paths.lock), pluginId, paths)
}

function assertExactSymlink(root, link, { mustResolve = false } = {}) {
  const path = resolve(root, link.path)
  const type = pathType(path)
  assert(type === 'symlink', `${link.path} must be a symlink; found ${type}`)
  const actualTarget = readlinkSync(path)
  assert(actualTarget === link.target,
    `${link.path} points to ${actualTarget}; expected ${link.target}`)
  if (mustResolve) {
    try {
      realpathSync(path)
    } catch {
      fail(`${link.path} is a broken symlink (${link.target})`)
    }
  }
}

function assertLinkAvailable(root, link) {
  const path = resolve(root, link.path)
  const type = pathType(path)
  if (type === 'missing') return 'missing'
  if (type === 'symlink' && readlinkSync(path) === link.target) return 'exact'
  const detail = type === 'symlink' ? `symlink to ${readlinkSync(path)}` : type
  fail(`${link.path} is occupied by ${detail}; expected ${link.target}. No changes were made.`)
}

function ensurePathInside(root, path) {
  const rel = relative(root, path)
  assert(rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`),
    `Refusing to mutate a path outside the installation root: ${path}`)
}

function atomicWriteJson(path, value) {
  const temporary = `${path}.tmp-${randomUUID()}`
  writeFileSync(temporary, stableJson(value), { encoding: 'utf8', flag: 'wx' })
  try {
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

function makeDirectory(path, createdDirectories) {
  if (pathType(path) === 'directory') return
  if (pathType(dirname(path)) === 'missing') makeDirectory(dirname(path), createdDirectories)
  mkdirSync(path)
  createdDirectories.push(path)
}

function removeEmptyCreatedDirectories(createdDirectories) {
  for (const path of [...createdDirectories].reverse()) {
    try {
      if (readdirSync(path).length === 0) rmdirSync(path)
    } catch {
      // A failed rollback must preserve anything another process added concurrently.
    }
  }
}

export function defaultSymlinkProbe(root, createSymlink = symlinkSync) {
  let probeRoot
  try {
    probeRoot = mkdtempSync(resolve(root, '.agent-workflow-symlink-probe-'))
    const target = resolve(probeRoot, 'target')
    const link = resolve(probeRoot, 'link')
    mkdirSync(target)
    createSymlink('target', link, 'dir')
    assert(realpathSync(link) === target, 'Symlink probe did not resolve to its target')
  } catch (error) {
    const remediation = process.platform === 'win32'
      ? 'Enable Windows Developer Mode or grant Create symbolic links permission, then retry.'
      : 'Grant symlink permission on the installation filesystem, then retry.'
    fail(`Installation requires real directory symlinks and never falls back to copies. ${remediation} (${error.message})`)
  } finally {
    if (probeRoot) rmSync(probeRoot, { recursive: true, force: true })
  }
}

function pluginManifestsAt(vendor) {
  const antigravityPath = resolve(vendor, '.antigravity-plugin', 'plugin.json')
  return {
    codex: readJson(resolve(vendor, '.codex-plugin', 'plugin.json')),
    claude: readJson(resolve(vendor, '.claude-plugin', 'plugin.json')),
    antigravity: existsSync(antigravityPath) ? readJson(antigravityPath) : null,
  }
}

function verifyInstallation(paths, pluginId) {
  validateAnchors(paths)
  // Read the lock before the managed paths, so a lock written by another layout reports that conflict.
  const lock = readVendorLock(paths, pluginId)
  assert(pathType(paths.skills) === 'directory', 'Skill root must be a real directory')
  assert(pathType(paths.vendor) === 'directory', `Missing vendored plugin: ${paths.vendor}`)
  const legacyCatalog = paths.layout.type === 'catalog' && lock.schemaVersion === LOCK_SCHEMA_VERSION
  const managedLinks = legacyCatalog
    ? lock.managedSymlinks.filter((link) => link.path !== CLAUDE_LINK.path)
      .map((link) => ({ ...link, path: link.path.replace(/^\.agents\//, `${paths.catalogRoot}/`) }))
    : lock.managedSymlinks
  for (const link of managedLinks) assertExactSymlink(paths.root, link, { mustResolve: true })
  const actualDigest = computeContentDigest(paths.vendor)
  assert(actualDigest === lock.contentDigest,
    `Vendored plugin has local modifications: ${actualDigest} does not match ${lock.contentDigest}`)

  const manifests = pluginManifestsAt(paths.vendor)
  for (const manifest of [manifests.codex, manifests.claude, manifests.antigravity].filter(Boolean)) {
    assert(manifest.name === pluginId, `Vendored manifest name must be ${pluginId}`)
    assert(manifest.version === lock.pluginVersion,
      `Vendored manifest version ${manifest.version} does not match lock ${lock.pluginVersion}`)
    assert(manifest.repository === lock.repositoryUrl, 'Vendored manifest repository does not match lock')
  }
  assert(manifests.codex.skills === './skills/', 'Vendored Codex manifest must discover ./skills/')

  const skills = listSkillDirectories(resolve(paths.vendor, 'skills'))
  assert(Array.isArray(manifests.claude.skills)
    && JSON.stringify([...manifests.claude.skills].sort())
      === JSON.stringify(skills.map((name) => `./skills/${name}`).sort()),
  'Vendored Claude manifest skill inventory does not match the installed skills')
  const expectedLinks = managedLinksForSkills(skills, pluginId, legacyCatalog ? DIRECT_LAYOUT : paths.layout)
  assert(JSON.stringify(expectedLinks) === JSON.stringify(lock.managedSymlinks),
    'Vendor lock managed-link inventory does not match the vendored skill inventory')

  // Legacy catalog snapshots recorded generated discovery paths. Verify the actual catalog
  // links instead, then migrate only through --update --apply. Never touch preset-owned links.
  return { root: paths.root, paths, lock, managedLinks, legacyCatalog, manifests, skills, digest: actualDigest }
}

export function verifyInstalledRepository(repositoryRootInput, pluginId = PLUGIN_ID, { catalogRoot } = {}) {
  const repositoryRoot = validateGitRoot(repositoryRootInput, 'Consumer repository')
  return verifyInstallation(repositoryPaths(repositoryRoot, pluginId, catalogRoot), pluginId)
}

export function verifyGlobalInstallation(homeRootInput = homedir(), pluginId = PLUGIN_ID) {
  const paths = resolveInstallationPaths({ global: true }, pluginId, { homeRoot: homeRootInput })
  return verifyInstallation(paths, pluginId)
}

function stagePlugin(snapshot, paths) {
  const stage = resolve(paths.plugins, `.${snapshot.codex.name}.stage-${randomUUID()}`)
  ensurePathInside(paths.root, stage)
  try {
    cpSync(snapshot.pluginRoot, stage, { recursive: true, dereference: false, errorOnExist: true })
    assert(computeContentDigest(stage) === snapshot.digest, 'Staged plugin digest changed during copy')
    return stage
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

function preflightFreshInstall(root, paths, snapshot) {
  validateAnchors(paths)
  const desiredLock = lockForSnapshot(snapshot, paths)
  const lockType = pathType(paths.lock)

  if (lockType !== 'missing') {
    assert(lockType === 'file', `Vendor lock path is occupied by ${lockType}: ${paths.lock}`)
    const installed = verifyInstallation(paths, snapshot.codex.name)
    const same = !installed.legacyCatalog && installed.lock.releaseTag === desiredLock.releaseTag
      && installed.lock.commitSha === desiredLock.commitSha
      && installed.lock.contentDigest === desiredLock.contentDigest
      && JSON.stringify(installed.lock.managedSymlinks) === JSON.stringify(desiredLock.managedSymlinks)
    assert(same, `A different ${snapshot.codex.name} release is installed; use --update`)
    return { desiredLock, alreadyInstalled: true, missingLinks: [] }
  }

  const vendorType = pathType(paths.vendor)
  assert(vendorType === 'missing' || vendorType === 'directory',
    `Vendored plugin path is occupied by ${vendorType}: ${paths.vendor}`)
  if (vendorType === 'directory') {
    const digest = computeContentDigest(paths.vendor)
    assert(digest === snapshot.digest,
      `Existing unregistered vendor tree differs from ${snapshot.releaseTag}; refusing to overwrite it`)
  }

  const missingLinks = []
  for (const link of desiredLock.managedSymlinks) {
    if (assertLinkAvailable(root, link) === 'missing') missingLinks.push(link)
  }
  return { desiredLock, alreadyInstalled: false, missingLinks, adoptVendor: vendorType === 'directory' }
}

function applyFreshInstall(root, paths, snapshot, preflight) {
  const createdDirectories = []
  const createdLinks = []
  let stagedPlugin = null
  let vendorCreated = false
  let lockCreated = false

  try {
    makeDirectory(paths.agents, createdDirectories)
    makeDirectory(paths.plugins, createdDirectories)
    makeDirectory(paths.skills, createdDirectories)
    if (paths.claude) makeDirectory(paths.claude, createdDirectories)

    if (!preflight.adoptVendor) {
      stagedPlugin = stagePlugin(snapshot, paths)
      renameSync(stagedPlugin, paths.vendor)
      stagedPlugin = null
      vendorCreated = true
    }

    for (const link of preflight.missingLinks) {
      const path = resolve(root, link.path)
      assert(pathType(path) === 'missing', `${link.path} changed after preflight`)
      symlinkSync(link.target, path, 'dir')
      createdLinks.push(link)
    }

    atomicWriteJson(paths.lock, preflight.desiredLock)
    lockCreated = true
    verifyInstallation(paths, snapshot.codex.name)
  } catch (error) {
    if (lockCreated) rmSync(paths.lock, { force: true })
    for (const link of [...createdLinks].reverse()) {
      const path = resolve(root, link.path)
      if (pathType(path) === 'symlink' && readlinkSync(path) === link.target) unlinkSync(path)
    }
    if (vendorCreated) rmSync(paths.vendor, { recursive: true, force: true })
    if (stagedPlugin) rmSync(stagedPlugin, { recursive: true, force: true })
    removeEmptyCreatedDirectories(createdDirectories)
    throw error
  }
}

function preflightUpdate(root, paths, snapshot) {
  const installed = verifyInstallation(paths, snapshot.codex.name)
  const desiredLock = lockForSnapshot(snapshot, paths)
  if (JSON.stringify(installed.lock) === JSON.stringify(desiredLock)) {
    return { installed, desiredLock, alreadyInstalled: true, staleLinks: [], newLinks: [] }
  }

  const oldByPath = new Map(installed.managedLinks.map((link) => [link.path, link]))
  const newByPath = new Map(desiredLock.managedSymlinks.map((link) => [link.path, link]))
  const staleLinks = installed.managedLinks.filter((link) => !newByPath.has(link.path))
  const addedLinks = desiredLock.managedSymlinks.filter((link) => !oldByPath.has(link.path))
  const newLinks = []

  for (const link of staleLinks) assertExactSymlink(root, link, { mustResolve: true })
  for (const link of addedLinks) {
    if (assertLinkAvailable(root, link) === 'missing') newLinks.push(link)
  }
  for (const link of desiredLock.managedSymlinks.filter((link) => oldByPath.has(link.path))) {
    assertExactSymlink(root, link, { mustResolve: true })
  }
  return { installed, desiredLock, alreadyInstalled: false, staleLinks, newLinks }
}

function applyUpdate(root, paths, snapshot, preflight) {
  const token = randomUUID()
  const vendorBackup = resolve(paths.plugins, `.${snapshot.codex.name}.backup-${token}`)
  const lockBackup = `${paths.lock}.backup-${token}`
  const createdLinks = []
  const removedLinks = []
  let stagedPlugin = null
  let vendorSwapped = false
  let lockSwapped = false
  let completed = false

  try {
    stagedPlugin = stagePlugin(snapshot, paths)
    renameSync(paths.vendor, vendorBackup)
    vendorSwapped = true
    renameSync(stagedPlugin, paths.vendor)
    stagedPlugin = null

    for (const link of preflight.staleLinks) {
      assertExactSymlink(root, link)
      unlinkSync(resolve(root, link.path))
      removedLinks.push(link)
    }
    for (const link of preflight.newLinks) {
      const path = resolve(root, link.path)
      assert(pathType(path) === 'missing', `${link.path} changed after preflight`)
      symlinkSync(link.target, path, 'dir')
      createdLinks.push(link)
    }

    renameSync(paths.lock, lockBackup)
    atomicWriteJson(paths.lock, preflight.desiredLock)
    lockSwapped = true
    verifyInstallation(paths, snapshot.codex.name)
    completed = true
  } catch (error) {
    if (completed) throw error
    if (lockSwapped) rmSync(paths.lock, { force: true })
    if (existsSync(lockBackup)) renameSync(lockBackup, paths.lock)
    for (const link of [...createdLinks].reverse()) {
      const path = resolve(root, link.path)
      if (pathType(path) === 'symlink' && readlinkSync(path) === link.target) unlinkSync(path)
    }
    for (const link of removedLinks) {
      const path = resolve(root, link.path)
      if (pathType(path) === 'missing') symlinkSync(link.target, path, 'dir')
    }
    if (vendorSwapped) {
      rmSync(paths.vendor, { recursive: true, force: true })
      if (existsSync(vendorBackup)) renameSync(vendorBackup, paths.vendor)
    }
    if (stagedPlugin) rmSync(stagedPlugin, { recursive: true, force: true })
    throw error
  }

  rmSync(vendorBackup, { recursive: true, force: true })
  rmSync(lockBackup, { force: true })
}

function applyUninstall(root, paths, installed) {
  const token = randomUUID()
  const vendorBackup = resolve(paths.plugins, `.${installed.lock.pluginId}.uninstall-${token}`)
  const lockBackup = `${paths.lock}.uninstall-${token}`
  const removedLinks = []
  let vendorMoved = false
  let lockMoved = false
  let completed = false

  try {
    renameSync(paths.vendor, vendorBackup)
    vendorMoved = true
    renameSync(paths.lock, lockBackup)
    lockMoved = true

    for (const link of installed.managedLinks) {
      assertExactSymlink(root, link)
      unlinkSync(resolve(root, link.path))
      removedLinks.push(link)
    }
    completed = true
  } catch (error) {
    if (completed) throw error
    for (const link of removedLinks) {
      const path = resolve(root, link.path)
      if (pathType(path) === 'missing') symlinkSync(link.target, path, 'dir')
    }
    if (lockMoved && existsSync(lockBackup)) renameSync(lockBackup, paths.lock)
    if (vendorMoved && existsSync(vendorBackup)) renameSync(vendorBackup, paths.vendor)
    throw error
  }

  rmSync(vendorBackup, { recursive: true, force: true })
  rmSync(lockBackup, { force: true })
}

export function installRepository(options, dependencies = {}) {
  const pluginId = options.pluginId ?? options.plugin
  assert(pluginId === PLUGIN_ID, `Only ${PLUGIN_ID} is currently supported`)
  const operation = options.operation ?? 'install'
  assert(['install', 'check', 'update', 'uninstall'].includes(operation), `Unknown operation: ${operation}`)
  const apply = options.apply === true
  if (operation === 'check') assert(!apply, '--check is always read-only and cannot be combined with --apply')

  const paths = resolveInstallationPaths(options, pluginId, dependencies)
  const { root } = paths
  const global = paths.layout.type === 'global'
  // Claude Code reads personal skills from CLAUDE_CONFIG_DIR when set; links elsewhere would be inert.
  if (global && operation !== 'uninstall') assertDefaultClaudeConfig(paths, dependencies.env ?? process.env)

  if (operation === 'check') {
    const installed = verifyInstallation(paths, pluginId)
    return {
      operation,
      applied: false,
      message: `${pluginId} ${installed.lock.pluginVersion} is healthy at ${installed.lock.commitSha}`,
      lock: installed.lock,
    }
  }

  if (operation === 'uninstall') {
    const installed = verifyInstallation(paths, pluginId)
    if (apply) applyUninstall(root, paths, installed)
    return {
      operation,
      applied: apply,
      message: apply
        ? `Uninstalled ${pluginId} without removing ${global ? 'personal' : 'repository'} skill directories`
        : `Uninstall preflight passed for ${pluginId}; rerun with --apply to remove managed content`,
      lock: installed.lock,
    }
  }

  assert(typeof options.releaseTag === 'string' && options.releaseTag.length > 0,
    'Install and update require --ref <release-tag>')
  ensureImmutableReleaseTag(pluginId, options.releaseTag)

  // Catalog validation and its contract test intentionally happen before any consumer probe or write.
  const snapshot = prepareCatalogSource({
    source: options.source,
    releaseTag: options.releaseTag,
    pluginId,
  })
  try {
    const preflight = operation === 'update'
      ? preflightUpdate(root, paths, snapshot)
      : preflightFreshInstall(root, paths, snapshot)

    if (preflight.alreadyInstalled) {
      return {
        operation,
        applied: false,
        message: `${pluginId} ${snapshot.version} is already installed exactly`,
        lock: preflight.desiredLock,
      }
    }

    const linksToCreate = operation === 'update' ? preflight.newLinks : preflight.missingLinks
    if (linksToCreate.length > 0) {
      const probe = dependencies.symlinkProbe ?? defaultSymlinkProbe
      probe(root)
    }

    if (apply) {
      validateAnchors(paths)
      if (operation === 'update') applyUpdate(root, paths, snapshot, preflight)
      else applyFreshInstall(root, paths, snapshot, preflight)
    }

    return {
      operation,
      applied: apply,
      message: apply
        ? `${operation === 'update' ? 'Updated' : 'Installed'} ${pluginId} ${snapshot.version} from ${snapshot.commitSha}`
        : `${operation === 'update' ? 'Update' : 'Install'} preflight passed for ${pluginId} ${snapshot.version}; rerun with --apply`,
      lock: preflight.desiredLock,
    }
  } finally {
    snapshot.cleanup()
  }
}

export function parseArguments(argv) {
  const values = {}
  const switches = new Set()
  const valueFlags = new Set(['--repo', '--plugin', '--ref', '--source', '--catalog-root'])
  const switchFlags = new Set(['--apply', '--check', '--update', '--uninstall', '--global', '--help'])

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (valueFlags.has(flag)) {
      assert(values[flag] === undefined, `Duplicate option: ${flag}`)
      const value = argv[index + 1]
      assert(value && !value.startsWith('--'), `Missing value for ${flag}`)
      values[flag] = value
      index += 1
    } else if (switchFlags.has(flag)) {
      assert(!switches.has(flag), `Duplicate option: ${flag}`)
      switches.add(flag)
    } else {
      fail(`Unknown option: ${flag}\n\n${usage}`)
    }
  }

  if (switches.has('--help')) return { help: true }
  const global = switches.has('--global')
  if (global) {
    assert(values['--repo'] === undefined && values['--catalog-root'] === undefined,
      '--global cannot be combined with --repo or --catalog-root')
  } else {
    assert(values['--repo'], `--repo <root> or --global is required\n\n${usage}`)
  }
  assert(values['--plugin'], `--plugin is required\n\n${usage}`)
  const operations = ['--check', '--update', '--uninstall'].filter((flag) => switches.has(flag))
  assert(operations.length <= 1, 'Choose only one of --check, --update, or --uninstall')
  const operation = switches.has('--check')
    ? 'check'
    : switches.has('--update')
      ? 'update'
      : switches.has('--uninstall')
        ? 'uninstall'
        : 'install'
  const apply = switches.has('--apply')
  if (operation === 'check') assert(!apply, '--check cannot be combined with --apply')
  if (operation === 'check' || operation === 'uninstall') {
    assert(values['--ref'] === undefined, `${operations[0]} does not accept --ref`)
    assert(values['--source'] === undefined, `${operations[0]} does not accept --source`)
  } else {
    assert(values['--ref'], `${operation} requires --ref <release-tag>`)
  }

  return {
    repositoryRoot: values['--repo'],
    pluginId: values['--plugin'],
    releaseTag: values['--ref'],
    source: values['--source'],
    catalogRoot: values['--catalog-root'],
    global,
    operation,
    apply,
  }
}

function runCli() {
  try {
    const options = parseArguments(process.argv.slice(2))
    if (options.help) {
      console.log(usage)
      return
    }
    const result = installRepository(options)
    console.log(result.message)
    if (result.lock) {
      console.log(`${result.lock.releaseTag} ${result.lock.commitSha} ${result.lock.contentDigest}`)
    }
  } catch (error) {
    console.error(`agent-workflow installer: ${error.message}`)
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] ? realpathSync(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) runCli()
