import { describe, expect, it } from 'vitest'
import { gruppEtikett, gruppLogga, gruppSlug } from './grupp'

describe('gruppens identitet på skärmen (Josef 2026-11-30)', () => {
  it('slug utan diakritiska tecken', () => {
    expect(gruppSlug('fågel')).toBe('fagel')
    expect(gruppSlug(' Sork ')).toBe('sork')
  })
  it('"GRUPP SORK", norska "GRUPPE", utan namn "GRUPP 2", ingen grupp → null', () => {
    expect(gruppEtikett('sork', 1)).toBe('GRUPP SORK')
    expect(gruppEtikett('fågel', 4)).toBe('GRUPP FÅGEL')
    expect(gruppEtikett('sork', 1, 'no')).toBe('GRUPPE SORK')
    expect(gruppEtikett(null, 2)).toBe('GRUPP 2')
    expect(gruppEtikett('', 2)).toBe('GRUPP 2')
    expect(gruppEtikett(null, null)).toBeNull()
  })
  it('logga bara för kända grupper, under appens base', () => {
    expect(gruppLogga('sork', '/')).toBe('/media/grupp/sork.png')
    expect(gruppLogga('fågel', '/st3')).toBe('/st3/media/grupp/fagel.png')
    expect(gruppLogga('mus', '/')).toBeNull()
    expect(gruppLogga(null, '/')).toBeNull()
  })
})
