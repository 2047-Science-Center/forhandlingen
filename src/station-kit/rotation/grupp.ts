/**
 * Gruppens identitet på skärmen (Lager A, IDENTISK i alla X&Y-stationer).
 * Josef 2026-11-30: deltagarna ser "GRUPP SORK" (inte "TESTGRUPP 2") i ankomsten, i flashen `valkommen`,
 * på rotationsskärmarna och i incheckningen. Namnet kommer från regi (station<N>/group group_name, SOM.md).
 * Utan namn (manuellt val, DB nere) står numret: "GRUPP 2".
 *
 * Loggorna (gula pixelhuvuden, samma som presentationen) ligger i stationens public/media/grupp/<slug>.png.
 */

/** Grupper som har en logga i public/media/grupp/. */
export const GRUPP_LOGGOR = ['sork', 'katt', 'hund', 'fagel'] as const

/** "fågel" → "fagel" (filnamn), gemener utan diakritiska tecken. */
export function gruppSlug(namn: string): string {
  return namn
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Ordet "grupp" på skärmen, per språk. */
export const GRUPP_ORD = { sv: 'GRUPP', no: 'GRUPPE' } as const

/**
 * Rubriken deltagarna ser: "GRUPP SORK" / norska "GRUPPE SORK". Utan namn: "GRUPP 2". Ingen grupp alls: null.
 */
export function gruppEtikett(
  groupName: string | null | undefined,
  group: number | null | undefined,
  sprak: 'sv' | 'no' = 'sv',
): string | null {
  const ord = GRUPP_ORD[sprak] ?? GRUPP_ORD.sv
  const namn = groupName?.trim()
  if (namn) return `${ord} ${namn.toLocaleUpperCase('sv')}`
  if (group != null) return `${ord} ${group}`
  return null
}

/** Loggans url (stationens public/media/grupp/<slug>.png), eller null om gruppen saknar logga. */
export function gruppLogga(groupName: string | null | undefined, base: string = import.meta.env.BASE_URL ?? '/'): string | null {
  if (!groupName?.trim()) return null
  const slug = gruppSlug(groupName)
  if (!(GRUPP_LOGGOR as readonly string[]).includes(slug)) return null
  return `${base.endsWith('/') ? base : `${base}/`}media/grupp/${slug}.png`
}
