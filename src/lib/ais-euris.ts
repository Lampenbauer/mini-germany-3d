/**
 * EuRIS as the second source of the harbour traffic: the portal of the
 * European waterway administrations (eurisportal.eu) answers a bounding
 * box with every ship its shore stations hear, about every 30 s for one
 * under way. It is polled where Open Waters AIS is a stream, and this
 * module turns its answers into the messages mergeAisMessage folds in,
 * so the state, the archive and the playback know one kind of fix.
 *
 * What EuRIS gives of a ship is up to her owner, and by default that is
 * her position, motion and size but no name, no MMSI and no type: she
 * comes under a number EuRIS made up (`trackId`), six digits where an
 * MMSI has nine, and goes by it here (isAnonymousVessel). Nothing in
 * here works out who she is. Where the stream names a ship EuRIS has
 * anonymously, the anonymous one is left out (takeEurisTracks) – the
 * name is never carried over to her track.
 *
 * Used by the Vite dev middleware and the unit tests; the PHP twin is in
 * server/api/ais.php, scripts/test-ais-parity.mjs holds the two to the
 * same fixture.
 */

import {
  AIS_EXPIRE_MS,
  AIS_MESSAGE_TIME_AHEAD_MS,
  AIS_PLAYBACK_DELAY_MS,
  AIS_UNDER_WAY_SOG_KN,
  FIRST_MMSI,
  isAnonymousVessel,
  type AisRawMessage,
  type AisState,
  type AisTrackPoint,
  type AisVessel,
} from './ais-extract.ts'
import { containsLonLat, type BoundingBox } from './city.ts'

export const EURIS_TRACKS_URL = 'https://www.eurisportal.eu/api/v3/tracks/bounding-box'
/** The most EuRIS puts on a page. */
export const EURIS_PAGE_SIZE = 100
/** A backstop – Hamburg, the fullest box, takes four. */
export const EURIS_MAX_PAGES = 12
/**
 * How far past the city's box EuRIS is asked, in degrees. Its answer
 * covers less than the box asked for – whole cells of some grid inside
 * it, by the look of it: asked for the box itself on 25 December 2026 it
 * left out 40 of Cologne's 180 ships and 37 of Frankfurt's 102, the
 * farthest some 0.07° inside the edge (0.12° in Kiel); with 0.2° more on
 * every side none, nor any of Kiel's, and two of Bremen's 115. What lies outside the city is left
 * out here (takeEurisTracks). Much more would cost ships again: the
 * order of the pages changes from one request to the next, and from the
 * third page on a round misses one ship in twenty – another one each
 * time, so she has her next fix a round later.
 */
const BOX_PADDING_DEG = 0.2
/**
 * How often the cities are asked for, start to start. The fixes come
 * every 30 s, and a round is some 19 requests against a limit of 100 a
 * minute for an address – one the hosting shares with other sites.
 */
export const EURIS_POLL_INTERVAL_MS = 25_000

/** The subset of a track in EuRIS's answer (Tracks v3) that is read. */
export interface EurisTrack {
  trackId?: string
  name?: string | null
  mmsi?: number
  aisShipType?: number
  lat?: number
  lon?: number
  navigationalStatus?: number
  length?: number
  beam?: number
  dimensionA?: number
  dimensionB?: number
  dimensionC?: number
  dimensionD?: number
  courseGround?: number
  speedGround?: number
  positionMeasuredAt?: string
  isLost?: boolean
}

export interface EurisCity {
  box: BoundingBox
  /** city.ais.simulatedSizes */
  simulatedSizes: readonly (readonly [number, number])[]
}

/** The page of a city's box, and the margin round it, that starts at the `skip`th ship. */
export function eurisPageUrl(box: BoundingBox, skip: number): string {
  const edge = (deg: number) => Number(deg.toFixed(4))
  return (
    `${EURIS_TRACKS_URL}?minLat=${edge(box.south - BOX_PADDING_DEG)}&minLon=${edge(box.west - BOX_PADDING_DEG)}` +
    `&maxLat=${edge(box.north + BOX_PADDING_DEG)}&maxLon=${edge(box.east + BOX_PADDING_DEG)}` +
    `&pageSize=${EURIS_PAGE_SIZE}&skip=${skip}`
  )
}

/** "2026-12-25T08:19:23.9491321+00:00" as unix ms; null for anything else. */
export function eurisTimeMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/.exec(value)
  if (!m) return null
  const ms = m[7] ? Number((m[7] + '00').slice(0, 3)) : 0
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms)
}

/**
 * One track as an AIS message, or null where it says nothing usable.
 *
 * `speedGround` is in knots, whatever EuRIS's documentation says (km/h):
 * over 482 pairs of fixes on 25 December 2026 the ships made 0.515 m/s
 * for every unit of it on the median, and a knot is 0.514.
 *
 * The size comes from the four antenna offsets, as for every AIS ship;
 * `length` and `beam` stand in where those are missing and not before –
 * they are the inland report's, and a few are nonsense (3 × 1 m for a
 * ship of 29 × 6).
 */
export function eurisMessage(track: EurisTrack): AisRawMessage | null {
  const measuredAt = eurisTimeMs(track.positionMeasuredAt)
  const { lat, lon } = track
  if (measuredAt === null || typeof lat !== 'number' || typeof lon !== 'number') return null
  if (track.isLost === true || Math.abs(lat) > 90) return null
  const mmsi = Number.isInteger(track.mmsi) ? (track.mmsi as number) : 0
  const named = mmsi >= FIRST_MMSI
  const trackId = /^\d{1,8}$/.test(track.trackId ?? '') ? Number(track.trackId) : 0
  const id = named ? mmsi : trackId
  if (id <= 0) return null

  const num = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0)
  const length = num(track.dimensionA) + num(track.dimensionB) || num(track.length)
  const width = num(track.dimensionC) + num(track.dimensionD) || num(track.beam)
  const name = named ? (track.name ?? '') : ''
  const status = track.navigationalStatus
  const known = typeof status === 'number' && status >= 0 && status <= 15
  return {
    PositionAt: measuredAt,
    MessageType: 'EurisTrack',
    MetaData: { MMSI: id, ShipName: name, latitude: lat, longitude: lon },
    Message: {
      PositionReport: {
        Latitude: lat,
        Longitude: lon,
        Sog: typeof track.speedGround === 'number' && track.speedGround >= 0 ? track.speedGround : 102.3,
        Cog: typeof track.courseGround === 'number' && track.courseGround >= 0 ? track.courseGround : 360,
        TrueHeading: 511,
        ...(known ? { NavigationalStatus: status } : {}),
      },
      ShipStaticData: { Name: name, Type: num(track.aisShipType), Dimension: { A: length, C: width } },
    },
  }
}

// ---------------------------------------------------------------------------
// One ship, heard by both sources
// ---------------------------------------------------------------------------

/** An anonymous track and a ship of the stream lie this close when they are one. */
const TWIN_RADIUS_M = 60
/** And from this far on they are not, whatever was thought before. */
const TWIN_PART_M = 200
/** How much two reports of one ship's length may differ (rounding, a refit). */
const TWIN_LENGTH_M = 3
/**
 * How long the stream may be silent about a twin under way before the
 * anonymous track takes over: past the 90 s an aggregate runs behind,
 * short of the playback delay, so the track begins before the named ship
 * has been played to her last fix.
 */
const TWIN_SILENCE_MS = 150_000
/** A moment this near a track's end is at its end. */
const TWIN_END_MS = 5_000

/**
 * Which anonymous tracks are ships the stream names: trackId → her MMSI,
 * and whether she has left the stream's hearing (then the track is
 * played, and she goes once she has been played to her last fix).
 */
export type EurisTwins = Map<number, { mmsi: number; left: boolean }>

/**
 * Where a ship was at a moment, off her own fixes: between two, at an end
 * where she lay still, and nowhere (null) where it would be a guess.
 */
function positionAt(track: readonly AisTrackPoint[], atMs: number): { lat: number; lon: number } | null {
  if (track.length === 0) return null
  const end = (p: AisTrackPoint) =>
    Math.abs(p[0] - atMs) <= TWIN_END_MS || (p[3] !== null && p[3] < AIS_UNDER_WAY_SOG_KN)
      ? { lat: p[1], lon: p[2] }
      : null
  const last = track[track.length - 1]
  if (atMs <= track[0][0]) return end(track[0])
  if (atMs >= last[0]) return end(last)
  let i = 0
  while (track[i + 1][0] <= atMs) i++
  const a = track[i]
  const b = track[i + 1]
  const u = (atMs - a[0]) / (b[0] - a[0])
  return { lat: a[1] + (b[1] - a[1]) * u, lon: a[2] + (b[2] - a[2]) * u }
}

function metersApart(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const northM = (b.lat - a.lat) * 111_320
  const eastM = (b.lon - a.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180)
  return Math.sqrt(northM * northM + eastM * eastM)
}

/** A record's track; one written before tracks existed, or pruned bare, is her last fix. */
function fixesOf(vessel: AisVessel): readonly AisTrackPoint[] {
  return vessel.track.length > 0
    ? vessel.track
    : [[vessel.positionAt, vessel.lat, vessel.lon, vessel.sogKn, vessel.cogDeg, vessel.headingDeg]]
}

interface Fix {
  id: number
  raw: AisRawMessage
  at: number
  lat: number
  lon: number
  sogKn: number
  lengthM: number
  widthM: number
}

/**
 * Takes one round of EuRIS's answers: hands every fix that is news to
 * `take`, and to `leave` every ship that is to go from the fleet.
 *
 * Left out are: a ship outside every city's box; a position measured before AIS_EXPIRE_MS (EuRIS keeps
 * what it lost – two ships on the Havel stood on the 2nd of December on
 * Christmas Day); one the state holds already, for a poll repeats a
 * position until there is a new one; an anonymous ship of the size of a
 * ferry the map runs from its timetable, which her MMSI would have told
 * (city.ais.simulatedSizes); and an anonymous ship the stream names.
 *
 * That last pair is found by place: within TWIN_RADIUS_M of each other
 * at a moment both were heard of, the sizes agreeing where both are
 * known, nearest pairs first and one track to a ship, so that a barge
 * rafted to a named one is not taken for her. A pair holds while the
 * two stay together. When the stream falls silent about her under way
 * the anonymous track is played on instead, and whichever of the two has
 * gone quiet leaves the fleet once the playback has reached her last fix
 * – a playback delay after it.
 */
export function takeEurisTracks(
  state: AisState,
  twins: EurisTwins,
  tracks: readonly EurisTrack[],
  cities: readonly EurisCity[],
  nowMs: number,
  take: (raw: AisRawMessage) => void,
  leave: (id: number) => void,
): void {
  const fixes = new Map<number, Fix>()
  for (const track of tracks) {
    const raw = eurisMessage(track)
    if (!raw) continue
    const id = raw.MetaData?.MMSI as number
    const at = raw.PositionAt as number
    const lat = raw.MetaData?.latitude as number
    const lon = raw.MetaData?.longitude as number
    if (at < nowMs - AIS_EXPIRE_MS || at > nowMs + AIS_MESSAGE_TIME_AHEAD_MS) continue
    const around = cities.filter(({ box }) => containsLonLat(box, lon, lat))
    if (around.length === 0) continue
    // Neighbouring cities' boxes overlap, and pages shift while they are read
    const seen = fixes.get(id)
    if (seen && seen.at >= at) continue
    const size = raw.Message?.ShipStaticData?.Dimension
    const lengthM = size?.A ?? 0
    const widthM = size?.C ?? 0
    if (
      isAnonymousVessel(id) &&
      around.some(({ simulatedSizes }) => simulatedSizes.some(([l, w]) => l === lengthM && w === widthM))
    ) {
      continue
    }
    fixes.set(id, { id, raw, at, lat, lon, sogKn: raw.Message?.PositionReport?.Sog as number, lengthM, widthM })
  }

  // The pairs there are: does each still hold?
  const held = new Set<number>()
  const taken = new Set<number>()
  for (const [id, twin] of [...twins]) {
    const fix = fixes.get(id)
    const named = state.get(twin.mmsi)
    if (!named || nowMs - named.positionAt > AIS_EXPIRE_MS) {
      twins.delete(id)
      continue
    }
    if (fix) {
      const there = positionAt(fixesOf(named), fix.at)
      const silent = fix.at - named.positionAt > TWIN_SILENCE_MS
      const together = there !== null ? metersApart(there, fix) <= TWIN_PART_M : !silent
      if (!together && !silent) {
        twins.delete(id)
        continue
      }
      twin.left = !together
    } else if (nowMs - named.positionAt <= TWIN_SILENCE_MS) {
      twin.left = false
    }
    taken.add(twin.mmsi)
    if (!twin.left) held.add(id)
    const quiet = twin.left ? named : state.get(id)
    if (!quiet || nowMs - quiet.positionAt <= AIS_PLAYBACK_DELAY_MS) continue
    leave(quiet.mmsi)
    if (twin.left) twins.delete(id)
  }

  // New pairs, the nearest first
  const named: AisVessel[] = []
  for (const vessel of state.values()) {
    if (isAnonymousVessel(vessel.mmsi) || taken.has(vessel.mmsi)) continue
    if (nowMs - vessel.positionAt <= AIS_EXPIRE_MS) named.push(vessel)
  }
  const pairs: { id: number; mmsi: number; meters: number }[] = []
  for (const fix of fixes.values()) {
    if (!isAnonymousVessel(fix.id) || twins.has(fix.id)) continue
    const before = state.get(fix.id)
    const own: AisTrackPoint[] = [
      ...(before ? fixesOf(before).filter((p) => p[0] < fix.at) : []),
      [fix.at, fix.lat, fix.lon, fix.sogKn, null, null],
    ]
    for (const vessel of named) {
      // A kilometre or two is the far end of what the fixes' times explain
      if (Math.abs(vessel.lat - fix.lat) > 0.02 || Math.abs(vessel.lon - fix.lon) > 0.035) continue
      if (fix.lengthM > 0 && vessel.lengthM !== null && Math.abs(fix.lengthM - vessel.lengthM) > TWIN_LENGTH_M) continue
      const both = Math.min(fix.at, vessel.positionAt)
      const a = positionAt(own, both)
      const b = positionAt(fixesOf(vessel), both)
      if (!a || !b) continue
      const meters = metersApart(a, b)
      if (meters <= TWIN_RADIUS_M) pairs.push({ id: fix.id, mmsi: vessel.mmsi, meters })
    }
  }
  pairs.sort((a, b) => a.meters - b.meters || a.id - b.id || a.mmsi - b.mmsi)
  for (const { id, mmsi } of pairs) {
    if (twins.has(id) || taken.has(mmsi)) continue
    twins.set(id, { mmsi, left: false })
    taken.add(mmsi)
    held.add(id)
  }

  for (const fix of fixes.values()) {
    if (held.has(fix.id)) continue
    const known = state.get(fix.id)
    if (known && known.positionAt >= fix.at) continue
    take(fix.raw)
  }
}
