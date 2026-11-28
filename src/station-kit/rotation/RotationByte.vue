<script setup lang="ts">
/**
 * Rotationsfilmen vid bytet (Lager A — IDENTISK i alla X&Y-stationer). Logik + fallback: rotationsfilm.ts.
 * Monteras av RotationScreens.vue (finns redan i varje stationsapps rot) → inga ingrepp i apparna.
 *
 *   lek (lila)   → nästa rundas film förladdas dolt (opacity 0, inga klick)
 *   bytet        → filmen täcker skärmen i ~8 s (inga klick når gruppskärmen) → tonas bort
 *   efteråt      → gruppskärmen (entréns ankomst: Sida A / Sida B + namnen) för gruppen som kommer in
 *
 * Ligger under regis filmer (FilmOverlay, z 2147483000) men över allt i stationsappen.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRotation } from './rotation'
import { useFilm } from '../film/stationFilm'
import { rotationsfilmPa, rotationsfilmSrc, skapaByteStyrning, type FilmMeddelande } from './rotationsfilm'

/** Rundor i rotationen (4 grupper × 4 stationer) — ingen förladdning efter sista rundan. */
const ANTAL_RUNDOR = 4

const rot = useRotation()
const s = rot.state
const film = useFilm()
const pa = rotationsfilmPa()
const ram = ref<HTMLIFrameElement | null>(null)

/** Regis HTTP (där filmpaketen bor) — tom = rotationsfilmen av → dagens beteende. */
const regi = computed(() => (pa && film.state.enabled ? film.state.regiUrl : ''))

const styr = skapaByteStyrning({
  post: (m) => ram.value?.contentWindow?.postMessage(m, '*'),
  klar: () => rot.byteKlar(),
})

// Bytet: rotationen satte byte → spela filmen (eller släpp direkt till gruppskärmen om den inte kan visas).
watch(
  () => s.byte,
  (b) => {
    if (!b) {
      styr.stopp(false)
      return
    }
    if (!regi.value || film.synlig.value) {
      rot.byteKlar()
      return
    }
    styr.starta(rotationsfilmSrc(regi.value, b.station, b.round))
  },
  { immediate: true },
)

// Förladdning under lek: nästa rundas film står redo på första bildrutan när bytet kommer.
watch(
  () => [s.phase, s.round, s.station, regi.value] as const,
  ([phase, round, station, url]) => {
    if (s.byte) return // bytet äger iframen
    if (phase === 'lek' && url && station && round >= 1 && round < ANTAL_RUNDOR)
      styr.forladda(rotationsfilmSrc(url, station, round + 1))
    else styr.slappForladdning()
  },
  { immediate: true },
)

function onMessage(e: MessageEvent): void {
  if (!ram.value || e.source !== ram.value.contentWindow) return
  styr.meddelande(e.data as FilmMeddelande)
}
onMounted(() => window.addEventListener('message', onMessage))
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
  styr.stopp(false)
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="styr.state.src"
      class="xy-rotbyte"
      :class="{ 'xy-rotbyte--synlig': styr.state.synlig }"
      :aria-hidden="!styr.state.synlig"
    >
      <iframe ref="ram" :src="styr.state.src" allow="autoplay" title="Rotation" tabindex="-1" />
    </div>
  </Teleport>
</template>

<style scoped>
.xy-rotbyte {
  position: fixed;
  inset: 0;
  z-index: 2147482990;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.4s ease; /* = TONA_MS: uttoningen till gruppskärmen */
}
.xy-rotbyte--synlig {
  /* In direkt när filmen står redo (den börjar med en vit blixt) — hänger aldrig på en övergång. */
  transition: none;
  opacity: 1;
  pointer-events: auto;
  cursor: none;
  background: #1a1d12;
}
.xy-rotbyte iframe {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: 0;
  background: transparent;
  pointer-events: none;
}
</style>
