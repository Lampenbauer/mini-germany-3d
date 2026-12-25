/// <reference types="vitest/config" />
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import GtfsRealtimeBindings from 'gtfs-realtime-bindings'
import {
  createServer,
  createServerModuleRunner,
  defineConfig,
  loadEnv,
  type DevEnvironment,
  type Plugin,
} from 'vite'
import { extractGtfsDelays } from './src/lib/rt-extract.ts'
import { aisStateVessels, type AisState } from './src/lib/ais-extract.ts'
import { AisArchiveWriter } from './src/lib/ais-archive.ts'
import {
  EURIS_MAX_PAGES,
  EURIS_PAGE_SIZE,
  EURIS_POLL_INTERVAL_MS,
  eurisPageUrl,
  takeEurisTracks,
  type EurisTrack,
  type EurisTwins,
} from './src/lib/ais-euris.ts'
import { archiveHourIsOpen, isArchiveHourKey } from './src/lib/archive-hours.ts'
import { archiveFilePath, archiveFileStore } from './src/lib/archive-fs.ts'
import {
  adsbQuery,
  aircraftStateList,
  mergeAdsbResponse,
  withinQuery,
  type AdsbQuery,
  type AdsbRawResponse,
  type AircraftState,
} from './src/lib/aircraft-extract.ts'
import {
  AIRCRAFT_KEEPER_INTERVAL_MS,
  AircraftArchiveWriter,
  adsbCoverQuery,
  coverWithinLimit,
} from './src/lib/aircraft-archive.ts'
import { containsLonLat } from './src/lib/city.ts'
import { extractWebcams, windyNearby } from './src/lib/webcams-extract.ts'
import { CITIES, DEFAULT_CITY_SLUG, cityBySlug } from './src/cities/definitions.ts'

const UPSTREAM_RT_URL = 'https://realtime.gtfs.de/realtime-free.pb'
const RT_CACHE_TTL_MS = 60_000

/** The city a request asks for (?city=<slug>), or null for an unknown slug. */
function requestedCity(url: string) {
  const slug = new URL(url, 'http://localhost').searchParams.get('city') ?? DEFAULT_CITY_SLUG
  return cityBySlug(slug) ?? null
}

/** All GTFS trip_ids of a city's schedule.json. */
function loadTripIds(slug: string): Set<string> {
  const schedulePath = fileURLToPath(new URL(`./src/cities/${slug}/schedule.json`, import.meta.url))
  const ids = new Set<string>()
  let schedule: { lines?: Record<string, Record<string, { tripIds?: string[] }>> }
  try {
    schedule = JSON.parse(readFileSync(schedulePath, 'utf8'))
  } catch {
    // A city without a schedule has no trips to match – an empty filter
    return ids
  }
  for (const dirs of Object.values(schedule.lines ?? {})) {
    for (const dir of Object.values(dirs)) {
      for (const id of dir.tripIds ?? []) ids.add(id)
    }
  }
  return ids
}

/**
 * Dev/preview middleware for /api/realtime: fetches the >10 MB Germany feed
 * at most once per minute, filters it server-side down to the trip_ids of
 * the city asked for (?city=<slug>), and delivers only a small JSON to the
 * browser – one upstream fetch serves every city. In production,
 * api/realtime.php performs exactly the same job (see server/api/).
 */
function gtfsRealtimeFilterPlugin(): Plugin {
  let feed: { at: number; message: GtfsRealtimeBindings.transit_realtime.FeedMessage } | null =
    null
  let refreshing: Promise<void> | null = null
  const cache = new Map<string, { at: number; body: string }>()

  const refresh = async (): Promise<void> => {
    const response = await fetch(UPSTREAM_RT_URL, {
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`Upstream HTTP ${response.status}`)
    const buffer = new Uint8Array(await response.arrayBuffer())
    feed = {
      at: Date.now(),
      message: GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buffer),
    }
    cache.clear()
  }

  const bodyFor = (slug: string): string => {
    const cached = cache.get(slug)
    if (cached && feed && cached.at === feed.at) return cached.body
    const message = feed!.message
    const body = JSON.stringify({
      timestamp: Number(message.header?.timestamp ?? 0),
      total: message.entity?.length ?? 0,
      delays: extractGtfsDelays(message, loadTripIds(slug)),
    })
    cache.set(slug, { at: feed!.at, body })
    return body
  }

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): Promise<void> => {
    if (!req.url || !req.url.startsWith('/api/realtime')) {
      next()
      return
    }
    const city = requestedCity(req.url)
    if (!city) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ error: 'Unknown city' }))
      return
    }
    try {
      if (!feed || Date.now() - feed.at > RT_CACHE_TTL_MS) {
        // Requests arriving in parallel share a single upstream fetch
        refreshing ??= refresh().finally(() => {
          refreshing = null
        })
        await refreshing
      }
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(bodyFor(city.slug))
    } catch (error) {
      // Stale data is better than none
      if (feed) {
        res.setHeader('Content-Type', 'application/json')
        res.end(bodyFor(city.slug))
        return
      }
      res.statusCode = 502
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ error: String(error) }))
    }
  }

  return {
    name: 'gtfs-realtime-filter',
    configureServer(server) {
      server.middlewares.use(handle)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle)
    },
  }
}

/** Where the dev middleware records the AIS archive (see ais-archive.ts). */
const AIS_ARCHIVE_DIR = join(tmpdir(), 'mg3d-ais-archive')
/** …and the aircraft archive (see aircraft-archive.ts). */
const AIRCRAFT_ARCHIVE_DIR = join(tmpdir(), 'mg3d-aircraft-archive')

/**
 * One recorded hour of one city from `from` on – 404 where nothing was
 * recorded, 416 for a start beyond the end (nothing new). A closed hour
 * is complete and cacheable; an open one, and any tail, is not. Mirror
 * of mg3d_ais_archive_serve in api/ais.php and of its aircraft twin.
 */
function serveArchiveHour(res: ServerResponse, dir: string, slug: string, hour: string, from: number): void {
  const file = isArchiveHourKey(hour) ? archiveFilePath(dir, slug, hour) : null
  if (file === null || !existsSync(file)) {
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'No recording for this hour' }))
    return
  }
  const size = statSync(file).size
  if (!Number.isInteger(from) || from < 0 || from > size) {
    res.statusCode = 416
    res.setHeader('Content-Range', `bytes */${size}`)
    res.end()
    return
  }
  res.setHeader('Content-Type', 'application/x-ndjson')
  res.setHeader(
    'Cache-Control',
    !archiveHourIsOpen(hour, Date.now()) && from === 0 ? 'public, max-age=86400' : 'no-store',
  )
  res.setHeader('Content-Length', String(size - from))
  if (size === from) {
    res.end()
    return
  }
  // Exactly the bytes announced – the file may grow while they go out
  createReadStream(file, { start: from, end: size - 1 }).pipe(res)
}

/**
 * Dev/preview middleware for /api/ais: holds ONE WebSocket to Open Waters
 * AIS open (started lazily on the first request, reconnecting on drops),
 * subscribed to every city's bounding box at once – a token has two
 * streams, so one per city would not scale – polls EuRIS for the same
 * boxes beside it, and serves the merged vessel state as JSON, filtered
 * to the box of the city asked for (?city=<slug>). In production
 * api/ais.php does the same job with short listen windows instead of a
 * permanent socket – shared hosting cannot keep one. Extraction logic is
 * shared via src/lib/ais-extract.ts and src/lib/ais-euris.ts and pinned
 * by scripts/test-ais-parity.mjs.
 *
 * Every fix heard also goes into the archive under AIS_ARCHIVE_DIR – one
 * file per city and hour, five days kept – and `?hour=YYYY-MM-DDTHH`
 * (with `&from=<byte>` for the tail of the hour still being written)
 * serves a recorded hour back, which is what the app replays when its
 * clock is set into the past. The writer is src/lib/ais-archive.ts, the
 * PHP twin does the same on the hosting; scripts/test-ais-archive-parity.mjs
 * pins them to each other.
 *
 * OPENWATERS_KEY and EURIS_TOKEN (env or .env, not VITE_-prefixed – a key
 * must never reach the client bundle) are both optional: without the
 * first there is no stream, and EuRIS answers without a token.
 */
function aisLivePlugin(): Plugin {
  const state: AisState = new Map()
  const twins: EurisTwins = new Map()
  const cities = CITIES.filter((city) => city.ais.enabled)
  const eurisCities = cities.map(({ boundingBox, ais }) => ({
    box: boundingBox,
    simulatedSizes: ais.simulatedSizes,
  }))
  const archive = new AisArchiveWriter(
    archiveFileStore(AIS_ARCHIVE_DIR),
    cities.map(({ slug, boundingBox }) => ({ slug, box: boundingBox })),
  )
  let apiKey = process.env.OPENWATERS_KEY ?? ''
  let eurisToken = process.env.EURIS_TOKEN ?? ''
  let started = false

  const connect = (): void => {
    const ws = new WebSocket('wss://ais.openwaters.io/v0/stream')
    ws.onopen = () => {
      // The stream takes [[lat, lon] SW, [lat, lon] NE] per box; api/ais.php
      // reads the same city.json files (scripts/test-ais-parity.mjs checks
      // that both subscribe alike).
      ws.send(
        JSON.stringify({
          APIKey: apiKey,
          BoundingBoxes: cities.map(({ boundingBox }) => [
            [boundingBox.south, boundingBox.west],
            [boundingBox.north, boundingBox.east],
          ]),
        }),
      )
    }
    ws.onmessage = async (event) => {
      const text = typeof event.data === 'string' ? event.data : await (event.data as Blob).text()
      try {
        const message = JSON.parse(text)
        if (message.error) console.warn('[ais] the stream says:', message.error)
        else archive.record(state, message, Date.now())
      } catch {
        // one malformed message must not kill the stream
      }
    }
    // Covers errors too – an errored socket closes right after.
    ws.onclose = () => setTimeout(connect, 10_000)
  }

  /** Every ship EuRIS has in one box, page after page. */
  const fetchBox = async (box: (typeof eurisCities)[number]['box']): Promise<EurisTrack[]> => {
    const tracks: EurisTrack[] = []
    for (let page = 0; page < EURIS_MAX_PAGES; page++) {
      const res = await fetch(eurisPageUrl(box, page * EURIS_PAGE_SIZE), {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'mini-germany-3d (https://minigermany3d.com)',
          ...(eurisToken ? { Authorization: `Bearer ${eurisToken}` } : {}),
        },
        signal: AbortSignal.timeout(6_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const { items } = (await res.json()) as { items?: EurisTrack[] }
      if (!Array.isArray(items)) throw new Error('no items in the answer')
      tracks.push(...items)
      if (items.length < EURIS_PAGE_SIZE) break
    }
    return tracks
  }

  const pollEuris = async (): Promise<void> => {
    const startedAt = Date.now()
    const tracks: EurisTrack[] = []
    // One city after the other: a round is no reason for a burst
    for (const city of cities) {
      try {
        tracks.push(...(await fetchBox(city.boundingBox)))
      } catch (error) {
        console.warn(`[ais] EuRIS failed for ${city.slug}:`, error instanceof Error ? error.message : error)
      }
    }
    const now = Date.now()
    takeEurisTracks(
      state,
      twins,
      tracks,
      eurisCities,
      now,
      (raw) => archive.record(state, raw, now),
      (id) => archive.leave(state, id, now),
    )
    setTimeout(pollEuris, Math.max(0, startedAt + EURIS_POLL_INTERVAL_MS - now))
  }

  const handle = (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    if (!req.url || !req.url.startsWith('/api/ais')) {
      next()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    const city = requestedCity(req.url)
    if (!city) {
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Unknown city' }))
      return
    }
    if (!started) {
      started = true
      if (apiKey) connect()
      void pollEuris()
    }
    const params = new URL(req.url, 'http://localhost').searchParams
    const hour = params.get('hour')
    if (hour !== null) {
      serveArchiveHour(res, AIS_ARCHIVE_DIR, city.slug, hour, Number(params.get('from') ?? 0))
      return
    }
    const now = Date.now()
    const box = city.boundingBox
    const vessels = aisStateVessels(state, now).filter((v) => containsLonLat(box, v.lon, v.lat))
    res.end(JSON.stringify({ timestamp: now, servedAt: now, vessels }))
  }

  return {
    name: 'ais-live',
    configResolved(config) {
      // .env values (unprefixed ones included) are not in process.env –
      // loadEnv picks them up without exposing them to the client.
      const env = loadEnv(config.mode, config.root, '')
      apiKey ||= env.OPENWATERS_KEY ?? ''
      eurisToken ||= env.EURIS_TOKEN ?? ''
    },
    configureServer(server) {
      server.middlewares.use(handle)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle)
    },
  }
}

/** Where adsb.fi's open data API answers for a circle: lat, lon, radius in nautical miles. */
const ADSB_URL = 'https://opendata.adsb.fi/api/v3'
/**
 * How long one answer serves every browser looking at the city. The
 * feed itself moves every second; four seconds keep the app's five-second
 * poll one answer behind and the upstream load at a request every few
 * seconds per city on screen.
 */
const AIRCRAFT_TTL_MS = 4_000
/** adsb.fi's public rate limit is one request a second – for every city together. */
const ADSB_MIN_SPACING_MS = 1_000

/**
 * Dev/preview middleware for /api/aircraft: asks adsb.fi's open data API
 * for the aircraft around the city asked for (?city=<slug>) – the circle
 * that covers its box and a margin round it (adsbQuery) – folds every
 * answer into a per-city state with a short track per aircraft
 * (src/lib/aircraft-extract.ts), and serves the aircraft inside that
 * circle: the sky reaches past the city's edge, so an aircraft followed
 * to it can be watched flying on. In production api/aircraft.php does
 * the same job; scripts/test-aircraft-parity.mjs holds the two to the
 * same fixture.
 *
 * No key: adsb.fi's public endpoints are open, at one request a second
 * across every city, which is why the upstream calls are spaced here
 * and cached per city for AIRCRAFT_TTL_MS. A failed call serves the
 * stale state – the reckoning in the browser bridges a gap, and the
 * expiry clears the sky if it lasts.
 *
 * The sky is recorded too, under AIRCRAFT_ARCHIVE_DIR: from the first
 * request on, a keeper polls the one circle that covers every city
 * (adsbCoverQuery) every AIRCRAFT_KEEPER_INTERVAL_MS and writes the
 * fixes into one file per city and hour, three days kept – the AIS
 * archive's pattern, see src/lib/aircraft-archive.ts. `?hour=YYYY-MM-DDTHH`
 * (with `&from=<byte>` for the tail) serves a recorded hour back, which
 * is what the app replays when its clock is set into the past. In
 * production the keeper is a cron calling api/aircraft.php?record=50
 * every minute; scripts/test-aircraft-archive-parity.mjs holds the two
 * writers to the same files.
 */
function aircraftPlugin(): Plugin {
  const states = new Map<string, { state: AircraftState; fetchedAt: number }>()
  const refreshing = new Map<string, Promise<void>>()
  /** The moment the last upstream request went out, to keep the next a second behind it. */
  let lastUpstreamAt = 0
  let spacing: Promise<void> = Promise.resolve()

  /** The keeper's own state – the sky over the cover circle – and its writer. */
  const skyState: AircraftState = new Map()
  const archive = new AircraftArchiveWriter(
    archiveFileStore(AIRCRAFT_ARCHIVE_DIR),
    CITIES.map(({ slug, boundingBox }) => ({ slug, query: adsbQuery(boundingBox) })),
  )
  const cover = adsbCoverQuery(CITIES.map((city) => adsbQuery(city.boundingBox)))
  let keeperStarted = false

  /** One upstream call for a circle, a second behind the last one whichever city asked. */
  const fetchCircle = async ({ lat, lon, distNm }: AdsbQuery): Promise<AdsbRawResponse> => {
    // One request a second, whichever city asks: the calls queue behind
    // one another and each waits out the second the last one started.
    const slot = spacing.then(async () => {
      const wait = lastUpstreamAt + ADSB_MIN_SPACING_MS - Date.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      lastUpstreamAt = Date.now()
    })
    spacing = slot.catch(() => undefined)
    await slot
    const response = await fetch(`${ADSB_URL}/lat/${lat}/lon/${lon}/dist/${distNm}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'mini-germany-3d (dev)' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`adsb.fi answered HTTP ${response.status}`)
    return (await response.json()) as AdsbRawResponse
  }

  /** The keeper: polls the cover circle on its interval and records what moved. */
  const keep = async (): Promise<void> => {
    const started = Date.now()
    try {
      const data = await fetchCircle(cover)
      const now = Date.now()
      archive.record(skyState, data, now)
      aircraftStateList(skyState, now) // expiry prunes in place
    } catch (error) {
      console.warn(`[aircraft] keeper: ${error instanceof Error ? error.message : String(error)}`)
    }
    // On the interval from poll start to poll start, whatever a poll took
    setTimeout(keep, Math.max(1_000, AIRCRAFT_KEEPER_INTERVAL_MS - (Date.now() - started)))
  }
  const startKeeper = (): void => {
    if (keeperStarted) return
    keeperStarted = true
    if (!coverWithinLimit(cover)) {
      console.warn(`[aircraft] the cover circle (${cover.distNm} nm) is more than adsb.fi answers for – the sky is not recorded`)
      return
    }
    void keep()
  }

  const cityState = (slug: string) => {
    let entry = states.get(slug)
    if (!entry) {
      entry = { state: new Map(), fetchedAt: 0 }
      states.set(slug, entry)
    }
    return entry
  }

  const refresh = async (slug: string): Promise<void> => {
    const city = cityBySlug(slug)!
    const data = await fetchCircle(adsbQuery(city.boundingBox))
    const now = Date.now()
    const entry = cityState(slug)
    mergeAdsbResponse(entry.state, data, now)
    entry.fetchedAt = now
  }

  const handle = async (req: IncomingMessage, res: ServerResponse, next: () => void): Promise<void> => {
    if (!req.url || !req.url.startsWith('/api/aircraft')) {
      next()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    const city = requestedCity(req.url)
    if (!city) {
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Unknown city' }))
      return
    }
    startKeeper()
    const params = new URL(req.url, 'http://localhost').searchParams
    const hour = params.get('hour')
    if (hour !== null) {
      serveArchiveHour(res, AIRCRAFT_ARCHIVE_DIR, city.slug, hour, Number(params.get('from') ?? 0))
      return
    }
    const entry = cityState(city.slug)
    if (Date.now() - entry.fetchedAt > AIRCRAFT_TTL_MS) {
      // Requests arriving in parallel share one upstream call
      let pending = refreshing.get(city.slug)
      if (!pending) {
        pending = refresh(city.slug).finally(() => refreshing.delete(city.slug))
        refreshing.set(city.slug, pending)
      }
      try {
        await pending
      } catch (error) {
        // Stale beats nothing – and an empty state is honest too
        console.warn(`[aircraft] ${city.slug}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const now = Date.now()
    const query = adsbQuery(city.boundingBox)
    const aircraft = aircraftStateList(entry.state, now).filter((a) => withinQuery(a.lat, a.lon, query))
    res.end(JSON.stringify({ timestamp: entry.fetchedAt, servedAt: now, aircraft }))
  }

  return {
    name: 'aircraft-live',
    configureServer(server) {
      server.middlewares.use(handle)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle)
    },
  }
}

/**
 * Dev/preview middleware for /api/webcams: asks Windy's Webcams API for
 * the cameras around the city asked for (?city=<slug>) and answers the
 * ones inside its box, cached for ten minutes – the cameras refresh at
 * that rate. In production api/webcams.php does the same job; the
 * extraction is shared via src/lib/webcams-extract.ts.
 *
 * Needs WINDY_KEY (env or .env, not VITE_-prefixed – the key must never
 * reach the client bundle). Without it the endpoint answers 503 and the
 * app runs without webcams.
 */
function webcamsPlugin(): Plugin {
  const WINDY_URL = 'https://api.windy.com/webcams/api/v3/webcams'
  const CACHE_TTL_MS = 600_000
  const PAGE_SIZE = 50
  const MAX_CAMERAS = 200
  let apiKey = process.env.WINDY_KEY ?? ''
  const cache = new Map<string, { at: number; body: string }>()

  const fetchCity = async (slug: string): Promise<string> => {
    const city = cityBySlug(slug)!
    const { lat, lon, radiusKm } = windyNearby(city.boundingBox)
    const pages: unknown[] = []
    let offset = 0
    let total = Number.POSITIVE_INFINITY
    while (offset < total && offset < MAX_CAMERAS) {
      const url =
        `${WINDY_URL}?nearby=${lat},${lon},${radiusKm}&limit=${PAGE_SIZE}&offset=${offset}` +
        '&include=images,location,urls'
      const response = await fetch(url, { headers: { 'x-windy-api-key': apiKey } })
      if (!response.ok) throw new Error(`Windy answered HTTP ${response.status}`)
      const data = (await response.json()) as { total?: number; webcams?: unknown[] }
      const page = Array.isArray(data.webcams) ? data.webcams : []
      pages.push(...page)
      total = typeof data.total === 'number' ? data.total : pages.length
      if (page.length === 0) break
      offset += PAGE_SIZE
    }
    const webcams = extractWebcams({ webcams: pages }, city.boundingBox, city.webcams.exclude)
    return JSON.stringify({ servedAt: Date.now(), webcams })
  }

  const handle = (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    if (!req.url || !req.url.startsWith('/api/webcams')) {
      next()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    const city = requestedCity(req.url)
    if (!city) {
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Unknown city' }))
      return
    }
    if (!apiKey) {
      res.statusCode = 503
      res.end(JSON.stringify({ error: 'WINDY_KEY is not set - webcams disabled' }))
      return
    }
    const cached = cache.get(city.slug)
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      res.end(cached.body)
      return
    }
    fetchCity(city.slug)
      .then((body) => {
        cache.set(city.slug, { at: Date.now(), body })
        res.end(body)
      })
      .catch((error: unknown) => {
        // Stale beats nothing: the last answer stays good for the pictures
        if (cached) {
          res.end(cached.body)
          return
        }
        res.statusCode = 502
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      })
  }

  return {
    name: 'webcams',
    configResolved(config) {
      apiKey ||= loadEnv(config.mode, config.root, '').WINDY_KEY ?? ''
    },
    configureServer(server) {
      server.middlewares.use(handle)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle)
    },
  }
}

/**
 * Dev/preview middleware for /api/tiles: asks Cesium ion for the address
 * of Google's 3D tiles and hands it to the browser, as api/tiles.php does
 * in production – there with a limit per day and visitor, here without
 * (see the header there for why the token stays on the server).
 *
 * Needs CESIUM_ION_TOKEN (env or .env, not VITE_-prefixed – the token
 * must never reach the client bundle). Without it the endpoint answers
 * 503 and the app opens on the flat map.
 */
function tilesPlugin(): Plugin {
  const ION_URL = 'https://api.cesium.com/v1/assets/2275207/endpoint'
  let token = process.env.CESIUM_ION_TOKEN ?? ''

  const askIon = async (): Promise<string> => {
    const response = await fetch(ION_URL, {
      // The token is locked to the site, and ion checks this header
      headers: { Authorization: `Bearer ${token}`, Referer: 'https://minigermany3d.com/' },
    })
    if (!response.ok) throw new Error(`Cesium ion answered HTTP ${response.status}`)
    const data = (await response.json()) as { options: { url: string }; attributions?: unknown[] }
    return JSON.stringify({ url: data.options.url, attributions: data.attributions ?? [] })
  }

  const handle = (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    if (!req.url || !req.url.startsWith('/api/tiles')) {
      next()
      return
    }
    const answer = (status: number, body: string): void => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(body)
    }
    if (req.method !== 'POST') {
      answer(405, JSON.stringify({ error: 'POST only' }))
      return
    }
    if (!token) {
      answer(503, JSON.stringify({ error: 'CESIUM_ION_TOKEN is not set - no 3D tiles' }))
      return
    }
    askIon()
      .then((body) => answer(200, body))
      .catch((error: unknown) =>
        answer(502, JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
      )
  }

  return {
    name: 'tiles',
    configResolved(config) {
      token ||= loadEnv(config.mode, config.root, '').CESIUM_ION_TOKEN ?? ''
    },
    configureServer(server) {
      server.middlewares.use(handle)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handle)
    },
  }
}

/** A page as src/lib/site-pages.ts describes it – what the plugin needs of it. */
interface StaticPage {
  /** Where it is served: `/`, `/en/`, `/kiel/`, `/en/kiel/`. */
  path: string
}

/**
 * What src/lib/site-pages.ts exports, as far as the plugin uses it.
 * Typed here rather than imported: that module speaks the app's `@/`
 * aliases and loads the cities the way the app does, which the config's
 * own tsconfig does not resolve – so it runs through Vite's module
 * runner, where the aliases hold.
 */
interface SitePagesModule {
  allPages(): Promise<StaticPage[]>
  pageFor(pathname: string): Promise<StaticPage | null>
  applyPage(html: string, page: StaticPage): string
  sitemap(pages: readonly StaticPage[]): string
}

/**
 * The pages under the map: after the build, an index.html per city and
 * language – `/berlin/`, `/en/berlin/`, and the front door at `/` and
 * `/en/` – each the built index.html with the page's title, description
 * and link previews in its head and the city as plain HTML under the
 * app's root (see src/lib/site-pages.ts for what, src/lib/site-path.ts
 * for where), plus the sitemap. In dev the same page goes into the
 * index.html served for the path, so what a crawler would see is a
 * reload away.
 *
 * Both run src/lib/site-pages.ts through Vite's module runner – the dev
 * server's own SSR environment, or one made for the build's last step
 * and closed after it. Measured: every city's data loaded and
 * profiled in under a second, ~200 MB of heap.
 */
function prerenderPlugin(): Plugin {
  let root = ''
  let outDir = ''
  let isBuild = false
  let devPages: Promise<SitePagesModule> | null = null

  const load = (environment: DevEnvironment): Promise<SitePagesModule> =>
    createServerModuleRunner(environment).import('/src/lib/site-pages.ts') as Promise<SitePagesModule>

  return {
    name: 'prerender',
    configResolved(config) {
      root = config.root
      outDir = resolve(config.root, config.build.outDir)
      isBuild = config.command === 'build'
    },
    configureServer(server) {
      devPages = load(server.environments.ssr)
    },
    transformIndexHtml: {
      order: 'pre',
      async handler(html, ctx) {
        // The build's pages are written in closeBundle, from the built file
        if (!ctx.server || !devPages) return html
        const pages = await devPages
        const page = await pages.pageFor(new URL(ctx.originalUrl ?? '/', 'http://localhost').pathname)
        return page ? pages.applyPage(html, page) : html
      },
    },
    async closeBundle() {
      if (!isBuild) return
      // No config file: the app's plugins have nothing to do here, and
      // the alias is all the module graph needs.
      const server = await createServer({
        root,
        configFile: false,
        appType: 'custom',
        logLevel: 'error',
        resolve: { alias: { '@': join(root, 'src') } },
        server: { middlewareMode: true, hmr: false, watch: null },
        optimizeDeps: { noDiscovery: true, include: [] },
      })
      try {
        const pages = await load(server.environments.ssr)
        const html = readFileSync(join(outDir, 'index.html'), 'utf8')
        const all = await pages.allPages()
        for (const page of all) {
          mkdirSync(join(outDir, page.path), { recursive: true })
          writeFileSync(join(outDir, page.path, 'index.html'), pages.applyPage(html, page))
        }
        writeFileSync(join(outDir, 'sitemap.xml'), pages.sitemap(all))
        console.info(`prerendered ${all.length} pages and the sitemap into ${outDir}`)
      } finally {
        await server.close()
      }
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    gtfsRealtimeFilterPlugin(),
    aisLivePlugin(),
    aircraftPlugin(),
    webcamsPlugin(),
    tilesPlugin(),
    prerenderPlugin(),
  ],
  define: {
    CESIUM_BASE_URL: JSON.stringify('/cesium'),
    __BUILD_ID__: JSON.stringify(new Date().toISOString()),
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    chunkSizeWarningLimit: 6000,
    rollupOptions: {
      output: {
        // Cesium (~5 MB) and each city's data change on different
        // cadences than the app code – separate chunks keep them cacheable
        // across deploys and let the browser download them in parallel.
        manualChunks(id: string) {
          // The `cesium` package is a re-export shell – the code lives in
          // the @cesium/core (split off in 1.146), @cesium/engine and
          // @cesium/widgets packages.
          if (id.includes('node_modules/cesium/') || id.includes('node_modules/@cesium/')) {
            return 'cesium'
          }
          // One lazy chunk per city for its generated data. Not city.json:
          // the definitions are imported eagerly by the registry, and
          // putting them in here would drag every city's data along.
          const city = id.match(/src\/cities\/([^/]+)\/(network|schedule|street-lamps)\.json$/)
          if (city) return `city-${city[1]}`
        },
      },
    },
  },
  test: {
    // Node by default: only the component tests need a DOM, and jsdom
    // costs ~0.7 s per file on the CI runner – 62 s of a 217 s run when
    // every one of the 85 files got one. A test that renders declares
    // `// @vitest-environment jsdom` in its first line.
    environment: 'node',
    // Vitest 4 keeps a core for its main thread and runs the files on the
    // rest (default: cpus − 1) – on the 2-vCPU runner a private repository
    // gets, one file after another. The main thread mostly waits, so CI
    // runs a worker per core: four on the public repository's runner.
    // Locally the default (all cores but one) stands.
    maxWorkers: process.env.CI ? availableParallelism() : undefined,
    // Vitest's 5 s are too close for the runner: the App tests that render
    // twice take half a second locally and took 2.4 to 3.8 s in CI from one
    // run to the next, on the same code – and 5.4 s on 24 December 2026,
    // which kept a push from being deployed.
    testTimeout: 15_000,
    globals: true,
    setupFiles: ['tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    css: false,
  },
})
