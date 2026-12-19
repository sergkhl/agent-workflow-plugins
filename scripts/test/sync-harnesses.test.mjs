import assert from 'node:assert/strict'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import test, { after, before } from 'node:test'
import {
  MARKETPLACE_ID,
  PLUGIN_ID,
  currentRelease,
  readJson,
} from '../lib/catalog-contract.mjs'
import { installRepository, verifyGlobalInstallation } from '../install-repository.mjs'
import {
  formatSyncReport,
  parseArguments,
  syncHarnesses,
} from '../sync-harnesses.mjs'

const catalogWorkingTree = resolve(import.meta.dirname, '..', '..')
const { version: BASE_VERSION, releaseTag: BASE_RELEASE_TAG } = currentRelease(catalogWorkingTree)
const UPGRADE_VERSION = '99.0.0'
const UPGRADE_RELEASE_TAG = `${PLUGIN_ID}--v${UPGRADE_VERSION}`

let scratchRoot
let baseCatalog
let upgradeCatalog

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'))
  return result.stdout.trim()
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function copyWorkingCatalog(destination) {
  cpSync(catalogWorkingTree, destination, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    filter(source) {
      const path = relative(catalogWorkingTree, source)
      return path !== '.git' && !path.startsWith(`.git${sep}`) && path !== 'node_modules'
    },
  })
}

function initializeGitRepository(root, tag) {
  run('git', ['init', '-q', '-b', 'main'], root)
  run('git', ['config', 'user.name', 'Agent Workflow Tests'], root)
  run('git', ['config', 'user.email', 'agent-workflow-tests@example.invalid'], root)
  run('git', ['add', '-A'], root)
  run('git', ['commit', '-q', '-m', 'fixture'], root)
  run('git', ['tag', tag], root)
  run('git', ['clean', '-fdXq'], root)
}

function makeBaseCatalog() {
  const root = resolve(scratchRoot, 'base-catalog')
  copyWorkingCatalog(root)
  initializeGitRepository(root, BASE_RELEASE_TAG)
  return root
}

function makeUpgradeCatalog() {
  const root = resolve(scratchRoot, 'upgrade-catalog')
  copyWorkingCatalog(root)
  for (const manifestDir of ['.codex-plugin', '.claude-plugin', '.antigravity-plugin']) {
    const path = resolve(root, 'plugins', PLUGIN_ID, manifestDir, 'plugin.json')
    const manifest = readJson(path)
    manifest.version = UPGRADE_VERSION
    writeJson(path, manifest)
  }
  initializeGitRepository(root, UPGRADE_RELEASE_TAG)
  return root
}

function makeHome(label) {
  const home = resolve(scratchRoot, `home-${label}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(home, { recursive: true })
  return home
}

function realGitRunner(extraHandler) {
  return (command, args, options = {}) => {
    if (command === 'git') {
      const result = spawnSync('git', args, {
        cwd: options.cwd,
        encoding: 'utf8',
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (!options.allowFailure && result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
      }
      return result
    }
    return extraHandler(command, args, options)
  }
}

before(() => {
  scratchRoot = mkdtempSync(resolve(tmpdir(), 'agent-workflow-sync-tests-'))
  baseCatalog = makeBaseCatalog()
  upgradeCatalog = makeUpgradeCatalog()
})

after(() => {
  rmSync(scratchRoot, { recursive: true, force: true })
})

test('parseArguments validates flags and rejects incompatible combinations', () => {
  assert.deepEqual(parseArguments(['--help']), { help: true })
  assert.equal(parseArguments(['--check']).check, true)
  assert.equal(parseArguments(['--apply']).apply, true)
  assert.throws(() => parseArguments(['--check', '--apply']), /cannot be combined/)
  assert.throws(() => parseArguments(['--source', '.', '--remote']), /cannot be combined/)
  assert.throws(() => parseArguments(['--ref']), /Missing value/)
  assert.throws(() => parseArguments(['--unknown']), /Unknown option/)
})

test('syncHarnesses reports clean not-installed status on an empty home without writing', () => {
  const home = makeHome('empty')
  const report = syncHarnesses({
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
    check: true,
  }, { catalogRoot: baseCatalog, homeRoot: home, env: {} })

  assert.equal(report.inSync, true)
  assert.equal(report.detectedCount, 0)
  assert.ok(report.results.every((entry) => entry.status === 'not-installed'))
})

test('syncHarnesses updates Claude global, migrates Antigravity to shared ~/.agents/plugins, and upgrades Codex', () => {
  const home = makeHome('all-harnesses')
  mkdirSync(resolve(home, '.claude', 'skills'), { recursive: true })
  installRepository({
    global: true,
    pluginId: PLUGIN_ID,
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
    operation: 'install',
    apply: true,
  }, { homeRoot: home, env: {} })

  // Antigravity starts with legacy checkout path in skills.json and another plugin in plugins.json.
  mkdirSync(resolve(home, '.gemini', 'config'), { recursive: true })
  writeJson(resolve(home, '.gemini', 'config', 'plugins.json'), {
    entries: [{ path: '/tmp/other-plugins' }],
  })
  writeJson(resolve(home, '.gemini', 'config', 'skills.json'), {
    entries: [
      { path: `${baseCatalog}/plugins/${PLUGIN_ID}/skills` },
      { path: '~/custom-skills' },
    ],
  })

  // Codex starts configured and cached at BASE_VERSION.
  mkdirSync(resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID), { recursive: true })
  cpSync(
    resolve(baseCatalog, 'plugins', PLUGIN_ID),
    resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, BASE_VERSION),
    { recursive: true },
  )
  writeFileSync(resolve(home, '.codex', 'config.toml'), [
    `[marketplaces.${MARKETPLACE_ID}]`,
    'source_type = "git"',
    'source = "https://github.com/sergkhl/agent-workflow-plugins.git"',
    '',
    `[plugins."${PLUGIN_ID}@${MARKETPLACE_ID}"]`,
    'enabled = true',
    '',
  ].join('\n'))

  const commands = []
  const runCommand = realGitRunner((command, args) => {
    commands.push([command, ...args])
    if (command === 'codex' && args[0] === 'plugin' && args[1] === 'add') {
      cpSync(
        resolve(upgradeCatalog, 'plugins', PLUGIN_ID),
        resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, UPGRADE_VERSION),
        { recursive: true },
      )
    }
    return { status: 0, stdout: 'ok', stderr: '' }
  })

  // Check detects all three as out-of-date without invoking external commands.
  const checkBefore = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    check: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand })
  assert.equal(checkBefore.inSync, false)
  assert.equal(checkBefore.detectedCount, 3)
  assert.deepEqual(commands, [])
  assert.equal(checkBefore.results.find((r) => r.harness === 'claude-global').status, 'out-of-date')
  assert.equal(checkBefore.results.find((r) => r.harness === 'antigravity').status, 'out-of-date')
  assert.equal(checkBefore.results.find((r) => r.harness === 'codex-marketplace').status, 'out-of-date')

  // Preflight makes zero writes and invokes zero external commands.
  const preflight = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand })
  assert.equal(preflight.inSync, false)
  assert.deepEqual(commands, [])
  assert.equal(verifyGlobalInstallation(home).lock.releaseTag, BASE_RELEASE_TAG)

  // Apply updates all three harnesses.
  const applied = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    apply: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand })
  assert.equal(applied.inSync, true)
  assert.equal(verifyGlobalInstallation(home).lock.releaseTag, UPGRADE_RELEASE_TAG)
  assert.deepEqual(commands, [
    ['codex', 'plugin', 'marketplace', 'upgrade', MARKETPLACE_ID],
    ['codex', 'plugin', 'add', `${PLUGIN_ID}@${MARKETPLACE_ID}`],
  ])

  // Antigravity plugins.json preserved existing entries and added the absolute ~/.agents/plugins path.
  const expectedSharedPluginsDir = resolve(realpathSync(home), '.agents', 'plugins')
  const pluginsJson = readJson(resolve(home, '.gemini', 'config', 'plugins.json'))
  assert.deepEqual(pluginsJson.entries, [
    { path: '/tmp/other-plugins' },
    { path: expectedSharedPluginsDir },
  ])
  // Antigravity skills.json dropped only the legacy checkout entry and preserved ~/custom-skills.
  const skillsJson = readJson(resolve(home, '.gemini', 'config', 'skills.json'))
  assert.deepEqual(skillsJson.entries, [{ path: '~/custom-skills' }])

  // Subsequent check and apply are clean no-ops.
  commands.length = 0
  const checkAfter = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    check: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand })
  assert.equal(checkAfter.inSync, true)
  assert.match(formatSyncReport(checkAfter), /Target release: agent-workflow-core--v99\.0\.0 \(check\)/)

  const rerun = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    apply: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand })
  assert.equal(rerun.inSync, true)
  assert.deepEqual(commands, [])
})

test('syncHarnesses updates a standalone Antigravity plugin via agy plugin install', () => {
  const home = makeHome('agy-standalone')
  const standaloneDir = resolve(home, '.gemini', 'config', 'plugins', PLUGIN_ID)
  mkdirSync(resolve(home, '.gemini', 'config', 'plugins'), { recursive: true })
  cpSync(resolve(baseCatalog, 'plugins', PLUGIN_ID), standaloneDir, { recursive: true })

  const commands = []
  const runCommand = realGitRunner((command, args) => {
    commands.push([command, ...args])
    if (command === 'agy' && args[0] === 'plugin' && args[1] === 'install') {
      rmSync(standaloneDir, { recursive: true, force: true })
      cpSync(args[2], standaloneDir, { recursive: true })
    }
    return { status: 0, stdout: 'ok', stderr: '' }
  })

  const applied = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    apply: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand })
  assert.equal(applied.inSync, true)
  assert.equal(applied.results.find((r) => r.harness === 'antigravity').status, 'updated')
  assert.equal(commands.length, 1)
  assert.equal(commands[0][0], 'agy')
  assert.equal(commands[0][1], 'plugin')
  assert.equal(commands[0][2], 'install')
  assert.equal(readJson(resolve(standaloneDir, '.antigravity-plugin', 'plugin.json')).version, UPGRADE_VERSION)
})

test('syncHarnesses flags duplicate Antigravity standalone + plugins.json configuration as a conflict', () => {
  const home = makeHome('agy-conflict')
  const standaloneDir = resolve(home, '.gemini', 'config', 'plugins', PLUGIN_ID)
  mkdirSync(resolve(home, '.gemini', 'config', 'plugins'), { recursive: true })
  cpSync(resolve(baseCatalog, 'plugins', PLUGIN_ID), standaloneDir, { recursive: true })
  writeJson(resolve(home, '.gemini', 'config', 'plugins.json'), {
    entries: [{ path: '~/.agents/plugins' }],
  })

  const report = syncHarnesses({
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
    check: true,
  }, { catalogRoot: baseCatalog, homeRoot: home, env: {} })
  assert.equal(report.inSync, false)
  assert.equal(report.results.find((r) => r.harness === 'antigravity').status, 'conflict')
})

test('syncHarnesses flags and rewrites a non-absolute ~/.agents/plugins entry in Antigravity plugins.json', () => {
  const home = makeHome('agy-tilde-migration')
  mkdirSync(resolve(home, '.claude', 'skills'), { recursive: true })
  installRepository({
    global: true,
    pluginId: PLUGIN_ID,
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
    operation: 'install',
    apply: true,
  }, { homeRoot: home, env: {} })

  mkdirSync(resolve(home, '.gemini', 'config'), { recursive: true })
  writeJson(resolve(home, '.gemini', 'config', 'plugins.json'), {
    entries: [
      { path: '/tmp/other-plugins' },
      { path: '~/.agents/plugins', exclude: ['unused'] },
    ],
  })

  const expectedSharedPluginsDir = resolve(realpathSync(home), '.agents', 'plugins')

  const checkBefore = syncHarnesses({
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
    check: true,
  }, { catalogRoot: baseCatalog, homeRoot: home, env: {} })
  assert.equal(checkBefore.inSync, false)
  const agyBefore = checkBefore.results.find((r) => r.harness === 'antigravity')
  assert.equal(agyBefore.status, 'out-of-date')
  assert.match(agyBefore.message, /non-absolute/)

  const preflight = syncHarnesses({
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
  }, { catalogRoot: baseCatalog, homeRoot: home, env: {} })
  assert.equal(preflight.inSync, false)
  assert.equal(preflight.results.find((r) => r.harness === 'antigravity').status, 'would-update')
  // Preflight must not mutate plugins.json.
  assert.equal(readJson(resolve(home, '.gemini', 'config', 'plugins.json')).entries[1].path, '~/.agents/plugins')

  const applied = syncHarnesses({
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
    apply: true,
  }, { catalogRoot: baseCatalog, homeRoot: home, env: {} })
  assert.equal(applied.inSync, true)
  assert.equal(applied.results.find((r) => r.harness === 'antigravity').status, 'updated')
  assert.deepEqual(readJson(resolve(home, '.gemini', 'config', 'plugins.json')).entries, [
    { path: '/tmp/other-plugins' },
    { path: expectedSharedPluginsDir, exclude: ['unused'] },
  ])

  const checkAfter = syncHarnesses({
    releaseTag: BASE_RELEASE_TAG,
    source: baseCatalog,
    check: true,
  }, { catalogRoot: baseCatalog, homeRoot: home, env: {} })
  assert.equal(checkAfter.inSync, true)
})

test('syncHarnesses updates Claude marketplace installs when present', () => {
  const home = makeHome('claude-marketplace')
  const installedPath = resolve(home, '.claude', 'plugins', 'installed_plugins.json')
  const cachePath = resolve(home, '.claude', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, BASE_VERSION)
  mkdirSync(cachePath, { recursive: true })
  cpSync(resolve(baseCatalog, 'plugins', PLUGIN_ID), cachePath, { recursive: true })
  writeJson(installedPath, {
    version: 2,
    plugins: {
      [`${PLUGIN_ID}@${MARKETPLACE_ID}`]: [
        { scope: 'user', installPath: cachePath, version: BASE_VERSION },
      ],
    },
  })

  const commands = []
  const runCommand = realGitRunner((command, args) => {
    commands.push([command, ...args])
    if (command === 'claude' && args[0] === 'plugin' && args[1] === 'update') {
      const nextCache = resolve(home, '.claude', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, UPGRADE_VERSION)
      cpSync(resolve(upgradeCatalog, 'plugins', PLUGIN_ID), nextCache, { recursive: true })
      writeJson(installedPath, {
        version: 2,
        plugins: {
          [`${PLUGIN_ID}@${MARKETPLACE_ID}`]: [
            { scope: 'user', installPath: nextCache, version: UPGRADE_VERSION },
          ],
        },
      })
    }
    return { status: 0, stdout: 'ok', stderr: '' }
  })

  const applied = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    apply: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand })
  assert.equal(applied.inSync, true)
  assert.equal(applied.results.find((r) => r.harness === 'claude-marketplace').status, 'updated')
  assert.deepEqual(commands, [
    ['claude', 'plugin', 'marketplace', 'update', MARKETPLACE_ID],
    ['claude', 'plugin', 'update', `${PLUGIN_ID}@${MARKETPLACE_ID}`],
  ])
})

test('syncHarnesses fails clearly when Codex cache still lacks the target release after upgrade', () => {
  const home = makeHome('codex-unpushed')
  mkdirSync(resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID), { recursive: true })
  cpSync(
    resolve(baseCatalog, 'plugins', PLUGIN_ID),
    resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, BASE_VERSION),
    { recursive: true },
  )
  writeFileSync(resolve(home, '.codex', 'config.toml'), `[plugins."${PLUGIN_ID}@${MARKETPLACE_ID}"]\nenabled = true\n`)

  const runCommand = realGitRunner(() => ({ status: 0, stdout: 'ok', stderr: '' }))
  assert.throws(() => syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    apply: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {}, runCommand }), /pushed to origin/)
})

test('syncHarnesses skips Codex when the plugin is explicitly disabled in config.toml', () => {
  const home = makeHome('codex-disabled')
  mkdirSync(resolve(home, '.codex'), { recursive: true })
  writeFileSync(resolve(home, '.codex', 'config.toml'), [
    `[marketplaces.${MARKETPLACE_ID}]`,
    'source_type = "git"',
    `[plugins."${PLUGIN_ID}@${MARKETPLACE_ID}"]`,
    'enabled = false',
    '',
  ].join('\n'))

  const report = syncHarnesses({
    releaseTag: UPGRADE_RELEASE_TAG,
    source: upgradeCatalog,
    check: true,
  }, { catalogRoot: upgradeCatalog, homeRoot: home, env: {} })
  assert.equal(report.inSync, true)
  const codex = report.results.find((r) => r.harness === 'codex-marketplace')
  assert.equal(codex.status, 'disabled')
  assert.equal(codex.detected, false)
  assert.equal(existsSync(resolve(home, '.codex', 'plugins')), false)
})
