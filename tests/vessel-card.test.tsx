// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VesselCard } from '@/components/VesselCard'
import type { AisVessel } from '@/lib/ais-extract'
import { formatFixAge, navStatusKey, vesselTypeKey } from '@/lib/vessel-info'
import { offThePhone, onAPhone } from './phone'

/**
 * The card for a clicked AIS ship. Everything it shows is optional in the
 * AIS itself – static reports arrive every six minutes and small craft
 * often send none – so the interesting cases are the missing ones.
 */

afterEach(() => {
  cleanup()
  offThePhone()
})

const NOW = 1_800_000_000_000

function vessel(overrides: Partial<AisVessel> = {}): AisVessel {
  return {
    mmsi: 211222290,
    name: 'DENEB',
    lat: 54.0982,
    lon: 12.106,
    sogKn: 8.4,
    cogDeg: 90,
    headingDeg: 92,
    lastCourseDeg: null,
    navStatus: 0,
    typeCode: 70,
    lengthM: 52,
    widthM: 12,
    draughtM: 3.5,
    positionAt: NOW - 30_000,
    track: [],
    ...overrides,
  }
}

function show(v: AisVessel, props: Partial<Parameters<typeof VesselCard>[0]> = {}) {
  const onToggleFollow = vi.fn()
  const onClose = vi.fn()
  render(
    <VesselCard
      vessel={v}
      nowMs={NOW}
      following={false}
      onToggleFollow={onToggleFollow}
      onClose={onClose}
      {...props}
    />,
  )
  return { onToggleFollow, onClose }
}

describe('VesselCard', () => {
  it('says of an anonymous ship that she is one and why, not EuRIS’s number', () => {
    show(vessel({ mmsi: 746886, name: '', typeCode: 0, draughtM: null }))
    expect(screen.getByTestId('vessel-name')).toHaveTextContent('Anonymous ship')
    expect(screen.getByTestId('vessel-anonymous')).toHaveTextContent('EuRIS')
    expect(screen.getByTestId('vessel-card')).not.toHaveTextContent('746886')
    for (const id of ['vessel-mmsi', 'vessel-type', 'vessel-draught']) {
      expect(screen.queryByTestId(id)).toBeNull()
    }
    expect(screen.getByTestId('vessel-dimensions')).toHaveTextContent('52 × 12 m')
  })

  it('shows what the ship reports about herself', () => {
    show(vessel())
    expect(screen.getByTestId('vessel-name')).toHaveTextContent('DENEB')
    expect(screen.getByTestId('vessel-status')).toHaveTextContent('Under way using engine')
    expect(screen.getByTestId('vessel-speed')).toHaveTextContent('8.4 kn')
    expect(screen.getByTestId('vessel-type')).toHaveTextContent('Cargo ship')
    expect(screen.getByTestId('vessel-dimensions')).toHaveTextContent('52 × 12 m')
    expect(screen.getByTestId('vessel-draught')).toHaveTextContent('3.5 m')
    expect(screen.getByTestId('vessel-mmsi')).toHaveTextContent('211222290')
  })

  it('falls back to the MMSI while no static report has named her', () => {
    show(vessel({ name: '' }))
    expect(screen.getByTestId('vessel-name')).toHaveTextContent('211222290')
  })

  it('survives a field the server never sent at all', () => {
    // Not hypothetical: the state file outlives deploys, so records
    // written before a field existed reach the browser without the key.
    // `undefined` slips past a `=== null` guard and throws on .toFixed,
    // which took the whole view down in production. The client normalizes
    // now (see ais.ts), but the card must not be the thing that decides it.
    const partial = vessel()
    delete (partial as Partial<AisVessel>).draughtM
    delete (partial as Partial<AisVessel>).sogKn
    expect(() => show(partial)).not.toThrow()
    expect(screen.getByTestId('vessel-draught')).toHaveTextContent('not reported')
    expect(screen.getByTestId('vessel-speed')).toHaveTextContent('not reported')
  })

  it('says a field is unreported instead of inventing a zero', () => {
    show(vessel({ typeCode: 0, lengthM: null, widthM: null, draughtM: null, sogKn: null, navStatus: null }))
    expect(screen.getByTestId('vessel-type')).toHaveTextContent('unknown')
    expect(screen.getByTestId('vessel-dimensions')).toHaveTextContent('not reported')
    expect(screen.getByTestId('vessel-draught')).toHaveTextContent('not reported')
    expect(screen.getByTestId('vessel-speed')).toHaveTextContent('not reported')
    expect(screen.getByTestId('vessel-status')).toHaveTextContent('unknown')
  })

  it('reads a lying ship as stopped, not as drifting at 0.1 kn', () => {
    show(vessel({ sogKn: 0.1, navStatus: 5 }))
    expect(screen.getByTestId('vessel-speed')).toHaveTextContent('0 kn')
    expect(screen.getByTestId('vessel-status')).toHaveTextContent('Moored')
  })

  it('says live, with the pulse, for a ship from the poll', () => {
    show(vessel())
    expect(screen.getByText('Live from AIS')).toBeInTheDocument()
    expect(document.querySelector('.animate-pulse')).not.toBeNull()
  })

  it('says recorded, without the pulse, for a ship replayed from the archive', () => {
    // The pulse means "live" everywhere on the map – a replayed ship is
    // a fact of the past, and her fix age is measured on the clock that
    // replays her, not on the wall clock.
    show(vessel({ positionAt: NOW - 120_000 }), { recorded: true, nowMs: NOW })
    expect(screen.getByText('Recorded from AIS')).toBeInTheDocument()
    expect(screen.queryByText('Live from AIS')).not.toBeInTheDocument()
    expect(document.querySelector('.animate-pulse')).toBeNull()
    expect(screen.getByText(/last update 2 min ago/)).toBeInTheDocument()
  })

  it('offers the follow button and reports the click', () => {
    const { onToggleFollow } = show(vessel())
    fireEvent.click(screen.getByRole('button', { name: 'Follow vessel' }))
    expect(onToggleFollow).toHaveBeenCalledOnce()
  })

  it('offers to stop following while the camera is chasing', () => {
    show(vessel(), { following: true })
    expect(screen.getByRole('button', { name: 'Stop following' })).toBeInTheDocument()
  })

  it('closes on the close button', () => {
    const { onClose } = show(vessel())
    fireEvent.click(screen.getByRole('button', { name: 'Close selection' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('offers no fold on a desktop, where the card stands beside the map', () => {
    show(vessel())
    expect(screen.queryByRole('button', { name: 'Collapse card' })).toBeNull()
  })

  it('folds to its head on a phone, the follow going into the head with it', () => {
    // The panel's fold button, beside the close button (CardHead): on a
    // phone the card is a sheet over the harbour, and folded it leaves
    // the ship's name and the follow – an icon button in the head there,
    // first in the corner's row – and nothing else. Opens unfolded.
    onAPhone()
    const { onToggleFollow } = show(vessel())
    const head = within(document.querySelector<HTMLElement>('[data-slot="card-header"]')!)
    const body = within(document.querySelector<HTMLElement>('[data-slot="card-content"]')!)
    expect(head.getByRole('button', { name: 'Follow vessel' })).toHaveAttribute('aria-pressed', 'false')
    expect(head.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Follow vessel',
      'Collapse card',
      'Close selection',
    ])
    expect(body.queryByRole('button', { name: 'Follow vessel' })).toBeNull()
    const fold = screen.getByRole('button', { name: 'Collapse card' })
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(fold)
    expect(screen.getByTestId('vessel-name')).toHaveTextContent('DENEB')
    expect(screen.queryByTestId('vessel-speed')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Follow vessel' }))
    expect(onToggleFollow).toHaveBeenCalledOnce()
    const unfold = screen.getByRole('button', { name: 'Expand card' })
    expect(unfold).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(unfold)
    expect(screen.getByTestId('vessel-speed')).toHaveTextContent('8.4 kn')
    expect(screen.getByRole('button', { name: 'Collapse card' })).toBeInTheDocument()
  })

  it('shows the follow pressed in the head while the camera is chasing', () => {
    onAPhone()
    show(vessel(), { following: true })
    const stop = screen.getByRole('button', { name: 'Stop following' })
    expect(stop).toHaveAttribute('aria-pressed', 'true')
    expect(stop.closest('[data-slot="card-header"]')).not.toBeNull()
  })
})

describe('vessel-info', () => {
  it('names the AIS type groups and their special craft', () => {
    expect(vesselTypeKey(70)).toBe('vesselType.cargo')
    expect(vesselTypeKey(60)).toBe('vesselType.passenger')
    expect(vesselTypeKey(80)).toBe('vesselType.tanker')
    expect(vesselTypeKey(52)).toBe('vesselType.tug')
    // The 5x group is a grab bag – the harbor's own craft are named
    expect(vesselTypeKey(50)).toBe('vesselType.pilot')
    expect(vesselTypeKey(51)).toBe('vesselType.searchRescue')
    // 3x is not a group at all but a list of individual craft
    expect(vesselTypeKey(30)).toBe('vesselType.fishing')
    expect(vesselTypeKey(36)).toBe('vesselType.sailing')
    expect(vesselTypeKey(37)).toBe('vesselType.pleasure')
    // The codes ITU-R M.1371-6 (2026) spells out
    expect(vesselTypeKey(76)).toBe('vesselType.containerShip')
    expect(vesselTypeKey(75)).toBe('vesselType.bulkCarrier')
    expect(vesselTypeKey(77)).toBe('vesselType.roro')
    expect(vesselTypeKey(78)).toBe('vesselType.landingCraft')
    expect(vesselTypeKey(67)).toBe('vesselType.excursion')
    expect(vesselTypeKey(66)).toBe('vesselType.ferry')
    expect(vesselTypeKey(65)).toBe('vesselType.cruise')
    expect(vesselTypeKey(38)).toBe('vesselType.trawler')
    expect(vesselTypeKey(39)).toBe('vesselType.patrol')
    expect(vesselTypeKey(86)).toBe('vesselType.tugAndBarge')
    expect(vesselTypeKey(4)).toBe('vesselType.specialPurpose') // ice breaker
    expect(vesselTypeKey(14)).toBe('vesselType.support')
    // The coarse codes still keep their group labels
    expect(vesselTypeKey(71)).toBe('vesselType.cargo')
    expect(vesselTypeKey(79)).toBe('vesselType.cargo')
    expect(vesselTypeKey(69)).toBe('vesselType.passenger')
    // 0 is "not available", not a type
    expect(vesselTypeKey(0)).toBeNull()
  })

  it('maps only the navigational statuses the standard defines', () => {
    expect(navStatusKey(0)).toBe('navStatus.0')
    expect(navStatusKey(5)).toBe('navStatus.5')
    expect(navStatusKey(null)).toBeNull()
    // 9, 10 and 13 are reserved – an unknown code must not read as a guess
    expect(navStatusKey(9)).toBeNull()
    expect(navStatusKey(13)).toBeNull()
  })

  it('gives the fix age in the unit that reads well', () => {
    expect(formatFixAge(NOW - 20_000, NOW)).toBe('last update 20 s ago')
    expect(formatFixAge(NOW - 240_000, NOW)).toBe('last update 4 min ago')
    // A clock that runs backwards must not produce a negative age
    expect(formatFixAge(NOW + 5_000, NOW)).toBe('last update 0 s ago')
  })
})
