import { describe, it, expect, beforeEach, vi } from 'vitest'
import { initRotation, __resetRotationForTest } from './rotation'
import type { RotationClient } from './types'
import {
  rotationsfilmSrc,
  rotationsfilmPa,
  skapaByteStyrning,
  LADD_MS,
  SLUT_MARGINAL_MS,
  DEFAULT_DURATION_S,
  TONA_MS,
} from './rotationsfilm'

/** Fejk-broker (som i rotation.test.ts). */
function fakeClient() {
  const handlers: Record<string, ((...a: unknown[]) => void)[]> = {}
  const client: RotationClient = {
    publish: () => undefined,
    subscribe: () => undefined,
    on: (ev: string, cb: (...a: never[]) => void) => {
      ;(handlers[ev] ??= []).push(cb as (...a: unknown[]) => void)
    },
  }
  const deliver = (topic: string, payload: object) =>
    handlers.message?.forEach((cb) => cb(topic, { toString: () => JSON.stringify(payload) }))
  return { client, deliver }
}
const grp = (round: number, g: number | null, sid: string | null = 's1') => ({ session_id: sid, round, group: g, members: [] })

describe('rotationen: bytet (state.byte)', () => {
  beforeEach(() => {
    __resetRotationForTest()
    try {
      localStorage.clear()
    } catch {
      /* ingen localStorage */
    }
  })

  it('första rundan är inget byte; nästa runda efter lek är det', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: 3, enabled: true, mqttUrl: '' }, f.client)
    expect(r.state.station).toBe(3)
    f.deliver('station3/group', grp(1, 3))
    expect(r.state.phase).toBe('group')
    expect(r.state.byte).toBeNull()
    r.begin()
    r.markSkarp()
    r.finishSkarp()
    expect(r.state.phase).toBe('lek')
    f.deliver('station3/group', grp(2, 2))
    expect(r.state.phase).toBe('group') // gruppskärmen ligger redo under filmen
    expect(r.state.byte).toEqual({ station: 3, round: 2, fran: 1 })
    r.byteKlar()
    expect(r.state.byte).toBeNull()
    expect(r.state.phase).toBe('group')
  })

  it('byte även när regi tvingar fram nästa runda medan stationen kör', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: 1, enabled: true, mqttUrl: '' }, f.client)
    f.deliver('station1/group', grp(1, 1))
    r.begin()
    f.deliver('station1/group', grp(2, 4))
    expect(r.state.byte).toEqual({ station: 1, round: 2, fran: 1 })
  })

  it('ingen film efter omstart (ingen tidigare runda), vid samma runda igen eller vid reset', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: 4, enabled: true, mqttUrl: '' }, f.client)
    f.deliver('station4/group', grp(3, 4)) // omladdad mitt i rotationen: retained runda 3
    expect(r.state.byte).toBeNull()
    f.deliver('station4/group', grp(4, 3))
    expect(r.state.byte).toEqual({ station: 4, round: 4, fran: 3 })
    f.deliver('station4/group', grp(4, 3)) // retained igen (återanslutning) → rör inte bytet
    expect(r.state.byte).toEqual({ station: 4, round: 4, fran: 3 })
    f.deliver('station4/group', grp(0, null, null)) // regi reset
    expect(r.state.byte).toBeNull()
    expect(r.state.phase).toBe('waiting')
  })

  it('touch på gruppskärmen (begin) avslutar bytet', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: 2, enabled: true, mqttUrl: '', side: 'B' }, f.client)
    f.deliver('station2/group', grp(1, 4))
    f.deliver('station2/group', grp(2, 3))
    expect(r.state.byte).not.toBeNull()
    r.begin()
    expect(r.state.byte).toBeNull()
    expect(r.state.phase).toBe('running')
  })
})

describe('rotationsfilmen: adress och på/av', () => {
  it('bygger regis paketadress', () => {
    expect(rotationsfilmSrc('http://regi:8090/', 2, 3)).toBe('http://regi:8090/film/rotation/skarm.html?station=2&round=3&vanta')
    expect(rotationsfilmSrc('http://regi:8090', 4, 2, false)).toBe('http://regi:8090/film/rotation/skarm.html?station=4&round=2')
  })
  it('på som default, ?rotfilm=0 stänger av', () => {
    expect(rotationsfilmPa('')).toBe(true)
    expect(rotationsfilmPa('?rotfilm=0')).toBe(false)
    expect(rotationsfilmPa('?lek=1&rotfilm=1')).toBe(true)
  })
})

describe('rotationsfilmen: styrningen (fallback = gruppskärmen)', () => {
  beforeEach(() => vi.useFakeTimers())
  const ny = () => {
    const post = vi.fn()
    const klar = vi.fn()
    return { post, klar, s: skapaByteStyrning({ post, klar }) }
  }
  const SRC = 'http://regi:8090/film/rotation/skarm.html?station=1&round=2&vanta'

  it('förladdad film startar direkt vid bytet och släpps vid slut', () => {
    const { post, klar, s } = ny()
    s.forladda(SRC)
    expect(s.state).toMatchObject({ lage: 'forladdar', src: SRC, synlig: false })
    s.meddelande({ type: 'rotationsfilm:laddad', duration: 8 })
    expect(s.state.synlig).toBe(false) // laddad men ingen byte än: dold
    s.starta(SRC)
    expect(s.state).toMatchObject({ lage: 'spelar', synlig: true })
    expect(post).toHaveBeenCalledWith({ type: 'rotationsfilm:start' })
    s.meddelande({ type: 'rotationsfilm:slut' })
    expect(s.state).toMatchObject({ lage: 'av', src: SRC, synlig: false }) // tonar ut över gruppskärmen
    expect(klar).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(TONA_MS)
    expect(s.state.src).toBe('') // iframen borta efter uttoningen
  })

  it('inte förladdad: syns först när filmen står redo', () => {
    const { post, klar, s } = ny()
    s.starta(SRC)
    expect(s.state).toMatchObject({ lage: 'vantar', src: SRC, synlig: false })
    vi.advanceTimersByTime(LADD_MS - 100)
    s.meddelande({ type: 'rotationsfilm:laddad', duration: 8 })
    expect(s.state).toMatchObject({ lage: 'spelar', synlig: true })
    expect(post).toHaveBeenCalledTimes(1)
    expect(klar).not.toHaveBeenCalled()
  })

  it('paketet saknas / regi svarar inte: aldrig synlig, gruppskärmen efter LADD_MS', () => {
    const { post, klar, s } = ny()
    s.forladda(SRC) // 404-sidan laddas dolt och säger aldrig 'laddad'
    s.starta(SRC)
    expect(s.state.synlig).toBe(false)
    vi.advanceTimersByTime(LADD_MS)
    expect(s.state).toMatchObject({ lage: 'av', src: '', synlig: false })
    expect(post).not.toHaveBeenCalled()
    expect(klar).toHaveBeenCalledTimes(1)
  })

  it('kommer inget slut-meddelande släpps overlayen efter filmens längd + marginal', () => {
    const { klar, s } = ny()
    s.forladda(SRC)
    s.meddelande({ type: 'rotationsfilm:laddad' })
    s.starta(SRC)
    vi.advanceTimersByTime(DEFAULT_DURATION_S * 1000 + SLUT_MARGINAL_MS - 1)
    expect(s.state.synlig).toBe(true)
    vi.advanceTimersByTime(1)
    expect(s.state.synlig).toBe(false)
    expect(klar).toHaveBeenCalledTimes(1)
  })

  it('ny förladdning under uttoningen behålls (rensningen avbryts)', () => {
    const { s } = ny()
    s.forladda(SRC)
    s.meddelande({ type: 'rotationsfilm:laddad' })
    s.starta(SRC)
    s.stopp()
    const nasta = SRC.replace('round=2', 'round=3')
    s.forladda(nasta)
    vi.advanceTimersByTime(TONA_MS * 2)
    expect(s.state).toMatchObject({ lage: 'forladdar', src: nasta })
  })

  it('förladdning för fel runda byts mot rätt film vid bytet', () => {
    const { post, s } = ny()
    s.forladda(SRC)
    s.meddelande({ type: 'rotationsfilm:laddad' })
    const annan = SRC.replace('round=2', 'round=3')
    s.starta(annan)
    expect(s.state).toMatchObject({ lage: 'vantar', src: annan, laddad: false, synlig: false })
    expect(post).not.toHaveBeenCalled()
  })

  it('släpp förladdningen utan att meddela rotationen; ignorera laddad när av', () => {
    const { klar, s } = ny()
    s.forladda(SRC)
    s.slappForladdning()
    expect(s.state).toMatchObject({ lage: 'av', src: '' })
    s.meddelande({ type: 'rotationsfilm:laddad' })
    expect(s.state.laddad).toBe(false)
    s.stopp()
    expect(klar).not.toHaveBeenCalled()
  })
})
