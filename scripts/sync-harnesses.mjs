#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  CATALOG_REPOSITORY_URL,
  MARKETPLACE_ID,
  PLUGIN_ID,
  computeContentDigest,
  currentRelease,
  readJson,
  validateCatalog,
} from './lib/catalog-contract.mjs'
import { installRepository, verifyGlobalInstallation } from './install-repository.mjs'

const DEFAULT_CATALOG_ROOT = resolve(import.meta.dirname, '..')

const usage = `Usage:
  node scripts/sync-harnesses.mjs [--ref <tag>] [--source <catalog> | --remote] [--plugin agent-workflow-core] [--check | --apply]

Synchronizes all detected local harnesses (Claude Code global/marketplace, Antigravity, Codex
marketplace) to the target immutable plugin release.

Defaults:
  --plugin  ${PLUGIN_ID}
  --ref     current release tag from the catalog checkout
  --source  current catalog checkout (pass --remote to fetch the tag from GitHub)

Omit --check and --apply to run a read-only preflight across all detected harnesses.`

function fail(message) {
  throw new Error(message)
}

function assert(condition, message) {
  if (!condition) fail(message)
}

function parseReleaseTag(pluginId, releaseTag) {
  const escaped = pluginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`^${escaped}--v(\\d+\\.\\d+\\.\\d+)$`).exec(releaseTag)
  assert(match, `--ref must be an immutable ${pluginId} release tag, for example ${pluginId}--v0.9.0`)
  return match[1]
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

function resolveHomeRoot(input) {
  assert(typeof input === 'string' && isAbsolute(input),
    `Harness sync requires an absolute home directory; HOME resolves to "${input}"`)
  assert(existsSync(input), `Home directory does not exist: ${input}`)
  const path = realpathSync(input)
  assert(lstatSync(path).isDirectory(), `Home directory is not a directory: ${path}`)
  return path
}

function expandHomePath(pathValue, homeRoot) {
  if (typeof pathValue !== 'string' || pathValue.length === 0) return null
  if (pathValue === '~') return homeRoot
  if (pathValue.startsWith('~/') || pathValue.startsWith('~\\')) {
    return resolve(homeRoot, pathValue.slice(2))
  }
  return isAbsolute(pathValue) ? resolve(pathValue) : null
}

function sameResolvedPath(left, right) {
  if (!left || !right) return false
  const normalize = (value) => {
    try {
      return realpathSync(value)
    } catch {
      return resolve(value)
    }
  }
  return normalize(left) === normalize(right)
}

function atomicWriteJson(path, value) {
  const temporary = `${path}.tmp-${randomUUID()}`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  try {
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

function inspectCatalogTarget({ catalogRoot, pluginId, releaseTag, source, remote, runCommand }) {
  let effectiveTag = releaseTag
  if (!effectiveTag) {
    assert(catalogRoot && existsSync(resolve(catalogRoot, 'plugins', pluginId, '.codex-plugin', 'plugin.json')),
      '--ref <release-tag> is required when not running from a catalog checkout')
    effectiveTag = currentRelease(catalogRoot, pluginId).releaseTag
  }
  const version = parseReleaseTag(pluginId, effectiveTag)
  const effectiveSource = remote ? undefined : (source ? resolve(source) : catalogRoot)

  let commitSha = null
  let digest = null
  let pluginRoot = null
  let checkoutMatchesTag = false

  if (effectiveSource && existsSync(effectiveSource)) {
    const head = runCommand('git', ['rev-parse', 'HEAD'], { cwd: effectiveSource, allowFailure: true })
    const tag = runCommand('git', ['rev-parse', `${effectiveTag}^{commit}`], { cwd: effectiveSource, allowFailure: true })
    const status = runCommand('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
      cwd: effectiveSource,
      allowFailure: true,
    })
    if (head.status === 0 && tag.status === 0 && head.stdout.trim() === tag.stdout.trim()) {
      commitSha = head.stdout.trim()
      if (status.status === 0 && status.stdout.trim() === '') {
        checkoutMatchesTag = true
        const snapshot = validateCatalog(effectiveSource, { pluginId, releaseTag: effectiveTag })
        digest = snapshot.digest
        pluginRoot = snapshot.pluginRoot
      }
    }
  }

  return {
    pluginId,
    releaseTag: effectiveTag,
    version,
    source: effectiveSource,
    commitSha,
    digest,
    pluginRoot,
    checkoutMatchesTag,
  }
}

function withPluginSource(target, runCommand, callback) {
  if (target.pluginRoot) return callback(target.pluginRoot)
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'agent-workflow-sync-'))
  const checkout = resolve(temporaryRoot, 'catalog')
  try {
    const cloneSource = target.source ?? CATALOG_REPOSITORY_URL
    runCommand('git', [
      'clone',
      '--quiet',
      '--depth', '1',
      '--single-branch',
      '--branch', target.releaseTag,
      cloneSource,
      checkout,
    ])
    const snapshot = validateCatalog(checkout, { pluginId: target.pluginId, releaseTag: target.releaseTag })
    return callback(snapshot.pluginRoot, snapshot)
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
}

function syncClaudeGlobal({ homeRoot, target, mode, env }) {
  const lockPath = resolve(homeRoot, '.agents', 'plugins', `${target.pluginId}.vendor.json`)
  if (!existsSync(lockPath)) {
    return {
      harness: 'claude-global',
      detected: false,
      status: 'not-installed',
      inSync: true,
      applied: false,
      message: 'not installed (~/.agents/plugins vendor lock absent)',
    }
  }

  let installed
  try {
    installed = verifyGlobalInstallation(homeRoot, target.pluginId)
  } catch (error) {
    return {
      harness: 'claude-global',
      detected: true,
      status: 'error',
      inSync: false,
      applied: false,
      message: `global installation failed verification: ${error.message}`,
    }
  }

  const versionMatches = installed.lock.releaseTag === target.releaseTag
  const commitMatches = !target.commitSha || installed.lock.commitSha === target.commitSha
  const digestMatches = !target.digest || installed.lock.contentDigest === target.digest
  const alreadySynced = versionMatches && commitMatches && digestMatches

  if (alreadySynced) {
    return {
      harness: 'claude-global',
      detected: true,
      status: 'in-sync',
      inSync: true,
      applied: false,
      version: installed.lock.pluginVersion,
      digest: installed.lock.contentDigest,
      message: `up to date at ${installed.lock.releaseTag} (${installed.lock.commitSha.slice(0, 7)})`,
    }
  }

  if (mode === 'check') {
    return {
      harness: 'claude-global',
      detected: true,
      status: 'out-of-date',
      inSync: false,
      applied: false,
      version: installed.lock.pluginVersion,
      digest: installed.lock.contentDigest,
      message: `installed ${installed.lock.releaseTag} (${installed.lock.commitSha.slice(0, 7)}), expected ${target.releaseTag}`,
    }
  }

  const result = installRepository({
    global: true,
    pluginId: target.pluginId,
    releaseTag: target.releaseTag,
    source: target.source,
    operation: 'update',
    apply: mode === 'apply',
  }, { homeRoot, env })

  if (mode === 'preflight') {
    return {
      harness: 'claude-global',
      detected: true,
      status: 'would-update',
      inSync: false,
      applied: false,
      version: installed.lock.pluginVersion,
      message: `would update ${installed.lock.releaseTag} -> ${target.releaseTag}`,
    }
  }

  const verified = verifyGlobalInstallation(homeRoot, target.pluginId)
  return {
    harness: 'claude-global',
    detected: true,
    status: 'updated',
    inSync: true,
    applied: result.applied,
    version: verified.lock.pluginVersion,
    digest: verified.lock.contentDigest,
    message: `updated ${installed.lock.releaseTag} -> ${verified.lock.releaseTag} (${verified.lock.commitSha.slice(0, 7)})`,
  }
}

function readClaudeMarketplaceEntry(homeRoot, pluginId) {
  const installedPath = resolve(homeRoot, '.claude', 'plugins', 'installed_plugins.json')
  if (!existsSync(installedPath)) return null
  const data = readJson(installedPath)
  const key = `${pluginId}@${MARKETPLACE_ID}`
  const entries = data?.plugins?.[key]
  if (!Array.isArray(entries) || entries.length === 0) return null
  return { key, entries }
}

function claudeMarketplaceMatches(entries, target) {
  return entries.every((entry) => {
    const versionMatches = entry.version === target.version
    const commitMatches = !target.commitSha || !entry.gitCommitSha || entry.gitCommitSha === target.commitSha
    if (!versionMatches || !commitMatches) return false
    if (entry.installPath && existsSync(entry.installPath) && target.digest) {
      return computeContentDigest(entry.installPath) === target.digest
    }
    return true
  })
}

function syncClaudeMarketplace({ homeRoot, target, mode, env, runCommand }) {
  const found = readClaudeMarketplaceEntry(homeRoot, target.pluginId)
  if (!found) {
    return {
      harness: 'claude-marketplace',
      detected: false,
      status: 'not-installed',
      inSync: true,
      applied: false,
      message: 'not installed',
    }
  }

  const installedVersions = [...new Set(found.entries.map((entry) => entry.version ?? 'unknown'))].join(', ')
  if (claudeMarketplaceMatches(found.entries, target)) {
    return {
      harness: 'claude-marketplace',
      detected: true,
      status: 'in-sync',
      inSync: true,
      applied: false,
      version: target.version,
      message: `up to date at ${target.version}`,
    }
  }

  if (mode === 'check') {
    return {
      harness: 'claude-marketplace',
      detected: true,
      status: 'out-of-date',
      inSync: false,
      applied: false,
      version: installedVersions,
      message: `installed ${installedVersions}, expected ${target.version}`,
    }
  }

  if (mode === 'preflight') {
    return {
      harness: 'claude-marketplace',
      detected: true,
      status: 'would-update',
      inSync: false,
      applied: false,
      version: installedVersions,
      message: `would run claude plugin marketplace update ${MARKETPLACE_ID} && claude plugin update ${found.key}`,
    }
  }

  runCommand('claude', ['plugin', 'marketplace', 'update', MARKETPLACE_ID], { env })
  runCommand('claude', ['plugin', 'update', found.key], { env })

  const after = readClaudeMarketplaceEntry(homeRoot, target.pluginId)
  if (!after || !claudeMarketplaceMatches(after.entries, target)) {
    const afterVersions = after
      ? [...new Set(after.entries.map((entry) => entry.version ?? 'unknown'))].join(', ')
      : 'missing'
    fail(`Claude marketplace plugin ${found.key} is at ${afterVersions} after update; expected ${target.version}. Ensure ${target.releaseTag} is pushed to origin.`)
  }

  return {
    harness: 'claude-marketplace',
    detected: true,
    status: 'updated',
    inSync: true,
    applied: true,
    version: target.version,
    message: `updated ${installedVersions} -> ${target.version}`,
  }
}

function isLegacyPluginSkillsEntry(entry, pluginId, homeRoot) {
  if (!entry || typeof entry.path !== 'string') return false
  const expanded = expandHomePath(entry.path, homeRoot) ?? entry.path
  const normalized = expanded.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized.endsWith(`/plugins/${pluginId}/skills`)
}

function readAntigravityManifest(pluginDirectory) {
  for (const relativePath of ['.antigravity-plugin/plugin.json', 'plugin.json']) {
    const path = resolve(pluginDirectory, relativePath)
    if (existsSync(path)) return { path, manifest: readJson(path) }
  }
  return null
}

function pathType(path) {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return 'symlink'
    if (stat.isDirectory()) return 'directory'
    if (stat.isFile()) return 'file'
    return 'other'
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing'
    throw error
  }
}

function syncAntigravity({ homeRoot, target, mode, env, runCommand, sharedUpdated = false }) {
  const configDir = resolve(homeRoot, '.gemini', 'config')
  if (!existsSync(configDir)) {
    return {
      harness: 'antigravity',
      detected: false,
      status: 'not-installed',
      inSync: true,
      applied: false,
      message: 'not detected (~/.gemini/config absent)',
    }
  }

  const sharedPluginsDir = resolve(homeRoot, '.agents', 'plugins')
  const sharedVendorDir = resolve(sharedPluginsDir, target.pluginId)
  const sharedLockPath = resolve(sharedPluginsDir, `${target.pluginId}.vendor.json`)
  const pluginsJsonPath = resolve(configDir, 'plugins.json')
  const skillsJsonPath = resolve(configDir, 'skills.json')
  const standalonePath = resolve(configDir, 'plugins', target.pluginId)

  const pluginsConfig = existsSync(pluginsJsonPath) ? readJson(pluginsJsonPath) : null
  const pluginEntries = Array.isArray(pluginsConfig?.entries) ? pluginsConfig.entries : []
  const isSharedPluginsEntry = (entry) =>
    typeof entry?.path === 'string'
    && sameResolvedPath(expandHomePath(entry.path, homeRoot), sharedPluginsDir)
  // Antigravity's plugins.json loader rejects ~/... as non-absolute, so only real absolute paths work.
  const isAbsoluteSharedPluginsEntry = (entry) => isSharedPluginsEntry(entry) && isAbsolute(entry.path)
  const isNonAbsoluteSharedPluginsEntry = (entry) => isSharedPluginsEntry(entry) && !isAbsolute(entry.path)
  const hasAbsoluteSharedPluginsEntry = pluginEntries.some(isAbsoluteSharedPluginsEntry)
  const hasNonAbsoluteSharedPluginsEntry = pluginEntries.some(isNonAbsoluteSharedPluginsEntry)
  const hasAnySharedPluginsEntry = hasAbsoluteSharedPluginsEntry || hasNonAbsoluteSharedPluginsEntry

  const skillsConfig = existsSync(skillsJsonPath) ? readJson(skillsJsonPath) : null
  const skillEntries = Array.isArray(skillsConfig?.entries) ? skillsConfig.entries : []
  const legacySkillEntries = skillEntries.filter((entry) =>
    isLegacyPluginSkillsEntry(entry, target.pluginId, homeRoot))

  const standaloneType = pathType(standalonePath)
  const standaloneLinksShared = standaloneType === 'symlink'
    && existsSync(standalonePath)
    && sameResolvedPath(standalonePath, sharedVendorDir)

  if (standaloneType === 'directory' && hasAnySharedPluginsEntry) {
    return {
      harness: 'antigravity',
      detected: true,
      status: 'conflict',
      inSync: false,
      applied: false,
      message: `duplicate Antigravity setup: both ~/.gemini/config/plugins/${target.pluginId} and ~/.agents/plugins in plugins.json exist`,
    }
  }

  // Mode 1: Standalone plugin installed via `agy plugin install`.
  if (standaloneType === 'directory') {
    const manifestInfo = readAntigravityManifest(standalonePath)
    const installedVersion = manifestInfo?.manifest?.version ?? 'unknown'
    const digestMatches = !target.digest || computeContentDigest(standalonePath) === target.digest
    const inSync = installedVersion === target.version && digestMatches && legacySkillEntries.length === 0

    if (inSync) {
      return {
        harness: 'antigravity',
        detected: true,
        status: 'in-sync',
        inSync: true,
        applied: false,
        version: installedVersion,
        message: `up to date at ${installedVersion} (standalone plugin)`,
      }
    }

    if (mode === 'check') {
      const reasons = []
      if (installedVersion !== target.version) reasons.push(`installed ${installedVersion}, expected ${target.version}`)
      else if (!digestMatches) reasons.push('content digest differs from target release')
      if (legacySkillEntries.length > 0) reasons.push('legacy repo-checkout entry still present in skills.json')
      return {
        harness: 'antigravity',
        detected: true,
        status: 'out-of-date',
        inSync: false,
        applied: false,
        version: installedVersion,
        message: `${reasons.join('; ')} (standalone plugin)`,
      }
    }

    if (mode === 'preflight') {
      const actions = [`agy plugin install ${target.pluginId}@${target.version}`]
      if (legacySkillEntries.length > 0) actions.push('remove legacy skills.json entry')
      return {
        harness: 'antigravity',
        detected: true,
        status: 'would-update',
        inSync: false,
        applied: false,
        version: installedVersion,
        message: `would ${actions.join(' and ')}`,
      }
    }

    let expectedDigest = target.digest
    withPluginSource(target, runCommand, (pluginRoot, snapshot) => {
      if (!expectedDigest && snapshot) expectedDigest = snapshot.digest
      runCommand('agy', ['plugin', 'install', pluginRoot], { env })
    })
    if (legacySkillEntries.length > 0) {
      const updatedSkills = {
        ...skillsConfig,
        entries: skillEntries.filter((entry) => !isLegacyPluginSkillsEntry(entry, target.pluginId, homeRoot)),
      }
      atomicWriteJson(skillsJsonPath, updatedSkills)
    }

    const afterManifest = readAntigravityManifest(standalonePath)
    const afterVersion = afterManifest?.manifest?.version ?? 'unknown'
    const afterDigest = computeContentDigest(standalonePath)
    assert(afterVersion === target.version,
      `Antigravity standalone plugin is at ${afterVersion} after install; expected ${target.version}`)
    if (expectedDigest) {
      assert(afterDigest === expectedDigest,
        `Antigravity standalone plugin digest ${afterDigest} does not match ${expectedDigest}`)
    }
    return {
      harness: 'antigravity',
      detected: true,
      status: 'updated',
      inSync: true,
      applied: true,
      version: afterVersion,
      digest: afterDigest,
      message: `updated ${installedVersion} -> ${afterVersion} (standalone plugin)`,
    }
  }

  // Mode 2: Shared pinned global snapshot (~/.agents/plugins/agent-workflow-core via plugins.json or symlink).
  if (existsSync(sharedLockPath) || hasAnySharedPluginsEntry || standaloneLinksShared || legacySkillEntries.length > 0) {
    if (!existsSync(sharedVendorDir)) {
      return {
        harness: 'antigravity',
        detected: true,
        status: 'out-of-date',
        inSync: false,
        applied: false,
        message: `missing shared snapshot at ${sharedVendorDir}; run install-repository.mjs --global --apply or agy plugin install`,
      }
    }

    const manifestInfo = readAntigravityManifest(sharedVendorDir)
    const snapshotVersion = manifestInfo?.manifest?.version ?? null
    const snapshotDigest = computeContentDigest(sharedVendorDir)
    const snapshotOk = Boolean(manifestInfo)
      && snapshotVersion === target.version
      && (!target.digest || snapshotDigest === target.digest)
    const wired = hasAbsoluteSharedPluginsEntry || standaloneLinksShared
    const needsPluginsJsonAdd = !wired && !hasNonAbsoluteSharedPluginsEntry
    const needsPluginsJsonRewrite = hasNonAbsoluteSharedPluginsEntry
    const needsPluginsJsonUpdate = needsPluginsJsonAdd || needsPluginsJsonRewrite
    const needsSkillsCleanup = legacySkillEntries.length > 0

    if (snapshotOk && wired && !needsPluginsJsonRewrite && !needsSkillsCleanup) {
      return {
        harness: 'antigravity',
        detected: true,
        status: sharedUpdated ? 'updated' : 'in-sync',
        inSync: true,
        applied: sharedUpdated,
        version: snapshotVersion,
        digest: snapshotDigest,
        message: sharedUpdated
          ? `updated to ${snapshotVersion} (shared ~/.agents/plugins snapshot)`
          : `up to date at ${snapshotVersion} (shared ~/.agents/plugins snapshot)`,
      }
    }

    const issues = []
    if (!manifestInfo) issues.push('shared snapshot lacks .antigravity-plugin/plugin.json')
    else if (snapshotVersion !== target.version) issues.push(`shared snapshot at ${snapshotVersion}, expected ${target.version}`)
    else if (target.digest && snapshotDigest !== target.digest) issues.push('shared snapshot digest differs from target release')
    if (needsPluginsJsonAdd) issues.push(`~/.gemini/config/plugins.json missing ${sharedPluginsDir} entry`)
    else if (needsPluginsJsonRewrite) issues.push(`~/.gemini/config/plugins.json uses non-absolute ~/.agents/plugins entry (Antigravity requires an absolute path: ${sharedPluginsDir})`)
    if (needsSkillsCleanup) issues.push('~/.gemini/config/skills.json still has legacy repo-checkout entry')

    if (mode === 'check') {
      return {
        harness: 'antigravity',
        detected: true,
        status: 'out-of-date',
        inSync: false,
        applied: false,
        version: snapshotVersion ?? 'missing-manifest',
        message: issues.join('; '),
      }
    }

    if (mode === 'preflight') {
      const actions = []
      if (!snapshotOk) actions.push(`share updated ~/.agents/plugins/${target.pluginId} (${target.version})`)
      if (needsPluginsJsonAdd) actions.push(`register ${sharedPluginsDir} in ~/.gemini/config/plugins.json`)
      else if (needsPluginsJsonRewrite) actions.push(`replace non-absolute ~/.agents/plugins entry with ${sharedPluginsDir} in ~/.gemini/config/plugins.json`)
      if (needsSkillsCleanup) actions.push('remove legacy repo-checkout entry from ~/.gemini/config/skills.json')
      return {
        harness: 'antigravity',
        detected: true,
        status: 'would-update',
        inSync: false,
        applied: false,
        version: snapshotVersion ?? 'missing-manifest',
        message: `would ${actions.join('; ')}`,
      }
    }

    // In apply mode, claude-global has already updated ~/.agents/plugins/agent-workflow-core.
    assert(snapshotOk,
      `Shared snapshot at ${sharedVendorDir} is not at ${target.version} with a valid .antigravity-plugin/plugin.json`)

    let configChanged = false
    if (needsPluginsJsonUpdate) {
      let replaced = hasAbsoluteSharedPluginsEntry
      const nextEntries = []
      for (const entry of pluginEntries) {
        if (isNonAbsoluteSharedPluginsEntry(entry)) {
          if (!replaced && !standaloneLinksShared) {
            nextEntries.push({ ...entry, path: sharedPluginsDir })
            replaced = true
          }
        } else {
          nextEntries.push(entry)
        }
      }
      if (needsPluginsJsonAdd) {
        nextEntries.push({ path: sharedPluginsDir })
      }
      const nextPluginsConfig = {
        ...(pluginsConfig ?? {}),
        entries: nextEntries,
      }
      atomicWriteJson(pluginsJsonPath, nextPluginsConfig)
      configChanged = true
    }
    if (needsSkillsCleanup) {
      const nextSkillsConfig = {
        ...skillsConfig,
        entries: skillEntries.filter((entry) => !isLegacyPluginSkillsEntry(entry, target.pluginId, homeRoot)),
      }
      atomicWriteJson(skillsJsonPath, nextSkillsConfig)
      configChanged = true
    }

    const actions = []
    if (configChanged) {
      if (needsPluginsJsonAdd) actions.push(`registered ${sharedPluginsDir} in plugins.json`)
      else if (needsPluginsJsonRewrite) actions.push(`rewrote plugins.json entry to ${sharedPluginsDir}`)
      if (needsSkillsCleanup) actions.push('removed legacy skills.json entry')
    }
    return {
      harness: 'antigravity',
      detected: true,
      status: 'updated',
      inSync: true,
      applied: configChanged || sharedUpdated,
      version: snapshotVersion,
      digest: snapshotDigest,
      message: actions.length > 0
        ? `synced to ${snapshotVersion} (${actions.join('; ')})`
        : `synced to ${snapshotVersion} (shared ~/.agents/plugins snapshot)`,
    }
  }

  return {
    harness: 'antigravity',
    detected: false,
    status: 'not-installed',
    inSync: true,
    applied: false,
    message: 'not configured for agent-workflow-core',
  }
}

function parseCodexPluginState(homeRoot, pluginId) {
  const configPath = resolve(homeRoot, '.codex', 'config.toml')
  const cacheDir = resolve(homeRoot, '.codex', 'plugins', 'cache', MARKETPLACE_ID, pluginId)
  const marketplaceDir = resolve(homeRoot, '.codex', '.tmp', 'marketplaces', MARKETPLACE_ID)
  const hasCache = existsSync(cacheDir)

  let hasMarketplace = false
  let pluginEnabled = null

  if (existsSync(configPath)) {
    const text = readFileSync(configPath, 'utf8')
    let section = ''
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim()
      if (!line) continue
      const header = /^\[(.+)\]$/.exec(line)
      if (header) {
        section = header[1].trim()
        if (section === `marketplaces.${MARKETPLACE_ID}` || section === `marketplaces."${MARKETPLACE_ID}"`) {
          hasMarketplace = true
        }
        continue
      }
      if (section === `plugins."${pluginId}@${MARKETPLACE_ID}"` || section === `plugins.'${pluginId}@${MARKETPLACE_ID}'`) {
        const enabledMatch = /^enabled\s*=\s*(true|false)$/.exec(line)
        if (enabledMatch) pluginEnabled = enabledMatch[1] === 'true'
      }
    }
  }

  return {
    configPath,
    cacheDir,
    marketplaceDir,
    hasMarketplace,
    pluginEnabled,
    hasCache,
  }
}

function inspectCodexCache(cacheDir, target) {
  if (!existsSync(cacheDir)) {
    return { cachedVersions: [], targetDirExists: false, versionMatches: false, digestMatches: false }
  }
  const cachedVersions = readdirSync(cacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()
  const targetDir = resolve(cacheDir, target.version)
  if (!existsSync(targetDir)) {
    return { cachedVersions, targetDirExists: false, versionMatches: false, digestMatches: false }
  }
  const manifestPath = resolve(targetDir, '.codex-plugin', 'plugin.json')
  const manifest = existsSync(manifestPath) ? readJson(manifestPath) : null
  const versionMatches = manifest?.version === target.version
  const actualDigest = computeContentDigest(targetDir)
  const digestMatches = !target.digest || actualDigest === target.digest
  return {
    cachedVersions,
    targetDirExists: true,
    versionMatches,
    digestMatches,
    digest: actualDigest,
  }
}

function syncCodexMarketplace({ homeRoot, target, mode, env, runCommand }) {
  const state = parseCodexPluginState(homeRoot, target.pluginId)
  if (state.pluginEnabled === false) {
    return {
      harness: 'codex-marketplace',
      detected: false,
      status: 'disabled',
      inSync: true,
      applied: false,
      message: 'disabled in ~/.codex/config.toml',
    }
  }
  if (!state.hasMarketplace && state.pluginEnabled !== true && !state.hasCache) {
    return {
      harness: 'codex-marketplace',
      detected: false,
      status: 'not-installed',
      inSync: true,
      applied: false,
      message: 'not installed',
    }
  }

  const selector = `${target.pluginId}@${MARKETPLACE_ID}`
  const before = inspectCodexCache(state.cacheDir, target)
  const alreadySynced = before.targetDirExists && before.versionMatches && before.digestMatches

  if (alreadySynced) {
    return {
      harness: 'codex-marketplace',
      detected: true,
      status: 'in-sync',
      inSync: true,
      applied: false,
      version: target.version,
      digest: before.digest,
      message: `up to date at ${target.version}`,
    }
  }

  const cachedLabel = before.cachedVersions.length > 0 ? before.cachedVersions.join(', ') : 'none'
  const mismatchReason = before.targetDirExists && before.versionMatches && !before.digestMatches
    ? `cached ${target.version} digest differs from target release`
    : `cached ${cachedLabel}, expected ${target.version}`

  if (mode === 'check') {
    return {
      harness: 'codex-marketplace',
      detected: true,
      status: 'out-of-date',
      inSync: false,
      applied: false,
      version: cachedLabel,
      message: mismatchReason,
    }
  }

  if (mode === 'preflight') {
    return {
      harness: 'codex-marketplace',
      detected: true,
      status: 'would-update',
      inSync: false,
      applied: false,
      version: cachedLabel,
      message: `would run codex plugin marketplace upgrade ${MARKETPLACE_ID} && codex plugin add ${selector} (${mismatchReason})`,
    }
  }

  runCommand('codex', ['plugin', 'marketplace', 'upgrade', MARKETPLACE_ID], { env })
  runCommand('codex', ['plugin', 'add', selector], { env })

  const after = inspectCodexCache(state.cacheDir, target)
  if (!after.targetDirExists || !after.versionMatches || !after.digestMatches) {
    const afterLabel = after.cachedVersions.length > 0 ? after.cachedVersions.join(', ') : 'none'
    const hint = after.targetDirExists && after.versionMatches && !after.digestMatches
      ? `cached ${target.version} digest (${after.digest}) still differs from target (${target.digest})`
      : `cache has [${afterLabel}], expected ${target.version}`
    fail(`Codex plugin ${selector} did not reach ${target.releaseTag} (${hint}). Ensure the release commit and tag are pushed to origin.`)
  }

  return {
    harness: 'codex-marketplace',
    detected: true,
    status: 'updated',
    inSync: true,
    applied: true,
    version: target.version,
    digest: after.digest,
    message: `updated ${cachedLabel} -> ${target.version}`,
  }
}

export function syncHarnesses(options = {}, dependencies = {}) {
  const pluginId = options.pluginId ?? options.plugin ?? PLUGIN_ID
  assert(pluginId === PLUGIN_ID, `Only ${PLUGIN_ID} is currently supported`)

  const mode = options.check ? 'check' : (options.apply ? 'apply' : 'preflight')
  assert(!(options.check && options.apply), '--check cannot be combined with --apply')
  assert(!(options.source && options.remote), '--source cannot be combined with --remote')

  const catalogRoot = dependencies.catalogRoot ?? DEFAULT_CATALOG_ROOT
  const homeRoot = resolveHomeRoot(dependencies.homeRoot ?? homedir())
  const env = dependencies.env ?? process.env
  const runCommand = dependencies.runCommand ?? defaultRunCommand

  const target = inspectCatalogTarget({
    catalogRoot,
    pluginId,
    releaseTag: options.releaseTag ?? options.ref,
    source: options.source,
    remote: options.remote === true,
    runCommand,
  })

  // Order matters: claude-global updates ~/.agents/plugins/<plugin> first so antigravity's
  // shared-snapshot check sees the refreshed tree in the same run.
  const claudeGlobal = syncClaudeGlobal({ homeRoot, target, mode, env })
  const results = [
    claudeGlobal,
    syncClaudeMarketplace({ homeRoot, target, mode, env, runCommand }),
    syncAntigravity({ homeRoot, target, mode, env, runCommand, sharedUpdated: claudeGlobal.applied }),
    syncCodexMarketplace({ homeRoot, target, mode, env, runCommand }),
  ]

  const detected = results.filter((entry) => entry.detected)
  const inSync = results.every((entry) => entry.inSync)

  return {
    mode,
    target: {
      pluginId: target.pluginId,
      releaseTag: target.releaseTag,
      version: target.version,
      commitSha: target.commitSha,
      digest: target.digest,
    },
    detectedCount: detected.length,
    inSync,
    results,
  }
}

export function parseArguments(argv) {
  const values = {}
  const switches = new Set()
  const valueFlags = new Set(['--ref', '--source', '--plugin'])
  const switchFlags = new Set(['--check', '--apply', '--remote', '--help'])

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
  assert(!(switches.has('--check') && switches.has('--apply')), '--check cannot be combined with --apply')
  assert(!(values['--source'] && switches.has('--remote')), '--source cannot be combined with --remote')

  return {
    pluginId: values['--plugin'] ?? PLUGIN_ID,
    releaseTag: values['--ref'],
    source: values['--source'],
    remote: switches.has('--remote'),
    check: switches.has('--check'),
    apply: switches.has('--apply'),
  }
}

export function formatSyncReport(report) {
  const lines = [`Target release: ${report.target.releaseTag} (${report.mode})`]
  for (const entry of report.results) {
    lines.push(`- ${entry.harness}: [${entry.status}] ${entry.message}`)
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
    const report = syncHarnesses(options)
    console.log(formatSyncReport(report))
    if (report.mode === 'check' && !report.inSync) {
      process.exitCode = 1
    }
    if (report.mode === 'apply' && !report.inSync) {
      process.exitCode = 1
    }
  } catch (error) {
    console.error(`agent-workflow sync-harnesses: ${error.message}`)
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] ? realpathSync(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) runCli()
