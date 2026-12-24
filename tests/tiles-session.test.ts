import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SESSION = { url: 'https://tile.googleapis.com/v1/3dtiles/root.json?key=k', attributions: [] }

describe('the session for the 3D tiles', () => {
  const fetchMock = vi.fn()
  let tilesSession: typeof import('@/lib/tiles-session').tilesSession

  beforeEach(async () => {
    vi.resetModules()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    ;({ tilesSession } = await import('@/lib/tiles-session'))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('is asked for once per page, however many tilesets are built', async () => {
    fetchMock.mockImplementation(async () => Response.json(SESSION))
    expect(await Promise.all([tilesSession(), tilesSession()])).toEqual([SESSION, SESSION])
    expect(await tilesSession()).toEqual(SESSION)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/api/tiles', { method: 'POST' })
  })

  it('tells the limit from a failure, and asks again after either', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 429 }))
    await expect(tilesSession()).rejects.toMatchObject({ reason: 'limit' })
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 502 }))
    await expect(tilesSession()).rejects.toMatchObject({ reason: 'failed' })
    fetchMock.mockResolvedValueOnce(Response.json(SESSION))
    expect(await tilesSession()).toEqual(SESSION)
  })
})
