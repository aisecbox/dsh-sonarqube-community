/**
 * Repository checks that need no dependencies and no DSH runtime.
 *
 * Verifies the bundle contract a DSH profile relies on before installing the
 * package: the manifest fields, every referenced asset, the patch row, the
 * display metadata in both locales, the detail document and the browser half's
 * module id.
 *
 * Run with `node scripts/check-manifest.mjs`; the workflow runs it on every
 * push and pull request.
 */

import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []

/** Record one failed expectation. */
function expect(condition, message) {
  if (!condition) failures.push(message)
}

/** Read and parse one JSON file inside the package. */
function json(relative) {
  return JSON.parse(readFileSync(join(root, relative), 'utf8'))
}

const pkg = json('package.json')

expect(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name), 'package.json name must be an installable npm name')
expect(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version), 'package.json version must be semver')
expect(pkg.type === 'module', 'package.json type must be "module"')
expect(pkg.private !== true, 'package.json must not be private when it is published')
expect(pkg.license === 'Apache-2.0', 'package.json license must be Apache-2.0')
expect(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.length > 0, 'package.json needs an engines.dsh range')
expect(existsSync(join(root, 'LICENSE')), 'LICENSE is missing')
expect(existsSync(join(root, 'THIRD_PARTY_LICENSES.md')), 'THIRD_PARTY_LICENSES.md is missing')

// Bundle layer: the patch file must exist and insert a row for this package.
expect(typeof pkg.dsh?.bundle?.patch === 'string', 'dsh.bundle.patch is missing')
if (typeof pkg.dsh?.bundle?.patch === 'string') {
  const patchPath = join(root, pkg.dsh.bundle.patch)
  expect(existsSync(patchPath), `dsh.bundle.patch points at a missing file: ${pkg.dsh.bundle.patch}`)
  if (existsSync(patchPath)) {
    const patch = readFileSync(patchPath, 'utf8')
    const literal = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // YAML reserves a leading '@', so a scoped row name may be quoted.
    const rowName = new RegExp(`^\\s*name:\\s*['"]?${literal}['"]?\\s*(?:#.*)?$`, 'm')
    expect(rowName.test(patch), `dsh.bundle.patch must insert a row named ${pkg.name}`)
    // The bundle must not ship a credential field.
    expect(!/^\s*token\s*:/m.test(patch), 'dsh.bundle.patch must not declare a `token` field; use tokenRef')
  }
}

// Browser half: platform, wait list, and a loader id that matches the package.
expect(pkg.dsh?.client?.platform === 'web', 'dsh.client.platform must be "web"')
expect(Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.length > 0, 'dsh.client.inject must list the Client packages this half needs')
if (existsSync(join(root, 'client.js'))) {
  const client = readFileSync(join(root, 'client.js'), 'utf8')
  expect(client.includes(`id: '${pkg.name}'`), `client.js must register the module id '${pkg.name}'`)
}

// Published entry points and bundled assets must exist.
for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
  if (subpath.includes('*') || typeof target !== 'string') continue
  expect(existsSync(join(root, target)), `exports["${subpath}"] points at a missing file: ${target}`)
}
for (const entry of pkg.files ?? []) {
  if (entry.includes('*')) continue
  expect(existsSync(join(root, entry)), `files entry is missing: ${entry}`)
}

// Display metadata: Plugin Manager reads these without activating the bundle.
for (const locale of ['en', 'es']) {
  const file = `locale/${locale}.json`
  expect(existsSync(join(root, file)), `missing locale file: ${file}`)
  if (!existsSync(join(root, file))) continue
  const dict = json(file)
  expect(typeof dict.meta?.title === 'string' && dict.meta.title.trim() !== '', `${file} needs meta.title`)
  expect(typeof dict.meta?.description === 'string' && dict.meta.description.trim().length >= 40, `${file} needs a descriptive meta.description`)
  expect(typeof dict.meta?.detail === 'string' && existsSync(join(root, dict.meta.detail)), `${file} meta.detail points at a missing document`)
}

// Runtime modules the Host half imports.
for (const module of ['index.js', 'sonar.js', 'brief.js']) {
  expect(existsSync(join(root, module)), `runtime module is missing: ${module}`)
}

if (failures.length > 0) {
  console.error(`check-manifest: ${failures.length} failure(s)\n- ${failures.join('\n- ')}`)
  process.exit(1)
}
console.log('check-manifest: ok')
