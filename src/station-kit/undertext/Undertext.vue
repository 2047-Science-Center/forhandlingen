<script setup lang="ts">
/**
 * Undertextlagret (station-kit, gemensamt i riggen): ritar raden som gäller vid `tid` ur
 * `rader` (overlay.json-format, XY-TEXTLAGER). Klockan ägs av den som spelar ljudet/klippet.
 * Lägg den i en positionerad förälder; den täcker föräldern och placerar sig själv.
 *
 * Placering = samma regel som centralfilmerna (XY-TEXTLAGER §8): plattans underkant 10 % av BILDENS
 * höjd ovanför bildens nederkant, plattan växer uppåt. `bild` = klippets bildformat (bredd/höjd, t.ex. 16/9)
 * när klippet visas med object-fit: contain — då räknas marginalen från den synliga bilden, inte från
 * svarta kanter. Utan `bild` är hela föräldern bilden. Max 2 rader: en rad i datan bör vara ≤ 110 tecken.
 */
import { computed } from 'vue'
import { radVid, textPa, type Sprak, type UndertextRad } from './undertext'

const props = withDefaults(defineProps<{ rader: readonly UndertextRad[]; tid: number; sprak?: Sprak; bild?: number }>(), {
  sprak: 'sv',
  bild: undefined,
})

const rad = computed(() => radVid(props.rader, props.tid))
const text = computed(() => textPa(rad.value, props.sprak))
const yta = computed(() => (props.bild ? { '--ut-bild': String(props.bild) } : undefined))
</script>

<template>
  <div class="ut-yta" :class="{ 'ut-yta--bild': props.bild }" :style="yta" aria-live="polite">
    <div class="ut">
      <Transition name="ut">
        <p v-if="text" :key="text" class="ut__rad">{{ text }}</p>
      </Transition>
    </div>
  </div>
</template>

<style scoped>
/* Ytan = föräldern; containerenheterna (cqw/cqh) mäter den. --ut-bh = den synliga bildens höjd. */
.ut-yta { position: absolute; inset: 0; container-type: size; pointer-events: none; z-index: 20; }
.ut { --ut-bh: 100cqh; position: absolute; left: 0; right: 0; bottom: calc((100cqh - var(--ut-bh)) / 2 + var(--ut-bh) * 0.1); display: grid; justify-items: center; align-items: end; }
.ut-yta--bild .ut { --ut-bh: min(100cqh, 100cqw / var(--ut-bild)); }
/* Raderna staplas i samma rutnätscell, nederkantsjusterade: den som tonar ut ligger kvar där den stod
   (förr blev den position: absolute och föll ner under nederkanten medan den tonade ut). */
.ut__rad {
  grid-area: 1 / 1; margin: 0; max-width: min(56ch, 87.5cqw); padding: 0.35em 0.8em; text-align: center; text-wrap: balance;
  font-family: var(--font-mono); font-size: clamp(1.1rem, calc(var(--ut-bh) * 0.042), 2.1rem); line-height: 1.35; letter-spacing: 0.01em;
  color: var(--color-ink-strong); background: rgba(3, 8, 6, 0.78); border-radius: 8px;
  box-shadow: 0 0 0 1px rgba(var(--mode-accent-rgb), 0.25); text-shadow: var(--glow-soft);
}
.ut-enter-active { transition: opacity 140ms ease-out; }
.ut-leave-active { transition: opacity 100ms ease-in; }
.ut-enter-from, .ut-leave-to { opacity: 0; }
</style>
