<script setup lang="ts">
/**
 * Helskärms-overlay för regis filmer + apparna på broker-NUC:en (station-kit/film). Lägg i appens rot — i
 * varje fönster. Medan något visas täcker den hela stationsappen (inga klick når stationen) och stationens
 * eget ljud tystas (ljudet är master i centralhögtalaren); efteråt återställs ljudläget.
 *
 * Två lager: appens iframe (fasens app) underst och filmens iframe ovanpå. Appens iframe har en egen
 * nyckel (appSrc) och står först i DOM:en, så den laddas inte om när filmen kommer eller går
 * (SOM.md "Appar i riggen": SYV-appen behåller personernas röster under "Utskrivningen").
 */
import { watch } from 'vue'
import { useFilm } from './stationFilm'
import { audio } from '../audio/AudioEngine'

const film = useFilm()
let varTyst: boolean | null = null

watch(
  film.synlig,
  (on) => {
    if (on && varTyst === null) {
      varTyst = audio.muted
      audio.setMuted(true)
    } else if (!on && varTyst !== null) {
      audio.setMuted(varTyst)
      varTyst = null
    }
  },
  { immediate: true },
)
</script>

<template>
  <Teleport to="body">
    <div v-if="film.synlig.value" class="xy-film-overlay">
      <iframe
        v-if="film.appSrc.value"
        :key="'app:' + film.appSrc.value"
        class="xy-film-app"
        :src="film.appSrc.value"
        allow="autoplay; fullscreen"
        title="App"
      />
      <iframe
        v-if="film.filmSrc.value"
        :key="'film:' + film.filmSrc.value"
        class="xy-film-film"
        :src="film.filmSrc.value"
        allow="autoplay; fullscreen"
        title="Film"
      />
    </div>
  </Teleport>
</template>

<style scoped>
.xy-film-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  background: #000;
  cursor: none;
}
.xy-film-overlay iframe {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: 0;
  background: #000;
}
.xy-film-overlay .xy-film-app {
  z-index: 0;
}
.xy-film-overlay .xy-film-film {
  z-index: 1;
}
</style>
