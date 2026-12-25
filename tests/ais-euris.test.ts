import { describe, expect, it } from 'vitest'
import {
  eurisMessage,
  eurisPageUrl,
  eurisTimeMs,
  takeEurisTracks,
  type EurisCity,
  type EurisTrack,
  type EurisTwins,
} from '@/lib/ais-euris'
import {
  AIS_PLAYBACK_DELAY_MS,
  aisStateVessels,
  dropVessel,
  isAnonymousVessel,
  mergeAisMessage,
  type AisState,
} from '@/lib/ais-extract'
import { cityBySlug } from '@/cities/definitions'
import rounds from './fixtures/euris-tracks.json'

/**
 * EuRIS's side of the harbour, on three real rounds of its answers over
 * Hamburg and on ships made up for the one thing at hand. The PHP twin is
 * held to the same by scripts/test-ais-parity.mjs.
 */

const HAMBURG: EurisCity = {
  box: cityBySlug('hamburg')!.boundingBox,
  simulatedSizes: cityBySlug('hamburg')!.ais.simulatedSizes,
}
const NOW = Date.UTC(2026, 11, 25, 9, 0, 0)
/** One metre north, in degrees. */
const M = 1 / 111_320

/** A coaster at rest in the port, measured at NOW. */
function track(overrides: Partial<EurisTrack> = {}, measuredAt = NOW): EurisTrack {
  return {
    trackId: '700001',
    name: 'Track 700001',
    mmsi: 0,
    aisShipType: -1,
    lat: 53.54,
    lon: 9.95,
    navigationalStatus: 5,
    dimensionA: 60,
    dimensionB: 20,
    dimensionC: 5,
    dimensionD: 7,
    courseGround: 90,
    speedGround: 0,
    positionMeasuredAt: new Date(measuredAt).toISOString(),
    isLost: false,
    ...overrides,
  }
}

/** The fleet, and what each round took and let go. */
function harbour() {
  const state: AisState = new Map()
  const twins: EurisTwins = new Map()
  return {
    state,
    twins,
    poll(tracks: EurisTrack[], nowMs = NOW) {
      const taken: number[] = []
      const left: number[] = []
      takeEurisTracks(
        state,
        twins,
        tracks,
        [HAMBURG],
        nowMs,
        (raw) => {
          taken.push(raw.MetaData!.MMSI!)
          mergeAisMessage(state, raw, nowMs)
        },
        (id) => {
          left.push(id)
          dropVessel(state, id, nowMs)
        },
      )
      return { taken, left }
    },
    /** The stream names a ship at a place. */
    hear(lat: number, lon: number, nowMs = NOW, { mmsi = 211000001, sog = 0, length = 80 } = {}) {
      const MetaData = { MMSI: mmsi, ShipName: 'ANNA', latitude: lat, longitude: lon }
      mergeAisMessage(
        state,
        {
          MessageType: 'PositionReport',
          MetaData,
          Message: { PositionReport: { Latitude: lat, Longitude: lon, Sog: sog, Cog: 0, TrueHeading: 511 } },
        },
        nowMs,
      )
      mergeAisMessage(
        state,
        {
          MessageType: 'ShipStaticData',
          MetaData,
          Message: { ShipStaticData: { Name: 'ANNA', Type: 70, Dimension: { A: length, C: 12 } } },
        },
        nowMs,
      )
    },
    shown: (nowMs = NOW) => aisStateVessels(state, nowMs).map((v) => v.mmsi),
  }
}

describe('eurisMessage', () => {
  it('reads a ship as EuRIS gives her: a place and a size, no name, no MMSI, no type', () => {
    const h = harbour()
    h.poll([track({ speedGround: 7.5 })])
    const [ship] = aisStateVessels(h.state, NOW)
    expect(ship).toMatchObject({ mmsi: 700001, name: '', typeCode: 0, lengthM: 80, widthM: 12 })
    expect(ship).toMatchObject({ headingDeg: null, navStatus: 5, positionAt: NOW })
    expect(isAnonymousVessel(ship.mmsi)).toBe(true)
  })

  it('takes the speed for knots, which the ships’ own way over the ground bears out', () => {
    // 746886, 165 m, steady up the Elbe over the fixture's three rounds
    const fixes = rounds.map(({ tracks }) => tracks.find((t) => t.trackId === '746886')!)
    const [a, b] = [fixes[0], fixes[2]]
    const northM = (b.lat - a.lat) / M
    const eastM = ((b.lon - a.lon) / M) * Math.cos((a.lat * Math.PI) / 180)
    const seconds = (eurisTimeMs(b.positionMeasuredAt)! - eurisTimeMs(a.positionMeasuredAt)!) / 1000
    const metersPerSecond = Math.hypot(northM, eastM) / seconds
    expect(metersPerSecond / a.speedGround).toBeGreaterThan(0.45)
    expect(metersPerSecond / a.speedGround).toBeLessThan(0.58)
  })

  it('goes by the MMSI and the name of a ship whose owner lets them be known', () => {
    const raw = eurisMessage(track({ mmsi: 211222290, name: 'DENEB', aisShipType: 70 }))
    expect(raw?.MetaData).toMatchObject({ MMSI: 211222290, ShipName: 'DENEB' })
  })

  it('falls back to length and beam only where the antenna offsets are missing', () => {
    const offsets = { dimensionA: 0, dimensionB: 0, dimensionC: 0, dimensionD: 0 }
    const size = (t: EurisTrack) => eurisMessage(t)?.Message?.ShipStaticData?.Dimension
    expect(size(track({ length: 3, beam: 1 }))).toEqual({ A: 80, C: 12 })
    expect(size(track({ ...offsets, length: 40, beam: 8 }))).toEqual({ A: 40, C: 8 })
  })

  it('has nothing to say of a lost ship, or one without a place, a time or a number', () => {
    expect(eurisMessage(track({ isLost: true }))).toBeNull()
    expect(eurisMessage(track({ lat: undefined }))).toBeNull()
    expect(eurisMessage(track({ positionMeasuredAt: '0001-01-01' }))).toBeNull()
    expect(eurisMessage(track({ trackId: 'x' }))).toBeNull()
  })
})

describe('eurisPageUrl', () => {
  it('asks past the box on every side, where the answer falls short of it', () => {
    const url = new URL(eurisPageUrl({ west: 9.4245, south: 53.2151, east: 10.6309, north: 53.9195 }, 100))
    expect(url.search).toBe('?minLat=53.0151&minLon=9.2245&maxLat=54.1195&maxLon=10.8309&pageSize=100&skip=100')
  })
})

describe('takeEurisTracks', () => {
  it('takes every ship of a real round once, and a repeated position not again', () => {
    const h = harbour()
    const { atMs, tracks } = rounds[0]
    const { taken } = h.poll([...tracks, ...tracks], atMs)
    // Four of the 35 are of a harbour ferry's size
    expect(taken).toHaveLength(31)
    expect(h.poll(tracks, atMs + 25_000).taken).toEqual([])
    expect(aisStateVessels(h.state, atMs).every((v) => v.track.length === 1)).toBe(true)
  })

  it('leaves out what lies outside the city, and a position half an hour old', () => {
    const h = harbour()
    const { taken } = h.poll([
      track({ trackId: '1', lat: HAMBURG.box.north + 0.01 }),
      track({ trackId: '2' }, NOW - 31 * 60_000),
      track({ trackId: '3' }, NOW - 29 * 60_000),
    ])
    expect(taken).toEqual([3])
  })

  it('leaves out an anonymous ship of a timetabled ferry’s size, and keeps a named one', () => {
    const ferry = { dimensionA: 26, dimensionB: 4, dimensionC: 4, dimensionD: 4 }
    const h = harbour()
    expect(h.poll([track(ferry), track({ ...ferry, mmsi: 211222290, name: 'DENEB' })]).taken).toEqual([211222290])
  })

  it('shows a ship both sources have once, by her name', () => {
    const h = harbour()
    h.hear(53.54, 9.95)
    expect(h.poll([track({ lat: 53.54 + 20 * M })]).taken).toEqual([])
    expect(h.shown()).toEqual([211000001])
  })

  it('does not take a barge rafted to a named ship for her, nor a ship of another size', () => {
    const h = harbour()
    h.hear(53.54, 9.95)
    const { taken } = h.poll([
      track({ trackId: '1', lat: 53.54 + 25 * M }),
      track({ trackId: '2', lat: 53.54 + 5 * M }),
      track({ trackId: '3', lat: 53.54, dimensionA: 110 }),
    ])
    expect(taken.sort()).toEqual([1, 3])
    expect(h.twins.get(2)).toEqual({ mmsi: 211000001, left: false })
  })

  it('lets an anonymous ship go once the stream has named her and she is played to her last fix', () => {
    const h = harbour()
    expect(h.poll([track()]).taken).toEqual([700001])
    let now = NOW + 25_000
    h.hear(53.54, 9.95, now)
    expect(h.poll([track({}, now)], now)).toEqual({ taken: [], left: [] })
    // Both stand in the list meanwhile, the anonymous one on her old fixes
    now = NOW + AIS_PLAYBACK_DELAY_MS + 1_000
    h.hear(53.54, 9.95, now)
    expect(h.poll([track({}, now)], now)).toEqual({ taken: [], left: [700001] })
    expect(h.shown(now)).toEqual([211000001])
  })

  it('plays a ship on anonymously when the stream loses her under way', () => {
    const h = harbour()
    const knots = 10
    const at = (seconds: number) => 53.54 + knots * 0.514444 * seconds * M
    const poll = (seconds: number) =>
      h.poll([track({ lat: at(seconds), speedGround: knots, courseGround: 0 }, NOW + seconds * 1000)], NOW + seconds * 1000)
    h.hear(at(0), 9.95, NOW, { sog: knots })
    expect(poll(0).taken).toEqual([])
    // Silent for less than the stream may be: still hers
    expect(poll(120).taken).toEqual([])
    expect(poll(180)).toEqual({ taken: [700001], left: [] })
    expect(poll(250)).toEqual({ taken: [700001], left: [211000001] })
    expect(h.shown(NOW + 250_000)).toEqual([700001])
    expect(h.twins.size).toBe(0)
  })

  it('keeps a named ship at her berth, however seldom she is heard there', () => {
    const h = harbour()
    h.hear(53.54, 9.95)
    h.poll([track()])
    const now = NOW + 20 * 60_000
    expect(h.poll([track({}, now)], now)).toEqual({ taken: [], left: [] })
  })

  it('parts two ships that were taken for one', () => {
    const h = harbour()
    h.hear(53.54, 9.95)
    h.poll([track()])
    const now = NOW + 60_000
    h.hear(53.54, 9.95, now)
    expect(h.poll([track({ lat: 53.54 + 300 * M, speedGround: 6 }, now)], now).taken).toEqual([700001])
  })
})
