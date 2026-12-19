import { encodeWgr1, pickScaleOffset, decodeWgr1 } from '../src/lib/wxPack/wgr1.ts'
import { packFieldById, buildPackIndex, cycleDirName, buildForecastSteps } from './wxPack.mjs'
import { decodeGrib2 } from '../src/lib/windGrid/grib2.ts'
import { deaccumulateEcmwfStep, computeThunderGrid } from '../src/lib/wxPack/thunderRule.ts'
import {
  ECMWF_FIELDS,
  FORECAST_BOX,
  cropIfsToGfs,
  fetchEcmwfIndex,
  getCandidateCycles,
  ECMWF_MAX_AVAILABLE_STEP,
  ECMWF_DEFAULT_MAX_STEP,
  ECMWF_DEFAULT_STEPS,
  ECMWF_GUST3_PARAM,
  ECMWF_GUST3_STEPS,
  isEcmwfGust3Step,
  combineGust3Planes,
  convertEcmwfFieldPlanes,
  synthesizeEcmwfStep0,
  computeEcmwfThunder,
} from '../src/lib/wxPack/ecmwfPack.ts'
import fs from 'node:fs'
import path from 'node:path'

export {
  ECMWF_FIELDS,
  FORECAST_BOX,
  cropIfsToGfs,
  fetchEcmwfIndex,
  ECMWF_MAX_AVAILABLE_STEP,
  ECMWF_DEFAULT_MAX_STEP,
  ECMWF_DEFAULT_STEPS,
  ECMWF_GUST3_PARAM,
  ECMWF_GUST3_STEPS,
  isEcmwfGust3Step,
  combineGust3Planes,
  convertEcmwfFieldPlanes,
  synthesizeEcmwfStep0,
  computeEcmwfThunder,
}

const GFS_NI = Math.round((FORECAST_BOX.maxLon - FORECAST_BOX.minLon) / 0.25) + 1 // 541
const GFS_NJ = Math.round((FORECAST_BOX.maxLat - FORECAST_BOX.minLat) / 0.25) + 1 // 261
const GFS_LA1 = FORECAST_BOX.minLat
const GFS_LO1 = FORECAST_BOX.minLon

function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const ECMWF_BASE = 'https://data.ecmwf.int/forecasts'
const KEEP_CYCLES = 2

/**
 * Reads the whole body now, so a connection that drops mid-file is retried
 * (and stays under the same time limit) instead of failing the whole run.
 */
async function withBody(res) {
  const body = await res.arrayBuffer()
  return { ok: res.ok, status: res.status, headers: res.headers, arrayBuffer: async () => body }
}

// ECMWF's own copy of the same open-data files, same paths, same licence.
// Used only when data.ecmwf.int keeps refusing or failing a request.
const ECMWF_MIRROR_BASE = 'https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com'

function mirrorUrlFor(url) {
  return url.startsWith(`${ECMWF_BASE}/`) ? ECMWF_MIRROR_BASE + url.slice(ECMWF_BASE.length) : null
}

function retryDelayMs(res, attempt) {
  const header = res?.headers?.get?.('retry-after')
  const seconds = header != null ? Number(header) : NaN
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 120) * 1000
  return Math.min(Math.pow(2, attempt) * 2000, 60000)
}

async function fetchOnce(url, range, fetchImpl, maxRetries) {
  let attempt = 0
  let last = null
  while (attempt <= maxRetries) {
    try {
      const headers = {
        'User-Agent': 'wx-region-cut/1 (personal weather tool)'
      }
      if (range) headers['Range'] = `bytes=${range}`

      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 60000)

      try {
        const res = await fetchImpl(url, { headers, signal: controller.signal })
        if (res.ok || res.status === 206) {
          // the 0-0 request only asks whether the file exists; its body is never read
          return range === '0-0' ? res : await withBody(res)
        }
        last = res
        if (res.status === 404 || res.status === 403) return res
      } finally {
        clearTimeout(timeoutId)
      }
    } catch (err) {
      last = { ok: false, status: 0, error: err?.message || String(err) }
    }
    attempt++
    if (attempt <= maxRetries) await sleep(retryDelayMs(last, attempt))
  }
  return last
}

/**
 * Fetch from data.ecmwf.int with retries (honouring Retry-After), then from
 * ECMWF's mirror when the main site still refuses or fails. Always returns a
 * response-like object, never undefined, so a caller can say why it stopped.
 */
export async function fetchWithRetry(url, range, fetchImpl, maxRetries = 5) {
  const first = await fetchOnce(url, range, fetchImpl, maxRetries)
  if (first && (first.ok || first.status === 206 || first.status === 404)) return first
  const mirror = mirrorUrlFor(url)
  if (!mirror) return first
  const second = await fetchOnce(mirror, range, fetchImpl, 2)
  if (second && (second.ok || second.status === 206)) {
    console.error(`[ECMWF] main site gave ${describe(first)} for ${url}; used the mirror`)
    return second
  }
  return first
}

function describe(res) {
  if (!res) return 'no answer'
  if (res.error) return `error ${res.error}`
  return `HTTP ${res.status}`
}

async function fetchIndexWithRetry(cycleUtc, step, fetchImpl) {
  const dateStr = `${cycleUtc.slice(0, 4)}${cycleUtc.slice(5, 7)}${cycleUtc.slice(8, 10)}`
  const runStr = cycleUtc.slice(11, 13)
  const url = `${ECMWF_BASE}/${dateStr}/${runStr}z/ifs/0p25/oper/${dateStr}${runStr}0000-${step}h-oper-fc.index`
  const res = await fetchWithRetry(url, null, fetchImpl)
  if (!res || !res.ok) return { entries: null, why: `index for step ${step}: ${describe(res)}` }
  try {
    const text = new TextDecoder().decode(await res.arrayBuffer())
    return { entries: text.split('\n').filter(Boolean).map((line) => JSON.parse(line)), why: null }
  } catch (err) {
    return { entries: null, why: `index for step ${step}: unreadable (${err?.message || err})` }
  }
}

export async function refreshCycle(pack, fetchImpl) {
  const envMax = process.env.WXREGIONCUT_ECMWF_MAX_STEP ? parseInt(process.env.WXREGIONCUT_ECMWF_MAX_STEP, 10) : ECMWF_DEFAULT_MAX_STEP
  const maxStep = Math.min(envMax, ECMWF_MAX_AVAILABLE_STEP)
  const steps = buildForecastSteps(maxStep)

  const cycles = getCandidateCycles()
  let cycleUtc = null

  const probeStep = steps.length > 0 ? steps[steps.length - 1] : 0
  for (const c of cycles) {
    const dateStr = `${c.slice(0, 4)}${c.slice(5, 7)}${c.slice(8, 10)}`
    const runStr = c.slice(11, 13)
    const baseUrl = `${ECMWF_BASE}/${dateStr}/${runStr}z/ifs/0p25/oper`
    const maxStepUrl = `${baseUrl}/${dateStr}${runStr}0000-${probeStep}h-oper-fc.grib2`

    try {
      const res = await fetchWithRetry(maxStepUrl, '0-0', fetchImpl)
      if (res && (res.ok || res.status === 206)) {
        cycleUtc = c
        break
      }
    } catch (e) {
      // Ignore
    }
  }

  if (!cycleUtc) return

  const dir = cycleDirName(cycleUtc)
  const outDir = path.join(pack.root, dir)
  if (fs.existsSync(path.join(outDir, 'index.json'))) return

  fs.mkdirSync(outDir, { recursive: true })

  let totalBytes = 0
  let totalRequests = 0
  let gust3ExtraBytes = 0
  let gust3ExtraRequests = 0
  const convertedFiles = []
  let cycleOk = true
  let stopReason = null
  const skipped = []

  // Track fields required across all steps
  const seenFields = new Set()
  let lastTp = null
  let lastCp = null

  for (const step of steps) {
    const { entries: indexEntries, why: indexWhy } = await fetchIndexWithRetry(cycleUtc, step, fetchImpl)
    totalRequests++
    if (!indexEntries) {
      stopReason = indexWhy
      cycleOk = false; break
    }

    const dateStr = `${cycleUtc.slice(0, 4)}${cycleUtc.slice(5, 7)}${cycleUtc.slice(8, 10)}`
    const runStr = cycleUtc.slice(11, 13)
    const fileBase = `${dateStr}${runStr}0000-${step}h-oper-fc.grib2`
    const grib2Url = `${ECMWF_BASE}/${dateStr}/${runStr}z/ifs/0p25/oper/${fileBase}`

    // Group fields
    const stepFiles = []

    // Unique list of target fields avoiding dupes for wind pairs
    const uniqueFields = []
    for (const fm of ECMWF_FIELDS) {
      if (!uniqueFields.find(f => f.id === fm.id)) {
        uniqueFields.push(fm)
      }
    }

    for (const fieldMap of uniqueFields) {
      if (fieldMap.id === 'gust' && step === 0) continue

      const def = packFieldById(fieldMap.id)
      const outFile = path.join(outDir, fieldMap.id, `${step}.wgr1`)

      const isDeaccumulated = fieldMap.id === 'rain3' || fieldMap.id === 'conv3'
      const isGust3 = fieldMap.id === 'gust' && isEcmwfGust3Step(step)

      if (!isDeaccumulated && fs.existsSync(outFile)) {
        const buf = fs.readFileSync(outFile)
        const grid = decodeWgr1(buf)
        stepFiles.push({
          fieldId: fieldMap.id,
          stepHours: step,
          bytes: buf.length,
          min: grid.meta.min,
          max: grid.meta.max,
          ...(grid.meta.rainWindowH != null ? { rainWindowH: grid.meta.rainWindowH } : {}),
        })
        seenFields.add(fieldMap.id)
        continue
      }

      const targetEntries = []
      if (isGust3) {
         // Steps 96..144 publish the gust as 10fg3, a maximum over the preceding
         // 3 hours. The 6-hour pack step needs both 3-hour windows, cell by cell.
         const levTypeKey = 'sfc'
         const entry = indexEntries.find(e => e.param === ECMWF_GUST3_PARAM && e.levtype === levTypeKey)
         if (!entry) continue

         const prevStep = step - 3
         const { entries: prevIndexEntries } = await fetchIndexWithRetry(cycleUtc, prevStep, fetchImpl)
         totalRequests++
         const prevEntry = prevIndexEntries?.find(e => e.param === ECMWF_GUST3_PARAM && e.levtype === levTypeKey)
         if (!prevEntry) continue

         const prevBase = `${dateStr}${runStr}0000-${prevStep}h-oper-fc.grib2`
         const prevUrl = `${ECMWF_BASE}/${dateStr}/${runStr}z/ifs/0p25/oper/${prevBase}`
         targetEntries.push({ ...fieldMap, entry, _url: grib2Url })
         targetEntries.push({ ...fieldMap, entry: prevEntry, _url: prevUrl, _gust3Previous: true })
      } else if (fieldMap.pairWith) {
         const param1 = ECMWF_FIELDS.find(f => f.id === fieldMap.id && f.number === 2).param // u component
         const param2 = ECMWF_FIELDS.find(f => f.id === fieldMap.id && f.number === 3).param // v component
         const levTypeKey = fieldMap.levelType === 103 ? 'sfc' : 'pl'
         const levVal = fieldMap.levelValue / 100

         const entryU = indexEntries.find(e => e.param === param1 && e.levtype === levTypeKey && (levTypeKey === 'pl' ? e.levelist == levVal : true))
         const entryV = indexEntries.find(e => e.param === param2 && e.levtype === levTypeKey && (levTypeKey === 'pl' ? e.levelist == levVal : true))

         if (entryU) targetEntries.push({ ...ECMWF_FIELDS.find(f => f.id === fieldMap.id && f.param === param1), entry: entryU })
         if (entryV) targetEntries.push({ ...ECMWF_FIELDS.find(f => f.id === fieldMap.id && f.param === param2), entry: entryV })
      } else {
         const levTypeKey = fieldMap.levelType === 100 ? 'pl' : 'sfc'
         const levVal = fieldMap.levelValue / 100
         const entry = indexEntries.find(e => e.param === fieldMap.param && e.levtype === levTypeKey && (levTypeKey === 'pl' ? e.levelist == levVal : true))
         if (entry) targetEntries.push({ ...fieldMap, entry })
      }

      if (targetEntries.length === 0 || (fieldMap.pairWith && targetEntries.length < 2)) {
         continue
      }

      const planes = []
      let validTimeIso = null
      let referenceTimeIso = null

      for (const t of targetEntries) {
         const range = `${t.entry._offset}-${t.entry._offset + t.entry._length - 1}`
         await sleep(1000)
         const gribRes = await fetchWithRetry(t._url ?? grib2Url, range, fetchImpl)
         totalRequests++
         if (!gribRes || !gribRes.ok) {
           skipped.push(`${fieldMap.id} step ${step}: ${describe(gribRes)}`)
           continue
         }

         const buf = new Uint8Array(await gribRes.arrayBuffer())
         totalBytes += buf.length
         if (t._gust3Previous) {
           gust3ExtraBytes += buf.length
           gust3ExtraRequests++
         }

         let decoded
         try {
           decoded = decodeGrib2(buf)
         } catch (e) {
           console.error(`[ECMWF] Decode failed for field ${fieldMap.id} (param ${t.entry.param} step ${step}):`, e?.message || e)
           throw e
         }
         if (!decoded || !decoded.fields || decoded.fields.length === 0) continue

         const field = decoded.fields[0]

         const { values } = cropIfsToGfs(field, t.conversion)
         planes.push(values)
         // The current step (first entry) supplies the valid time; a gust 3-hour
         // window from S-3 must not move the pack file's valid time backwards.
         if (validTimeIso == null) {
           validTimeIso = field.validTimeIso
           referenceTimeIso = field.referenceTimeIso
         }
      }

      let sourcePlanes = planes
      if (isGust3) {
        if (planes.length !== 2) continue
        sourcePlanes = [combineGust3Planes(planes[0], planes[1])]
      }
      if (sourcePlanes.length !== def.planes) continue

      const convRes = convertEcmwfFieldPlanes({
        fieldId: fieldMap.id,
        stepHours: step,
        planes: sourcePlanes,
        referenceTimeIso,
        validTimeIso,
        lastTp,
        lastCp,
        box: FORECAST_BOX,
      })
      if (!convRes) continue
      if (convRes.lastTp !== undefined) lastTp = convRes.lastTp
      if (convRes.lastCp !== undefined) lastCp = convRes.lastCp

      atomicWrite(outFile, convRes.wgr1)

      stepFiles.push({
        fieldId: def.id,
        stepHours: step,
        unit: def.unit,
        levelLabel: def.levelLabel,
        bytes: convRes.wgr1.length,
        min: convRes.min,
        max: convRes.max,
        ...(convRes.rainWindowH != null ? { rainWindowH: convRes.rainWindowH } : {}),
      })
      seenFields.add(fieldMap.id)
    }

    // If both conv3 and cape are available at this step, compute thunder diagnostic
    const hasConv3 = stepFiles.some(f => f.fieldId === 'conv3' && f.stepHours === step)
    const hasCape = stepFiles.some(f => f.fieldId === 'cape' && f.stepHours === step)
    if (hasConv3 && hasCape) {
      const thundrOut = path.join(outDir, 'thundr', `${step}.wgr1`)
      const convBuf = fs.readFileSync(path.join(outDir, 'conv3', `${step}.wgr1`))
      const capeBuf = fs.readFileSync(path.join(outDir, 'cape', `${step}.wgr1`))
      const convDec = decodeWgr1(convBuf)
      const capeDec = decodeWgr1(capeBuf)
      const thundrRes = computeEcmwfThunder({
        conv3Decoded: convDec,
        capeDecoded: capeDec,
        box: FORECAST_BOX,
      })
      const thundrDef = packFieldById('thundr')
      atomicWrite(thundrOut, thundrRes.wgr1)
      stepFiles.push({
        fieldId: 'thundr',
        stepHours: step,
        unit: thundrDef.unit,
        levelLabel: thundrDef.levelLabel,
        bytes: thundrRes.bytes,
        min: thundrRes.min,
        max: thundrRes.max,
      })
      seenFields.add('thundr')
    }

    if (!seenFields.has('wind10') || !seenFields.has('temp2')) {
      stopReason = `step ${step} has no ${!seenFields.has('wind10') ? '10 m wind' : '2 m temperature'}`
      cycleOk = false
      break
    }

    for (const f of stepFiles) convertedFiles.push(f)
  }

  if (skipped.length) {
    console.error(`[ECMWF] ${skipped.length} downloads failed: ${skipped.slice(0, 20).join('; ')}`)
  }
  if (!cycleOk || convertedFiles.length === 0) {
    console.error(
      `[ECMWF] Cycle ${cycleUtc} not built after ${totalRequests} requests: ${stopReason ?? 'no fields converted'}`,
    )
    return
  }

  // If subsequent steps produced rain3/conv3/thundr but step 0 lacks them,
  // synthesize zero-filled step 0 entries for consistency.
  const hasRain3 = convertedFiles.some((f) => f.fieldId === 'rain3')
  const hasStep0Rain3 = convertedFiles.some((f) => f.fieldId === 'rain3' && f.stepHours === 0)
  if (hasRain3 && !hasStep0Rain3) {
    const sample0 = convertedFiles.find((f) => f.stepHours === 0)
    if (sample0) {
      const decoded0 = decodeWgr1(fs.readFileSync(path.join(outDir, sample0.fieldId, '0.wgr1')))
      const synth = synthesizeEcmwfStep0({
        sampleMeta: decoded0.meta,
        hasRain3,
        hasThundr: convertedFiles.some((f) => f.fieldId === 'thundr'),
      })
      for (const item of synth) {
        atomicWrite(path.join(outDir, item.fieldId, '0.wgr1'), item.wgr1)
        convertedFiles.push(item)
      }
    }
  }

  // Publish
  const index = buildPackIndex({
    modelId: pack.modelId,
    cycleUtc,
    generatedAtMs: Date.now(),
    bbox: { minLat: FORECAST_BOX.minLat, maxLat: FORECAST_BOX.maxLat, minLon: FORECAST_BOX.minLon, maxLon: FORECAST_BOX.maxLon },
    grid: { nx: GFS_NI, ny: GFS_NJ, dx: 0.25, dy: 0.25 },
    steps,
    fields: convertedFiles
  })

  atomicWrite(path.join(outDir, 'index.json'), JSON.stringify(index, null, 2))

  // Cleanup old cycles
  const published = pack.listCycleDirs().filter((d) => fs.existsSync(path.join(pack.root, d, 'index.json')))
  for (const old of published.slice(0, Math.max(0, published.length - KEEP_CYCLES))) {
    fs.rmSync(path.join(pack.root, old), { recursive: true, force: true })
  }

  console.log(
    `[ECMWF] Published cycle ${cycleUtc}, ${totalRequests} requests, ${totalBytes} bytes` +
      ` (gust 3-hour extra: ${gust3ExtraRequests} ranges, ${gust3ExtraBytes} bytes)`,
  )
}

export function startEcmwfRefresh(pack, fetchImpl = globalThis.fetch) {
  let running = false
  async function tick() {
    if (process.env.WXREGIONCUT_ECMWF === '0') return
    if (running) return
    running = true
    try {
      await refreshCycle(pack, fetchImpl)
    } catch (e) {
      console.error('[ECMWF Refresh] Failed:', e)
    } finally {
      running = false
    }
  }
  setInterval(tick, 30 * 60 * 1000)
  setTimeout(tick, 5000)
}
