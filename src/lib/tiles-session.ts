/**
 * The session Google's 3D tiles are loaded with: the tileset's address
 * and the credits it has to be shown with, handed out by /api/tiles
 * (server/api/tiles.php, the dev middleware in vite.config.ts). The
 * endpoint keeps the Cesium ion token and counts what it hands out –
 * the free plan has 1000 sessions a month, and the token in the bundle
 * was used for 6729 in one day.
 *
 * One session per page load: every tileset the map builds after the
 * first – a city switch, a tree rebuild, the way back from the flat map
 * – takes the one already there, as Cesium's own helper did with ion's
 * answer. A request that failed is forgotten, so the next one asks again.
 */

/** How long the notice stands that the flat map took over (App.tsx): two sentences, read once. */
export const TILES_NOTICE_DURATION_MS = 10_000

export interface TilesSession {
  /** Google's root tileset, key included. */
  url: string
  /** ion's credits; one that must not collapse belongs on the screen. */
  attributions: { html: string; collapsible?: boolean }[]
}

/** No session: the day's are used up ('limit'), or anything else went wrong. */
export class TilesSessionError extends Error {
  constructor(
    readonly reason: 'limit' | 'failed',
    message: string,
  ) {
    super(message)
    this.name = 'TilesSessionError'
  }
}

async function fetchSession(): Promise<TilesSession> {
  const response = await fetch('/api/tiles', { method: 'POST' })
  if (!response.ok) {
    throw new TilesSessionError(
      response.status === 429 ? 'limit' : 'failed',
      `/api/tiles answered HTTP ${response.status}`,
    )
  }
  return (await response.json()) as TilesSession
}

let session: Promise<TilesSession> | null = null

/** The page's session, asked for the first time it is needed. */
export function tilesSession(): Promise<TilesSession> {
  if (session === null) {
    const asked = fetchSession()
    session = asked
    asked.catch(() => {
      if (session === asked) session = null
    })
  }
  return session
}
