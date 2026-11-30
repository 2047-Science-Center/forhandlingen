import { describe, it, expect, beforeEach, vi } from 'vitest'
import { initRotation, tagResult, __resetRotationForTest, __setRotationStorageForTest, BORJA_OM } from './rotation'
import type { RotationClient } from './types'

/** Fejk-broker: fångar publiceringar och låter testet leverera meddelanden. */
function fakeClient() {
  const handlers: Record<string, ((...a: unknown[]) => void)[]> = {}
  const published: { topic: string; payload: unknown; retain?: boolean }[] = []
  const client: RotationClient = {
    publish: (topic, payload, opts) => {
      published.push({ topic, payload: JSON.parse(payload), retain: opts?.retain })
    },
    subscribe: () => undefined,
    on: (ev: string, cb: (...a: never[]) => void) => {
      ;(handlers[ev] ??= []).push(cb as (...a: unknown[]) => void)
    },
  }
  const deliver = (topic: string, payload: object) =>
    handlers.message?.forEach((cb) => cb(topic, { toString: () => JSON.stringify(payload) }))
  return { client, published, deliver }
}

const N = 2 // Människa eller maskin: sista position (index 3) i [1, 4, 3, 2]
const group = (round: number, g: number | null, sid: string | null = 's1') => ({
  session_id: sid,
  round,
  group: g,
  members: g ? [{ band_id: `b${g}`, name: `Namn${g}` }] : [],
})

describe('rotation (stationssidan)', () => {
  beforeEach(() => {
    __resetRotationForTest()
    __setRotationStorageForTest(fakeStorage()) // egen tom "sessionStorage" per test (Node 25 har en riktig, delad)
    try {
      localStorage.clear()
    } catch {
      /* ingen localStorage i testmiljön */
    }
  })

  it('är av när enabled=false och tagResult rör inte payloaden', () => {
    const r = initRotation({ stationN: N, enabled: false, mqttUrl: '' })
    expect(r.state.phase).toBe('off')
    expect(r.finishSkarp()).toBe(false)
    expect(tagResult({ grupp: 'x' })).toEqual({ grupp: 'x' })
  })

  it('4 rundor: grupp → touch → skarp → done → lek → nästa grupp', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    expect(r.state.phase).toBe('waiting')
    const facit = [4, 3, 2, 1] // XY-ROTATION.md, kolumn Människa eller maskin (st2)
    facit.forEach((g, i) => {
      const round = i + 1
      f.deliver(`station${N}/group`, group(round, g))
      expect(r.state.phase).toBe('group')
      expect(r.state.group).toBe(g)
      r.begin()
      expect(r.state.phase).toBe('running')
      r.markSkarp()
      expect(tagResult({ grupp: 'x' })).toEqual({ grupp: 'x', round, group: g })
      expect(r.finishSkarp()).toBe(true)
      expect(r.state.phase).toBe('lek')
      const done = f.published.filter((p) => p.topic === `station${N}/done`).at(-1)
      expect(done?.payload).toEqual({ session_id: 's1', round, group: g })
    })
    const modes = f.published.filter((p) => p.topic === `station${N}/mode`)
    expect(modes.map((m) => (m.payload as { mode: string }).mode)).toEqual(
      Array(4).fill(['tutorial', 'skarp', 'lek']).flat(),
    )
    expect(modes.every((m) => m.retain)).toBe(true)
  })

  it('retained samma grupp igen ändrar inte läget; round 0 → waiting', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    f.deliver(`station${N}/group`, group(1, 3))
    r.begin()
    f.deliver(`station${N}/group`, group(1, 3))
    expect(r.state.phase).toBe('running')
    r.finishSkarp()
    f.deliver(`station${N}/group`, group(0, null, null))
    expect(r.state.phase).toBe('waiting')
  })

  it('done från stationens andra skärm → lek utan egen publicering', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    f.deliver(`station${N}/group`, group(2, 2))
    r.begin()
    const before = f.published.length
    f.deliver(`station${N}/done`, { session_id: 's1', round: 2, group: 2 })
    expect(r.state.phase).toBe('lek')
    expect(f.published.length).toBe(before)
  })

  it('delad station (side): egen done med side, lek per sida, andra sidans done ignoreras', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '', side: 'B' }, f.client)
    f.deliver(`station${N}/group`, group(1, 3))
    r.begin()
    r.markSkarp()
    // Sida A blir klar först → sida B spelar vidare (orange), går INTE till lek.
    f.deliver(`station${N}/done`, { session_id: 's1', round: 1, group: 3, side: 'A' })
    expect(r.state.phase).toBe('running')
    // Sida B klar → eget done med side → lek.
    expect(r.finishSkarp()).toBe(true)
    expect(r.state.phase).toBe('lek')
    const done = f.published.filter((p) => p.topic === `station${N}/done`).at(-1)
    expect(done?.payload).toEqual({ session_id: 's1', round: 1, group: 3, side: 'B' })
    const mode = f.published.filter((p) => p.topic === `station${N}/mode`).at(-1)
    expect(mode?.payload).toEqual({ mode: 'lek', side: 'B' })
  })

  it('delad station: done UTAN side (hela stationen) tar också sidan till lek', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '', side: 'A' }, f.client)
    f.deliver(`station${N}/group`, group(1, 3))
    r.begin()
    f.deliver(`station${N}/done`, { session_id: 's1', round: 1, group: 3 })
    expect(r.state.phase).toBe('lek')
  })

  it('manuellt val räknar ut rundan ur stationsordningen', () => {
    vi.useFakeTimers()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' })
    expect(r.state.showManual).toBe(true) // ingen broker → manuellt direkt
    r.pickManual(1)
    expect(r.state.phase).toBe('group')
    expect(r.state.round).toBe(4) // G1 står på st2 i runda 4
    vi.useRealTimers()
  })
})

/* --- Ren omstart + operatörspanelen (Josef 2026-11-30) --------------------------------------------- */

function fakeStorage() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  }
}

/** Fejk-transport (appens skärm↔skärm): två skärmar delar samma "kabel", ingen eko till avsändaren. */
function fakeBus() {
  const subs = new Set<(m: { kind: string; payload: unknown }) => void>()
  const sent: { kind: string; payload: unknown }[] = []
  const t = () => {
    let mine: ((m: { kind: string; payload: unknown }) => void) | null = null
    return {
      send: (m: { kind: string; payload: unknown }) => {
        sent.push(m)
        subs.forEach((h) => h !== mine && h(m))
      },
      subscribe: (h: (m: { kind: string; payload: unknown }) => void) => {
        mine = h
        subs.add(h)
        return () => subs.delete(h)
      },
    }
  }
  return { t, sent, deliver: (m: { kind: string; payload: unknown }) => subs.forEach((h) => h(m)) }
}

describe('rotation: ren omstart + operatörspanelen', () => {
  beforeEach(() => __resetRotationForTest())

  function spelaKlart(f: ReturnType<typeof fakeClient>, r: ReturnType<typeof initRotation>, round: number, g: number) {
    f.deliver(`station${N}/group`, group(round, g))
    r.begin()
    r.markSkarp()
    r.finishSkarp()
    expect(r.state.phase).toBe('lek')
  }

  it('regi nollställd (round 0) + samma körning/runda/grupp igen → gruppskärmen, inte lek', () => {
    const st = fakeStorage()
    __setRotationStorageForTest(st)
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    spelaKlart(f, r, 1, 4)
    f.deliver(`station${N}/group`, group(0, null, null))
    expect(r.state.phase).toBe('waiting')
    expect(st.m.size).toBe(0)
    f.deliver(`station${N}/group`, group(1, 4))
    expect(r.state.phase).toBe('group')
  })

  it('tömd retained grupp (tom payload) räknas som nollställning', () => {
    const st = fakeStorage()
    __setRotationStorageForTest(st)
    const h: ((t: string, p: { toString(): string }) => void)[] = []
    const client = {
      publish: () => undefined,
      subscribe: () => undefined,
      on: (ev: string, cb: (t: string, p: { toString(): string }) => void) => void (ev === 'message' && h.push(cb)),
    } as unknown as RotationClient
    const raw = (topic: string, s: string) => h.forEach((cb) => cb(topic, { toString: () => s }))
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, client)
    raw(`station${N}/group`, JSON.stringify(group(2, 1)))
    r.begin()
    r.finishSkarp()
    expect(st.m.size).toBe(1)
    raw(`station${N}/group`, '')
    expect(r.state.phase).toBe('waiting')
    expect(st.m.size).toBe(0)
  })

  it('omladdning av fliken (samma sessionStorage) → lek; kall start (ny lagring) → gruppskärmen', () => {
    const st = fakeStorage()
    __setRotationStorageForTest(st)
    let f = fakeClient()
    let r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    spelaKlart(f, r, 3, 2)
    // omladdning: modulen startar om, samma lagring
    __resetRotationForTest()
    __setRotationStorageForTest(st)
    f = fakeClient()
    r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    f.deliver(`station${N}/group`, group(3, 2))
    expect(r.state.phase).toBe('lek')
    // kall start: ny Chromium-process = tom sessionStorage
    __resetRotationForTest()
    __setRotationStorageForTest(fakeStorage())
    f = fakeClient()
    r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    f.deliver(`station${N}/group`, group(3, 2))
    expect(r.state.phase).toBe('group')
  })

  it('ny grupp/runda rensar en gammal markering', () => {
    const st = fakeStorage()
    __setRotationStorageForTest(st)
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    spelaKlart(f, r, 1, 4)
    f.deliver(`station${N}/group`, group(2, 3))
    expect(r.state.phase).toBe('group')
    expect(st.m.size).toBe(0)
  })

  it('borjaOm: lek → gruppskärmen med samma runda/grupp, ingen publicering till regi, andra skärmen följer', () => {
    const st = fakeStorage()
    __setRotationStorageForTest(st)
    const bus = fakeBus()
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    r.attachTransport(bus.t())
    // den andra skärmen (samma station, ingen sida) lyssnar på samma transport
    const annan: string[] = []
    bus.t().subscribe((m) => annan.push(m.kind))
    spelaKlart(f, r, 2, 3)
    expect(r.kanBorjaOm()).toBe(true)
    const fore = f.published.length
    expect(r.borjaOm()).toBe(true)
    expect(r.state.phase).toBe('group')
    expect(r.state.round).toBe(2)
    expect(r.state.group).toBe(3)
    expect(st.m.size).toBe(0)
    expect(f.published.length).toBe(fore) // regi rörs inte
    expect(annan).toEqual([BORJA_OM])
    // gruppen spelar igen → nytt done för samma runda
    r.begin()
    r.finishSkarp()
    expect(f.published.filter((p) => p.topic === `station${N}/done`)).toHaveLength(2)
  })

  it('borjaOm från andra skärmen: samma sida + samma runda → gruppskärmen; annan sida/runda ignoreras', () => {
    __setRotationStorageForTest(fakeStorage())
    const bus = fakeBus()
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '', side: 'A' }, f.client)
    r.attachTransport(bus.t())
    spelaKlart(f, r, 1, 2)
    bus.deliver({ kind: BORJA_OM, payload: { side: 'B', key: 's1:1:2' } })
    expect(r.state.phase).toBe('lek')
    bus.deliver({ kind: BORJA_OM, payload: { side: 'A', key: 's1:9:2' } })
    expect(r.state.phase).toBe('lek')
    bus.deliver({ kind: BORJA_OM, payload: { side: 'A', key: 's1:1:2' } })
    expect(r.state.phase).toBe('group')
  })

  it('borjaOm utan grupp (väntläge) gör ingenting', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    expect(r.state.phase).toBe('waiting')
    expect(r.kanBorjaOm()).toBe(false)
    expect(r.borjaOm()).toBe(false)
    expect(r.state.phase).toBe('waiting')
  })

  it('prenumererar bara på giltiga MQTT-filter (+ ensamt på en nivå) — alla fyra stationernas group + mode', () => {
    const subs: string[] = []
    const f = fakeClient()
    initRotation({ stationN: N, enabled: true, mqttUrl: '' }, { ...f.client, subscribe: (t: string) => void subs.push(t) })
    for (const t of subs) for (const niva of t.split('/')) expect(niva === '+' || niva === '#' || !/[+#]/.test(niva)).toBe(true)
    for (const n of [1, 2, 3, 4]) expect(subs).toEqual(expect.arrayContaining([`station${n}/group`, `station${n}/mode`]))
  })

  it('operatörspanelens översikt: alla stationers retained mode + group', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    f.deliver('station1/group', group(2, 4, 's9'))
    f.deliver('station1/mode', { mode: 'skarp' })
    f.deliver('station2/mode', { mode: 'lek', side: 'A' })
    f.deliver('station2/mode', { mode: 'tutorial', side: 'B' })
    f.deliver('station4/group', group(0, null, null))
    expect(r.state.ovriga[1]).toMatchObject({ round: 2, group: 4, sessionId: 's9', mode: 'skarp' })
    expect(r.state.ovriga[2].modes).toEqual({ A: 'lek', B: 'tutorial' })
    expect(r.state.ovriga[4]).toMatchObject({ round: 0, group: null })
  })

  it('group_name (SOM.md 2026-11-30): sparas i gemener, null utan namn och vid manuellt val/reset', () => {
    const f = fakeClient()
    const r = initRotation({ stationN: N, enabled: true, mqttUrl: '' }, f.client)
    f.deliver(`station${N}/group`, { ...group(1, 1), group_name: 'Sork' })
    expect(r.state.groupName).toBe('sork')
    f.deliver(`station${N}/group`, { ...group(1, 1), group_name: null })
    expect(r.state.groupName).toBeNull()
    f.deliver(`station${N}/group`, { ...group(2, 3), group_name: 'fågel' })
    expect(r.state.groupName).toBe('fågel')
    f.deliver(`station${N}/group`, group(0, null))
    expect(r.state.groupName).toBeNull()
    f.deliver(`station${N}/group`, { ...group(1, 2), group_name: 'katt' })
    __resetRotationForTest()
    __setRotationStorageForTest(fakeStorage())
    const r2 = initRotation({ stationN: N, enabled: true, mqttUrl: '' })
    r2.pickManual(2)
    expect(r2.state.group).toBe(2)
    expect(r2.state.groupName).toBeNull()
  })

})
