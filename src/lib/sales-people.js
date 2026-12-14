import { prisma } from './prisma.js'

/**
 * The sales team as the sales dashboard and cold-call leads see it (one rule, two features — 11 Dec 2026).
 * ADMIN: everyone (null). SALES_MANAGER: self + their team leaders + every executive under them. TEAM_LEADER: self +
 * their executives. SALES_EXECUTIVE: self. Any other role: nobody.
 */
export const SALES_ROLES = new Set(['SALES_EXECUTIVE', 'TEAM_LEADER', 'SALES_MANAGER'])
export const SALES_PEOPLE_SELECT = { id: true, name: true, email: true, role: true, isActive: true, managerId: true, teamLeaderId: true }

export const loadSalesPeople = () => prisma.user.findMany({ where: { role: { in: [...SALES_ROLES] } }, select: SALES_PEOPLE_SELECT })

/** @returns {Set<string> | null} who the actor may see; null = everyone. */
export function salesScopeIds(actor, people) {
  if (actor.role === 'ADMIN') return null
  if (actor.role === 'SALES_EXECUTIVE') return new Set([actor.id])
  if (actor.role === 'TEAM_LEADER') return new Set([actor.id, ...people.filter((p) => p.teamLeaderId === actor.id).map((p) => p.id)])
  if (actor.role === 'SALES_MANAGER') {
    const leaders = new Set(people.filter((p) => p.role === 'TEAM_LEADER' && p.managerId === actor.id).map((p) => p.id))
    return new Set([actor.id, ...people.filter((p) => p.managerId === actor.id || leaders.has(p.teamLeaderId)).map((p) => p.id)])
  }
  return new Set()
}
