#!/usr/bin/env node
/**
 * Limit test for server/api/tiles.php – what stands between one visitor
 * and the month's 3D sessions (see its header comment). Runs its
 * --selftest, which counts for real and asks no network: the limit per
 * address and per day, the day's turn, a failed ion call given back, and
 * requests that arrive at once.
 *
 * Runs locally and in CI (requires php in PATH).
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = join(dirname(fileURLToPath(import.meta.url)), '../server/api/tiles.php')
const PER_DAY = 30
const PER_IP = 10
const NOON = Math.floor(Date.now() / 86_400_000) * 86_400 + 43_200
const dirs = []

const stateDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mg3d-tiles-'))
  dirs.push(dir)
  return dir
}

const run = (dir, requests) =>
  new Promise((resolve, reject) => {
    const php = spawn('php', [script, '--selftest', dir], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    php.stdout.on('data', (chunk) => (out += chunk))
    php.stderr.on('data', (chunk) => (err += chunk))
    php.on('error', reject)
    php.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || out))))
    php.stdin.end(JSON.stringify(requests))
  })

const ask = (ip, { at = NOON, ion = true } = {}) => ({ at, ip, ion })
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i))
const count = (statuses, status) => statuses.filter((s) => s === status).length

try {
  // One address: its share and no more, the others still served
  let dir = stateDir()
  let got = await run(dir, [...times(PER_IP + 2, () => ask('203.0.113.7')), ask('203.0.113.8')])
  assert.deepEqual(got, [...times(PER_IP, () => 200), 429, 429, 200])
  const state = readFileSync(join(dir, 'sessions.json'), 'utf8')
  assert.ok(!state.includes('203.0.113') && !state.includes('cb007107'), 'an address is kept in the clear')

  // The next UTC day starts over
  assert.deepEqual(await run(dir, [ask('203.0.113.7', { at: NOON + 86_400 })]), [200])

  // Everyone together
  got = await run(stateDir(), times(PER_DAY + 5, (i) => ask(`198.51.100.${i}`)))
  assert.deepEqual(got, [...times(PER_DAY, () => 200), ...times(5, () => 429)])

  // An IPv6 /64 is one address, the next /64 another, a mapped IPv4 itself
  got = await run(stateDir(), [
    ...times(PER_IP + 1, (i) => ask(`2001:db8:1:2::${i + 1}`)),
    ask('2001:db8:1:3::1'),
    ...times(PER_IP, () => ask('::ffff:203.0.113.7')),
    ask('203.0.113.7'),
    ask('::ffff:203.0.113.8'),
  ])
  assert.deepEqual(got, [...times(PER_IP, () => 200), 429, 200, ...times(PER_IP, () => 200), 429, 200])

  // A session ion did not give is not counted
  got = await run(stateDir(), [
    ...times(PER_DAY + 5, () => ask('203.0.113.7', { ion: false })),
    ...times(PER_IP + 1, () => ask('203.0.113.7')),
  ])
  assert.deepEqual(got, [...times(PER_DAY + 5, () => 502), ...times(PER_IP, () => 200), 429])

  // Eight processes at once, ten requests each, never one session too many
  dir = stateDir()
  const parallel = await Promise.all(
    times(8, (p) => run(dir, times(10, (i) => ask(`192.0.2.${p * 10 + i}`)))),
  )
  assert.equal(count(parallel.flat(), 200), PER_DAY)

  // Nowhere to count, or a count that cannot be read: no session
  dir = stateDir()
  writeFileSync(join(dir, 'file'), '')
  await assert.rejects(run(join(dir, 'file'), [ask('203.0.113.7')]))
  writeFileSync(join(dir, 'sessions.json'), '{')
  await assert.rejects(run(dir, [ask('203.0.113.7')]))

  console.log('✅ tiles.php keeps to its limits')
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}
