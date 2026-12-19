import assert from 'node:assert/strict'
import {
  appendFileSync,
  cpSync,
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
  validateCatalog,
} from '../lib/catalog-contract.mjs'
import { installRepository, verifyGlobalInstallation } from '../install-repository.mjs'
import {
  bumpVersion,
  formatReleaseReport,
  parseArguments,
  releaseCatalog,
} from '../release.mjs'

const catalogWorkingTree = resolve(import.meta.dirname, '..', '..')
let scratchRoot

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    ...(env ? { env } : {}),
  })
  assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join('\n'))
  return result.stdout.trim()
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

function makeFixtureRepo(label, { addCommitSinceTag = true } = {}) {
  const id = `${label}-${Math.random().toString(16).slice(2)}`
  const remote = resolve(scratchRoot, `${id}-remote.git`)
  const repo = resolve(scratchRoot, `${id}-repo`)
  mkdirSync(remote, { recursive: true })
  run('git', ['init', '--bare', '-q'], remote)

  copyWorkingCatalog(repo)
  const { version, releaseTag } = currentRelease(repo)
  run('git', ['init', '-q', '-b', 'main'], repo)
  run('git', ['config', 'user.name', 'Agent Workflow Tests'], repo)
  run('git', ['config', 'user.email', 'agent-workflow-tests@example.invalid'], repo)
  run('git', ['remote', 'add', 'origin', remote], repo)
  run('git', ['add', '-A'], repo)
  run('git', ['commit', '-q', '-m', `Release ${PLUGIN_ID} ${version}`], repo)
  run('git', ['tag', releaseTag], repo)
  run('git', ['push', '-q', 'origin', 'main', releaseTag], repo)

  if (addCommitSinceTag) {
    const readme = resolve(repo, 'plugins', PLUGIN_ID, 'README.md')
    appendFileSync(readme, '\n<!-- fixture change since previous tag -->\n', 'utf8')
    run('git', ['add', readme], repo)
    run('git', ['commit', '-q', '-m', 'feat(skills): fixture improvement'], repo)
  }

  run('git', ['clean', '-fdXq'], repo)
  return { repo, remote, version, releaseTag }
}

function makeFixtureRunner(repo, { home, failValidation = false } = {}) {
  const calls = []
  const runCommand = (command, args, options = {}) => {
    calls.push([command, ...args])
    if (command === process.execPath && args[0] === '--test') {
      if (failValidation) {
        if (options.allowFailure) return { status: 1, stdout: '', stderr: 'injected test failure' }
        throw new Error('injected test failure')
      }
      // Run plugin-contract.test.mjs against the fixture without recursing into release.test.mjs.
      const result = spawnSync(process.execPath, ['--test', 'scripts/test/plugin-contract.test.mjs'], {
        cwd: options.cwd,
        encoding: 'utf8',
        env: options.env ?? process.env,
      })
      if (!options.allowFailure && result.status !== 0) {
        throw new Error([result.stdout, result.stderr].filter(Boolean).join('\n'))
      }
      return result
    }
    if (command === 'claude' || command === 'agy') {
      return { status: 0, stdout: '1.0.0', stderr: '' }
    }
    if (command === 'codex') {
      if (args[0] === 'plugin' && args[1] === 'add' && home) {
        const { version } = currentRelease(repo)
        cpSync(
          resolve(repo, 'plugins', PLUGIN_ID),
          resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, version),
          { recursive: true },
        )
      }
      return { status: 0, stdout: 'ok', stderr: '' }
    }
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (!options.allowFailure && result.status !== 0) {
      throw new Error(`${command} ${args.join(' ')} failed: ${[result.stdout, result.stderr].filter(Boolean).join('\n')}`)
    }
    return result
  }
  return { runCommand, calls }
}

before(() => {
  scratchRoot = mkdtempSync(resolve(tmpdir(), 'agent-workflow-release-tests-'))
})

after(() => {
  rmSync(scratchRoot, { recursive: true, force: true })
})

test('bumpVersion increments semantic versions and rejects invalid or non-increasing versions', () => {
  assert.equal(bumpVersion('0.8.1', 'patch'), '0.8.2')
  assert.equal(bumpVersion('0.8.1', 'minor'), '0.9.0')
  assert.equal(bumpVersion('0.8.1', 'major'), '1.0.0')
  assert.equal(bumpVersion('0.8.1', '0.10.0'), '0.10.0')
  assert.throws(() => bumpVersion('0.8.1', '0.8.1'), /must be greater/)
  assert.throws(() => bumpVersion('0.8.1', '0.8.0'), /must be greater/)
  assert.throws(() => bumpVersion('0.8.1', 'next'), /Invalid semantic version/)
})

test('parseArguments parses release flags and rejects missing or duplicate inputs', () => {
  assert.deepEqual(parseArguments(['--help']), { help: true })
  const parsed = parseArguments(['minor', '--summary', 'multi-harness sync', '--no-push', '--apply'])
  assert.equal(parsed.bump, 'minor')
  assert.equal(parsed.summary, 'multi-harness sync')
  assert.equal(parsed.push, false)
  assert.equal(parsed.sync, true)
  assert.equal(parsed.apply, true)
  assert.throws(() => parseArguments([]), /Version bump .* is required/)
  assert.throws(() => parseArguments(['patch', 'minor']), /Unexpected extra argument/)
  assert.throws(() => parseArguments(['patch', '--apply', '--apply']), /Duplicate option/)
})

test('releaseCatalog preflight validates preconditions without modifying files, git, or harnesses', () => {
  const { repo, version } = makeFixtureRepo('preflight')
  const home = resolve(scratchRoot, `home-preflight-${Math.random().toString(16).slice(2)}`)
  mkdirSync(home, { recursive: true })
  const headBefore = run('git', ['rev-parse', 'HEAD'], repo)
  const { runCommand } = makeFixtureRunner(repo, { home })

  const result = releaseCatalog({ bump: 'minor', summary: 'test release' }, {
    catalogRoot: repo,
    homeRoot: home,
    env: {},
    runCommand,
  })
  assert.equal(result.applied, false)
  assert.equal(result.currentVersion, version)
  assert.equal(result.nextVersion, bumpVersion(version, 'minor'))
  assert.equal(result.commits.length, 1)
  assert.equal(run('git', ['rev-parse', 'HEAD'], repo), headBefore)
  assert.equal(run('git', ['status', '--porcelain'], repo), '')
  assert.match(formatReleaseReport(result), /Release preflight:/)
})

test('releaseCatalog refuses dirty trees, non-main branches, and releases with zero commits', () => {
  const dirty = makeFixtureRepo('dirty')
  writeFileSync(resolve(dirty.repo, 'untracked.txt'), 'dirty\n')
  assert.throws(() => releaseCatalog({ bump: 'patch', push: false, sync: false }, { catalogRoot: dirty.repo }),
    /Working tree must be clean/)

  const branchFixture = makeFixtureRepo('branch')
  run('git', ['checkout', '-q', '-b', 'feature/test'], branchFixture.repo)
  assert.throws(() => releaseCatalog({ bump: 'patch', push: false, sync: false }, { catalogRoot: branchFixture.repo }),
    /Release must run from main/)

  const emptyFixture = makeFixtureRepo('empty', { addCommitSinceTag: false })
  assert.throws(() => releaseCatalog({ bump: 'patch', push: false, sync: false }, { catalogRoot: emptyFixture.repo }),
    /No new commits since/)
})

test('releaseCatalog rolls back all file edits when validation fails', () => {
  const { repo } = makeFixtureRepo('rollback')
  const headBefore = run('git', ['rev-parse', 'HEAD'], repo)
  const { runCommand } = makeFixtureRunner(repo, { failValidation: true })

  assert.throws(() => releaseCatalog({
    bump: 'minor',
    push: false,
    sync: false,
    apply: true,
  }, { catalogRoot: repo, runCommand }), /injected test failure/)

  assert.equal(run('git', ['status', '--porcelain'], repo), '')
  assert.equal(run('git', ['rev-parse', 'HEAD'], repo), headBefore)
})

test('releaseCatalog bumps manifests/README/inventory, tags, pushes, and syncs all local harnesses', () => {
  const { repo, remote, version, releaseTag: previousTag } = makeFixtureRepo('full-release')
  const nextVersion = bumpVersion(version, 'minor')
  const nextTag = `${PLUGIN_ID}--v${nextVersion}`

  const home = resolve(scratchRoot, `home-release-${Math.random().toString(16).slice(2)}`)
  mkdirSync(resolve(home, '.claude', 'skills'), { recursive: true })
  mkdirSync(resolve(home, '.gemini', 'config'), { recursive: true })
  mkdirSync(resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID), { recursive: true })

  // Install previous tag into Claude global, legacy skills.json in Antigravity, and cache in Codex.
  const baseSource = resolve(scratchRoot, `base-src-${Math.random().toString(16).slice(2)}`)
  run('git', ['clone', '-q', '--branch', previousTag, remote, baseSource], scratchRoot)
  installRepository({
    global: true,
    pluginId: PLUGIN_ID,
    releaseTag: previousTag,
    source: baseSource,
    operation: 'install',
    apply: true,
  }, { homeRoot: home, env: {} })
  writeFileSync(resolve(home, '.gemini', 'config', 'skills.json'),
    `${JSON.stringify({ entries: [{ path: `${repo}/plugins/${PLUGIN_ID}/skills` }] }, null, 2)}\n`)
  cpSync(
    resolve(baseSource, 'plugins', PLUGIN_ID),
    resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, version),
    { recursive: true },
  )
  writeFileSync(resolve(home, '.codex', 'config.toml'), [
    `[marketplaces.${MARKETPLACE_ID}]`,
    `source = "${remote}"`,
    `[plugins."${PLUGIN_ID}@${MARKETPLACE_ID}"]`,
    'enabled = true',
    '',
  ].join('\n'))

  const { runCommand } = makeFixtureRunner(repo, { home })
  const result = releaseCatalog({
    bump: 'minor',
    summary: 'automated multi-harness release',
    note: 'ships automated multi-harness release and Antigravity manifest.',
    apply: true,
  }, { catalogRoot: repo, homeRoot: home, env: {}, runCommand })

  assert.equal(result.applied, true)
  assert.equal(result.nextVersion, nextVersion)
  assert.equal(result.releaseTag, nextTag)
  assert.equal(run('git', ['status', '--porcelain'], repo), '')

  // Verify catalog, manifests, README, and RELEASE_INVENTORY in the committed repo.
  const snapshot = validateCatalog(repo, { pluginId: PLUGIN_ID, releaseTag: nextTag })
  assert.equal(snapshot.version, nextVersion)
  assert.equal(snapshot.antigravity.version, nextVersion)
  assert.match(readFileSync(resolve(repo, 'README.md'), 'utf8'),
    new RegExp(`Current version: \`${nextVersion.replace(/\./g, '\\.')}\``))
  assert.match(readFileSync(resolve(repo, 'scripts', 'lib', 'catalog-contract.mjs'), 'utf8'),
    new RegExp(`'${nextVersion.replace(/\./g, '\\.')}': \\{`))

  // Verify commit + tag pushed to bare remote.
  const remoteTagSha = run('git', ['rev-parse', `${nextTag}^{commit}`], remote)
  assert.equal(remoteTagSha, result.commitSha)

  // Verify all three harnesses synced to the new release.
  assert.equal(result.syncReport.inSync, true)
  assert.equal(verifyGlobalInstallation(home).lock.releaseTag, nextTag)
  assert.deepEqual(readJson(resolve(home, '.gemini', 'config', 'plugins.json')).entries, [
    { path: resolve(realpathSync(home), '.agents', 'plugins') },
  ])
  assert.deepEqual(readJson(resolve(home, '.gemini', 'config', 'skills.json')).entries, [])
  assert.equal(
    readJson(resolve(home, '.codex', 'plugins', 'cache', MARKETPLACE_ID, PLUGIN_ID, nextVersion, '.codex-plugin', 'plugin.json')).version,
    nextVersion,
  )
  assert.match(formatReleaseReport(result), new RegExp(`Released ${nextTag}`))
})
