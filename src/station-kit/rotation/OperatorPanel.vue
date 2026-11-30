<script setup lang="ts">
/**
 * Operatörspanelen (Lager A — IDENTISK i alla X&Y-stationer, Josef 2026-11-30). Tredje hörngesten:
 *
 *   Håll fingret i NEDRE HÖGRA HÖRNET i 3 s → en liten panel för den som kör riggen:
 *     (a) alla stationers läge just nu: retained station<N>/mode + runda/grupp ur station<N>/group
 *     (b) "Börja om stationen (samma runda)" → rotation.borjaOm(): done-markeringen rensas och stationen
 *         går från väntläge/lek (eller mitt i) tillbaka till gruppskärmen med samma runda och grupp.
 *         Rundan i regi ändras inte. Kräver ett andra tryck inom 4 s (bekräfta).
 *
 * Systrarna: övre vänstra = avsluta (kioskExit, 4 s), övre högra = spola vidare (kioskSkip, 2 s).
 * Osynligt för besökarna: ringen syns först efter ~1,2 s, panelen stänger sig själv efter 30 s.
 * Monteras av RotationScreens.vue (finns redan i varje stationsapps rot) → inga ingrepp i apparna.
 */
import { computed, onUnmounted, ref } from 'vue'
import { useRotation } from './rotation'

const HOLD_MS = 3000
const FEEDBACK_MS = 1200
const AUTO_STANG_MS = 30000
const BEKRAFTA_MS = 4000
const STATIONER = [1, 2, 3, 4]

const rot = useRotation()
const s = rot.state

const oppen = ref(false)
const ring = ref(false)
const bekrafta = ref(false)
const kvitto = ref('')
let holdTmr: ReturnType<typeof setTimeout> | undefined
let fbTmr: ReturnType<typeof setTimeout> | undefined
let autoTmr: ReturnType<typeof setTimeout> | undefined
let bekTmr: ReturnType<typeof setTimeout> | undefined

function clearHold(): void {
  clearTimeout(holdTmr)
  clearTimeout(fbTmr)
  ring.value = false
}
function onDown(e: PointerEvent): void {
  e.preventDefault()
  clearHold()
  fbTmr = setTimeout(() => (ring.value = true), FEEDBACK_MS)
  holdTmr = setTimeout(() => {
    clearHold()
    oppna()
  }, HOLD_MS)
}
function pigga(): void {
  clearTimeout(autoTmr)
  autoTmr = setTimeout(stang, AUTO_STANG_MS) // råkade någon öppna den → stäng själv
}
function oppna(): void {
  kvitto.value = ''
  bekrafta.value = false
  oppen.value = true
  pigga()
}
function stang(): void {
  oppen.value = false
  bekrafta.value = false
  clearTimeout(autoTmr)
  clearTimeout(bekTmr)
}
function borjaOm(): void {
  pigga()
  if (!bekrafta.value) {
    bekrafta.value = true
    clearTimeout(bekTmr)
    bekTmr = setTimeout(() => (bekrafta.value = false), BEKRAFTA_MS)
    return
  }
  bekrafta.value = false
  clearTimeout(bekTmr)
  if (rot.borjaOm()) {
    kvitto.value = `Börjar om: testgrupp ${s.group}, runda ${s.round}.`
    setTimeout(stang, 1200)
  } else kvitto.value = 'Ingen grupp att börja om.'
}
onUnmounted(() => {
  clearHold()
  stang()
})

const FAS: Record<string, string> = {
  off: 'Rotationen av (pilot)',
  waiting: 'Väntläge — ingen grupp från regi',
  group: 'Gruppskärmen',
  running: 'Kör',
  lek: 'Lek — klar med rundan',
}
const egenFas = computed(() => {
  const f = FAS[s.phase] ?? s.phase
  return s.phase === 'running' && s.mode ? `${f} (${s.mode})` : f
})
const egenNamn = computed(() => `Station ${s.station || '?'}${s.side ? ` · sida ${s.side}` : ''}`)
const kan = computed(() => rot.kanBorjaOm())

const rader = computed(() =>
  STATIONER.map((n) => {
    const o = s.ovriga[n]
    const sidor = o ? Object.entries(o.modes) : []
    const lage = !o ? '—' : sidor.length ? sidor.map(([k, v]) => `${k}: ${v}`).join(' · ') : (o.mode ?? '—')
    return {
      n,
      egen: n === s.station,
      lage,
      runda: o?.round ? String(o.round) : '—',
      grupp: o?.group != null ? String(o.group) : '—',
      korning: o?.sessionId != null ? String(o.sessionId) : '—',
    }
  }),
)
</script>

<template>
  <div
    class="op-hot"
    @pointerdown="onDown"
    @pointerup="clearHold"
    @pointerleave="clearHold"
    @pointercancel="clearHold"
    @contextmenu.prevent
  />
  <div class="op-ring" :class="{ 'op-ring--on': ring }" />
  <div v-if="oppen" class="op" @pointerdown="pigga">
    <div class="op__box" @click.stop>
      <header class="op__head">
        <span class="op__title">Operatör</span>
        <span class="op__egen">{{ egenNamn }}</span>
      </header>
      <p class="op__nu">
        <b>{{ egenFas }}</b>
        <span v-if="s.group != null"> · testgrupp {{ s.group }} · runda {{ s.round }}</span>
        <span v-if="!s.connected && s.phase !== 'off'" class="op__varn"> · ingen kontakt med brokern</span>
      </p>

      <table class="op__tab">
        <thead>
          <tr><th>Station</th><th>Läge</th><th>Runda</th><th>Grupp</th><th>Körning</th></tr>
        </thead>
        <tbody>
          <tr v-for="r in rader" :key="r.n" :class="{ 'op__rad--egen': r.egen }">
            <td>st{{ r.n }}</td>
            <td>{{ r.lage }}</td>
            <td>{{ r.runda }}</td>
            <td>{{ r.grupp }}</td>
            <td>{{ r.korning }}</td>
          </tr>
        </tbody>
      </table>
      <p class="op__fot">Läge = stationens senaste station&lt;N&gt;/mode (tutorial · skarp · lek). Runda/grupp ur regi.</p>

      <div class="op__knappar">
        <button class="op__btn op__btn--om" :class="{ 'op__btn--bekrafta': bekrafta }" :disabled="!kan" @click="borjaOm">
          {{ bekrafta ? 'Tryck igen för att börja om' : 'Börja om stationen (samma runda)' }}
        </button>
        <button class="op__btn" @click="stang">Stäng</button>
      </div>
      <p v-if="!kan" class="op__fot">Ingen grupp står vid stationen just nu — inget att börja om.</p>
      <p v-if="kvitto" class="op__kvitto">{{ kvitto }}</p>
    </div>
  </div>
</template>

<style scoped>
.op-hot {
  position: fixed;
  right: 0;
  bottom: 0;
  width: 64px;
  height: 64px;
  z-index: 2147483646;
  background: transparent;
  touch-action: none;
}
.op-ring {
  position: fixed;
  right: 12px;
  bottom: 12px;
  width: 40px;
  height: 40px;
  z-index: 2147483646;
  border: 3px solid rgba(255, 255, 255, 0.85);
  border-top-color: transparent;
  border-radius: 50%;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s;
  animation: op-spin 1s linear infinite;
}
.op-ring--on {
  opacity: 1;
}
@keyframes op-spin {
  to {
    transform: rotate(360deg);
  }
}
.op {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(8, 7, 5, 0.9);
  font-family: system-ui, sans-serif;
  color: #eee;
}
.op__box {
  width: min(44rem, 92vw);
  max-height: 92vh;
  overflow: auto;
  padding: 1.4rem 1.6rem;
  border: 1px solid #555;
  border-radius: 14px;
  background: #15130f;
}
.op__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 1rem;
}
.op__title {
  font: 800 1.5rem system-ui;
  letter-spacing: 0.04em;
}
.op__egen {
  font: 600 1rem system-ui;
  color: #bbb;
}
.op__nu {
  margin: 0.6rem 0 1rem;
  font-size: 1.05rem;
}
.op__varn {
  color: #ff9a7a;
}
.op__tab {
  width: 100%;
  border-collapse: collapse;
  font-size: 1rem;
}
.op__tab th,
.op__tab td {
  padding: 0.35rem 0.5rem;
  text-align: left;
  border-bottom: 1px solid #333;
}
.op__tab th {
  font-weight: 600;
  color: #999;
}
.op__rad--egen td {
  color: #ffd9a0;
  font-weight: 700;
}
.op__fot {
  margin: 0.5rem 0 0;
  font-size: 0.85rem;
  color: #888;
}
.op__knappar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.8rem;
  margin-top: 1.2rem;
}
.op__btn {
  font: 800 1.1rem system-ui;
  padding: 0.9rem 1.4rem;
  border-radius: 10px;
  border: 0;
  background: #333;
  color: #fff;
  cursor: pointer;
}
.op__btn--om {
  background: #8a5a00;
}
.op__btn--bekrafta {
  background: #c0392b;
}
.op__btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.op__kvitto {
  margin: 0.8rem 0 0;
  font-weight: 700;
  color: #9fe39f;
}
</style>
