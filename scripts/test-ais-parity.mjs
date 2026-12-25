#!/usr/bin/env node
/**
 * Parity test: the PHP AIS extraction (server/api/ais.php --selftest)
 * must distill the captured messages into exactly the state
 * src/lib/ais-extract.ts produces – same vessels, same fields, same
 * order. Runs locally and in CI (requires php in PATH). The TS side is
 * imported directly (Node strips the types since 22.18), so this always
 * tests the real implementation, never a copy of it.
 *
 * Second check: EuRIS's answers (php ais.php --selftest-euris) – the
 * same fleet, the same pairs of one ship heard by both sources, the same
 * addresses asked, over the scene in scripts/lib/euris-scene.mjs.
 *
 * Third check: the bounding boxes PHP subscribes with (php ais.php --bbox)
 * must be the ones the city definitions carry – from the repository's
 * src/cities folders, and from copies next to the script, the layout the
 * deploy leaves behind (dist/api/cities/<slug>/city.json).
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eurisPageUrl, takeEurisTracks } from '../src/lib/ais-euris.ts'
import { aisStateVessels, dropVessel, mergeAisMessage } from '../src/lib/ais-extract.ts'
import { CITIES } from '../src/cities/definitions.ts'
import { eurisScene } from './lib/euris-scene.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = join(root, 'tests/fixtures/ais-messages.json')
const NOW = 1_800_000_000_000

// Twice: once with a clock far from the messages' own times, which the
// receive time then stands in for, and once a minute after the capture,
// where every message's time_utc is the fix's time (see aisFixTimeMs) –
// the PHP twin has to parse the stamps the same way.
const captured = Date.UTC(2026, 7, 27, 11, 19, 30)
for (const now of [NOW, captured]) {
  const state = new Map()
  for (const message of JSON.parse(readFileSync(fixture, 'utf8'))) {
    mergeAisMessage(state, message, now)
  }
  const expected = JSON.parse(
    JSON.stringify({ timestamp: now, vessels: aisStateVessels(state, now) }),
  )

  const output = execFileSync(
    'php',
    [join(root, 'server/api/ais.php'), '--selftest', fixture, String(now)],
    { encoding: 'utf8' },
  )
  const actual = JSON.parse(output)

  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    console.error(`❌ PHP AIS extraction deviates from ais-extract.ts (clock ${now})!`)
    console.error('Expected vessels:', expected.vessels.length)
    console.error('Actual vessels:', actual.vessels?.length)
    for (let i = 0; i < Math.max(expected.vessels.length, actual.vessels?.length ?? 0); i++) {
      const a = JSON.stringify(expected.vessels[i])
      const b = JSON.stringify(actual.vessels?.[i])
      if (a !== b) {
        console.error('First difference at index', i)
        console.error('  TS :', a)
        console.error('  PHP:', b)
        break
      }
    }
    process.exit(1)
  }
  const stamped = expected.vessels.filter((v) => v.positionAt !== now).length
  console.log(
    `✅ PHP AIS extraction matches ais-extract.ts: ${expected.vessels.length} vessels identical` +
      ` (clock ${now}, ${stamped} on their messages' own time)`,
  )
}

// PHP walks the cities/ folders in alphabetical order, so the expectations
// below do too.
const aisCities = CITIES.filter((city) => city.ais.enabled).sort((a, b) =>
  a.slug.localeCompare(b.slug),
)

// --- EuRIS -----------------------------------------------------------------
// After every step of the scene, not only at its end: the pairs form,
// part and leave in the middle of it.
{
  const scene = eurisScene()
  const cities = aisCities.map(({ boundingBox, ais }) => ({
    box: boundingBox,
    simulatedSizes: ais.simulatedSizes,
  }))
  const urls = cities.map(({ box }) => eurisPageUrl(box, 100))
  const state = new Map()
  const twins = new Map()
  const dir = mkdtempSync(join(tmpdir(), 'mg3d-euris-'))
  const file = join(dir, 'entries.json')
  let compared = 0
  try {
    for (const [i, { atMs, message, tracks }] of scene.entries()) {
      if (message) {
        mergeAisMessage(state, message, atMs)
        continue
      }
      takeEurisTracks(
        state,
        twins,
        tracks,
        cities,
        atMs,
        (raw) => mergeAisMessage(state, raw, atMs),
        (id) => dropVessel(state, id, atMs),
      )
      const expected = JSON.parse(
        JSON.stringify({
          vessels: aisStateVessels(new Map(state), atMs),
          twins: [...twins].map(([id, { mmsi, left }]) => [id, mmsi, left]),
          urls,
        }),
      )
      writeFileSync(file, JSON.stringify(scene.slice(0, i + 1)))
      const actual = JSON.parse(
        execFileSync('php', [join(root, 'server/api/ais.php'), '--selftest-euris', file], {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        }),
      )
      for (const key of ['urls', 'twins', 'vessels']) {
        const at = expected[key].findIndex((v, k) => JSON.stringify(v) !== JSON.stringify(actual[key][k]))
        if (at < 0 && expected[key].length === actual[key].length) continue
        console.error(`❌ PHP's EuRIS side deviates from ais-euris.ts in its ${key} (entry ${i}, index ${at})!`)
        console.error('  TS :', JSON.stringify(expected[key][at]))
        console.error('  PHP:', JSON.stringify(actual[key][at]))
        process.exit(1)
      }
      compared++
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log(`✅ PHP takes EuRIS's answers as ais-euris.ts does: ${compared} rounds, ${state.size} ships at the end`)
}

// --- Bounding boxes --------------------------------------------------------
// One subscription for every city with AIS – a token has two streams, so
// one per city would not scale.
const expectedBbox = JSON.stringify(
  aisCities.map(({ boundingBox: { west, south, east, north } }) => [
    [south, west],
    [north, east],
  ]),
)
const phpBbox = (script) =>
  JSON.stringify(JSON.parse(execFileSync('php', [script, '--bbox'], { encoding: 'utf8' })))

const fromRepo = phpBbox(join(root, 'server/api/ais.php'))
if (fromRepo !== expectedBbox) {
  console.error(`❌ ais.php subscribes with ${fromRepo}, the city definitions say ${expectedBbox}`)
  process.exit(1)
}

// Deployed layout: script and city.json copies side by side, no src/ around.
const deployDir = mkdtempSync(join(tmpdir(), 'mg3d-ais-deploy-'))
try {
  copyFileSync(join(root, 'server/api/ais.php'), join(deployDir, 'ais.php'))
  for (const city of CITIES) {
    mkdirSync(join(deployDir, 'cities', city.slug), { recursive: true })
    copyFileSync(
      join(root, 'src/cities', city.slug, 'city.json'),
      join(deployDir, 'cities', city.slug, 'city.json'),
    )
  }
  const deployed = phpBbox(join(deployDir, 'ais.php'))
  if (deployed !== expectedBbox) {
    console.error(`❌ Deployed ais.php subscribes with ${deployed}, expected ${expectedBbox}`)
    process.exit(1)
  }
} finally {
  rmSync(deployDir, { recursive: true, force: true })
}
console.log(
  `✅ PHP AIS proxy subscribes with the shared city boxes (${aisCities.map((c) => c.slug).join(', ')}): ${fromRepo}`,
)
