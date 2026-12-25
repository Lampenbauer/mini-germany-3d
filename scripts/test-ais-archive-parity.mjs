#!/usr/bin/env node
/**
 * Parity test for the AIS archive: the PHP writer (server/api/ais.php
 * --selftest-archive) must record the captured messages into
 * exactly the files src/lib/ais-archive.ts writes – the same hours per
 * city, the same lines in the same order, the snapshot that opens each
 * hour included, and the same files gone once the retention passes.
 * Runs locally and in CI (requires php in PATH). The TS side is imported
 * directly (Node strips the types), so this always tests the real
 * implementation, never a copy of it.
 *
 * The fixture's messages are spread 90 s apart from a fixed instant, so
 * the run crosses three hour boundaries; a last batch 121½ hours later
 * opens an hour whose creation prunes the first one (120 hours kept).
 *
 * EuRIS's rounds over Hamburg (scripts/lib/euris-scene.mjs) are recorded
 * and compared in a run of their own, for the line a ship leaves with.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AisArchiveWriter } from '../src/lib/ais-archive.ts'
import { takeEurisTracks } from '../src/lib/ais-euris.ts'
import { archiveFileStore } from '../src/lib/archive-fs.ts'
import { CITIES } from '../src/cities/definitions.ts'
import { EURIS_SCENE_TWINS, eurisScene } from './lib/euris-scene.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = join(root, 'tests/fixtures/ais-messages.json')
const NOW = 1_800_000_000_000

const messages = JSON.parse(readFileSync(fixture, 'utf8'))
const entries = messages.map((message, i) => ({ atMs: NOW + i * 90_000, message }))
const LATE = NOW + 121.5 * 3_600_000
for (const [i, message] of messages.slice(0, 10).entries()) {
  entries.push({ atMs: LATE + i * 90_000, message })
}

// PHP walks the cities/ folders in alphabetical order – so does the writer here
const cities = CITIES.filter((city) => city.ais.enabled)
  .sort((a, b) => a.slug.localeCompare(b.slug))
  .map(({ slug, boundingBox, ais }) => ({ slug, box: boundingBox, simulatedSizes: ais.simulatedSizes }))

/** Reports a mismatch and leaves through the cleanup below – process.exit would skip it. */
const fail = (...lines) => {
  for (const line of lines) console.error(line)
  return false
}

/** Records the entries with both writers and compares the files they leave, which are to be `hours`. */
function sameFiles(label, entries, hours, check = () => true) {
  const tsDir = mkdtempSync(join(tmpdir(), 'mg3d-ais-archive-ts-'))
  const phpDir = mkdtempSync(join(tmpdir(), 'mg3d-ais-archive-php-'))
  try {
    return compare(label, entries, hours, check, tsDir, phpDir)
  } finally {
    rmSync(tsDir, { recursive: true, force: true })
    rmSync(phpDir, { recursive: true, force: true })
  }
}

function compare(label, entries, hours, check, tsDir, phpDir) {
  const entriesFile = join(tsDir, 'entries.json')
  const writer = new AisArchiveWriter(archiveFileStore(tsDir), cities)
  const state = new Map()
  const twins = new Map()
  for (const { atMs, message, tracks } of entries) {
    if (message) writer.record(state, message, atMs)
    else {
      takeEurisTracks(
        state,
        twins,
        tracks,
        cities,
        atMs,
        (raw) => writer.record(state, raw, atMs),
        (id) => writer.leave(state, id, atMs),
      )
    }
  }

  writeFileSync(entriesFile, JSON.stringify(entries))
  execFileSync('php', [join(root, 'server/api/ais.php'), '--selftest-archive', entriesFile, phpDir], {
    encoding: 'utf8',
  })

  /** Every hour file under a writer's directory, as "<slug>/<hour>" → parsed lines. */
  const collect = (dir) => {
    const files = new Map()
    for (const slug of readdirSync(dir)) {
      if (!statSync(join(dir, slug)).isDirectory()) continue
      for (const name of readdirSync(join(dir, slug))) {
        if (!name.endsWith('.ndjson')) continue
        const lines = readFileSync(join(dir, slug, name), 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.stringify(JSON.parse(line)))
        files.set(`${slug}/${name.slice(0, -'.ndjson'.length)}`, lines)
      }
    }
    return files
  }
  const expected = collect(tsDir)
  const actual = collect(phpDir)

  const expectedNames = [...expected.keys()].sort()
  const actualNames = [...actual.keys()].sort()
  if (JSON.stringify(expectedNames) !== JSON.stringify(actualNames)) {
    return fail(
      '❌ PHP wrote different archive files than ais-archive.ts!',
      `  TS : ${expectedNames.join(', ')}`,
      `  PHP: ${actualNames.join(', ')}`,
    )
  }
  if (JSON.stringify(expectedNames) !== JSON.stringify([...hours].sort())) {
    return fail(`❌ Expected the hour files ${hours.join(', ')}, got ${expectedNames.join(', ')}`)
  }
  let lineCount = 0
  for (const name of expectedNames) {
    const a = expected.get(name)
    const b = actual.get(name)
    const n = Math.max(a.length, b.length)
    for (let i = 0; i < n; i++) {
      if (a[i] !== b[i]) {
        return fail(
          `❌ ${name}: line ${i + 1} differs (${a.length} vs ${b.length} lines)`,
          `  TS : ${a[i]}`,
          `  PHP: ${b[i]}`,
        )
      }
    }
    lineCount += a.length
  }
  if (!check([...expected.values()].flat().map((line) => JSON.parse(line)))) return false
  console.log(
    `✅ PHP AIS archive matches ais-archive.ts (${label}): ${expectedNames.length} hour files, ${lineCount} lines identical`,
  )
  return true
}

const hourKey = (ms) => new Date(ms).toISOString().slice(0, 13)
// Hours 1–3 of the run and the late hour survive; hour 0 fell to the retention
const survivors = [1, 2, 3].map((h) => `rostock/${hourKey(NOW + h * 3_600_000)}`)
survivors.push(`rostock/${hourKey(LATE)}`)

const scene = eurisScene()
const sceneHours = [...new Set(scene.map(({ atMs }) => `hamburg/${hourKey(atMs)}`))]
/** Of each pair the one that went quiet has left, and nobody else. */
const bothLeft = (lines) => {
  const gone = lines.filter((line) => 'goneAt' in line).map((line) => line.mmsi)
  const wanted = [EURIS_SCENE_TWINS.heardOn.trackId, EURIS_SCENE_TWINS.silent.mmsi]
  if (JSON.stringify(gone.sort()) === JSON.stringify(wanted.sort())) return true
  return fail(`❌ Expected ${wanted.join(' and ')} to leave the fleet, got ${gone.join(', ') || 'nobody'}`)
}

const ok = [
  sameFiles('the stream', entries, survivors),
  sameFiles('EuRIS', scene, sceneHours, bothLeft),
].every(Boolean)
if (!ok) process.exit(1)
