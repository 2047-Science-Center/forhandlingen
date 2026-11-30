/**
 * Entrén — tillståndsmaskin (Lager A, IDENTISK i alla X&Y-stationer). Ett modul-globalt
 * tillstånd per flik/skärm. Se types.ts för flödet och kontraktet.
 *
 *   attract ──start()──▶ intro ──introDone()──▶ rollval ──clipsDone()──▶ valet ──(alla röstat)──▶ vantar ─▶ utfall ──finish()──▶ klar
 *
 *   synkIntro (två skärmar): attract ──start()──▶ redo (väntar på andra sidan) ──båda redo──▶ sekvens
 *   (valkommen "GRUPP SORK" + stationsintro + rollsekvens, ledaren leder: entre:seq {steg, at}) ──sista steget──▶ valet …
 *
 * Koppla in i en station (samma i alla appar):
 *   1. initEntre({ stationN, config, mqttUrl }) en gång vid start (efter initRotation).
 *   2. store.init() → attachTransport(appens transport) + setScreen({ side, leader }).
 *   3. <Entre> i appens rot medan state.step !== 'klar'; @start = sessionen börjar
 *      (ljud/musik), @done = gå vidare till appens tutorial. personer() = resultatet.
 *   4. reset() när appen återställs (idle/facilitator/ny grupp).
 *
 * Synk mellan stationens skärmar (samma NUC: BroadcastChannel; två NUC:ar: appens
 * WebSocket-relä) med semantiska meddelanden `entre:*`, märkta med körningens `run`
 * (session:runda:grupp) så gamla röster aldrig blandas in. Ledarskärmen lottar.
 */
import { computed, reactive, readonly, watch } from 'vue'
import mqtt from 'mqtt'
import { useRotation } from '../rotation/rotation'
import { normaliseraMedlemmar } from '../band/band'
import { normUid, place, seededRng, splitBySide, voteFromTopic } from './logic'
import type {
  EntreConfig,
  EntreMember,
  EntreMqttClient,
  EntreOptions,
  EntrePerson,
  EntreTransport,
  RoleLetter,
  SideId,
  VoteMode,
} from './types'

export type EntreStep = 'attract' | 'redo' | 'sekvens' | 'intro' | 'rollval' | 'valet' | 'vantar' | 'utfall' | 'klar'

/** Stegen i den synkade sekvensen (synkIntro): stationsintrot + rollsekvensen. */
/**
 * `valkommen` (Josef 2026-11-30): gruppens namn + logga ("GRUPP SORK") i ~2 s när båda sidor står rätt, före
 * introt. Bara när regi skickat ett gruppnamn (station<N>/group group_name) — utan namn (manuellt val, DB nere,
 * pilot) hoppas den över; ankomsten visar då "GRUPP 2".
 */
export type SeqSteg = 'valkommen' | 'intro' | 'brygga1' | 'kortA' | 'klippA' | 'brygga2' | 'kortB' | 'klippB'
const ROLLSEKVENS: SeqSteg[] = ['brygga1', 'kortA', 'klippA', 'brygga2', 'kortB', 'klippB']

interface Msg {
  kind: string
  payload: unknown
}

const state = reactive({
  step: 'attract' as EntreStep,
  voteMode: 'skarm' as VoteMode,
  /** Den här skärmens sida. null = delad vy (en skärm för hela gruppen, pilot). */
  screenSide: null as SideId | null,
  /** Ledarskärmen lottar och skickar ut resultatet. */
  leader: true,
  /** Körningens nyckel: session:runda:grupp (rotation) eller 'pilot'. */
  run: 'pilot',
  votes: {} as Record<string, RoleLetter>,
  result: null as EntrePerson[] | null,
  /** Skärm-läget: vems tur (index i myVoters) och om namnet eller frågan visas. */
  turn: 0,
  turnStage: 'namn' as 'namn' | 'fraga',
  /** Senaste bipp (rfid) — för kvittens på skärmen. */
  lastBeep: null as { band_id: string; at: number } | null,
  /** Okänt band bippat (inte i gruppen). */
  unknownBeep: null as { uid: string; at: number } | null,
  mqttConnected: false,
  /** Aktivt klippset för den här körningen. */
  clipSet: 0,
  /** Bandlöst läge (station-kit/band) — för facilitatorns statusrad. */
  bandlost: true,
  /** Stationsintrot (config.introClip) finns och kan spelas (sonderas vid start). */
  introAvailable: false,
  /** synkIntro: vilka sidor som tryckt "Vi står rätt" i den här körningen. */
  redo: { A: false, B: false } as Record<SideId, boolean>,
  /** synkIntro: var sekvensen står (ledaren sätter, följaren följer). `at` = epoch-ms då steget började. */
  seq: null as { steg: SeqSteg; at: number } | null,
  /**
   * synkIntro: andra sidan är redan klar med gruppen (står i lek, t.ex. efter en omstart av en NUC) → den här
   * skärmen kör entrén själv: eget intro och rollval, lottar själv när de egna har valt (2026-11-28).
   */
  annanKlar: false,
})
let redoTimer: ReturnType<typeof setInterval> | null = null

let opts: EntreOptions | null = null
let transport: EntreTransport | null = null
let unsubTransport: (() => void) | null = null
let mqttClient: EntreMqttClient | null = null
let rngFactory: (run: string) => () => number = (run) => seededRng(`${run}|${Date.now()}|${Math.random()}`)

const cfg = (): EntreConfig => opts!.config
const rotation = useRotation()

/**
 * Gruppen: regi:s station<N>/group-medlemmar, annars pilot-rostern. Normaliserad (station-kit/band):
 * regi:s `halva` blir `startsida`, och namn saknas (klasslistan har inga) → plats-koden ur det virtuella bandet.
 */
const members = computed<EntreMember[]>(() => {
  const m = rotation.state.members as EntreMember[]
  return normaliseraMedlemmar(m && m.length ? m : (opts?.config.pilotRoster ?? []))
})

const runKey = computed(() => {
  const r = rotation.state
  if (r.phase === 'off' || r.group == null) return 'pilot'
  return `${r.sessionId ?? '-'}:${r.round}:${r.group}`
})

/** Startsidornas seed: session:grupp UTAN runda → samma halvor vid alla stationer (XY-PLATSER). */
const startKey = computed(() => {
  const r = rotation.state
  if (r.phase === 'off' || r.group == null) return 'pilot'
  return `${r.sessionId ?? '-'}:${r.group}`
})
/** Startsidorna (fasta halvor; medlemmens `startsida` går före). Deterministisk → alla skärmar får samma. */
const voteSides = computed(() => splitBySide(members.value, startKey.value))

/** De som röstar på DEN HÄR skärmen i skärm-läget. */
const myVoters = computed<EntreMember[]>(() =>
  state.screenSide == null ? members.value : members.value.filter((m) => voteSides.value[m.band_id] === state.screenSide),
)
const currentVoter = computed<EntreMember | null>(() => myVoters.value[state.turn] ?? null)
const votedCount = computed(() => members.value.filter((m) => state.votes[m.band_id]).length)
const allVoted = computed(() => members.value.length > 0 && votedCount.value >= members.value.length)

function send(kind: string, payload: object): void {
  transport?.send({ kind, payload })
}

function resetLocal(): void {
  state.step = 'attract'
  state.redo = { A: false, B: false }
  state.seq = null
  state.annanKlar = false
  stoppaRedoTimer()
  state.votes = {}
  state.result = null
  state.turn = 0
  state.turnStage = 'namn'
  state.lastBeep = null
  state.unknownBeep = null
}

function setResult(personer: EntrePerson[]): void {
  state.result = personer
  if (['valet', 'vantar', 'redo', 'sekvens'].includes(state.step)) {
    // (facilitatorns "lotta nu" kan komma medan skärmen väntar in andra sidan / spelar sekvensen)
    stoppaRedoTimer()
    state.seq = null
    state.step = 'utfall'
  }
}

function recordVote(bandId: string, role: RoleLetter, broadcast: boolean): void {
  if (state.result) return
  if (!members.value.some((m) => m.band_id === bandId)) return
  state.votes = { ...state.votes, [bandId]: role }
  if (broadcast) send('entre:vote', { run: state.run, band_id: bandId, role })
  tryResolve()
}

/** De som röstar på den här skärmen har alla valt (solo: andra sidan är redan klar). */
const myVotersVoted = (): boolean => myVoters.value.length > 0 && myVoters.value.every((m) => state.votes[m.band_id])

/** Ledaren: alla har valt → ombalansera, lotta, skicka ut. Solo (andra sidan klar): när de egna valt. */
function tryResolve(): void {
  if (state.result) return
  if (state.leader && allVoted.value) resolve()
  else if (state.annanKlar && myVotersVoted()) resolve()
}

/** Lotta nu (även de som inte valt). Icke-ledare ber ledaren, utom solo (då finns ingen ledare att fråga). */
function resolve(): void {
  if (state.result) return
  if (!state.leader && !state.annanKlar) {
    send('entre:force', { run: state.run })
    return
  }
  const personer = place(members.value, state.votes, cfg(), voteSides.value, rngFactory(state.run))
  setResult(personer)
  // Solo: andra sidan är klar med gruppen och ska inte få en ny lottning.
  if (!state.annanKlar) send('entre:result', { run: state.run, personer })
}

function onTransport(msg: Msg): void {
  if (!msg || typeof msg.kind !== 'string' || !msg.kind.startsWith('entre:')) return
  const p = (msg.payload ?? {}) as Record<string, unknown>
  if (msg.kind === 'entre:mode') {
    if (p.mode === 'skarm' || p.mode === 'rfid') setVoteMode(p.mode, false)
    return
  }
  if (p.run !== state.run) return
  switch (msg.kind) {
    case 'entre:vote':
      if ((p.role === 'A' || p.role === 'B') && typeof p.band_id === 'string') recordVote(p.band_id, p.role, false)
      break
    case 'entre:result':
      if (Array.isArray(p.personer) && !state.result) setResult(p.personer as EntrePerson[])
      break
    case 'entre:force':
      if (state.leader) resolve()
      break
    case 'entre:hello':
      send('entre:sync', { run: state.run, votes: state.votes, result: state.result, mode: state.voteMode })
      if (state.leader && state.seq) send('entre:seq', { run: state.run, ...state.seq, clipSet: state.clipSet })
      break
    case 'entre:redo':
      if (p.side === 'A' || p.side === 'B') {
        // Den här sidan är redan klar med gruppen (lek) → svara det, så kör den väntande sidan själv.
        if (rotation.state.phase === 'lek' && state.screenSide != null && p.side !== state.screenSide) {
          send('entre:klar', { run: state.run, side: state.screenSide })
          return
        }
        state.redo = { ...state.redo, [p.side]: true }
        startaSekvensOmBadaRedo()
      }
      break
    case 'entre:klar':
      if (state.step === 'redo' && p.side !== state.screenSide) gaSolo()
      break
    case 'entre:seq':
      if (!state.leader) foljSeq(p)
      break
    case 'entre:seqNext':
      if (state.leader && typeof p.steg === 'string') seqNext(p.steg as SeqSteg)
      break
    case 'entre:sync': {
      const v = (p.votes ?? {}) as Record<string, RoleLetter>
      for (const [b, r] of Object.entries(v)) if (!state.votes[b]) recordVote(b, r, false)
      if (Array.isArray(p.result) && !state.result) setResult(p.result as EntrePerson[])
      break
    }
  }
}

function onMqtt(topic: string, raw: string): void {
  if (!opts || state.voteMode !== 'rfid') return
  const role = voteFromTopic(opts.stationN, topic)
  if (!role) return
  const uid = normUid(raw)
  if (!uid) return
  const m = members.value.find((x) => normUid(x.band_id) === uid)
  if (!m) {
    state.unknownBeep = { uid, at: Date.now() }
    return
  }
  state.lastBeep = { band_id: m.band_id, at: Date.now() }
  // Senaste bippet gäller tills lottningen är gjord (man kan ändra sig).
  if (state.result) return
  state.votes = { ...state.votes, [m.band_id]: role }
  send('entre:vote', { run: state.run, band_id: m.band_id, role })
  tryResolve()
}

function ensureMqtt(): void {
  if (mqttClient || !opts?.mqttUrl) return
  const c = mqtt.connect(opts.mqttUrl, {
    reconnectPeriod: 2000,
    connectTimeout: 8000,
    clientId: `xy-entre-st${opts.stationN}-${Math.random().toString(16).slice(2, 8)}`,
  })
  c.on('connect', () => (state.mqttConnected = true))
  c.on('close', () => (state.mqttConnected = false))
  attachMqtt(c as unknown as EntreMqttClient)
}

/* ------------------------------------------------------------------ */

/**
 * Klippsetet för körningen. Regi:s set_id (DB, group_assignments) går före; stationens config
 * (fast index eller 'alternate') bara när regi inte skickat något (pilot, dev, ingen DB).
 */
function dbClipIndex(): number {
  const dbSet = rotation.state.setId
  if (dbSet == null) return -1
  const ids = cfg().clipSetIds ?? Array.from({ length: Math.max(1, cfg().clipSetCount ?? 2) }, (_, i) => i + 1)
  return ids.indexOf(dbSet)
}

function pickClipSet(): number {
  const i = dbClipIndex()
  if (i >= 0) return i
  const c = cfg().clipSet ?? 0
  if (c !== 'alternate') return c
  const n = Math.max(1, cfg().clipSetCount ?? 1)
  try {
    const key = 'xy-rollval-set'
    const i = (Number(localStorage.getItem(key) ?? '-1') + 1) % n
    localStorage.setItem(key, String(i))
    return i
  } catch {
    return 0
  }
}

/** Tryck på "Ställ er på rätt sida" → (rotationens begin) → stationsintrot (om det finns) → rollvalet. */
function start(): void {
  if (state.step !== 'attract') return
  // Rotationen väntar på regi / står i lek → overlayen äger skärmen, ingen start.
  if (rotation.state.phase === 'waiting' || rotation.state.phase === 'lek') return
  if (rotation.state.phase === 'group') rotation.begin()
  // Lottningen finns redan (synkad från andra sidan, t.ex. efter en omstart) → direkt till utfallet (E1).
  if (state.result) {
    state.step = 'utfall'
    return
  }
  state.clipSet = pickClipSet()
  if (synk()) {
    // Vänta in andra sidan; skicka "redo" tills sekvensen startat (tål en missad/omladdad mottagare).
    state.step = 'redo'
    state.redo = { ...state.redo, [state.screenSide!]: true }
    const skickaRedo = () => send('entre:redo', { run: state.run, side: state.screenSide })
    skickaRedo()
    stoppaRedoTimer()
    redoTimer = setInterval(() => (state.step === 'redo' ? skickaRedo() : stoppaRedoTimer()), 1500)
    startaSekvensOmBadaRedo()
    return
  }
  if (state.introAvailable) state.step = 'intro'
  else afterIntro()
}

/* ---------- synkIntro: båda skärmarna i takt ---------- */

/** Synkat läge: stationen vill det, skärmen har en sida (två skärmar) och det finns en transport. */
function synk(): boolean {
  return !!cfg().synkIntro && state.screenSide != null && transport != null
}
function stoppaRedoTimer(): void {
  if (redoTimer) clearInterval(redoTimer)
  redoTimer = null
}
/**
 * Stegen i den här körningens sekvens: välkomstflashen (om gruppen har namn) + intro (om filen finns) +
 * rollsekvensen (om klipp + rollkort).
 */
function seqOrdning(): SeqSteg[] {
  const ut: SeqSteg[] = []
  if (rotation.state.phase !== 'off' && rotation.state.group != null && rotation.state.groupName) ut.push('valkommen')
  if (state.introAvailable) ut.push('intro')
  if (cfg().clips !== false && cfg().rollkort) ut.push(...ROLLSEKVENS)
  return ut
}
/** Ledaren: båda sidor redo → starta sekvensen (eller direkt valet om den är tom). */
function startaSekvensOmBadaRedo(): void {
  if (!state.leader || state.step !== 'redo' || !state.redo.A || !state.redo.B) return
  stoppaRedoTimer()
  const forsta = seqOrdning()[0]
  if (forsta) satSeq(forsta)
  else seqKlar()
}
function satSeq(steg: SeqSteg): void {
  state.seq = { steg, at: Date.now() }
  state.step = 'sekvens'
  send('entre:seq', { run: state.run, ...state.seq, clipSet: state.clipSet })
}
/** Sekvensen slut (eller tom) → valet, på båda skärmarna. */
function seqKlar(): void {
  state.seq = null
  if (state.leader) send('entre:seq', { run: state.run, steg: 'klar', at: Date.now() })
  if (state.step === 'redo' || state.step === 'sekvens') {
    state.step = 'valet'
    enterValet()
  }
}
/**
 * Steget `fran` är klart (spelat klart, överhoppat med ett tryck, saknas). Ledaren går vidare;
 * följaren ber ledaren. Ett steg som redan passerats ignoreras (båda skärmarna rapporterar samma steg).
 */
function seqNext(fran: SeqSteg): void {
  if (state.step !== 'sekvens' || state.seq?.steg !== fran) return
  if (!state.leader) {
    send('entre:seqNext', { run: state.run, steg: fran })
    return
  }
  stoppaRedoTimer()
  const ordning = seqOrdning()
  const nasta = ordning[ordning.indexOf(fran) + 1]
  if (nasta) satSeq(nasta)
  else seqKlar()
}
/**
 * Andra sidan är redan klar med gruppen (svarade entre:klar) → kör entrén ensam som en enskild skärm:
 * eget intro, eget rollval, lotta när de egna valt. Ingen sekvens skickas (andra sidan står i lek).
 */
function gaSolo(): void {
  stoppaRedoTimer()
  state.annanKlar = true
  state.seq = null
  if (state.result) {
    state.step = 'utfall'
    return
  }
  if (state.introAvailable) state.step = 'intro'
  else afterIntro()
}
/** Följaren: ledarens position i sekvensen. */
function foljSeq(p: Record<string, unknown>): void {
  if (state.step !== 'attract' && state.step !== 'redo' && state.step !== 'sekvens') return
  stoppaRedoTimer()
  if (typeof p.clipSet === 'number') state.clipSet = p.clipSet
  if (p.steg === 'klar') {
    state.seq = null
    state.step = 'valet'
    enterValet()
    return
  }
  if (typeof p.steg !== 'string' || typeof p.at !== 'number') return
  state.seq = { steg: p.steg as SeqSteg, at: p.at }
  state.step = 'sekvens'
}

/** Efter introt: rollval-klippen eller direkt valet. */
function afterIntro(): void {
  state.step = cfg().clips === false ? 'valet' : 'rollval'
  if (state.step === 'valet') enterValet()
}

/** Introt har spelat klart, hoppats över (tryck) eller gick inte att spela. */
function introDone(): void {
  if (state.step === 'intro') afterIntro()
}

/** Finns stationsintrot? (Entrén sonderar själv vid init; injicerbar i test/app.) */
function setIntroAvailable(v: boolean): void {
  state.introAvailable = v
}

function enterValet(): void {
  state.turn = 0
  state.turnStage = 'namn'
  if (state.result) state.step = 'utfall'
  else if (state.voteMode === 'skarm' && myVoters.value.length === 0) state.step = 'vantar'
}

/** Rollvalets klipp klara (eller överhoppade) → valet. */
function clipsDone(): void {
  if (state.step !== 'rollval') return
  state.step = 'valet'
  enterValet()
}

/** Skärm-läget: jättenamnet visat → frågan. */
function showQuestion(): void {
  if (state.step === 'valet') state.turnStage = 'fraga'
}

/** Skärm-läget: den som står på tur trycker på en rollbild. */
function vote(role: RoleLetter): void {
  const m = currentVoter.value
  if (state.step !== 'valet' || state.voteMode !== 'skarm' || !m) return
  recordVote(m.band_id, role, true)
  if (state.result) return
  state.turn++
  state.turnStage = 'namn'
  if (state.turn >= myVoters.value.length) state.step = 'vantar'
}

/** Utfallet läst → appens eget flöde. */
function finish(): void {
  if (state.step === 'utfall') state.step = 'klar'
}

/** Facilitator: hoppa över valet (lotta alla som inte valt). */
function skipVote(): void {
  // Lottningen finns redan → utfallet (annars en återvändsgränd: resolve() gör inget när result finns, E1).
  if (state.result && ['redo', 'sekvens', 'intro', 'rollval', 'valet', 'vantar'].includes(state.step)) {
    stoppaRedoTimer()
    state.seq = null
    state.step = 'utfall'
    return
  }
  if (['redo', 'sekvens', 'intro', 'rollval', 'valet', 'vantar'].includes(state.step)) {
    if (['redo', 'sekvens', 'intro', 'rollval'].includes(state.step)) {
      stoppaRedoTimer()
      state.seq = null
      state.step = 'vantar'
    }
    resolve()
  }
}

function setVoteMode(m: VoteMode, broadcast = true): void {
  // Bandlöst (Josef 2026-11-30: "allt körs utan band"): inga band-/läsartexter för deltagarna — RFID-rösten går inte att slå på.
  if (state.bandlost && m === 'rfid') return
  if (state.voteMode === m) return
  state.voteMode = m
  if (m === 'rfid') ensureMqtt()
  if (state.step === 'valet') enterValet()
  if (broadcast) send('entre:mode', { mode: m })
}

/** Appen återställs (idle/facilitator/ny grupp) → tillbaka till attract, röster bort. */
function reset(): void {
  resetLocal()
}

function setScreen(s: { side: SideId | null; leader: boolean }): void {
  state.screenSide = s.side
  state.leader = s.leader
  tryResolve()
}

function attachTransport(t: EntreTransport | null | undefined): void {
  if (!t || t === transport) return
  unsubTransport?.()
  transport = t
  unsubTransport = t.subscribe((m) => onTransport(m as Msg))
  send('entre:hello', { run: state.run })
}

/** MQTT-klient för rfidja/rfidnej (injicerbar i test). */
function attachMqtt(c: EntreMqttClient): void {
  mqttClient = c
  c.on('message', (topic, payload) => onMqtt(topic, payload.toString()))
  c.subscribe(`station${opts!.stationN}/rfidja`)
  c.subscribe(`station${opts!.stationN}/rfidnej`)
}

/**
 * role_presented_as (station<N>/result): hur personens VALDA roll presenterades i setet som spelades —
 * 'kvinnlig' om rollen = regi:s female_role, annars 'manlig'. Lottad utan val → den tilldelade rollen.
 * Utan female_role (pilot, ingen DB) → null som förut. SOM.md "Klippset per grupp".
 */
function presentedAs(p: { chosen_role: RoleLetter | null; assigned_role: RoleLetter }): 'manlig' | 'kvinnlig' | null {
  const f = rotation.state.femaleRole
  // Bara när klippen som spelas ÄR DB-setet (annars vet vi inte vem som syntes).
  if (!f || dbClipIndex() < 0 || dbClipIndex() !== state.clipSet) return null
  return (p.chosen_role ?? p.assigned_role) === f ? 'kvinnlig' : 'manlig'
}

const api = {
  state: readonly(state),
  presentedAs,
  members,
  myVoters,
  currentVoter,
  voteSides,
  votedCount,
  allVoted,
  /** Resultatet till appen (tom tills lottningen är gjord). */
  personer: computed<EntrePerson[]>(() => state.result ?? []),
  start,
  introDone,
  /** @deprecated entre-v2: ankomst-steget är borta (attract = "ställ er på rätt sida"). Alias för introDone. */
  arrived: introDone,
  setIntroAvailable,
  clipsDone,
  /** synkIntro: sekvenssteget `steg` är klart (spelat klart / överhoppat). */
  seqNext,
  showQuestion,
  vote,
  resolve,
  skipVote,
  finish,
  reset,
  setVoteMode,
  setScreen,
  attachTransport,
  attachMqtt,
  config: () => cfg(),
}
export type Entre = typeof api

export function useEntre(): Entre {
  return api
}

/** Röstläge: ?rost=rfid|skarm i URL:en (kiosk) går före stationens config. */
export function voteModeFromUrl(fallback: VoteMode): VoteMode {
  if (typeof window === 'undefined') return fallback
  const r = new URLSearchParams(window.location.search).get('rost')
  return r === 'rfid' || r === 'skarm' ? r : fallback
}

/**
 * Finns stationsintrot? En statisk server/Vite svarar index.html (200) på saknade filer → kräv video/*.
 * Ingen fil → introAvailable false → start() går direkt till rollvalet (inget tomt steg).
 */
async function probeIntro(url: string | undefined): Promise<void> {
  state.introAvailable = false
  if (!url || typeof fetch === 'undefined') return
  try {
    const r = await fetch(url, { method: 'HEAD' })
    state.introAvailable = r.ok && (r.headers.get('content-type') ?? '').startsWith('video/')
  } catch {
    state.introAvailable = false
  }
}

/** Starta entrén. Idempotent (första anropet vinner). */
export function initEntre(o: EntreOptions): Entre {
  if (opts) return api
  opts = o
  state.bandlost = o.bandlost ?? (o.config.voteMode ?? 'skarm') === 'skarm'
  const grund: VoteMode = o.bandlost == null ? (o.config.voteMode ?? 'skarm') : o.bandlost ? 'skarm' : 'rfid'
  state.voteMode = state.bandlost ? 'skarm' : voteModeFromUrl(grund)
  state.run = runKey.value
  if (state.voteMode === 'rfid') ensureMqtt()
  void probeIntro(o.config.introClip)
  // Ny grupp/runda → ny körning: rensa röster och börja om på attract.
  watch(runKey, (k) => {
    if (k === state.run) return
    state.run = k
    resetLocal()
    send('entre:hello', { run: k })
  })
  return api
}

/** Endast för test: nollställ modulens singleton (och styr lottningens slump). */
export function __resetEntreForTest(rng?: (run: string) => () => number): void {
  unsubTransport?.()
  opts = null
  transport = null
  unsubTransport = null
  mqttClient = null
  if (rng) rngFactory = rng
  resetLocal()
  Object.assign(state, { voteMode: 'skarm', screenSide: null, leader: true, run: 'pilot', mqttConnected: false, bandlost: true, introAvailable: false, annanKlar: false })
  stoppaRedoTimer()
}
