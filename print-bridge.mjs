import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { initializeApp } from 'firebase/app'
import { getAuth, signInWithCustomToken, signInWithEmailAndPassword } from 'firebase/auth'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore'
import { initializeFirestore } from 'firebase/firestore'

const execFileAsync = promisify(execFile)

const printerDeviceCache = new Map()
const tabFolioCache = new Map()

async function resolvePrinterDevice(printerName) {
  const key = String(printerName ?? '').trim()
  if (!key) return null
  if (printerDeviceCache.has(key)) return printerDeviceCache.get(key)
  try {
    const { stdout } = await execFileAsync('lpstat', ['-v', key], { timeout: 5000, maxBuffer: 1024 * 1024 })
    const s = String(stdout ?? '')
    // Examples:
    //   "device for POS8370_COCINA: socket://192.168.1.101/"
    //   "dispositivo para POS8370_COCINA: socket://192.168.1.101/"
    const m = s.match(/(?:device\s+for|dispositivo\s+para)\s+[^:]+:\s*([^\s]+)\s*/i)
    const uri = m?.[1] ? String(m[1]).trim() : null
    console.log(`[print-bridge] Printer device URI (${key}):`, uri ?? 'null')
    printerDeviceCache.set(key, uri)
    return uri
  } catch {
    printerDeviceCache.set(key, null)
    return null
  }
}

function parseSocketUri(uri) {
  try {
    if (!uri) return null
    if (!String(uri).toLowerCase().startsWith('socket://')) return null
    // socket://host[:port]/...
    const noProto = String(uri).slice('socket://'.length)
    const hostPort = noProto.split('/')[0]
    if (!hostPort) return null
    const [host, portRaw] = hostPort.split(':')
    const port = portRaw ? Number(portRaw) : 9100
    if (!host) return null
    return { host, port: Number.isFinite(port) ? port : 9100 }
  } catch {
    return null
  }
}

async function printViaSocket({ host, port, payload }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.write(payload)
      socket.end()
    })
    socket.setTimeout(5000)
    socket.on('timeout', () => {
      socket.destroy(new Error('socket timeout'))
    })
    socket.on('error', (err) => reject(err))
    socket.on('close', (hadError) => {
      if (!hadError) resolve()
    })
  })
}

async function checkSocketReachable({ host, port }) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.end()
      resolve(true)
    })
    socket.setTimeout(1200)
    socket.on('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    socket.on('error', () => resolve(false))
  })
}

function loadDotEnvIfPresent() {
  try {
    const candidates = []
    try {
      candidates.push(path.join(process.cwd(), '.env'))
    } catch {
      // ignore
    }
    try {
      const here = path.dirname(fileURLToPath(import.meta.url))
      candidates.push(path.join(here, '.env'))
    } catch {
      // ignore
    }

    const envPath = candidates.find((p) => p && fs.existsSync(p))
    if (!envPath) return

    const raw = fs.readFileSync(envPath, 'utf8')
    for (const line of raw.split('\n')) {
      const s = line.trim()
      if (!s || s.startsWith('#')) continue
      const eq = s.indexOf('=')
      if (eq <= 0) continue
      const key = s.slice(0, eq).trim()
      let value = s.slice(eq + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      if (process.env[key] == null) process.env[key] = value
    }
  } catch {
    // ignore
  }
}

function env(name, fallback = '') {
  return String(process.env[name] ?? fallback).trim()
}

function toMillisMaybe(ts) {
  try {
    if (!ts) return null
    if (typeof ts.toMillis === 'function') return ts.toMillis()
    if (typeof ts === 'number') return ts
    return null
  } catch {
    return null
  }
}

function money(n) {
  try {
    return new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(Number(n ?? 0))
  } catch {
    return `$${Number(n ?? 0).toFixed(2)}`
  }
}

function tableLabel(id) {
  const s = String(id)
  if (s.startsWith('mesa-')) {
    const raw = s.replace('mesa-', '').trim()
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return `Mesa ${n}`
  }
  const n = Number(s)
  if (Number.isFinite(n) && n > 0) return `Mesa ${n}`
  if (String(id).startsWith('togo-')) {
    const raw = String(id).replace('togo-', '').trim()
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? `Para llevar #${n}` : 'Para llevar'
  }
  return String(id)
}

function formatFolioDate(ms) {
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const yy = String(d.getFullYear()).slice(-2)
  return `${yy}/${mm}/${dd}`
}

function formatFolioKey(ms) {
  const d = new Date(ms)
  const yyyy = String(d.getFullYear())
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yyyy}${mm}${dd}`
}

async function nextDailyFolio({ db }) {
  const nowMs = Date.now()
  const key = formatFolioKey(nowMs)
  const labelDate = formatFolioDate(nowMs)
  const ref = doc(db, 'ops', 'current')
  const seq = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref)
    const data = snap.exists() ? snap.data() : {}
    const prevKey = String(data?.billSeqKey ?? '')
    const prevSeq = Number(data?.billSeq ?? 0)
    const next = prevKey === key ? prevSeq + 1 : 1
    tx.set(ref, { billSeqKey: key, billSeq: next }, { merge: true })
    return next
  })
  const seqStr = String(seq).padStart(3, '0')
  return `${labelDate}-${seqStr}`
}

async function ensureTabFolio({ db, tabId }) {
  const id = String(tabId ?? '').trim()
  if (!id) return ''

  const cached = tabFolioCache.get(id)
  if (typeof cached === 'string' && cached) return cached

  const tabRef = doc(db, 'tabs', id)
  const opsRef = doc(db, 'ops', 'current')

  const folio = await runTransaction(db, async (tx) => {
    const tabSnap = await tx.get(tabRef)
    const existing = String((tabSnap.data() ?? {})?.billFolio ?? '').trim()
    if (existing) return existing

    const nowMs = Date.now()
    const key = formatFolioKey(nowMs)
    const labelDate = formatFolioDate(nowMs)

    const opsSnap = await tx.get(opsRef)
    const ops = opsSnap.exists() ? opsSnap.data() : {}
    const prevKey = String(ops?.billSeqKey ?? '')
    const prevSeq = Number(ops?.billSeq ?? 0)
    const next = prevKey === key ? prevSeq + 1 : 1
    tx.set(opsRef, { billSeqKey: key, billSeq: next }, { merge: true })

    const nextStr = String(next).padStart(3, '0')
    const generated = `${labelDate}-${nextStr}`
    tx.set(tabRef, { billFolio: generated }, { merge: true })
    return generated
  })

  tabFolioCache.set(id, folio)
  return folio
}

function consumptionTicketText({ tab, orders, folio }) {
  const tableId = String(tab?.tableId ?? '')
  const mesa = tableLabel(tableId)
  const name = String(tab?.tabName ?? '').trim()

  const lines = []
  lines.push('EL PATA NEGRA VILLA')
  lines.push('TEL: 9935140855')
  lines.push('Atletismo 114 Velódromo Deportiva')
  lines.push('Vhsa Tabasco CP 86189')
  lines.push('CUENTA / CONSUMO')
  if (folio) lines.push(`FOLIO: ${folio}`)
  lines.push('--------------------------------')
  lines.push(mesa)
  if (name) lines.push(name)
  lines.push('--------------------------------')

  const qtyByLabel = new Map()
  const amtByLabel = new Map()
  for (const o of orders) {
    if (!o || String(o.tableId ?? '') !== tableId) continue
    if (String(o.tabId ?? '') !== String(tab?.id ?? '')) continue
    const its = Array.isArray(o.items) ? o.items : []
    for (const it of its) {
      const nm = String(it?.name ?? '').trim()
      const qty = Number(it?.qty ?? 0)
      if (!nm || !Number.isFinite(qty) || qty <= 0) continue
      const size = it?.size === 'cm20' ? '20' : it?.size === 'cm30' ? '30' : null
      const extras = Array.isArray(it?.extras) ? it.extras : []
      const extrasLabel = extras
        .map((ex) => {
          const exName = String(ex?.name ?? '').trim()
          if (!exName) return ''
          const exQtyRaw = Number(ex?.qty ?? 1)
          const exQty = Number.isFinite(exQtyRaw) && exQtyRaw > 0 ? Math.trunc(exQtyRaw) : 1
          return `+${exName}x${exQty}`
        })
        .filter(Boolean)
        .join(' ')
      const labelBase = size ? `${nm} (${size})` : nm
      const label = extrasLabel ? `${labelBase} ${extrasLabel}` : labelBase
      qtyByLabel.set(label, (qtyByLabel.get(label) ?? 0) + qty)
      const lineTotal = Number(it?.lineTotal ?? 0)
      const unit = Number(it?.unitPrice ?? 0)
      const amount = Number.isFinite(lineTotal) && lineTotal > 0 ? lineTotal : Number.isFinite(unit) && unit > 0 ? unit * qty : 0
      if (Number.isFinite(amount) && amount > 0) {
        amtByLabel.set(label, Math.round(((amtByLabel.get(label) ?? 0) + amount) * 100) / 100)
      }
    }
  }
  const rows = Array.from(qtyByLabel.entries())
    .map(([label, qty]) => ({ label, qty: Number(qty), amount: Number(amtByLabel.get(label) ?? 0) }))
    .sort((a, b) => b.amount - a.amount || b.qty - a.qty || a.label.localeCompare(b.label))

  for (const r of rows) {
    lines.push(`${padRight(`x${r.qty}`, 4)} ${r.label}`.slice(0, 32))
    if (Number.isFinite(r.amount) && r.amount > 0) {
      lines.push(`     ${money(r.amount)}`.slice(0, 32))
    }
  }

  const subtotal = rows.reduce((s, r) => s + Number(r.amount ?? 0), 0)
  lines.push('--------------------------------')
  lines.push(`TOTAL: ${money(Math.round(subtotal * 100) / 100)}`)
  lines.push('')
  lines.push('')
  return lines.join('\n')
}

function formatClock(ms) {
  try {
    return new Date(ms).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function formatDateTime(ms) {
  try {
    return new Date(ms).toLocaleString('es-MX', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function padRight(s, n) {
  const str = String(s)
  if (str.length >= n) return str
  return str + ' '.repeat(n - str.length)
}

function cuentaShort(id) {
  const s = String(id ?? '').trim()
  if (!s) return ''
  return s.slice(0, 8)
}

async function tabFolioMaybe({ db, tabId }) {
  const id = String(tabId ?? '').trim()
  if (!id) return ''
  const cached = tabFolioCache.get(id)
  if (typeof cached === 'string') return cached
  try {
    const snap = await getDoc(doc(db, 'tabs', id))
    const folio = String((snap.data() ?? {})?.billFolio ?? '').trim()
    tabFolioCache.set(id, folio)
    return folio
  } catch {
    return ''
  }
}

async function ticketText(order, { db }) {
  const area = String(order?.area ?? '').toLowerCase() === 'bar' ? 'BARRA' : 'COCINA'
  const createdAtMs = order?.createdAt?.toMillis ? order.createdAt.toMillis() : Date.now()
  const mesa = tableLabel(String(order?.tableId ?? '')).replace('#', '')
  const tableId = String(order?.tableId ?? '')
  const tabId = String(order?.tabId ?? '')
  const tabFolio = tabId ? await ensureTabFolio({ db, tabId }) : ''
  const by = String(order?.createdByName ?? '').trim()

  const fd = new Date(createdAtMs)
  const p2 = (n) => String(n).padStart(2, '0')
  const folioStamp = `${String(fd.getFullYear()).slice(-2)}${p2(fd.getMonth() + 1)}${p2(fd.getDate())}-${p2(fd.getHours())}:${p2(fd.getMinutes())}:${p2(fd.getSeconds())}`

  const lines = []
  lines.push('PATANEGRA')
  lines.push(area)
  lines.push('--------------------------------')
  lines.push(mesa)
  {
    const label = String(order?.tableLabel ?? '').trim()
    const isTakeout = String(tableId).startsWith('togo-')
    const isReport = String(tableId).startsWith('reporte-') || String(tableId).startsWith('reporte_t') || label.toUpperCase().startsWith('REPORTE')
    if ((isTakeout || isReport) && label && label !== tableId) lines.push(label)
  }
  if (by) lines.push(`Mesero: ${by}`)
  lines.push(`Folio: ${tabFolio || folioStamp}`)
  if (tabFolio) lines.push(`Hora: ${p2(fd.getHours())}:${p2(fd.getMinutes())}`)
  lines.push('--------------------------------')

  const items = Array.isArray(order?.items) ? order.items : []
  for (const it of items) {
    const name = String(it?.name ?? '').trim() || String(it?.itemId ?? '').trim() || 'Item'
    const qty = Number(it?.qty ?? 0)
    const qtyStr = qty ? `x${qty}` : ''
    lines.push(`${padRight(qtyStr, 4)} ${name}`.slice(0, 32))
    const size = it?.size ? String(it.size) : ''
    const half = it?.halfName ? String(it.halfName) : ''
    const note = String(it?.note ?? '').trim()
    const extras = Array.isArray(it?.extras) ? it.extras : []
    if (size) lines.push(`     ${size}`.slice(0, 32))
    if (half && !name.toLowerCase().includes(half.toLowerCase())) lines.push(`     1/2 + ${half}`.slice(0, 32))
    for (const ex of extras) {
      const exName = String(ex?.name ?? '').trim()
      if (!exName) continue
      const exQtyRaw = Number(ex?.qty ?? 1)
      const exQty = Number.isFinite(exQtyRaw) && exQtyRaw > 0 ? Math.trunc(exQtyRaw) : 1
      lines.push(`     + ${exName} x${exQty}`.slice(0, 32))
    }
    if (note) {
      const compact = note.replace(/\s+/g, ' ').trim()
      lines.push(`     * ${compact}`.slice(0, 32))
    }
  }

  lines.push('')
  lines.push('')
  return lines.join('\n')
}

function withEscPos(text) {
  const useEscPos = env('ESCPOS', '1') === '1'
  const stripDiacritics = env('PRINT_STRIP_DIACRITICS', '0') === '1'
  const encoding = env('PRINT_ENCODING', useEscPos ? 'latin1' : 'utf8')
  const raw = String(text ?? '')
  const normalized = stripDiacritics
    ? raw
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .replace(/“|”/g, '"')
        .replace(/‘|’/g, "'")
    : raw
  if (!useEscPos) return Buffer.from(normalized, encoding)
  const cut = env('ESCPOS_CUT', '1') === '1'
  const charSizeRaw = env('ESCPOS_CHAR_SIZE', '1')
  const charSizeN = Number(charSizeRaw)
  const charSize = Number.isFinite(charSizeN) ? Math.min(8, Math.max(1, Math.trunc(charSizeN))) : 1
  const clampMag = (v) => (Number.isFinite(v) ? Math.min(8, Math.max(1, Math.trunc(v))) : charSize)
  const charWidth = clampMag(Number(env('ESCPOS_CHAR_WIDTH', String(charSize))))
  const charHeight = clampMag(Number(env('ESCPOS_CHAR_HEIGHT', String(charSize))))
  const init = Buffer.from([0x1b, 0x40])

  const escposCodepageRaw = String(env('ESCPOS_CODEPAGE', '') ?? '').trim()
  const escposCodepage = escposCodepageRaw ? Number(escposCodepageRaw) : null
  const codepageCmd = Number.isFinite(escposCodepage)
    ? Buffer.from([0x1b, 0x74, Number(escposCodepage) & 0xff])
    : Buffer.alloc(0)

  const emphasizeCmd = Buffer.from([0x1b, 0x45, 0x01])

  const sizeByte = ((charHeight - 1) << 4) | (charWidth - 1)
  // GS ! n for standard ESC/POS; ESC ! n for clones that only honor the legacy
  // print-mode byte (bit3 emphasized, bit4 double-height, bit5 double-width).
  const escModeByte = 0x08 | (charHeight > 1 ? 0x10 : 0) | (charWidth > 1 ? 0x20 : 0)
  const sizeCmd =
    sizeByte === 0 ? Buffer.alloc(0) : Buffer.from([0x1d, 0x21, sizeByte, 0x1b, 0x21, escModeByte])

  const body = Buffer.from(normalized, encoding)
  const feeds = Buffer.from('\n\n\n', encoding)
  const emphasizeOffCmd = Buffer.from([0x1b, 0x45, 0x00])
  // Use a cut command variant without NUL bytes to avoid issues with some pipelines.
  // GS V 1  (partial cut) is commonly supported.
  const cutCmd = cut ? Buffer.from([0x1d, 0x56, 0x01]) : Buffer.alloc(0)
  return Buffer.concat([init, codepageCmd, emphasizeCmd, sizeCmd, Buffer.from('\n', encoding), body, emphasizeOffCmd, feeds, cutCmd])
}

function receiptText(tab) {
  const tableId = String(tab?.tableId ?? '')
  const mesa = tableLabel(tableId)
  const name = String(tab?.tabName ?? '').trim()
  const subtotal = Number(tab?.total ?? 0)
  const discount = Number(tab?.courtesyAmount ?? 0)
  const netSubtotal = Math.max(0, Math.round((subtotal - (Number.isFinite(discount) ? discount : 0)) * 100) / 100)
  const method = String(tab?.paymentMethod ?? '').trim() || '—'
  const tip = Number(tab?.tipAmount ?? 0)
  const total = Number(tab?.paidTotal ?? Math.round((netSubtotal + (Number.isFinite(tip) ? tip : 0)) * 100) / 100)
  const paidAtMs = tab?.paidAt?.toMillis ? tab.paidAt.toMillis() : tab?.closedAt?.toMillis ? tab.closedAt.toMillis() : Date.now()
  const paidAtStr = formatDateTime(paidAtMs)

  const lines = []
  lines.push('EL PATA NEGRA VILLA')
  lines.push('TEL: 9935140855')
  lines.push('Atletismo 114 Velódromo Deportiva')
  lines.push('Vhsa Tabasco CP 86189')
  lines.push('TICKET DE PAGO')
  lines.push('--------------------------------')
  lines.push(mesa)
  if (name) lines.push(name)
  if (paidAtStr) lines.push(paidAtStr)
  lines.push('--------------------------------')
  lines.push(`Consumo: ${money(netSubtotal)}`)
  if (Number.isFinite(discount) && discount > 0.009) {
    lines.push(`Descuento: -${money(discount)}`)
  }
  lines.push(`Propina: ${money(tip)}`)
  lines.push(`Total:   ${money(total)}`)
  lines.push(`Pago:    ${method}`)
  lines.push('')
  lines.push('Gracias por su compra')
  lines.push('')
  lines.push('')
  return lines.join('\n')
}

async function printViaLp({ printer, text, dryRun }) {
  if (dryRun) {
    console.log(`\n--- DRY RUN (${printer}) ---\n${text}\n--- END ---\n`)
    return
  }

  const useRaw = env('LP_RAW', '1') === '1'
  const startedAt = Date.now()
  const elapsedMs = () => Date.now() - startedAt
  const payload = withEscPos(text)

  const preferSocket = env('PRINT_VIA_SOCKET', '1') === '1'
  if (preferSocket) {
    const deviceUri = await resolvePrinterDevice(printer)
    const sock = parseSocketUri(deviceUri)
    if (sock) {
      try {
        console.log(`[print-bridge] socket -> ${printer} ${sock.host}:${sock.port} bytes=${payload.length}`)
        await printViaSocket({ host: sock.host, port: sock.port, payload })
        console.log(`[print-bridge] socket ok ${printer} in ${elapsedMs()}ms`)
        return
      } catch (e) {
        console.error(`[print-bridge] socket failed (${printer} ${sock.host}:${sock.port}) in ${elapsedMs()}ms, falling back to lp:`, String((e && e.message) || e))
      }
    }
  }

  const args = ['-d', printer]
  if (useRaw) args.push('-o', 'raw')
  console.log(`[print-bridge] lp -> ${printer} bytes=${payload.length}`)
  const { stdout, stderr } = await execFileAsync('lp', args, {
    input: payload,
    maxBuffer: 1024 * 1024,
    timeout: 60000,
  })
  const out = String(stdout ?? '').trim()
  const err = String(stderr ?? '').trim()
  if (out) console.log(`[print-bridge] lp stdout (${printer}):`, out)
  if (err) console.log(`[print-bridge] lp stderr (${printer}):`, err)
  console.log(`[print-bridge] lp done ${printer} in ${elapsedMs()}ms`)
}

async function main() {
  loadDotEnvIfPresent()

  const firebaseConfig = {
    apiKey: env('VITE_FIREBASE_API_KEY'),
    authDomain: env('VITE_FIREBASE_AUTH_DOMAIN'),
    projectId: env('VITE_FIREBASE_PROJECT_ID'),
    storageBucket: env('VITE_FIREBASE_STORAGE_BUCKET'),
    messagingSenderId: env('VITE_FIREBASE_MESSAGING_SENDER_ID'),
    appId: env('VITE_FIREBASE_APP_ID'),
  }

  const email = env('PRINT_BRIDGE_EMAIL')
  const password = env('PRINT_BRIDGE_PASSWORD')
  const saJsonPath = env('PRINT_BRIDGE_SA_JSON')
  const saUid = env('PRINT_BRIDGE_UID')

  const printerDefault = env('PRINTER_DEFAULT')
  const printerKitchen = env('PRINTER_KITCHEN')
  const printerBar = env('PRINTER_BAR')
  const printerReceipt = env('PRINTER_RECEIPT')
  const dryRun = env('DRY_RUN', '0') === '1'
  const processBacklog = env('PROCESS_BACKLOG', '0') === '1'
  const printReceiptOnPaid = env('PRINT_RECEIPT_ON_PAID', '0') === '1'
  const lpRaw = env('LP_RAW', '1') === '1'
  const escpos = env('ESCPOS', '1') === '1'
  const escposCut = env('ESCPOS_CUT', '1') === '1'
  const deviceName = env('PRINT_BRIDGE_DEVICE', 'macbook-caja')

  if (!firebaseConfig.projectId) throw new Error('Falta VITE_FIREBASE_PROJECT_ID en env / .env')
  if (!firebaseConfig.apiKey) throw new Error('Falta VITE_FIREBASE_API_KEY en env / .env')
  if ((!email || !password) && !(saJsonPath && saUid)) {
    throw new Error('Falta PRINT_BRIDGE_EMAIL/PASSWORD o PRINT_BRIDGE_SA_JSON/PRINT_BRIDGE_UID')
  }

  const outPrinters = {
    kitchen: printerKitchen || printerDefault,
    bar: printerBar || printerDefault,
    receipt: printerReceipt || printerDefault,
  }
  if (!outPrinters.kitchen || !outPrinters.bar || !outPrinters.receipt) {
    throw new Error('Falta PRINTER_DEFAULT o PRINTER_KITCHEN/PRINTER_BAR/PRINTER_RECEIPT (nombre de impresora tal como aparece en macOS)')
  }

  console.log('[print-bridge] Iniciando…')
  console.log('[print-bridge] Project:', firebaseConfig.projectId)
  console.log('[print-bridge] Printers:', outPrinters)
  console.log('[print-bridge] Dry run:', dryRun)
  console.log('[print-bridge] Process backlog:', processBacklog)
  console.log('[print-bridge] LP raw:', lpRaw)
  console.log('[print-bridge] ESCPOS:', escpos)
  console.log('[print-bridge] ESCPOS cut:', escposCut)
  console.log('[print-bridge] Device:', deviceName)

  const app = initializeApp(firebaseConfig)
  const auth = getAuth(app)
  const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true })

  // Optional service-account sign-in: mint a custom JWT (RS256) so the bridge can
  // authenticate via signInWithCustomToken when password verification is rate-limited.
  let customToken = null
  if (saJsonPath && saUid) {
    try {
      const repoDir = path.dirname(fileURLToPath(import.meta.url))
      const sa = JSON.parse(fs.readFileSync(path.resolve(repoDir, saJsonPath), 'utf8'))
      const now = Math.floor(Date.now() / 1000)
      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
      const unsigned =
        `${b64({ alg: 'RS256', typ: 'JWT' })}.` +
        b64({
          iss: sa.client_email,
          sub: sa.client_email,
          aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
          iat: now,
          exp: now + 3600,
          uid: saUid,
        })
      const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url')
      customToken = `${unsigned}.${sig}`
      console.log('[print-bridge] Service account auth enabled (uid:', saUid + ')')
    } catch (e) {
      console.error('[print-bridge] Service account load failed, falling back to email/password:', String((e && e.message) || e))
    }
  }

  const isTransientAuthError = (e) => {
    const code = String(e?.code ?? '').toLowerCase()
    return (
      code.includes('quota-exceeded') ||
      code.includes('too-many-requests') ||
      code.includes('network-request-failed') ||
      code.includes('internal-error')
    )
  }
  for (let attempt = 1; ; attempt++) {
    try {
      if (customToken) {
        await signInWithCustomToken(auth, customToken)
      } else {
        await signInWithEmailAndPassword(auth, email, password)
      }
      break
    } catch (e) {
      if (!isTransientAuthError(e)) throw e
      const delay = Math.min(120_000, 10_000 * attempt)
      console.error(`[print-bridge] Auth sign-in transient error (attempt ${attempt}), retry in ${Math.round(delay / 1000)}s:`, String(e?.code ?? e))
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  console.log('[print-bridge] Auth OK:', auth.currentUser?.uid)

  const heartbeatRef = doc(db, 'ops', `bridge_${String(deviceName || 'device').replaceAll(/[^a-zA-Z0-9_-]/g, '_')}`)
  const counters = {
    ordersPrinted: 0,
    ordersFailed: 0,
    receiptsPrinted: 0,
    receiptsFailed: 0,
    billsPrinted: 0,
    billsFailed: 0,
  }
  const heartbeatEveryMsRaw = env('HEARTBEAT_EVERY_MS', '30000')
  const heartbeatEveryMsN = Number(heartbeatEveryMsRaw)
  const heartbeatEveryMs = Number.isFinite(heartbeatEveryMsN) ? Math.max(10_000, Math.trunc(heartbeatEveryMsN)) : 30_000

  let lastPrinterHealthAtMs = 0
  let lastPrinterHealth = null
  const printerHealthEveryMsRaw = env('PRINTER_HEALTH_EVERY_MS', '60000')
  const printerHealthEveryMsN = Number(printerHealthEveryMsRaw)
  const printerHealthEveryMs = Number.isFinite(printerHealthEveryMsN) ? Math.max(10_000, Math.trunc(printerHealthEveryMsN)) : 60_000

  const computePrinterHealth = async () => {
    const out = {}
    const entries = [
      ['kitchen', outPrinters.kitchen],
      ['bar', outPrinters.bar],
      ['receipt', outPrinters.receipt],
    ]
    for (const [key, printer] of entries) {
      const deviceUri = await resolvePrinterDevice(printer)
      const sock = parseSocketUri(deviceUri)
      if (!sock) {
        out[key] = {
          printer,
          deviceUri: deviceUri ?? null,
          ok: null,
          checkedAtMs: Date.now(),
        }
        continue
      }
      const ok = await checkSocketReachable({ host: sock.host, port: sock.port })
      out[key] = {
        printer,
        deviceUri: deviceUri ?? null,
        host: sock.host,
        port: sock.port,
        ok,
        checkedAtMs: Date.now(),
      }
    }
    return out
  }

  const sendHeartbeat = async (extra = {}) => {
    try {
      await setDoc(
        heartbeatRef,
        {
          deviceName,
          status: 'online',
          pid: process.pid,
          printers: outPrinters,
          dryRun,
          lastSeenAt: serverTimestamp(),
          lastSeenMs: Date.now(),
          authUid: auth.currentUser?.uid ?? null,
          ...counters,
          ...extra,
        },
        { merge: true },
      )
    } catch (e) {
      console.log('[print-bridge] Heartbeat error:', String((e && e.message) || e || 'heartbeat error'))
    }
  }

  try {
    lastPrinterHealth = await computePrinterHealth()
    lastPrinterHealthAtMs = Date.now()
  } catch {
    lastPrinterHealth = null
    lastPrinterHealthAtMs = Date.now()
  }

  await sendHeartbeat({ startedAt: serverTimestamp(), printerHealth: lastPrinterHealth })
  const heartbeatTimer = setInterval(() => {
    console.log(`[print-bridge] heartbeat device=${deviceName} pid=${process.pid}`)
    void (async () => {
      const now = Date.now()
      if (now - lastPrinterHealthAtMs >= printerHealthEveryMs) {
        try {
          lastPrinterHealth = await computePrinterHealth()
        } catch {
          lastPrinterHealth = lastPrinterHealth ?? null
        } finally {
          lastPrinterHealthAtMs = now
        }
      }
      await sendHeartbeat({ printerHealth: lastPrinterHealth })
    })()
  }, heartbeatEveryMs)

  const deviceKey = String(deviceName || 'device').replaceAll(/[^a-zA-Z0-9_-]/g, '_')
  const cmdRef = doc(db, 'ops', `bridgeCmd_${deviceKey}`)
  let lastCmdRequestedAtMs = 0
  let unsubCmd = null

  const listenerState = new Map()
  const getListenerState = (name) => {
    const key = String(name)
    const cur = listenerState.get(key) ?? { retries: 0, timer: null, lastOkAtMs: 0 }
    listenerState.set(key, cur)
    return cur
  }
  const clearListenerTimer = (name) => {
    const st = getListenerState(name)
    if (st.timer) clearTimeout(st.timer)
    st.timer = null
  }
  const markListenerOk = (name) => {
    const st = getListenerState(name)
    st.retries = 0
    st.lastOkAtMs = Date.now()
    clearListenerTimer(name)
  }
  const scheduleResubscribe = (name, startFn, err) => {
    const st = getListenerState(name)
    clearListenerTimer(name)
    st.retries = Math.min(20, (st.retries ?? 0) + 1)
    const base = 1500
    const delay = Math.min(60_000, Math.trunc(base * Math.pow(1.7, st.retries - 1)))
    console.error(`[print-bridge] Will resubscribe listener=${name} in ${delay}ms`, err)
    st.timer = setTimeout(() => {
      try {
        startFn()
      } catch (e) {
        console.error(`[print-bridge] Failed to resubscribe listener=${name}`, e)
        scheduleResubscribe(name, startFn, e)
      }
    }, delay)
  }

  const startCmdListener = () => {
    try {
      if (typeof unsubCmd === 'function') unsubCmd()
    } catch {
      // ignore
    }
    unsubCmd = onSnapshot(
      cmdRef,
      async (snap) => {
        markListenerOk('cmd')
        try {
          const data = snap.exists() ? snap.data() : null
          const action = String(data?.action ?? '').trim().toLowerCase()
          const reqMs =
            toMillisMaybe(data?.requestedAt) ??
            (Number.isFinite(Number(data?.requestedAtMs)) ? Number(data?.requestedAtMs) : null) ??
            0
          const handledMs = Number.isFinite(Number(data?.handledAtMs)) ? Number(data.handledAtMs) : 0
          if (!action || !reqMs) return
          if (reqMs <= lastCmdRequestedAtMs || reqMs <= handledMs) return
          lastCmdRequestedAtMs = reqMs

          if (action === 'restart') {
            console.log('[print-bridge] Command: restart requested')
            try {
              await updateDoc(cmdRef, {
                action: '',
                handledAt: serverTimestamp(),
                handledAtMs: Date.now(),
                handledByPid: process.pid,
                handledByDevice: deviceName,
                handledStatus: 'restarting',
              })
            } catch {
              // ignore
            }
            // Try to pull latest code before exiting so PM2 restarts on the new version.
            try {
              const repoDir = path.dirname(fileURLToPath(import.meta.url))
              const { stdout } = await execFileAsync('git', ['pull', '--ff-only', 'origin', 'main'], {
                cwd: repoDir,
                timeout: 30_000,
                maxBuffer: 1024 * 1024,
              })
              console.log('[print-bridge] git pull:', String(stdout ?? '').trim())
            } catch (e) {
              console.error('[print-bridge] git pull failed (restarting anyway):', String((e && e.message) || e))
            }
            const tryExit = () => {
              if (inFlightOrders.size || inFlightReceipts.size || inFlightBills.size) {
                console.log('[print-bridge] Restart delayed: prints in flight')
                setTimeout(tryExit, 1000)
                return
              }
              process.exit(0)
            }
            setTimeout(tryExit, 250)
          }
        } catch (e) {
          console.log('[print-bridge] Command handler error:', String((e && e.message) || e || 'cmd error'))
        }
      },
      (err) => {
        console.error('[print-bridge] Command snapshot error', err)
        noteUnavailable(err, 'cmd')
        scheduleResubscribe('cmd', startCmdListener, err)
      },
    )
  }

  startCmdListener()

  const inFlightOrders = new Set()
  const inFlightReceipts = new Set()
  const inFlightBills = new Set()
  const recentlyPrintedOrders = new Map()
  const recentlyPrintedBills = new Map()
  const recentlyFailedOrders = new Map()
  const recentlyFailedBills = new Map()

  const isResourceExhausted = (e) => {
    const code = String(e?.code ?? '').toLowerCase()
    const msg = String(e?.message ?? '').toLowerCase()
    return code.includes('resource-exhausted') || msg.includes('resource_exhausted') || msg.includes('quota exceeded')
  }

  const isUnavailable = (e) => {
    const code = String(e?.code ?? '').toLowerCase()
    const msg = String(e?.message ?? '').toLowerCase()
    return code.includes('unavailable') || msg.includes('unavailable') || msg.includes('econnreset') || msg.includes('socket hang up')
  }

  let unavailableCount = 0
  let unavailableWindowStartMs = 0
  const noteUnavailable = (e, where) => {
    if (!isUnavailable(e)) return
    const now = Date.now()
    const windowMs = 2 * 60 * 1000
    if (!unavailableWindowStartMs || now - unavailableWindowStartMs > windowMs) {
      unavailableWindowStartMs = now
      unavailableCount = 0
    }
    unavailableCount += 1
    console.error(`[print-bridge] Firestore UNAVAILABLE (${where}) count=${unavailableCount}`)
    // If we keep getting UNAVAILABLE/ECONNRESET errors, force a restart so PM2 can recover.
    if (unavailableCount >= 10) {
      console.error('[print-bridge] Too many Firestore UNAVAILABLE errors; exiting for PM2 restart')
      // Give logs a moment to flush
      setTimeout(() => process.exit(1), 250)
    }
  }

  let pauseUntilMs = 0
  const pauseForMs = (ms) => {
    const next = Date.now() + ms
    pauseUntilMs = Math.max(pauseUntilMs, next)
  }
  let unsubOrders = null
  let unsubReceipts = null
  let unsubBills = null

  let ordersBootstrapped = false
  let receiptsBootstrapped = false

  const qOrders = query(collection(db, 'orders'), where('status', '==', 'pending'))

  console.log('[print-bridge] Subscribing orders (status==pending)…')

  let lastOrdersSnapshotAtMs = 0
  const startOrdersListener = () => {
    try {
      if (typeof unsubOrders === 'function') unsubOrders()
    } catch {
      // ignore
    }
    unsubOrders = onSnapshot(
      qOrders,
      async (snap) => {
        markListenerOk('orders')
        lastOrdersSnapshotAtMs = Date.now()
      console.log(
        `[print-bridge] Orders snapshot: size=${snap.size} pendingChanges=${snap.docChanges().length} fromCache=${snap.metadata.fromCache}`,
      )

      if (!ordersBootstrapped) {
        ordersBootstrapped = true
        console.log('[print-bridge] Orders bootstrapped')
        if (!processBacklog) return
      }

      const changes = snap.docChanges()
      if (changes.length) {
        console.log(
          '[print-bridge] Order changes:',
          changes.map((c) => `${c.type}:${c.doc.id}`).join(', '),
        )
      }

      const byId = new Map()
      for (const c of changes) {
        if (c.type !== 'added' && c.type !== 'modified') continue
        byId.set(String(c.doc.id), { id: c.doc.id, ...(c.doc.data() ?? {}) })
      }
      const docs = Array.from(byId.values()).sort(
        (a, b) => (toMillisMaybe(a?.createdAt) ?? 0) - (toMillisMaybe(b?.createdAt) ?? 0),
      )

      for (const o of docs) {
        if (Date.now() < pauseUntilMs) continue
        const id = String(o?.id ?? '')
        if (!id) continue
        if (o?.printedAt?.toMillis || o?.printedAt != null) continue
        const lastPrinted = recentlyPrintedOrders.get(id)
        if (typeof lastPrinted === 'number' && Date.now() - lastPrinted < 20 * 1000) continue
        const lastLocalErr = recentlyFailedOrders.get(id)
        if (typeof lastLocalErr === 'number' && Date.now() - lastLocalErr < 60 * 1000) continue
        if (inFlightOrders.has(id)) continue

        inFlightOrders.add(id)
        try {
          const area = String(o?.area ?? '').toLowerCase() === 'bar' ? 'bar' : 'kitchen'
          const printer = area === 'bar' ? outPrinters.bar : outPrinters.kitchen
          const text = await ticketText(o, { db })

          await printViaLp({ printer, text, dryRun })

          if (!dryRun) {
            await updateDoc(doc(db, 'orders', id), {
              printedAt: serverTimestamp(),
              printedBy: auth.currentUser?.uid ?? null,
              printedDevice: deviceName,
              printedPrinter: printer,
            })
          }

          counters.ordersPrinted += 1

          recentlyPrintedOrders.set(id, Date.now())

          console.log(`[print-bridge] Order printed ${id} -> ${printer}`)
        } catch (e) {
          console.error('[print-bridge] Error printing order', o?.id, e)
          counters.ordersFailed += 1
          recentlyFailedOrders.set(id, Date.now())
          if (isResourceExhausted(e)) {
            pauseForMs(60 * 1000)
          }
          if (!dryRun) {
            try {
              if (isResourceExhausted(e)) throw new Error('skip-quota-write')
              await updateDoc(doc(db, 'orders', String(o?.id ?? '')), {
                printErrorAt: serverTimestamp(),
                printErrorMsg: String((e && e.message) || e || 'print error'),
                printErrorDevice: deviceName,
              })
            } catch {
              // ignore
            }
          }
        } finally {
          inFlightOrders.delete(id)
        }
      }
      },
      (err) => {
        console.error('[print-bridge] Snapshot error', err)
        noteUnavailable(err, 'orders')
        scheduleResubscribe('orders', startOrdersListener, err)
      },
    )
  }

  startOrdersListener()

  if (printReceiptOnPaid) {
    const qTabs = query(collection(db, 'tabs'), where('paymentStatus', '==', 'paid'))

    console.log('[print-bridge] Subscribing receipts (tabs paymentStatus==paid)…')

    let lastReceiptsSnapshotAtMs = 0
    const startReceiptsListener = () => {
      try {
        if (typeof unsubReceipts === 'function') unsubReceipts()
      } catch {
        // ignore
      }
      unsubReceipts = onSnapshot(
        qTabs,
        async (snap) => {
          markListenerOk('receipts')
          lastReceiptsSnapshotAtMs = Date.now()
        console.log(
          `[print-bridge] Receipts snapshot: size=${snap.size} changes=${snap.docChanges().length} fromCache=${snap.metadata.fromCache}`,
        )

        if (!receiptsBootstrapped) {
          receiptsBootstrapped = true
          console.log('[print-bridge] Receipts bootstrapped')
          if (!processBacklog) return
        }

        const changes = snap.docChanges()
        if (changes.length) {
          console.log(
            '[print-bridge] Receipt changes:',
            changes.map((c) => `${c.type}:${c.doc.id}`).join(', '),
          )
        }

        const byId = new Map()
        for (const c of changes) {
          if (c.type !== 'added' && c.type !== 'modified') continue
          byId.set(String(c.doc.id), { id: c.doc.id, ...(c.doc.data() ?? {}) })
        }
        const docs = Array.from(byId.values())

        for (const t of docs) {
          const id = String(t?.id ?? '')
          if (!id) continue
          if (t?.receiptPrintedAt?.toMillis || t?.receiptPrintedAt != null) continue
          if (!t?.paidAt?.toMillis && t?.paidAt == null) continue
          if (inFlightReceipts.has(id)) continue

          inFlightReceipts.add(id)
          try {
            const printer = outPrinters.receipt
            const text = receiptText(t)

            await printViaLp({ printer, text, dryRun })

            if (!dryRun) {
              await updateDoc(doc(db, 'tabs', id), {
                receiptPrintedAt: serverTimestamp(),
                receiptPrintedBy: auth.currentUser?.uid ?? null,
                receiptPrintedDevice: deviceName,
                receiptPrintedPrinter: printer,
              })
            }

            counters.receiptsPrinted += 1

            console.log(`[print-bridge] Receipt printed ${id} -> ${printer}`)
          } catch (e) {
            console.error('[print-bridge] Error printing receipt', t?.id, e)
            counters.receiptsFailed += 1
            if (!dryRun) {
              try {
                await updateDoc(doc(db, 'tabs', String(t?.id ?? '')), {
                  receiptPrintErrorAt: serverTimestamp(),
                  receiptPrintErrorMsg: String((e && e.message) || e || 'print error'),
                  receiptPrintErrorDevice: deviceName,
                })
              } catch {
                // ignore
              }
            }
          } finally {
            inFlightReceipts.delete(id)
          }
        }
        },
        (err) => {
          console.error('[print-bridge] Snapshot error (receipts)', err)
          noteUnavailable(err, 'receipts')
          scheduleResubscribe('receipts', startReceiptsListener, err)
        },
      )
    }

    startReceiptsListener()

    const receiptsWatchdogEveryMs = Math.max(60_000, Number(env('RECEIPTS_WATCHDOG_EVERY_MS', '180000')) || 180_000)
    setInterval(() => {
      if (!lastReceiptsSnapshotAtMs) return
      const idleMs = Date.now() - lastReceiptsSnapshotAtMs
      if (idleMs >= receiptsWatchdogEveryMs) {
        console.error(`[print-bridge] Receipts listener idle for ${idleMs}ms; forcing PM2 restart`)
        setTimeout(() => process.exit(1), 250)
      }
    }, Math.min(60_000, receiptsWatchdogEveryMs))
  } else {
    console.log('[print-bridge] Receipt printing disabled (PRINT_RECEIPT_ON_PAID=0)')
  }

  const qOpenTabs = query(collection(db, 'tabs'), where('status', '==', 'open'))
  console.log('[print-bridge] Subscribing bills (tabs status==open)…')
  let lastBillsSnapshotAtMs = 0
  const startBillsListener = () => {
    try {
      if (typeof unsubBills === 'function') unsubBills()
    } catch {
      // ignore
    }
    unsubBills = onSnapshot(
      qOpenTabs,
      async (snap) => {
        markListenerOk('bills')
        lastBillsSnapshotAtMs = Date.now()
      const changes = snap.docChanges()
      if (changes.length) {
        console.log(
          '[print-bridge] Bill changes:',
          changes.map((c) => `${c.type}:${c.doc.id}`).join(', '),
        )
      }

      const byId = new Map()
      for (const c of changes) {
        if (c.type !== 'added' && c.type !== 'modified') continue
        byId.set(String(c.doc.id), { id: c.doc.id, ...(c.doc.data() ?? {}) })
      }
      const docs = Array.from(byId.values())

      for (const t of docs) {
        if (Date.now() < pauseUntilMs) continue
        const id = String(t?.id ?? '')
        if (!id) continue
        if (!t?.billRequestedAt?.toMillis && t?.billRequestedAt == null) continue
        const reqMs = toMillisMaybe(t?.billRequestedAt)
        const printedMs = toMillisMaybe(t?.billPrintedAt)
        if (reqMs != null && printedMs != null && reqMs <= printedMs) continue
        const lastPrinted = recentlyPrintedBills.get(id)
        if (typeof lastPrinted === 'number' && Date.now() - lastPrinted < 20 * 1000) continue
        const lastLocalErr = recentlyFailedBills.get(id)
        if (typeof lastLocalErr === 'number' && Date.now() - lastLocalErr < 60 * 1000) continue
        if (inFlightBills.has(id)) continue

        inFlightBills.add(id)
        try {
          const printer = outPrinters.receipt
          const folio = await ensureTabFolio({ db, tabId: id })
          const ordersSnap = await getDocs(query(collection(db, 'orders'), where('tabId', '==', id)))
          const tab = t
          const orders = ordersSnap.docs.map((d) => ({ id: d.id, ...(d.data() ?? {}) }))
          const text = consumptionTicketText({ tab, orders, folio })
          await printViaLp({ printer, text, dryRun })
          if (!dryRun) {
            await updateDoc(doc(db, 'tabs', id), {
              billPrintedAt: serverTimestamp(),
              billPrintedBy: auth.currentUser?.uid ?? null,
              billPrintedDevice: deviceName,
              billPrintedPrinter: printer,
              billFolio: folio,
            })
            tabFolioCache.set(id, folio)
          }
          counters.billsPrinted += 1
          recentlyPrintedBills.set(id, Date.now())
          console.log(`[print-bridge] Bill printed ${id} -> ${printer} folio=${folio}`)
        } catch (e) {
          console.error('[print-bridge] Error printing bill', t?.id, e)
          counters.billsFailed += 1
          recentlyFailedBills.set(id, Date.now())
          if (isResourceExhausted(e)) {
            pauseForMs(60 * 1000)
          }
          if (!dryRun) {
            try {
              if (isResourceExhausted(e)) throw new Error('skip-quota-write')
              await updateDoc(doc(db, 'tabs', String(t?.id ?? '')), {
                billPrintErrorAt: serverTimestamp(),
                billPrintErrorMsg: String((e && e.message) || e || 'print error'),
                billPrintErrorDevice: deviceName,
              })
            } catch {
              // ignore
            }
          }
        } finally {
          inFlightBills.delete(id)
        }
      }

      // Note: docs are de-duplicated by id above to avoid double-printing when a single snapshot
      // contains multiple changes for the same tab.
    },
    (err) => {
      console.error('[print-bridge] Snapshot error (bills)', err)
      noteUnavailable(err, 'bills')
      scheduleResubscribe('bills', startBillsListener, err)
    },
  )
}

  startBillsListener()

  const ordersWatchdogEveryMs = Math.max(60_000, Number(env('ORDERS_WATCHDOG_EVERY_MS', '180000')) || 180_000)
  setInterval(() => {
    if (!lastOrdersSnapshotAtMs) return
    const idleMs = Date.now() - lastOrdersSnapshotAtMs
    if (idleMs >= ordersWatchdogEveryMs) {
      console.error(`[print-bridge] Orders listener idle for ${idleMs}ms; forcing PM2 restart`)
      setTimeout(() => process.exit(1), 250)
    }
  }, Math.min(60_000, ordersWatchdogEveryMs))

  const billsWatchdogEveryMs = Math.max(60_000, Number(env('BILLS_WATCHDOG_EVERY_MS', '240000')) || 240_000)
  setInterval(() => {
    if (!lastBillsSnapshotAtMs) return
    const idleMs = Date.now() - lastBillsSnapshotAtMs
    if (idleMs >= billsWatchdogEveryMs) {
      console.error(`[print-bridge] Bills listener idle for ${idleMs}ms; forcing PM2 restart`)
      setTimeout(() => process.exit(1), 250)
    }
  }, Math.min(60_000, billsWatchdogEveryMs))

  const shutdown = () => {
    console.log('[print-bridge] Shutting down…')
    try {
      if (unsubOrders) unsubOrders()
      if (unsubReceipts) unsubReceipts()
      if (unsubBills) unsubBills()
      if (unsubCmd) unsubCmd()
    } catch {
      // ignore
    }

    try {
      for (const st of listenerState.values()) {
        if (st?.timer) clearTimeout(st.timer)
      }
    } catch {
      // ignore
    }

    try {
      clearInterval(heartbeatTimer)
    } catch {
      // ignore
    }

    void sendHeartbeat({ status: 'offline', stoppedAt: serverTimestamp() })
    setTimeout(() => process.exit(0), 200)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((e) => {
  console.error('[print-bridge] Fatal:', e)
  process.exit(1)
})
