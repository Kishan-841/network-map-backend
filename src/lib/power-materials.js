import { ApiError } from './api-error.js'

/**
 * Power jobs (part 6, spec docs/superpowers/specs/2026-11-28-technicians-06-power-jobs-design.md):
 * the materials a technician picks for a building's before / after setup. Keys are a stable API —
 * stored in PowerJob.beforeMaterials / afterMaterials and shown on the web and in the app.
 * Add keys at will; never rename or remove one that may already be stored.
 */
const item = (group) => (key, label) => ({ key, label, group })
const closure = item('Closure')
const cassette = item('Cassette')
const splitter = item('Splitter')

export const POWER_MATERIALS = Object.freeze([
  closure('CLOSURE_TIFFIN', 'Tiffin closure'),
  closure('CLOSURE_JUMBO_4WAY', 'Jumbo 4-way closure'),
  cassette('CASSETTE_1X2', 'Cassette 1×2'),
  cassette('CASSETTE_1X4', 'Cassette 1×4'),
  cassette('CASSETTE_1X8', 'Cassette 1×8'),
  cassette('CASSETTE_1X16', 'Cassette 1×16'),
  splitter('SPLITTER_1X2', 'Splitter 1×2'),
  splitter('SPLITTER_1X4', 'Splitter 1×4'),
  splitter('SPLITTER_1X8', 'Splitter 1×8'),
  splitter('SPLITTER_1X16', 'Splitter 1×16'),
])

const KEYS = new Set(POWER_MATERIALS.map((m) => m.key))
export const MAX_QTY = 100

/** A materials list from a form field (JSON string) or JSON body (array). Empty is allowed. */
export function parseMaterials(raw) {
  if (raw === undefined || raw === null || raw === '') return []
  let list = raw
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw)
    } catch {
      throw ApiError.badRequest('Materials must be a JSON list')
    }
  }
  if (!Array.isArray(list)) throw ApiError.badRequest('Materials must be a list')
  const seen = new Set()
  return list.map((m) => {
    const key = m?.key
    const qty = m?.qty
    if (!KEYS.has(key)) throw ApiError.badRequest(`Unknown material: ${key}`)
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw ApiError.badRequest(`Quantity must be 1–${MAX_QTY}`)
    if (seen.has(key)) throw ApiError.badRequest(`${key} is listed twice`)
    seen.add(key)
    return { key, qty }
  })
}

/** Adds several materials lists together: { KEY: total }. */
export function sumMaterials(lists) {
  const out = {}
  for (const list of lists) for (const { key, qty } of list ?? []) out[key] = (out[key] ?? 0) + qty
  return out
}
