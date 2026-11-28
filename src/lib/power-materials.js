import { ApiError } from './api-error.js'
import { CABLE_DIRECTIONS, CLOSURE_CABLE_CORES, FIBER_TYPES } from './fiber-constants.js'

/**
 * Power jobs (part 6, spec docs/superpowers/specs/2026-11-28-technicians-06-power-jobs-design.md):
 * the materials a technician picks for a building's before / after setup. Keys are a stable API —
 * stored in PowerJob.beforeMaterials / afterMaterials and shown on the web and in the app.
 * Add keys at will; never rename or remove one that may already be stored.
 */
// The same types the web's closure / splitter / cable forms use (fiber-constants.js,
// closure.schemas.js CLOSURE_KINDS, Prisma SplitterRatio / SplitterLocation) — change together.
const CLOSURES = [
  ['JUMBO', 'Jumbo'],
  ['TIFFIN', '2 way tiffin'],
  ['COMPASS', '4 way compass'],
  ['FDC', 'FDC'],
  ['PATCHPANEL', 'Patch panel'],
]
const CASSETTES = ['1X2', '1X4', '1X8', '1X16']
const SPLITTER_TYPES = ['S1', 'S2', 'S3']
const RATIOS = ['1X2', '1X4', '1X6', '1X8', '1X16']
const CABLE_DIRECTION_LABELS = { IN: 'in', OUT: 'out' }
const FIBER_TYPE_LABELS = { MAIN_SF: 'Main SF', SUB_SF: 'Sub-SF', DROP_CABLE: 'Drop cable' }

const x = (r) => r.replace('X', '×')
const colon = (r) => r.replace('X', ':')

/**
 * Every pickable material: { key, label, short, group, parts? }. Splitters and fibre cables are
 * built from parts (type + ratio; direction + cable type + cores), so the app can offer them the
 * way the web forms do, and the key still names one exact thing.
 */
export const POWER_MATERIALS = Object.freeze([
  ...CLOSURES.map(([k, label]) => ({ key: `CLOSURE_${k}`, label: k === 'FDC' || k === 'PATCHPANEL' ? label : `${label} closure`, short: label, group: 'Closure' })),
  ...CASSETTES.map((r) => ({ key: `CASSETTE_${r}`, label: `Cassette ${x(r)}`, short: x(r), group: 'Cassette' })),
  ...SPLITTER_TYPES.flatMap((t) =>
    RATIOS.map((r) => ({ key: `SPLITTER_${t}_${r}`, label: `Splitter ${t} ${colon(r)}`, short: `${t} ${colon(r)}`, group: 'Splitter', parts: { type: t, ratio: colon(r) } })),
  ),
  // Fibre in and fibre out are separate groups: a job records the cables coming in and going out apart.
  ...CABLE_DIRECTIONS.flatMap((d) =>
    FIBER_TYPES.flatMap((ft) =>
      CLOSURE_CABLE_CORES.map((c) => ({
        key: `CABLE_${d}_${ft}_${c}`,
        label: `Fibre ${CABLE_DIRECTION_LABELS[d]} · ${FIBER_TYPE_LABELS[ft]} · ${c}F`,
        short: `${FIBER_TYPE_LABELS[ft]} · ${c}F`,
        group: `Fibre ${CABLE_DIRECTION_LABELS[d]}`,
        parts: { fiberType: ft, cores: c },
      })),
    ),
  ),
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
