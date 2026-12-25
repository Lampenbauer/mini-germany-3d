/**
 * The scene both AIS parity tests run EuRIS's side on: three real rounds
 * of its answers over Hamburg (tests/fixtures/euris-tracks.json, 25
 * December 2026, 35 of its ships and the fields the app reads), carried
 * on for ten minutes at each ship's last speed and course, with two of
 * the ships under way named by the stream as well. ANNA is heard to the
 * end, so her anonymous track leaves the fleet; BERTA falls silent after
 * the third round, so her track takes over and she leaves instead.
 *
 * Entries are {atMs, tracks}, a round, or {atMs, message}, one of the
 * stream's – what server/api/ais.php --selftest-euris and
 * --selftest-archive take.
 */

import { readFileSync } from 'node:fs'

const FIXTURE = new URL('../../tests/fixtures/euris-tracks.json', import.meta.url)
const ANNA = { mmsi: 211000001, name: 'ANNA', trackId: '746886', length: 165, width: 11 }
const BERTA = { mmsi: 211000002, name: 'BERTA', trackId: '742730', length: 100, width: 12 }
const ROUND_MS = 40_000
const ROUNDS_AFTER = 15

const measuredMs = (track) => Date.parse(track.positionMeasuredAt)

/** A track so many ms on, at its speed (knots) and course. */
function carriedOn(track, ms) {
  const meters = track.speedGround * 0.514444 * (ms / 1000)
  const course = (track.courseGround * Math.PI) / 180
  return {
    ...track,
    lat: track.lat + (meters * Math.cos(course)) / 111_320,
    lon: track.lon + (meters * Math.sin(course)) / (111_320 * Math.cos((track.lat * Math.PI) / 180)),
    positionMeasuredAt: new Date(measuredMs(track) + ms).toISOString(),
  }
}

/** What the stream says of a named ship who is where her anonymous track is. */
function heard({ mmsi, name, trackId, length, width }, tracks, atMs) {
  const track = tracks.find((t) => t.trackId === trackId)
  const { lat, lon, speedGround, courseGround } = carriedOn(track, atMs - measuredMs(track))
  const MetaData = { MMSI: mmsi, ShipName: name, latitude: lat, longitude: lon }
  const report = { Latitude: lat, Longitude: lon, Sog: speedGround, Cog: courseGround, TrueHeading: 511 }
  return [
    { atMs, message: { MessageType: 'PositionReport', MetaData, Message: { PositionReport: report } } },
    {
      atMs,
      message: {
        MessageType: 'ShipStaticData',
        MetaData,
        Message: { ShipStaticData: { Name: name, Type: 70, Dimension: { A: length, C: width } } },
      },
    },
  ]
}

export function eurisScene() {
  const rounds = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  const last = rounds[rounds.length - 1]
  const entries = []
  for (const { atMs, tracks } of rounds) {
    entries.push({ atMs, tracks }, ...heard(ANNA, tracks, atMs), ...heard(BERTA, tracks, atMs))
  }
  for (let i = 1; i <= ROUNDS_AFTER; i++) {
    const tracks = last.tracks.map((track) => carriedOn(track, i * ROUND_MS))
    const atMs = last.atMs + i * ROUND_MS
    entries.push({ atMs, tracks }, ...heard(ANNA, tracks, atMs))
  }
  return entries
}

/** The scene's two pairs, as their numbers. */
export const EURIS_SCENE_TWINS = {
  heardOn: { mmsi: ANNA.mmsi, trackId: Number(ANNA.trackId) },
  silent: { mmsi: BERTA.mmsi, trackId: Number(BERTA.trackId) },
}
