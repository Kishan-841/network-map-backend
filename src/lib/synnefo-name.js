/**
 * Sales person names as Synnefo shows them (spec docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md).
 * They are typed by hand — mixed case, extra spaces, middle names, slips — so credit uses an exact name an admin
 * confirmed for each user, compared by this key. Suggestions only help the admin pick; they never credit anyone.
 */

/** "  MADHAV  jalba More " → "madhav jalba more"; blank → null. */
export function nameKey(text) {
  const key = String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  return key === '' ? null : key
}

const tokensOf = (text) =>
  String(text ?? '')
    .toLowerCase()
    .split(/[\s._-]+/)
    .map((t) => t.replace(/[^a-z]/g, ''))
    .filter((t) => t.length > 1)

const MAX_SUGGESTIONS = 5

/**
 * Synnefo names that look like this user, best first: one point per word shared with the user's name or email
 * (before the @), one more when both the first and the last word of the Synnefo name are shared.
 *
 * @param {{ name: string, email: string }} user
 * @param {{ name: string, count: number }[]} seen
 * @returns {{ name: string, count: number, score: number }[]}
 */
export function suggestNames(user, seen) {
  const mine = new Set([...tokensOf(user?.name), ...tokensOf(String(user?.email ?? '').split('@')[0])])
  const out = []
  for (const s of seen) {
    const words = tokensOf(s.name)
    if (!words.length) continue
    let score = new Set(words.filter((w) => mine.has(w))).size
    if (score === 0) continue
    if (words.length > 1 && mine.has(words[0]) && mine.has(words.at(-1))) score += 1
    out.push({ name: s.name, count: s.count, score })
  }
  return out.sort((a, b) => b.score - a.score || b.count - a.count || a.name.localeCompare(b.name)).slice(0, MAX_SUGGESTIONS)
}
