import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initLjus, useLjus, __resetLjusForTest, type LjusClient } from './stationLjus'
import { lageFranRotation, medSaHarBlevDet, lageLook, regiLook, sidaForSegment, FARG, REGI_FORE, SIDFARG, VALVDIM, VALVFARG } from './kanon'

type Msg = { topic: string; payload: any; retain: boolean }

function fakeClient() {
  const sent: Msg[] = []
  const handlers: Record<string, (...a: any[]) => void> = {}
  const subs: string[] = []
  const c: LjusClient = {
    publish: (topic, payload, o) => sent.push({ topic, payload: JSON.parse(payload), retain: !!o?.retain }),
    subscribe: (t) => subs.push(t),
    on: (ev: string, cb: any) => {
      handlers[ev] = cb
    },
  }
  return {
    c,
    sent,
    subs,
    connect: () => handlers.connect?.(),
    msg: (topic: string, obj: object) => handlers.message?.(topic, { toString: () => JSON.stringify(obj) }),
  }
}

const SEG = { A: [0, 29] as [number, number], B: [30, 59] as [number, number] }

describe('station-kit/ljus', () => {
  beforeEach(() => {
    __resetLjusForTest()
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })
  afterEach(() => vi.useRealTimers())

  it('publicerar hela basen retained på station<N>/underglow vid connect (följer regi utanför rotationen)', () => {
    const f = fakeClient()
    initLjus({ stationN: 3, enabled: true, mqttUrl: '', valv: 'forskning', segment: SEG }, f.c)
    expect(f.subs).toContain('regi/phase')
    f.connect()
    f.msg('regi/phase', { phase: 'reveal' })
    const last = f.sent.filter((m) => m.topic === 'station3/underglow').at(-1)!
    expect(last.retain).toBe(true)
    expect(last.payload.segments).toEqual([
      { id: 'A', from: 0, to: 29, color: FARG.stal, effekt: 'static' },
      { id: 'B', from: 30, to: 59, color: FARG.stal, effekt: 'static' },
    ])
  })

  it('stationens läge går före regi, och publicerar bara vid ändring', () => {
    const f = fakeClient()
    const l = initLjus({ stationN: 1, enabled: true, mqttUrl: '', valv: 'diplomat', segment: SEG }, f.c)
    f.connect()
    l.lage('tutorial')
    l.lage('tutorial')
    const ug = f.sent.filter((m) => m.topic === 'station1/underglow')
    expect(ug.at(-1)!.payload.segments[0]).toMatchObject({ color: FARG.sidaA, effekt: 'static' })
    expect(ug.filter((m) => m.payload.lage === 'tutorial')).toHaveLength(1)
  })

  it('tutorial (intro/instruktioner/övning) lyser i SIDFÄRGERNA, aldrig blått; skarp byter till orange (Josef 2026-11-30)', () => {
    expect(lageLook('tutorial', 'A')).toEqual({ color: FARG.sidaA, effekt: 'static' })
    expect(lageLook('tutorial', 'A.lur2')).toEqual({ color: FARG.sidaA, effekt: 'static' })
    expect(lageLook('tutorial', 'B')).toEqual({ color: FARG.sidaB, effekt: 'static' })
    expect(lageLook('tutorial', 'puls')).toEqual({ color: FARG.sidaA, effekt: 'static' })
    expect(lageLook('tutorial', 'gyro')).toEqual({ color: FARG.sidaB, effekt: 'static' })
    expect(lageLook('tutorial', 'falt.1a')).toEqual({ color: FARG.amberDim, effekt: 'static' })
    for (const id of ['A', 'B', 'valdi', 'falt.2b']) {
      expect(lageLook('tutorial', id).color).not.toBe(FARG.tutorial)
      expect(lageLook('startsida', id).color).not.toBe(FARG.tutorial)
    }
    expect(lageLook('skarp', 'A')).toEqual({ color: FARG.skarp, effekt: 'static' })
  })

  it('trailern går före stationens läge (dämpad amber fast), sedan tillbaka', () => {
    const f = fakeClient()
    const l = initLjus({ stationN: 3, enabled: true, mqttUrl: '', valv: 'forskning', segment: SEG }, f.c)
    f.connect()
    l.lage('startsida')
    f.msg('regi/phase', { phase: 'trailer' })
    const a = () => f.sent.filter((m) => m.topic === 'station3/underglow').at(-1)!.payload.segments[0]
    expect(a()).toMatchObject({ color: FARG.amberDim, effekt: 'static' })
    f.msg('regi/phase', { phase: 'rotation' })
    expect(a()).toMatchObject({ color: SIDFARG.A.led, effekt: 'static' })
  })

  it('VALdi under sorteringen: hjärtslag = amber lub-dub över hela vagnen, dom = valvfärg tills nästa person', () => {
    const f = fakeClient()
    const l = initLjus({ stationN: 3, enabled: true, mqttUrl: '', valv: 'forskning', segment: SEG }, f.c)
    f.connect()
    expect(f.subs).toContain('station3/valdi')
    f.msg('station3/valdi', { lage: 'hjarta' })
    expect(f.sent.filter((m) => m.topic === 'station3/feedback')).toHaveLength(0) // inte i sorteringen än
    l.lage('lek')
    f.msg('regi/phase', { phase: 'sortering' })
    expect(f.sent.filter((m) => m.topic === 'station3/underglow').at(-1)!.payload.segments[0]).toMatchObject({ color: FARG.amberDim }) // går före lek/startsida
    f.msg('station3/valdi', { lage: 'hjarta' })
    const fb = f.sent.filter((m) => m.topic === 'station3/feedback').at(-1)!
    expect(fb.retain).toBe(false)
    expect(fb.payload.segments.map((s: { id: string }) => s.id)).toEqual(['A', 'B'])
    expect(fb.payload.segments[0]).toMatchObject({ color: FARG.amber, antal: 2 })
    const bas = () => f.sent.filter((m) => m.topic === 'station3/underglow').at(-1)!.payload.segments
    f.msg('station3/valdi', { lage: 'dom', color: '#ff5a3c' })
    // Domen: basen släckt + 3 blink i valvfärgen (feedback), sedan hela vagnen fast i färgen.
    expect(bas().map((s: { effekt: string }) => s.effekt)).toEqual(['av', 'av'])
    expect(f.sent.filter((m) => m.topic === 'station3/feedback').at(-1)!.payload).toMatchObject({
      gest: 'dom',
      segments: [{ id: 'A', color: '#ff5a3c', tempo: 400, antal: 3 }, { id: 'B' }],
    })
    vi.advanceTimersByTime(1200)
    expect(bas().map((s: { color: string }) => s.color)).toEqual(['#ff5a3c', '#ff5a3c'])
    f.msg('station3/valdi', { lage: 'blixt' })
    expect(bas()[0].color).toBe('#ff5a3c')
    f.msg('station3/valdi', { lage: 'vila' })
    expect(bas()[0]).toMatchObject({ color: FARG.amberDim, effekt: 'static' })
  })

  it('gest = ej retained feedback på rätt segment + kanoniskt ljud', () => {
    const f = fakeClient()
    const spela = vi.fn()
    const l = initLjus({ stationN: 3, enabled: true, mqttUrl: '', valv: 'forskning', segment: SEG, spela }, f.c)
    l.gest('ratt', ['B'])
    const fb = f.sent.find((m) => m.topic === 'station3/feedback')!
    expect(fb.retain).toBe(false)
    expect(fb.payload).toEqual({
      gest: 'ratt',
      segments: [{ id: 'B', from: 30, to: 59, color: FARG.gron, tempo: 300, antal: 2 }],
    })
    expect(spela).toHaveBeenCalledWith('ratt')
  })

  it('prioritet + spärr: lägre gest under en högre ignoreras, högre avbryter', () => {
    const f = fakeClient()
    const l = initLjus({ stationN: 3, enabled: true, mqttUrl: '', valv: 'forskning', segment: SEG }, f.c)
    expect(l.gest('fel', ['B'])).toBe(1)
    expect(l.gest('kvitto', ['B'])).toBe(0) // under fel → ignoreras
    expect(l.gest('kvitto', ['A'])).toBe(1) // annat segment → ok
    vi.advanceTimersByTime(1600)
    expect(l.gest('kvitto', ['B'])).toBe(1) // spärren slut
    expect(l.gest('fel', ['B'])).toBe(1) // högre avbryter
    expect(l.gest('vinst', ['B'])).toBe(1) // utfall avbryter alltid
  })

  it('vinst = blink + varaktig grön bas; forlorarsida = dämpad bas utan blink', () => {
    const f = fakeClient()
    const spela = vi.fn()
    const l = initLjus({ stationN: 1, enabled: true, mqttUrl: '', valv: 'diplomat', segment: SEG, spela }, f.c)
    l.lage('skarp')
    l.utfall('vinst', ['A'])
    l.utfall('forlorarsida', ['B'])
    expect(l.state.bas.A).toEqual({ color: FARG.gron, effekt: 'static' })
    expect(l.state.bas.B).toEqual({ color: FARG.amberDim, effekt: 'static' })
    expect(f.sent.filter((m) => m.topic === 'station1/feedback')).toHaveLength(1)
    expect(spela).toHaveBeenCalledWith('vinst')
    expect(spela).toHaveBeenCalledWith('neutral')
  })

  it('varning påverkar bara segment i skarpt läge', () => {
    const l = initLjus({ stationN: 3, enabled: false, mqttUrl: '', valv: 'forskning', segment: SEG })
    l.lage('skarp', ['A'])
    l.lage('lek', ['B'])
    l.varning(2)
    expect(l.state.bas.A.effekt).toBe('blink')
    expect(l.state.bas.B).toEqual({ color: FARG.lek, effekt: 'puls' })
    l.varning(0)
    expect(l.state.bas.A).toEqual({ color: FARG.skarp, effekt: 'static' })
  })

  it('delad station: bara egna segment på station<N>/underglow/<sida>, ingen ompublicering', () => {
    const f = fakeClient()
    const l = initLjus(
      { stationN: 2, enabled: true, mqttUrl: '', valv: 'teknolog', segment: SEG, egna: ['B'], sida: 'B' },
      f.c,
    )
    f.connect()
    const first = f.sent.at(-1)!
    expect(first.topic).toBe('station2/underglow/B')
    expect(first.payload.ersatt).toBeUndefined()
    expect(first.payload.segments.map((s: any) => s.id)).toEqual(['B'])
    const n = f.sent.length
    vi.advanceTimersByTime(60000)
    expect(f.sent.length).toBe(n)
    l.lage('skarp')
    l.gest('kvitto', ['B'])
    expect(f.sent.slice(n).map((m) => m.topic)).toEqual(['station2/underglow/B', 'station2/feedback'])
    expect(f.sent.some((m) => m.topic === 'station2/underglow')).toBe(false)
  })

  it('följarfönster (skrivare:false) publicerar ingen bas men får skicka gester', () => {
    const f = fakeClient()
    const l = initLjus({ stationN: 1, enabled: true, mqttUrl: '', valv: 'diplomat', segment: SEG, skrivare: false }, f.c)
    f.connect()
    l.lage('skarp')
    l.gest('kvitto', ['B'])
    expect(f.sent.map((m) => m.topic)).toEqual(['station1/feedback'])
  })

  it('station<N>/hitta: hela vagnen i målfärgen i `sekunder`, sedan tillbaka; sekunder 0 släcker', () => {
    const f = fakeClient()
    const l = initLjus({ stationN: 2, enabled: true, mqttUrl: '', valv: 'teknolog', segment: SEG }, f.c)
    expect(f.subs).toContain('station2/hitta')
    f.connect()
    l.lage('lek')
    f.msg('station2/hitta', { valv: 'drift', color: '#e8c020', sekunder: 5, band_id: 'B1' })
    expect(l.state.hitta?.valv).toBe('drift')
    let ug = f.sent.filter((m) => m.topic === 'station2/underglow').at(-1)!
    expect(ug.payload.segments.map((s: any) => s.color)).toEqual(['#e8c020', '#e8c020'])
    vi.advanceTimersByTime(5000)
    expect(l.state.hitta).toBeNull()
    ug = f.sent.filter((m) => m.topic === 'station2/underglow').at(-1)!
    expect(ug.payload.segments[0]).toMatchObject({ color: FARG.lek, effekt: 'puls' })
    f.msg('station2/hitta', { valv: 'drift', color: '#e8c020', sekunder: 5 })
    f.msg('station2/hitta', { valv: 'drift', color: '#e8c020', sekunder: 0 })
    expect(l.state.hitta).toBeNull()
  })

  it('no-op före init', () => {
    const l = useLjus()
    expect(() => {
      l.lage('skarp')
      l.gest('ratt')
      l.varning(1)
    }).not.toThrow()
  })

  it('kanon: rotation → läge och regi → valvfärg', () => {
    expect(lageFranRotation('group', null)).toBe('startsida')
    expect(lageFranRotation('running', 'tutorial')).toBe('tutorial')
    expect(lageFranRotation('running', 'skarp')).toBe('skarp')
    expect(lageFranRotation('lek', 'lek')).toBe('lek')
    expect(lageFranRotation('waiting', null)).toBeNull()
    expect(regiLook('idle', 'drift')).toEqual({ color: FARG.amber, effekt: 'puls' }) // manus §4.1: bärnsten + vågen
    expect(regiLook('klart', 'drift')).toEqual({ color: VALVFARG.drift, effekt: 'puls' }) // tyst slut, inget capstone-spår
    expect(regiLook('rotation', 'drift')).toBeNull()
    expect(regiLook('samling', 'drift')).toEqual({ color: FARG.amberDim, effekt: 'static' }) // Spola tillbaka: filmens spår bär
    expect(regiLook('bron', 'drift')).toEqual({ color: '#000000', effekt: 'av' }) // Löftet: mörker, filmens spår tänder stämplarna
    // SYV-ramen (2026-11-29): filmfaserna runt SYV går före stationens eget läge, som bron/samling.
    expect(REGI_FORE).toEqual(expect.arrayContaining(['syvbro', 'utskrivning']))
    expect(regiLook('syvbro', 'drift')).toEqual({ color: VALVDIM.drift, effekt: 'static' })
    expect(regiLook('utskrivning', 'drift')).toEqual({ color: FARG.amberDim, effekt: 'static' })
    for (const fas of REGI_FORE) expect(regiLook(fas, 'drift')).not.toBeNull()
  })

  it('stationens eget läge (lek) gäller inte i syvbro/utskrivning', () => {
    const f = fakeClient()
    const l = initLjus({ stationN: 1, enabled: true, mqttUrl: '', valv: 'diplomat', segment: SEG }, f.c)
    f.connect()
    l.lage('lek')
    f.msg('regi/phase', { phase: 'utskrivning' })
    const last = f.sent.filter((m) => m.topic === 'station1/underglow').at(-1)!
    expect(last.payload.segments[0]).toMatchObject({ color: FARG.amberDim, effekt: 'static' })
  })

  describe('syv/ut (utskrivningen): kvitto i valvfärgen på skärmens sida, bara egen station', () => {
    const UT = { session_id: 7, valv: 'driften', station: 4, screen: 'B', plats: 1, av: 3 }
    const kvitton = (f: ReturnType<typeof fakeClient>, n: number) =>
      f.sent.filter((m) => m.topic === `station${n}/feedback` && m.payload.gest === 'kvitto')

    it('prenumererar på syv/ut', () => {
      const f = fakeClient()
      initLjus({ stationN: 4, enabled: true, mqttUrl: '', valv: 'drift', segment: SEG }, f.c)
      expect(f.subs).toContain('syv/ut')
    })

    it('egen station: kvitto på sidans segment i valvfärgen; annan station: inget', () => {
      const f = fakeClient()
      initLjus({ stationN: 4, enabled: true, mqttUrl: '', valv: 'drift', segment: SEG }, f.c)
      f.connect()
      f.msg('regi/phase', { phase: 'utskrivning' })
      f.msg('syv/ut', { ...UT, station: 3 })
      expect(kvitton(f, 4)).toHaveLength(0)
      expect(kvitton(f, 3)).toHaveLength(0)
      f.msg('syv/ut', UT)
      expect(kvitton(f, 4).map((m) => m.payload.segments)).toEqual([
        [{ id: 'B', from: 30, to: 59, color: VALVFARG.drift, tempo: 300, antal: 1 }],
      ])
      f.msg('syv/ut', { ...UT, screen: 'A', station: '4' }) // station som sträng räknas också
      expect(kvitton(f, 4).at(-1)!.payload.segments.map((s: any) => s.id)).toEqual(['A'])
      f.msg('syv/ut', { ...UT, screen: undefined }) // ingen sida → hela stationen
      expect(kvitton(f, 4).at(-1)!.payload.segments.map((s: any) => s.id)).toEqual(['A', 'B'])
    })

    it('st4-segmenten: A = puls, B = gyro', () => {
      const f = fakeClient()
      const ST4 = { 'falt.1a': [0, 23], gyro: [24, 45], 'falt.2a': [46, 69], 'falt.2b': [70, 94], puls: [95, 116], 'falt.1b': [117, 140] } as Record<string, [number, number]>
      initLjus({ stationN: 4, enabled: true, mqttUrl: '', valv: 'drift', segment: ST4 }, f.c)
      f.msg('syv/ut', { ...UT, screen: 'A' })
      f.msg('syv/ut', UT)
      expect(kvitton(f, 4).map((m) => m.payload.segments.map((s: any) => s.id))).toEqual([['puls'], ['gyro']])
    })

    it('delad station: bara fönstret med skärmens sida, på sina egna segment (utan delsegment)', () => {
      const SEG2 = { A: [0, 69], 'A.lur1': [0, 22], B: [70, 140], valdi: [141, 164] } as Record<string, [number, number]>
      const a = fakeClient()
      initLjus({ stationN: 2, enabled: true, mqttUrl: '', valv: 'teknolog', segment: SEG2, egna: ['A', 'A.lur1'], sida: 'A' }, a.c)
      a.msg('syv/ut', { ...UT, station: 2, screen: 'B' })
      expect(kvitton(a, 2)).toHaveLength(0)
      a.msg('syv/ut', { ...UT, station: 2, screen: 'A' })
      expect(kvitton(a, 2).map((m) => m.payload.segments)).toEqual([
        [{ id: 'A', from: 0, to: 69, color: VALVFARG.teknolog, tempo: 300, antal: 1 }],
      ])

      __resetLjusForTest()
      const b = fakeClient()
      initLjus({ stationN: 2, enabled: true, mqttUrl: '', valv: 'teknolog', segment: SEG2, egna: ['B', 'valdi'], sida: 'B' }, b.c)
      b.msg('syv/ut', { ...UT, station: 2, screen: 'B' })
      expect(kvitton(b, 2).map((m) => m.payload.segments.map((s: any) => s.id))).toEqual([['B']])
    })

    it('följarfönster (skrivare:false) blinkar inte (ingen dubbelblink)', () => {
      const f = fakeClient()
      initLjus({ stationN: 4, enabled: true, mqttUrl: '', valv: 'drift', segment: SEG, skrivare: false }, f.c)
      f.msg('syv/ut', UT)
      expect(kvitton(f, 4)).toHaveLength(0)
    })
  })

  it('kanon: "Så här blev det" (entrén utfall) → sidorna blinkar i sidfärgerna (Josef 2026-11-28)', () => {
    expect(medSaHarBlevDet('utfall', 'tutorial')).toBe('sidaBlink')
    expect(medSaHarBlevDet('valet', 'tutorial')).toBe('tutorial')
    expect(medSaHarBlevDet('klar', 'skarp')).toBe('skarp')
    expect(medSaHarBlevDet(undefined, null)).toBeNull()
    expect(lageLook('sidaBlink', 'A')).toEqual({ color: FARG.sidaA, effekt: 'blink' })
    expect(lageLook('sidaBlink', 'B')).toEqual({ color: FARG.sidaB, effekt: 'blink' })
    expect(lageLook('sidaBlink', 'falt.1a')).toEqual({ color: FARG.amber, effekt: 'blink' }) // st4 långsidorna
  })
})

describe('station-kit/ljus resultatTid', () => {
  it('minsta visningstid + auto-vidare', async () => {
    vi.useFakeTimers()
    const { useResultatTid } = await import('./resultatTid')
    const onAuto = vi.fn()
    const rt = useResultatTid({ onAuto })
    rt.start()
    expect(rt.kanGaVidare.value).toBe(false)
    vi.advanceTimersByTime(8000)
    expect(rt.kanGaVidare.value).toBe(true)
    vi.advanceTimersByTime(37000)
    expect(onAuto).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })
})

describe('sidfärgerna (spikade 2026-11-19: A varmvitt, B magenta)', () => {
  it('ankomsten (rotation group) färgar sida A varmvitt och sida B magenta; segment utan sida behåller amber chase', () => {
    expect(lageLook('startsida', 'A')).toEqual({ color: SIDFARG.A.led, effekt: 'static' })
    expect(lageLook('startsida', 'B')).toEqual({ color: SIDFARG.B.led, effekt: 'static' })
    expect(lageLook('startsida', 'A.lur').color).toBe(SIDFARG.A.led)
    expect(lageLook('startsida', 'puls').color).toBe(SIDFARG.A.led)
    expect(lageLook('startsida', 'gyro').color).toBe(SIDFARG.B.led)
    expect(lageLook('startsida', 'valdi')).toEqual({ color: FARG.amber, effekt: 'chase' })
    expect(lageLook('startsida', 'falt')).toEqual({ color: FARG.amber, effekt: 'chase' })
    expect(sidaForSegment('Bx')).toBeNull()
  })
  it('skärmfärgerna är varmvitt och magenta', () => {
    expect(SIDFARG.A.skarm).toBe('#fff1d6')
    expect(SIDFARG.B.skarm).toBe('#ff3cc8')
  })
})

describe('farg (egen färg per segment)', () => {
  it('lägger en egen färg ovanpå läget och släpper den med null', async () => {
    const { initLjus, __resetLjusForTest } = await import('./stationLjus')
    __resetLjusForTest()
    const sent: { topic: string; body: string }[] = []
    const client = { publish: (topic: string, body: string) => sent.push({ topic, body }), subscribe() {}, on() {} }
    const l = initLjus({ stationN: 2, enabled: true, mqttUrl: '', valv: 'teknolog', segment: { A: [0, 29], 'A.lur1': [2, 6] } }, client)
    l.lage('skarp')
    l.farg({ color: '#5aa0ff', effekt: 'puls' }, ['A.lur1'])
    let body = JSON.parse(sent.filter((s) => s.topic === 'station2/underglow').at(-1)!.body)
    expect(body.segments.find((s: { id: string }) => s.id === 'A.lur1')).toMatchObject({ color: '#5aa0ff', effekt: 'puls' })
    expect(body.segments.find((s: { id: string }) => s.id === 'A').color).toBe('#ff9500')
    l.farg(null, ['A.lur1'])
    body = JSON.parse(sent.filter((s) => s.topic === 'station2/underglow').at(-1)!.body)
    expect(body.segments.find((s: { id: string }) => s.id === 'A.lur1').color).toBe('#ff9500')
  })
})

describe('fasbäddens spår (reveal-badd, XY-OVERGANG-REVEAL §6.4)', () => {
  beforeEach(() => {
    __resetLjusForTest()
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })
  afterEach(() => vi.useRealTimers())

  const BADD = {
    namn: 'reveal-badd',
    forskjut_ms: 0,
    period_s: 10,
    slut_s: 10,
    rader: [
      { t: 0, mal: 'alla', color: 'stal', effekt: 'static' },
      { t: 2, mal: 'alla', gest: 'kvitto' },
    ],
  }
  const REVEAL = { namn: 'reveal', forskjut_ms: 0, slut_s: 3, rader: [{ t: 0, mal: 'alla', effekt: 'av' }] }

  function starta(startMs: number) {
    const f = fakeClient()
    const hamtat: string[] = []
    initLjus(
      {
        enabled: true, mqttUrl: 'ws://x:9001', stationN: 3, valv: 'forskning', segment: SEG, regiUrl: 'http://x:8090',
        hamtaSpar: async (n) => (hamtat.push(n), n === 'reveal-badd' ? BADD : n === 'reveal' ? REVEAL : null),
        hamtaBadd: async () => ({ fas: 'reveal', start_ms: startMs, period_s: 10 }),
      },
      f.c,
    )
    f.connect()
    return { f, hamtat, kvitton: () => f.sent.filter((m) => m.topic === 'station3/feedback' && m.payload.gest === 'kvitto').length }
  }

  it('loopar i fas med regis ankare, viker för reveal-filmen och tar vid efteråt', async () => {
    const { f, kvitton } = starta(1_000_000 - 1_000) // bädden började 1 s före stationens fasbyte
    f.msg('regi/phase', { phase: 'rotation' })
    f.msg('regi/phase', { phase: 'reveal' })
    await vi.advanceTimersByTimeAsync(1_100) // t = 2,1 s i varvet → kvittot vid 2 s har gått
    expect(useLjus().state.spar?.namn).toBe('reveal-badd')
    expect(kvitton()).toBe(1)
    await vi.advanceTimersByTimeAsync(10_000) // nästa varv
    expect(kvitton()).toBe(2)
    f.msg('reveal/film/start', { start_at_ms: Date.now() })
    await vi.advanceTimersByTimeAsync(10)
    expect(useLjus().state.spar?.namn).toBe('reveal')
    await vi.advanceTimersByTimeAsync(3_100) // filmens spår slut → bädden tillbaka
    expect(useLjus().state.spar?.namn).toBe('reveal-badd')
  })

  it('bron-spåret spelas inte om när filmfasen bron går över i sortering', async () => {
    const { f, hamtat } = starta(1_000_000)
    f.msg('regi/phase', { phase: 'reveal' })
    f.msg('regi/phase', { phase: 'bron' })
    f.msg('regi/phase', { phase: 'sortering' })
    await vi.advanceTimersByTimeAsync(100)
    expect(hamtat.filter((n) => n === 'bron')).toHaveLength(0)
  })

  it('ingen bädd utanför reveal', async () => {
    const { f } = starta(1_000_000)
    f.msg('regi/phase', { phase: 'rotation' })
    f.msg('regi/phase', { phase: 'sortering' })
    await vi.advanceTimersByTimeAsync(100)
    expect(useLjus().state.spar?.namn).not.toBe('reveal-badd')
  })
})
