#!/usr/bin/env node
/**
 * Publish the docwright plugin under the unscoped alias name `dsh-docwright`.
 *
 * The alias is a re-publish of an ALREADY-PUBLISHED scoped tarball with only
 * the package name rewritten — same bytes, same version, no rebuild, so the
 * two names never drift apart in content. Run this right after every scoped
 * release, with the SAME version:
 *
 *   node scripts/publish-alias.mjs [version]   # default: local package.json version
 *
 * Requirements: npm authenticated on registry.npmjs.org (the token in
 * ~/.npmrc), and network access to the registry. Consumers may install either
 * name; installing BOTH into one profile loads the same plugin twice and is
 * not supported.
 * @module scripts/publish-alias
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
/** The version to alias-publish; defaults to the local manifest's version. */
const version = process.argv[2] ?? pkg.version
/** The published scoped package the alias copies. */
const scoped = pkg.name
/** The unscoped alias the tarball is re-published under. */
const alias = 'dsh-docwright'
const registry = 'https://registry.npmjs.org/'

const run = (cmd, args) => {
  console.log(`== ${cmd} ${args.join(' ')}`)
  execFileSync(cmd, args, { stdio: 'inherit' })
}

const dir = mkdtempSync(join(tmpdir(), 'dw-alias-'))
try {
  // 1. Fetch the published scoped tarball (content stays byte-identical).
  run('npm', ['pack', `${scoped}@${version}`, '--registry', registry, '--pack-destination', dir])
  const scopedTgz = join(dir, `${scoped.slice(1).replace('/', '-')}-${version}.tgz`)

  // 2. Unpack, rewrite ONLY the name, repack (npm tarballs carry one root package/).
  run('tar', ['-xzf', scopedTgz, '-C', dir])
  const manifestPath = join(dir, 'package', 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.name !== scoped) throw new Error(`unexpected package name in tarball: ${manifest.name}`)
  manifest.name = alias
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const aliasTgz = join(dir, `${alias}-${version}.tgz`)
  run('tar', ['--owner=0', '--group=0', '-czf', aliasTgz, '-C', dir, 'package'])

  // 3. Publish the alias.
  run('npm', ['publish', aliasTgz, '--registry', registry, '--access', 'public'])
  console.log(`published ${alias}@${version} (alias of ${scoped}@${version})`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
