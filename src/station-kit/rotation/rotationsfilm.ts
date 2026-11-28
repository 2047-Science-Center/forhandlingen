/**
 * Rotationsfilmen vid bytet (Lager A — IDENTISK i alla X&Y-stationer).
 *
 * När regi startar bytet (station<N>/group med en NY runda, rotation.state.byte) spelar stationen
 * regis filmpaket `film/rotation/skarm.html?station=<N>&round=<r>` (8 s, xy-produktion/rotationsfilm)
 * i en helskärms-iframe ovanpå gruppskärmen: gruppen som lämnar valvet ser kartan, ROTATION och vart
 * den går härnäst. Sedan försvinner overlayen och gruppskärmen (Sida A / Sida B + namnen) står redo
 * för gruppen som kommer in. Ingen ny topic: bytet = ny runda på station<N>/group (SOM.md).
 *
 * FALLBACK = dagens beteende: saknas paketet, svarar regi inte eller laddas filmen inte inom
 * LADD_MS visas gruppskärmen direkt. Overlayen syns först när filmen står på första bildrutan
 * (aldrig en svart/tom ruta), och den släpps senast efter filmens längd + marginal.
 *
 * Förladdning: under lek (lila) laddas nästa rundas film dolt (?vanta), så att den startar direkt
 * vid bytet. iframe-protokollet (postMessage från skarm.html): laddad → (start) → igang → slut.
 *
 * På/av: på när regis filmer är på (station-kit/film: VITE_FILM / ?film=) och regi-adressen är känd.
 * Stäng av bara rotationsfilmen: VITE_ROTATIONSFILM=0 vid bygget eller ?rotfilm=0 i kiosk-URL:en.
 */
import { reactive, readonly } from 'vue'

/** Längsta väntan på att filmen ska stå redo vid bytet innan gruppskärmen får gälla (ms). */
export const LADD_MS = 3000
/** Filmens längd om paketet inte berättar (s). */
export const DEFAULT_DURATION_S = 8
/** Marginal efter filmens slut innan overlayen släpps oavsett (ms) — om 'slut' aldrig kommer. */
export const SLUT_MARGINAL_MS = 2500
/** Uttoningen från filmen till gruppskärmen (ms); iframen tas bort efteråt (timer, inte rAF/transitionend). */
export const TONA_MS = 400

/** Regis filmpaket för stationen och rundan grupperna går TILL. `vanta` = förladda, starta på signal. */
export function rotationsfilmSrc(regiUrl: string, station: number, round: number, vanta = true): string {
  const bas = regiUrl.replace(/\/+$/, '')
  return `${bas}/film/rotation/skarm.html?station=${station}&round=${round}${vanta ? '&vanta' : ''}`
}

/** Rotationsfilmen påslagen? Default på; VITE_ROTATIONSFILM=0 / ?rotfilm=0 stänger av (URL:en vinner). */
export function rotationsfilmPa(search?: string): boolean {
  let pa = true
  const env = import.meta.env as Record<string, string | undefined>
  if (env.VITE_ROTATIONSFILM === '0' || env.VITE_ROTATIONSFILM === '1') pa = env.VITE_ROTATIONSFILM === '1'
  const s = search ?? (typeof window !== 'undefined' ? window.location.search : '')
  const v = new URLSearchParams(s).get('rotfilm')
  if (v === '0' || v === '1') pa = v === '1'
  return pa
}

/** Meddelanden från skarm.html (postMessage). */
export type FilmMeddelande =
  | { type: 'rotationsfilm:laddad'; duration?: number }
  | { type: 'rotationsfilm:igang' }
  | { type: 'rotationsfilm:slut' }

/**
 *  av        — ingen iframe
 *  forladdar — iframe dold (lek): laddar/står redo på första bildrutan
 *  vantar    — bytet har börjat, filmen inte redo än (iframe dold, gruppskärmen syns) — högst LADD_MS
 *  spelar    — overlayen syns och filmen går
 */
export type ByteLage = 'av' | 'forladdar' | 'vantar' | 'spelar'

export interface ByteStyrningOptions {
  /** Skicka {type:'rotationsfilm:start'} till iframen. */
  post: (msg: { type: 'rotationsfilm:start' }) => void
  /** Filmen klar, avbruten eller misslyckad → rotation.byteKlar(). */
  klar: () => void
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (h: unknown) => void
}

/**
 * Tillståndsmaskinen bakom RotationByte.vue (ren logik, testbar utan DOM).
 * `src` = iframe-adressen ('' = ingen iframe), `synlig` = overlayen täcker skärmen.
 */
export function skapaByteStyrning(o: ByteStyrningOptions) {
  const st = (o.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))) as (fn: () => void, ms: number) => unknown
  const ct = (o.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))) as (h: unknown) => void
  const state = reactive({
    lage: 'av' as ByteLage,
    src: '',
    synlig: false,
    /** iframen med nuvarande src har sagt 'laddad'. */
    laddad: false,
    duration: DEFAULT_DURATION_S,
  })
  let timer: unknown = null
  let rensTimer: unknown = null
  const avbrytTimer = () => {
    if (timer != null) ct(timer)
    timer = null
  }
  const avbrytRens = () => {
    if (rensTimer != null) ct(rensTimer)
    rensTimer = null
  }
  const satt = (src: string) => {
    avbrytRens()
    if (state.src === src) return
    state.src = src
    state.laddad = false
    state.duration = DEFAULT_DURATION_S
  }

  function spela(): void {
    avbrytTimer()
    state.lage = 'spelar'
    state.synlig = true
    o.post({ type: 'rotationsfilm:start' })
    timer = st(() => stopp(), state.duration * 1000 + SLUT_MARGINAL_MS)
  }

  /**
   * Släpp overlayen och iframen. `meddela` = rotationen får veta att bytet är klart. Syntes filmen
   * tonas den ut (CSS, TONA_MS) och iframen tas bort efteråt; annars tas den bort direkt.
   */
  function stopp(meddela = true): void {
    const varByte = state.lage === 'vantar' || state.lage === 'spelar'
    const varSynlig = state.synlig
    avbrytTimer()
    avbrytRens()
    state.lage = 'av'
    state.synlig = false
    const rensa = () => {
      rensTimer = null
      if (state.lage !== 'av') return
      state.src = ''
      state.laddad = false
    }
    if (varSynlig) rensTimer = st(rensa, TONA_MS)
    else rensa()
    if (meddela && varByte) o.klar()
  }

  /** Lek: ladda nästa rundas film dolt. Gör inget mitt i ett byte. */
  function forladda(src: string): void {
    if (state.lage === 'vantar' || state.lage === 'spelar') return
    satt(src)
    state.lage = 'forladdar'
  }

  /** Inte längre lek (och inget byte): släpp förladdningen. */
  function slappForladdning(): void {
    if (state.lage === 'forladdar') stopp(false)
  }

  /** Bytet har börjat: spela direkt om filmen står redo, annars vänta högst LADD_MS. */
  function starta(src: string): void {
    if (state.lage === 'spelar' && state.src === src) return
    satt(src)
    if (state.laddad) return spela()
    avbrytTimer()
    state.lage = 'vantar'
    state.synlig = false
    timer = st(() => stopp(), LADD_MS)
  }

  function meddelande(m: FilmMeddelande): void {
    if (!m || typeof m !== 'object') return
    if (m.type === 'rotationsfilm:laddad') {
      if (state.lage === 'av') return
      state.laddad = true
      const d = Number(m.duration)
      if (Number.isFinite(d) && d > 0 && d < 60) state.duration = d
      if (state.lage === 'vantar') spela()
    } else if (m.type === 'rotationsfilm:slut') {
      if (state.lage === 'spelar') stopp()
    }
  }

  return { state: readonly(state), forladda, slappForladdning, starta, stopp, meddelande }
}
export type ByteStyrning = ReturnType<typeof skapaByteStyrning>
