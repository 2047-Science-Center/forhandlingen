/**
 * Rotationen — stationssidans tillståndsmaskin (Lager A, IDENTISK i alla X&Y-stationer).
 * Se types.ts för kontrakt/topics. Ett modul-globalt tillstånd per flik.
 *
 *   waiting ──station<N>/group──▶ group ──touch (begin)──▶ running
 *      ▲                            ▲                         │ appens tutorial → markSkarp() → skarp
 *      │ round 0                    │ ny group (ny runda)     │ finishSkarp(): publicera done
 *      └────────────────────────────┴──────── lek ◀───────────┘
 *
 * Koppla in i en station (små ingrepp, samma i alla appar):
 *   1. initRotation(rotationOptions({ stationN, enabled, mqttUrl })) en gång vid start.
 *   2. Lägg <RotationScreens /> i appens rot (fullskärms-overlay i waiting/group/lek).
 *   3. watch(state.phase): → 'running' = hoppa förbi appens attract; lämnar 'running' = appens reset.
 *   4. markSkarp() när appens skarpa läge börjar; finishSkarp() när resultatet visats klart
 *      (returnerar false när rotationen är av → appen gör som förut).
 *   5. result.send(tagResult(payload)) — märker station<N>/result med round + group.
 *
 * Två skärmar på samma station (t.ex. lag1/lag2-fönster): båda prenumererar på
 * station<N>/done, så den skärm som INTE tryckte klart går också till lek när
 * den andra skickat done för samma runda.
 *
 * DELAD station (options.side satt, st2): sidorna är två halvor med var sitt spel. Varje
 * sida skickar done {…, side} och går till lek själv; den andra sidans done ignoreras
 * (halva stationen kan vara lila medan andra halvan fortfarande är orange).
 *
 * REN OMSTART (Josef 2026-11-30): done-markeringen ("den här rundan är spelad") bor i sessionStorage, inte
 * localStorage. Den överlever en omladdning av fliken men inte en kall start (ny Chromium-process: regis
 * Starta, kiosk-omstart, NUC-omstart). Den rensas också när regi nollställer (station<N>/group med round 0
 * eller tom) och när gruppen byts. Förr låg markeringen kvar i localStorage, och samma körning/runda/grupp
 * igen (regi nollställd + samma klass startad igen) tog stationen direkt till lek.
 *
 * OPERATÖRSPANELEN (OperatorPanel.vue, håll nedre högra hörnet 3 s): borjaOm() = "Börja om stationen (samma
 * runda)" → gruppskärmen igen med samma runda/grupp, regi rörs inte. attachTransport(appens transport) gör
 * att stationens andra skärm följer med. state.ovriga = alla stationers retained station<N>/mode + /group.
 */
import { reactive, readonly } from 'vue'
import mqtt from 'mqtt'
import type {
  GroupMember,
  GroupMessage,
  RotationClient,
  RotationMode,
  RotationOptions,
  RotationPhase,
  RotationTransport,
  SessionId,
} from './types'

export const DEFAULT_ORDER = [1, 4, 3, 2] // medsols, ändrad 2026-11-18 (inga diagonala byten)
/** Riggens stationer (operatörspanelens översikt). */
export const STATIONER = [1, 2, 3, 4]

const state = reactive({
  phase: 'off' as RotationPhase,
  sessionId: null as SessionId | null,
  round: 0,
  group: null as number | null,
  /** Gruppens djurnamn (station<N>/group group_name, gemener) — null = bara numret (manuellt val, DB nere). */
  groupName: null as string | null,
  members: [] as GroupMember[],
  /** Gruppen valdes för hand (fallback) i stället för via regi. */
  manual: false,
  /** Visa manuellt gruppval (inget gruppmeddelande i tid / ingen broker). */
  showManual: false,
  /** Ansluten till brokern. */
  connected: false,
  /** Senast publicerade läge på station<N>/mode. */
  mode: null as RotationMode | null,
  /** Gruppens klippset ur DB (station<N>/group set_id, 1-baserat) — null = stationens config. */
  setId: null as number | null,
  /** Rollen som presenteras kvinnlig i setet vid stationen (station<N>/group female_role). */
  femaleRole: null as 'A' | 'B' | null,
  /** Stationens nummer (options.stationN; 0 före init). */
  station: 0,
  /**
   * Rotationsbytet pågår på skärmen: regi skickade en NY runda medan stationen redan hade en grupp
   * (lek/running/group i föregående runda). RotationByte.vue spelar rotationsfilmen (~8 s) ovanpå
   * gruppskärmen och anropar byteKlar() efteråt. null = inget byte (första rundan, omstart, reset).
   */
  byte: null as { station: number; round: number; fran: number } | null,
  /** Den här skärmens sida på en delad station (options.side), annars null. */
  side: null as 'A' | 'B' | null,
  /**
   * Alla stationers läge (operatörspanelen): retained station<N>/mode + station<N>/group, nyckel = stationsnumret.
   * `modes` per sida på delade stationer (retained håller bara senaste sidan, SOM.md).
   */
  ovriga: {} as Record<number, StationStatus>,
})

/** En stations läge för operatörspanelen (ur retained station<N>/mode + station<N>/group). */
export interface StationStatus {
  sessionId: SessionId | null
  round: number
  group: number | null
  mode: string | null
  modes: Record<string, string>
}

/** Den minimala lagringsytan för done-markeringen (sessionStorage; injicerbar i test). */
type MiniStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
/** Meddelandet till stationens andra skärm (appens transport) när operatören börjar om stationen. */
export const BORJA_OM = 'rotation:borjaOm'

let opts: (Required<Omit<RotationOptions, 'side'>> & { side: 'A' | 'B' | null }) | null = null
let client: RotationClient | null = null
let manualTimer: ReturnType<typeof setTimeout> | null = null
let transport: RotationTransport | null = null
let unsubTransport: (() => void) | null = null
/** undefined = sessionStorage (default); null = ingen lagring; annars testets lagring. */
let lagring: MiniStorage | null | undefined

const groupTopic = () => `station${opts!.stationN}/group`
const doneTopic = () => `station${opts!.stationN}/done`
const modeTopic = () => `station${opts!.stationN}/mode`
const doneStoreKey = () => `xy-rotation-done-station${opts!.stationN}${opts!.side ? `-${opts!.side}` : ''}`
const runKey = (sid: SessionId | null, round: number, group: number | null) =>
  `${sid ?? '-'}:${round}:${group ?? '-'}`

function lager(): MiniStorage | null {
  if (lagring !== undefined) return lagring
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}
function readDone(): string | null {
  try {
    return lager()?.getItem(doneStoreKey()) ?? null
  } catch {
    return null
  }
}
function writeDone(k: string): void {
  try {
    lager()?.setItem(doneStoreKey(), k)
  } catch {
    /* privat läge e.d. — en omladdning efter done visar då gruppen igen */
  }
}
function clearDone(): void {
  try {
    lager()?.removeItem(doneStoreKey())
  } catch {
    /* ignoreras */
  }
}

function publish(topic: string, payload: object, retain = false): void {
  client?.publish(topic, JSON.stringify(payload), { retain })
}

function setMode(m: RotationMode): void {
  state.mode = m
  publish(modeTopic(), opts!.side ? { mode: m, side: opts!.side } : { mode: m }, true)
}

function clearManualTimer(): void {
  if (manualTimer) clearTimeout(manualTimer)
  manualTimer = null
}
function armManual(): void {
  clearManualTimer()
  if (!client) {
    state.showManual = true
    return
  }
  state.showManual = false
  manualTimer = setTimeout(() => {
    if (state.phase === 'waiting') state.showManual = true
  }, opts!.manualAfterMs)
}

function onGroup(m: GroupMessage): void {
  const round = Number(m.round) || 0
  const group = m.group == null ? null : Number(m.group)
  const members = Array.isArray(m.members) ? m.members : []
  state.setId = typeof m.set_id === 'number' && m.set_id > 0 ? m.set_id : null
  state.femaleRole = m.female_role === 'A' || m.female_role === 'B' ? m.female_role : null
  state.groupName = typeof m.group_name === 'string' && m.group_name.trim() ? m.group_name.trim().toLowerCase() : null

  // Ingen aktiv rotation (regi idle/reset). En grupp som kör får köra klart.
  if (!round || group == null) {
    clearDone() // regi nollställd → ingen runda är spelad längre (ren omstart, Josef 2026-11-30)
    if (state.phase === 'running') return
    state.byte = null
    state.sessionId = null
    state.round = 0
    state.group = null
    state.members = []
    state.manual = false
    state.phase = 'waiting'
    armManual()
    return
  }

  const sid = m.session_id ?? null
  // Samma grupp/runda igen (retained vid återanslutning, eller regi bekräftar ett
  // manuellt val) → uppdatera bara uppgifterna, rör inte läget.
  if (state.round === round && state.group === group && (state.manual || state.sessionId === sid)) {
    state.sessionId = sid
    state.members = members
    state.manual = false
    return
  }

  clearManualTimer()
  const forra = state.round
  state.sessionId = sid
  state.round = round
  state.group = group
  state.members = members
  state.manual = false
  state.showManual = false
  // Omladdning (samma flik) efter att done redan skickats för just denna körning/runda/grupp → tillbaka i lek.
  // Annars är markeringen gammal (annan körning/runda/grupp) → rensa den och visa gruppskärmen.
  const spelad = readDone() === runKey(sid, round, group)
  if (!spelad) clearDone()
  state.phase = spelad ? 'lek' : 'group'
  // Rotationsbytet: en senare runda när stationen redan hade en (inte efter omstart/reset → forra = 0).
  state.byte = state.phase === 'group' && forra > 0 && round > forra ? { station: opts!.stationN, round, fran: forra } : null
}

/** done från stationens andra skärm (eller eko av vår egen) → gå till lek utan att publicera. */
function onDone(d: { session_id?: SessionId | null; round?: number; group?: number; side?: string }): void {
  if (state.phase !== 'running') return
  // Delad station: den andra sidans done gäller inte oss (done utan side = hela stationen).
  if (opts!.side && d.side != null && d.side !== opts!.side) return
  if (Number(d.round) !== state.round || Number(d.group) !== state.group) return
  if ((d.session_id ?? null) !== state.sessionId) return
  writeDone(runKey(state.sessionId, state.round, state.group))
  state.mode = 'lek'
  state.phase = 'lek'
}

const STATUS_RE = /^station(\d+)\/(group|mode)$/

/** station<N>/group | station<N>/mode (alla stationer) → operatörspanelens översikt. */
function onStatus(topic: string, d: Record<string, unknown> | null): void {
  const m = STATUS_RE.exec(topic)
  if (!m) return
  const n = Number(m[1])
  const cur: StationStatus = state.ovriga[n] ?? { sessionId: null, round: 0, group: null, mode: null, modes: {} }
  if (m[2] === 'group') {
    cur.round = Number(d?.round) || 0
    cur.group = d?.group == null ? null : Number(d.group)
    cur.sessionId = (d?.session_id as SessionId | null | undefined) ?? null
  } else {
    const mode = typeof d?.mode === 'string' ? d.mode : null
    if (typeof d?.side === 'string' && mode) cur.modes = { ...cur.modes, [d.side]: mode }
    cur.mode = mode
  }
  state.ovriga = { ...state.ovriga, [n]: cur }
}

function onMessage(topic: string, raw: string): void {
  // Tömd retained (tom payload) på gruppen = ingen aktiv rotation, som round 0.
  if (!raw.trim()) {
    onStatus(topic, null)
    if (topic === groupTopic()) onGroup({ session_id: null, round: 0, group: null })
    return
  }
  let d: unknown
  try {
    d = JSON.parse(raw)
  } catch {
    return
  }
  if (!d || typeof d !== 'object') return
  onStatus(topic, d as Record<string, unknown>)
  if (topic === groupTopic()) onGroup(d as GroupMessage)
  else if (topic === doneTopic()) onDone(d as { session_id?: SessionId; round?: number; group?: number; side?: string })
}

/* ------------------------------------------------------------------ */

/** Touch på gruppskärmen → appens eget flöde (tutorial) börjar. */
function begin(): void {
  if (state.phase !== 'group') return
  state.byte = null
  state.phase = 'running'
  setMode('tutorial')
}

/** Appens skarpa läge har börjat (orange). Idempotent. */
function markSkarp(): void {
  if (state.phase === 'running' && state.mode !== 'skarp') setMode('skarp')
}

/**
 * Skarpt läge slut och resultatet visat → publicera done, gå till lek.
 * Returnerar true om rotationen tog hand om slutet (appen ska då INTE göra sin
 * egen återstart), false om rotationen är av.
 */
function finishSkarp(): boolean {
  if (state.phase === 'off') return false
  if (state.phase !== 'running') return true
  const payload: { session_id?: SessionId; round: number; group: number | null; side?: 'A' | 'B' } = {
    round: state.round,
    group: state.group,
  }
  if (state.sessionId != null) payload.session_id = state.sessionId
  if (opts!.side) payload.side = opts!.side
  publish(doneTopic(), payload)
  writeDone(runKey(state.sessionId, state.round, state.group))
  state.phase = 'lek'
  setMode('lek')
  return true
}

/** Fallback: välj testgrupp för hand (regi tyst / ingen broker). Runda räknas ur stationsordningen. */
function pickManual(group: number): void {
  if (state.phase === 'off' || state.phase === 'running') return
  const order = opts!.order
  const n = order.length
  const pos = order.indexOf(opts!.stationN)
  // Grupp g står i runda r på position (g − 1 + r − 1) mod n  →  r = (pos − (g − 1)) mod n + 1
  const round = pos < 0 ? 1 : ((((pos - (group - 1)) % n) + n) % n) + 1
  clearManualTimer()
  state.round = round
  state.group = group
  state.groupName = null // manuellt val: bara numret ("GRUPP 2"), ingen flash
  state.members = []
  state.setId = null
  state.femaleRole = null
  state.manual = true
  state.showManual = false
  state.byte = null
  state.phase = 'group'
}

/** Rotationsfilmen är klar (eller kunde inte spelas) → gruppskärmen gäller. */
function byteKlar(): void {
  state.byte = null
}

/** Kan operatören börja om stationen? (en grupp står vid stationen: gruppskärmen, kör eller lek). */
function kanBorjaOm(): boolean {
  return (state.phase === 'group' || state.phase === 'running' || state.phase === 'lek') && state.group != null
}

function tillbakaTillGrupp(): void {
  clearDone()
  state.byte = null
  state.showManual = false
  state.phase = 'group'
}

/**
 * Operatörspanelen: "Börja om stationen (samma runda)". Rensar done-markeringen och tar stationen (lek,
 * mitt i körningen eller gruppskärmen) tillbaka till gruppskärmen med SAMMA körning/runda/grupp. Regi rörs
 * inte: ingen publicering, rundan i regi är oförändrad (ett nytt done skickas när gruppen spelat klart igen).
 * Stationens andra skärm (samma sida) följer med via appens transport. false = ingen grupp att börja om.
 */
function borjaOm(): boolean {
  if (!opts || !kanBorjaOm()) return false
  tillbakaTillGrupp()
  transport?.send({ kind: BORJA_OM, payload: { side: opts.side, key: runKey(state.sessionId, state.round, state.group) } })
  return true
}

/** Den andra skärmen började om (samma sida, samma körning/runda/grupp) → gör likadant, utan att skicka vidare. */
function onTransport(msg: { kind?: string; payload?: unknown }): void {
  if (!opts || msg?.kind !== BORJA_OM) return
  const p = (msg.payload ?? {}) as { side?: string | null; key?: string }
  if ((p.side ?? null) !== opts.side) return
  if (p.key !== runKey(state.sessionId, state.round, state.group) || !kanBorjaOm()) return
  tillbakaTillGrupp()
}

/** Koppla appens skärm↔skärm-transport (samma som entréns), så att "börja om" når stationens andra skärm. */
function attachTransport(t: RotationTransport | null | undefined): void {
  unsubTransport?.()
  transport = t ?? null
  unsubTransport = t ? t.subscribe((m) => onTransport(m)) : null
}

/** Märk station<N>/result med round + group (oförändrad när rotationen är av). */
export function tagResult<T extends object>(payload: T): T & { round?: number; group?: number } {
  if (state.phase === 'off' || state.group == null) return payload
  return { ...payload, round: state.round, group: state.group }
}

const api = {
  state: readonly(state),
  begin,
  markSkarp,
  finishSkarp,
  pickManual,
  tagResult,
  byteKlar,
  borjaOm,
  kanBorjaOm,
  attachTransport,
}
export type Rotation = typeof api

/** Hämta rotationen (efter initRotation). */
export function useRotation(): Rotation {
  return api
}

/**
 * Starta rotationen. Idempotent (första anropet vinner). `injected` = egen
 * MQTT-klient (test); annars ansluter modulen själv till `mqttUrl`.
 */
export function initRotation(o: RotationOptions, injected?: RotationClient): Rotation {
  if (opts) return api
  opts = { order: DEFAULT_ORDER, manualAfterMs: 5000, ...o, side: o.side ?? null }
  state.station = o.stationN
  state.side = opts.side
  // Gamla done-markeringar i localStorage (före 2026-11-30) får aldrig mer skicka stationen till lek.
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(doneStoreKey())
  } catch {
    /* ignoreras */
  }
  if (!o.enabled) {
    state.phase = 'off'
    return api
  }
  if (injected) client = injected
  else if (o.mqttUrl) {
    client = mqtt.connect(o.mqttUrl, {
      reconnectPeriod: 2000,
      connectTimeout: 8000,
      clientId: `xy-rotation-st${o.stationN}-${Math.random().toString(16).slice(2, 8)}`,
    }) as unknown as RotationClient
  }
  state.phase = 'waiting'
  if (client) {
    client.on('connect', () => {
      state.connected = true
    })
    client.on('close', () => {
      state.connected = false
    })
    client.on('message', (topic, payload) => onMessage(topic, payload.toString()))
    client.subscribe(groupTopic())
    client.subscribe(doneTopic())
    // Operatörspanelen: alla stationers läge (retained). OBS: `station+/…` är inget giltigt MQTT-filter
    // (+ måste stå ensamt på en nivå) → en prenumeration per station. Samma filter som groupTopic() = ingen dubblett.
    for (const n of STATIONER) {
      client.subscribe(`station${n}/group`)
      client.subscribe(`station${n}/mode`)
    }
  }
  armManual()
  return api
}

/**
 * Bygg RotationOptions med överstyrning utifrån (före appens default):
 *   ?rotation=1|0 och ?mqtt=ws://…  i URL:en (kiosk-URL:en på NUC:en)
 *   VITE_ROTATION=1|0 och VITE_MQTT_URL vid bygget (riggen: ws://192.168.10.10:9001)
 */
export function rotationOptions(defaults: RotationOptions): RotationOptions {
  const out: RotationOptions = { ...defaults }
  const env = import.meta.env as Record<string, string | undefined>
  if (env.VITE_ROTATION === '1' || env.VITE_ROTATION === '0') out.enabled = env.VITE_ROTATION === '1'
  if (env.VITE_MQTT_URL) out.mqttUrl = env.VITE_MQTT_URL
  if (typeof window !== 'undefined') {
    const p = new URLSearchParams(window.location.search)
    const r = p.get('rotation')
    if (r === '1' || r === '0') out.enabled = r === '1'
    const u = p.get('mqtt')
    if (u) out.mqttUrl = u
  }
  return out
}

/** Endast för test: egen lagring för done-markeringen (null = ingen). */
export function __setRotationStorageForTest(s: MiniStorage | null | undefined): void {
  lagring = s
}

/** Endast för test: nollställ modulens singleton. */
export function __resetRotationForTest(): void {
  clearManualTimer()
  unsubTransport?.()
  unsubTransport = null
  transport = null
  lagring = undefined
  opts = null
  client = null
  Object.assign(state, {
    phase: 'off',
    sessionId: null,
    round: 0,
    group: null,
    groupName: null,
    members: [],
    setId: null,
    femaleRole: null,
    manual: false,
    showManual: false,
    connected: false,
    mode: null,
    station: 0,
    byte: null,
    side: null,
    ovriga: {},
  })
}
