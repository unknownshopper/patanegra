import React from 'react'
import {
  addDoc,
  collection,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  Timestamp,
  updateDoc,
  doc,
  where,
  writeBatch,
} from 'firebase/firestore'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import SessionBar from '../components/SessionBar'
import { useAuth } from '../auth/AuthProvider'
import { db } from '../firebase'

type Tab = {
  id: string
  tableId: string
  status: 'open' | 'closed'
  openedAt?: any
  closedAt?: any
  total?: number
  paymentStatus?: 'paid' | 'unpaid'
  paymentMethod?: 'efectivo' | 'terminal' | 'transferencia' | 'cortesia' | 'mixed'
  tipAmount?: number
  paidTotal?: number
  paidByMethod?: { efectivo?: number; terminal?: number; transferencia?: number; cortesia?: number }
  tipByMethod?: { efectivo?: number; terminal?: number; transferencia?: number }
  paidAt?: any
  paidByUid?: string | null
  paidByName?: string | null
  peopleCount?: number
  note?: string
  tabName?: string
  isCourtesy?: boolean
  isVoided?: boolean
  voidedAt?: any
  voidedByUid?: string | null
  createdByUid?: string | null
  createdByName?: string | null
  createdByStaffId?: string | null
}

const OP_DAY_START_HOUR = 11
const OP_DAY_END_HOUR = 4

function pad2(n: number) {
  return String(n).padStart(2, '0')
}

function ymdKeyFromDate(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function operationalDayKeyForMs(ms: number) {
  const d = new Date(ms)
  const h = d.getHours()
  // Operational day is from 11:00 to 03:59 next day.
  // Times between 04:00 and 10:59 are outside of the operational window.
  if (h >= OP_DAY_START_HOUR) return ymdKeyFromDate(d)
  if (h < OP_DAY_END_HOUR) {
    const prev = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 0, 0, 0, 0)
    return ymdKeyFromDate(prev)
  }
  return null
}

function mondayKeyForDayKey(dayKey: string) {
  const d = new Date(`${dayKey}T00:00:00`)
  const day = d.getDay() // 0=Sun..6=Sat
  const diff = (day + 6) % 7 // days since Monday
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate() - diff, 0, 0, 0, 0)
  return ymdKeyFromDate(m)
}

function tableLabel(id: string) {
  if (id.startsWith('togo-')) {
    const raw = id.replace('togo-', '').trim()
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? `Para llevar #${n}` : 'Para llevar'
  }
  if (id.startsWith('mesa-')) {
    const raw = id.replace('mesa-', '').trim()
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? `Mesa ${n}` : id
  }
  const n = Number(id)
  if (Number.isFinite(n) && n > 0) return `Mesa ${n}`
  return id
}

function tabDisplayLabel(t: Tab) {
  const name = String((t as any)?.tabName ?? '').trim()
  if (name) return name
  return tableLabel(String((t as any)?.tableId ?? ''))
}

function money(n: number) {
  return new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(n)
}

function formatClock(ms: number) {
  return new Date(ms).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })
}

export default function CajaPage() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()

  React.useEffect(() => {
    const title = 'Patanegra · Caja'
    const desc = 'Panel de caja (cobros, cuentas, reportes). Solo personal autorizado.'
    document.title = title

    const ensureMeta = (key: 'name' | 'property', value: string) => {
      const selector = key === 'name' ? `meta[name="${value}"]` : `meta[property="${value}"]`
      let el = document.head.querySelector(selector) as HTMLMetaElement | null
      if (!el) {
        el = document.createElement('meta')
        el.setAttribute(key, value)
        document.head.appendChild(el)
      }
      return el
    }

    ensureMeta('name', 'description').setAttribute('content', desc)
    ensureMeta('name', 'robots').setAttribute('content', 'noindex, nofollow')
    ensureMeta('property', 'og:title').setAttribute('content', title)
    ensureMeta('property', 'og:description').setAttribute('content', desc)
  }, [])

  const urlTable = (searchParams.get('mesa') ?? '').trim()
  const urlReport = (searchParams.get('reporte') ?? '').trim()

  const [tabs, setTabs] = React.useState<Tab[]>([])
  const [orders, setOrders] = React.useState<any[]>([])
  const [now, setNow] = React.useState(() => Date.now())

  const [payOpen, setPayOpen] = React.useState(false)
  const [payTab, setPayTab] = React.useState<Tab | null>(null)
  const [payMethod, setPayMethod] = React.useState<'efectivo' | 'terminal' | 'transferencia' | 'cortesia'>('efectivo')
  const [payCourtesy, setPayCourtesy] = React.useState(false)
  const [payCourtesyPct, setPayCourtesyPct] = React.useState<10 | 30 | 50 | 100>(100)
  const [payCourtesyName, setPayCourtesyName] = React.useState('')
  const [paySplits, setPaySplits] = React.useState<
    Array<{ method: 'efectivo' | 'terminal' | 'transferencia'; amount: string; tip: string }>
  >([{ method: 'efectivo', amount: '', tip: '' }])
  const [payBusy, setPayBusy] = React.useState(false)
  const [payMsg, setPayMsg] = React.useState<string | null>(null)

  const [waiterCallTop, setWaiterCallTop] = React.useState<any | null>(null)
  const [waiterCallOpen, setWaiterCallOpen] = React.useState(false)
  const lastWaiterCallIdRef = React.useRef<string>('')
  const testPrintBusyRef = React.useRef(false)

  const moveTabToTable = React.useCallback(
    async (t: Tab, targetTableId: string, opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent)
      const fromTableId = String(t.tableId ?? '')
      const toTableId = String(targetTableId ?? '').trim()
      if (!fromTableId || !toTableId || fromTableId === toTableId) return

      const fromLabel = tableLabel(fromTableId)
      const toLabel = tableLabel(toTableId)

      if (!silent) {
        const ok = window.confirm(`¿Mover la cuenta "${tabDisplayLabel(t)}" de ${fromLabel} a ${toLabel}?`) 
        if (!ok) return
      }

      await updateDoc(doc(db, 'tabs', t.id), { tableId: toTableId, updatedAt: serverTimestamp() })

      const openedAtMs = (t as any)?.openedAt?.toMillis ? (t as any).openedAt.toMillis() : null
      const creatorUid = (t as any)?.createdByUid ?? null
      const creatorStaffId = (t as any)?.createdByStaffId ?? null

      const myOrders = orders
        .filter((o) => String(o?.status ?? '') === 'pending')
        .filter((o) => String(o?.tableId ?? '') === fromTableId)

      const byTabId = myOrders.filter((o) => {
        const oid = o?.tabId
        return oid != null && String(oid) && String(oid) === String(t.id)
      })

      let legacyMatches: any[] = []
      if (byTabId.length === 0) {
        const sameCreatorTabs = tabs
          .filter((x) => String((x as any)?.status ?? '') === 'open')
          .filter((x) => String((x as any)?.tableId ?? '') === fromTableId)
          .filter((x) => (creatorUid ? (x as any)?.createdByUid === creatorUid : true))
          .filter((x) => (creatorStaffId ? (x as any)?.createdByStaffId === creatorStaffId : true))
          .map((x) => ({
            tab: x,
            openedAtMs: (x as any)?.openedAt?.toMillis ? (x as any).openedAt.toMillis() : null,
          }))
          .filter((x) => x.openedAtMs != null)
          .sort((a, b) => Number(a.openedAtMs) - Number(b.openedAtMs))

        let upperBoundMs: number | null = null
        if (openedAtMs != null) {
          const idx = sameCreatorTabs.findIndex((x) => String(x.tab.id) === String(t.id))
          if (idx >= 0 && idx + 1 < sameCreatorTabs.length) {
            upperBoundMs = Number(sameCreatorTabs[idx + 1].openedAtMs)
          }
        }

        legacyMatches = myOrders
          .filter((o) => {
            if (creatorUid && o?.createdByUid && String(o.createdByUid) !== String(creatorUid)) return false
            if (creatorStaffId && o?.createdByStaffId && String(o.createdByStaffId) !== String(creatorStaffId)) return false
            return true
          })
          .filter((o) => {
            const createdAtMs = o?.createdAt?.toMillis ? o.createdAt.toMillis() : null
            if (openedAtMs != null && createdAtMs != null && createdAtMs < openedAtMs) return false
            if (upperBoundMs != null && createdAtMs != null && createdAtMs >= upperBoundMs) return false
            return true
          })
      }

      const toUpdate = byTabId.length ? byTabId : legacyMatches
      if (!toUpdate.length) return

      await Promise.all(
        toUpdate.map((o) =>
          updateDoc(doc(db, 'orders', o.id), {
            tableId: toTableId,
            tableLabel: toLabel,
            updatedAt: serverTimestamp(),
          }),
        ),
      )
    },
    [orders, tabs],
  )

  const payComputed = React.useMemo(() => {
    const baseTotal = Number(payTab?.total ?? 0)
    const courtesyPct = payCourtesy ? Number(payCourtesyPct) : 0
    const courtesyAmount =
      courtesyPct > 0 ? Math.max(0, Math.round((baseTotal * courtesyPct) / 100 * 100) / 100) : 0
    const netBaseTotal = Math.max(0, Math.round((baseTotal - courtesyAmount) * 100) / 100)
    return { baseTotal, courtesyPct, courtesyAmount, netBaseTotal }
  }, [payCourtesy, payCourtesyPct, payTab?.total])

  const paySplitComputed = React.useMemo(() => {
    const parse = (s: any) => {
      const n = Number(String(s ?? '').replace(/[^0-9.]/g, ''))
      return Number.isFinite(n) ? n : 0
    }

    const basePaidByMethod = { efectivo: 0, terminal: 0, transferencia: 0 }
    const tipPaidByMethod = { efectivo: 0, terminal: 0, transferencia: 0 }
    for (const p of Array.isArray(paySplits) ? paySplits : []) {
      if (!p) continue
      const m = p.method
      const v = Math.max(0, Math.round(parse(p.amount) * 100) / 100)
      const t = Math.max(0, Math.round(parse((p as any).tip) * 100) / 100)
      if (m === 'efectivo' || m === 'terminal' || m === 'transferencia') (basePaidByMethod as any)[m] += v
      if (m === 'efectivo' || m === 'terminal' || m === 'transferencia') (tipPaidByMethod as any)[m] += t
    }
    const basePaidSum = Math.round((basePaidByMethod.efectivo + basePaidByMethod.terminal + basePaidByMethod.transferencia) * 100) / 100
    const tipSum = Math.round((tipPaidByMethod.efectivo + tipPaidByMethod.terminal + tipPaidByMethod.transferencia) * 100) / 100

    const grandTotal = Math.round((payComputed.netBaseTotal + tipSum) * 100) / 100
    const remainingBase = Math.round((payComputed.netBaseTotal - basePaidSum) * 100) / 100
    return { basePaidByMethod, basePaidSum, tipPaidByMethod, tipSum, grandTotal, remainingBase }
  }, [payComputed.netBaseTotal, paySplits])

  React.useEffect(() => {
    if (!payOpen || !payTab) return

    if (payCourtesy && payCourtesyPct === 100) {
      setPaySplits([{ method: 'efectivo', amount: '', tip: '' }])
      return
    }

    setPaySplits([
      {
        method: payMethod === 'cortesia' ? 'efectivo' : (payMethod as any),
        amount: String(payComputed.netBaseTotal || ''),
        tip: '',
      },
    ])
  }, [payComputed.netBaseTotal, payCourtesy, payCourtesyPct, payMethod, payOpen, payTab])

  const [reportOpen, setReportOpen] = React.useState<'day' | 'week' | 'month' | null>(null)
  const [reportDayOpen, setReportDayOpen] = React.useState<string | null>(null)
  const [reportTabOpen, setReportTabOpen] = React.useState<string | null>(null)
  const [expandedSaleId, setExpandedSaleId] = React.useState<string | null>(null)
  const [expandedTabId, setExpandedTabId] = React.useState<string | null>(null)

  const [closingBusy, setClosingBusy] = React.useState(false)
  const [closingMsg, setClosingMsg] = React.useState<string | null>(null)

  const [reportTabs, setReportTabs] = React.useState<Tab[]>([])
  const [reportOrders, setReportOrders] = React.useState<any[]>([])
  const [reportLoadedAtMs, setReportLoadedAtMs] = React.useState<number | null>(null)

  const initialView = ((): 'dashboard' | 'report' => {
    const v = String(searchParams.get('v') ?? '').toLowerCase()
    if (v === 'report' || v === 'reporte') return 'report'
    return 'dashboard'
  })()
  const [view, setView] = React.useState<'dashboard' | 'report'>(initialView)

  React.useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(t)
  }, [])

  React.useEffect(() => {
    const key = 'caja:lastSeenWaiterCallId'
    lastWaiterCallIdRef.current = String(localStorage.getItem(key) ?? '')

    const q = query(collection(db, 'waiterCalls'), where('status', '==', 'pending'))
    return onSnapshot(
      q,
      (snap) => {
        const docs = snap.docs
          .map((d) => ({ id: d.id, ...(d.data() as any) }))
          .sort((a, b) => {
            const am = a?.createdAt?.toMillis ? a.createdAt.toMillis() : Number(a?.createdAt ?? 0)
            const bm = b?.createdAt?.toMillis ? b.createdAt.toMillis() : Number(b?.createdAt ?? 0)
            return bm - am
          })

        const top = docs[0] ?? null
        if (!top) {
          setWaiterCallTop(null)
          setWaiterCallOpen(false)
          return
        }

        setWaiterCallTop(top)
        if (String(top.id) && String(top.id) !== String(lastWaiterCallIdRef.current)) {
          setWaiterCallOpen(true)
        }
      },
      (err) => {
        console.error('[Caja] waiterCalls snapshot error', err)
        setWaiterCallTop(null)
        setWaiterCallOpen(false)
      },
    )
  }, [])

  React.useEffect(() => {
    const v = String(searchParams.get('v') ?? '').toLowerCase()
    const next: 'dashboard' | 'report' = v === 'report' || v === 'reporte' ? 'report' : 'dashboard'
    setView(next)
  }, [searchParams])

  React.useEffect(() => {
    if (view !== 'report') return
    const nowMs = Date.now()
    if (reportLoadedAtMs != null && nowMs - reportLoadedAtMs < 60_000) return

    let alive = true
    ;(async () => {
      try {
        const sinceMs = nowMs - 60 * 24 * 60 * 60 * 1000
        const sinceTs = Timestamp.fromMillis(sinceMs)

        const [tabsSnap, ordersSnap] = await Promise.all([
          getDocs(query(collection(db, 'tabs'), where('openedAt', '>=', sinceTs), orderBy('openedAt', 'desc'))),
          getDocs(query(collection(db, 'orders'), where('createdAt', '>=', sinceTs), orderBy('createdAt', 'desc'))),
        ])

        if (!alive) return
        const tabsData = tabsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) as Tab[]
        setReportTabs(tabsData)
        setReportOrders(ordersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })))
        setReportLoadedAtMs(nowMs)
      } catch {
        if (!alive) return
        setReportTabs([])
        setReportOrders([])
        setReportLoadedAtMs(nowMs)
      }
    })()

    return () => {
      alive = false
    }
  }, [reportLoadedAtMs, view])

  React.useEffect(() => {
    const q = query(collection(db, 'tabs'), where('status', '==', 'open'))
    return onSnapshot(
      q,
      (snap) => {
        const data: Tab[] = snap.docs
          .map((d) => ({ id: d.id, ...(d.data() as any) }))
          .sort((a: any, b: any) => {
            const ams = a?.openedAt?.toMillis ? a.openedAt.toMillis() : Number(a?.openedAt ?? 0)
            const bms = b?.openedAt?.toMillis ? b.openedAt.toMillis() : Number(b?.openedAt ?? 0)
            return bms - ams
          })
        setTabs(data)
      },
      () => {
        setTabs([])
      },
    )
  }, [])

  React.useEffect(() => {
    const sinceMs = Date.now() - 48 * 60 * 60 * 1000
    const sinceTs = Timestamp.fromMillis(sinceMs)
    const q = query(collection(db, 'orders'), where('createdAt', '>=', sinceTs), orderBy('createdAt', 'desc'))
    return onSnapshot(
      q,
      (snap) => {
        const data = snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))
        setOrders(data)
      },
      () => {
        setOrders([])
      },
    )
  }, [])

  const baseTableIds = Array.from({ length: 10 }, (_, i) => `mesa-${String(i + 1).padStart(2, '0')}`)
  const openTabsAll = tabs.filter((t) => t.status === 'open')
  const INTERNAL_CREADORES = new Set(['pata', 'negra', 'caja'])
  const isInternalTab = (t: any) => {
    const n = String((t as any)?.createdByName ?? '').trim().toLowerCase()
    return Boolean(n) && INTERNAL_CREADORES.has(n)
  }
  const openTabs = openTabsAll.filter((t) => !isInternalTab(t))
  const internalOpenTabs = openTabsAll.filter((t) => isInternalTab(t))
  const paidOrLegacyTabs = reportTabs.filter((t) => t.status === 'closed' && !(t as any)?.isVoided)
  const openNonInternalTabIds = React.useMemo(() => new Set(openTabs.map((t) => String((t as any)?.id ?? ''))), [openTabs])
  const openInternalTabIds = React.useMemo(() => new Set(internalOpenTabs.map((t) => String((t as any)?.id ?? ''))), [internalOpenTabs])

  const pendingKitchen = orders.filter(
    (o: any) => o.status === 'pending' && o.area === 'kitchen' && openNonInternalTabIds.has(String(o.tabId ?? '')),
  ).length
  const pendingBar = orders.filter(
    (o: any) => o.status === 'pending' && o.area === 'bar' && openNonInternalTabIds.has(String(o.tabId ?? '')),
  ).length
  const internalPendingKitchen = orders.filter(
    (o: any) => o.status === 'pending' && o.area === 'kitchen' && openInternalTabIds.has(String(o.tabId ?? '')),
  ).length
  const internalPendingBar = orders.filter(
    (o: any) => o.status === 'pending' && o.area === 'bar' && openInternalTabIds.has(String(o.tabId ?? '')),
  ).length

  const internalPendingOrders = React.useMemo(
    () =>
      orders
        .filter((o: any) => o.status === 'pending' && openInternalTabIds.has(String(o.tabId ?? '')))
        .slice(0, 12),
    [openInternalTabIds, orders],
  )
  const report = React.useMemo(() => {
    const dayKey = operationalDayKeyForMs(now)
    const weekStartKey = dayKey ? mondayKeyForDayKey(dayKey) : null
    const monthKey = dayKey ? dayKey.slice(0, 7) : null

    let daySum = 0
    let weekSum = 0
    let monthSum = 0
    for (const t of paidOrLegacyTabs) {
      const paidAtMs = (t as any)?.paidAt?.toMillis ? (t as any).paidAt.toMillis() : null
      const legacyAtMs = (t as any)?.closedAt?.toMillis ? (t as any).closedAt.toMillis() : null
      const at = paidAtMs ?? legacyAtMs
      if (!at) continue

      const opKey = operationalDayKeyForMs(at)
      if (!opKey) continue

      const v = paidAtMs ? Number((t as any).paidTotal ?? (t as any).total ?? 0) : Number((t as any).total ?? 0)

      if (dayKey && opKey === dayKey) daySum += v
      if (weekStartKey && opKey >= weekStartKey && opKey <= dayKey!) weekSum += v
      if (monthKey && opKey.startsWith(monthKey)) monthSum += v
    }
    return { daySum, weekSum, monthSum, dayKey, weekStartKey, monthKey }
  }, [paidOrLegacyTabs, now])

  const reportDetails = React.useMemo(() => {
    const byKey: Record<
      string,
      {
        tabs: Tab[]
        sum: number
        byMethod: {
          efectivo: number
          propinaEfectivo: number
          terminal: number
          propinaTerminal: number
          transferencia: number
          propinaTransferencia: number
          cortesia: number
          legacy: number
        }
        masa: { cm20: number; cm30: number }
      }
    > = {
      day: {
        tabs: [],
        sum: 0,
        byMethod: { efectivo: 0, propinaEfectivo: 0, terminal: 0, propinaTerminal: 0, transferencia: 0, propinaTransferencia: 0, cortesia: 0, legacy: 0 },
        masa: { cm20: 0, cm30: 0 },
      },
      week: {
        tabs: [],
        sum: 0,
        byMethod: { efectivo: 0, propinaEfectivo: 0, terminal: 0, propinaTerminal: 0, transferencia: 0, propinaTransferencia: 0, cortesia: 0, legacy: 0 },
        masa: { cm20: 0, cm30: 0 },
      },
      month: {
        tabs: [],
        sum: 0,
        byMethod: { efectivo: 0, propinaEfectivo: 0, terminal: 0, propinaTerminal: 0, transferencia: 0, propinaTransferencia: 0, cortesia: 0, legacy: 0 },
        masa: { cm20: 0, cm30: 0 },
      },
    }

    const compute = (key: 'day' | 'week' | 'month') => {
      const rows = paidOrLegacyTabs
        .filter((t) => {
          const paidAtMs = (t as any)?.paidAt?.toMillis ? (t as any).paidAt.toMillis() : null
          const legacyAtMs = (t as any)?.closedAt?.toMillis ? (t as any).closedAt.toMillis() : null
          const ms = paidAtMs ?? legacyAtMs
          if (ms == null) return false
          const opKey = operationalDayKeyForMs(ms)
          if (!opKey) return false
          if (key === 'day') return Boolean(report.dayKey) && opKey === report.dayKey
          if (key === 'week') return Boolean(report.weekStartKey && report.dayKey) && opKey >= report.weekStartKey! && opKey <= report.dayKey!
          return Boolean(report.monthKey) && opKey.startsWith(report.monthKey!)
        })
        .sort((a, b) => {
          const aMs = ((a as any)?.paidAt?.toMillis ? (a as any).paidAt.toMillis() : (a as any)?.closedAt?.toMillis ? (a as any).closedAt.toMillis() : 0) as number
          const bMs = ((b as any)?.paidAt?.toMillis ? (b as any).paidAt.toMillis() : (b as any)?.closedAt?.toMillis ? (b as any).closedAt.toMillis() : 0) as number
          return bMs - aMs
        })

      let sum = 0
      const byMethod = { efectivo: 0, propinaEfectivo: 0, terminal: 0, propinaTerminal: 0, transferencia: 0, propinaTransferencia: 0, cortesia: 0, legacy: 0 }
      const masa = { cm20: 0, cm30: 0 }

      for (const t of rows) {
        const isPaid = Boolean((t as any)?.paidAt?.toMillis)
        const total = isPaid ? Number((t as any).paidTotal ?? (t as any).total ?? 0) : Number((t as any).total ?? 0)
        sum += total

        const pbm = isPaid ? ((t as any)?.paidByMethod as any) : null
        const tbm = isPaid ? ((t as any)?.tipByMethod as any) : null
        if (pbm && typeof pbm === 'object') {
          byMethod.efectivo += Number(pbm.efectivo ?? 0)
          byMethod.terminal += Number(pbm.terminal ?? 0)
          byMethod.transferencia += Number(pbm.transferencia ?? 0)
          byMethod.cortesia += Number(pbm.cortesia ?? 0)

          if (tbm && typeof tbm === 'object') {
            byMethod.propinaEfectivo += Number(tbm.efectivo ?? 0)
            byMethod.propinaTerminal += Number(tbm.terminal ?? 0)
            byMethod.propinaTransferencia += Number(tbm.transferencia ?? 0)
          }
          continue
        }

        const tip = isPaid ? Number((t as any).tipAmount ?? 0) : 0
        const tipOk = Number.isFinite(tip) && tip > 0 ? tip : 0
        const baseTotal = Math.max(0, total - tipOk)

        const rawMethod = isPaid ? String((t as any).paymentMethod ?? '') : 'legacy'
        const m =
          rawMethod === 'efectivo'
            ? 'efectivo'
            : rawMethod === 'terminal'
              ? 'terminal'
              : rawMethod === 'transferencia'
                ? 'transferencia'
                : rawMethod === 'cortesia'
                  ? 'cortesia'
                  : 'legacy'

        if (m === 'terminal') {
          byMethod.terminal += baseTotal
          byMethod.propinaTerminal += tipOk
        } else if (m === 'transferencia') {
          byMethod.transferencia += baseTotal
          byMethod.propinaTransferencia += tipOk
        } else if (m === 'efectivo') {
          byMethod.efectivo += baseTotal
          byMethod.propinaEfectivo += tipOk
        } else {
          ;(byMethod as any)[m] = Number((byMethod as any)[m] ?? 0) + total
        }
      }

      const tabIds = new Set(rows.map((t) => String((t as any)?.id ?? (t as any))))
      for (const o of orders) {
        if (!o) continue
        if (!tabIds.has(String((o as any)?.tabId ?? ''))) continue
        const its = Array.isArray((o as any)?.items) ? (o as any).items : []
        for (const it of its) {
          const q = Number(it?.qty ?? 0)
          if (!Number.isFinite(q) || q <= 0) continue
          const s = String(it?.size ?? '').trim()
          const n = String(it?.name ?? '').trim()
          if (s === 'cm20' || /\(\s*20\s*\)/.test(n)) masa.cm20 += q
          if (s === 'cm30' || /\(\s*30\s*\)/.test(n)) masa.cm30 += q
        }
      }

      byKey[key] = { tabs: rows, sum, byMethod, masa }
    }

    compute('day')
    compute('week')
    compute('month')
    return byKey
  }, [paidOrLegacyTabs, report, reportOrders])

  const doClosing = React.useCallback(async () => {
    if (!user?.uid) return
    setClosingBusy(true)
    setClosingMsg(null)
    try {
      const dayKey = operationalDayKeyForMs(now)
      if (!dayKey) {
        setClosingMsg('Fuera de horario de jornada (11:00–04:00).')
        return
      }

      const day = reportDetails.day
      const discountTotal = (Array.isArray(day?.tabs) ? day.tabs : []).reduce((s: number, t: any) => {
        const v = Number(t?.courtesyAmount ?? 0)
        return s + (Number.isFinite(v) && v > 0 ? v : 0)
      }, 0)

      const summary = {
        salesCount: Array.isArray(day?.tabs) ? day.tabs.length : 0,
        sum: Number(day?.sum ?? 0),
        discountTotal: Math.round(discountTotal * 100) / 100,
        byMethod: {
          efectivo: Number(day?.byMethod?.efectivo ?? 0),
          propinaEfectivo: Number(day?.byMethod?.propinaEfectivo ?? 0),
          terminal: Number(day?.byMethod?.terminal ?? 0),
          propinaTerminal: Number(day?.byMethod?.propinaTerminal ?? 0),
          transferencia: Number(day?.byMethod?.transferencia ?? 0),
          propinaTransferencia: Number(day?.byMethod?.propinaTransferencia ?? 0),
          cortesia: Number(day?.byMethod?.cortesia ?? 0),
          legacy: Number(day?.byMethod?.legacy ?? 0),
        },
        dough: {
          cm20: Number(day?.masa?.cm20 ?? 0),
          cm30: Number(day?.masa?.cm30 ?? 0),
        },
      }

      const ref = doc(db, 'opsClosings', dayKey)
      const result = await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref)
        const nowMs = Date.now()
        if (snap.exists()) {
          const cur = snap.data() as any
          const hasClosed = Boolean(cur?.closedAtMs)
          if (!hasClosed) {
            tx.update(ref, {
              closedAt: serverTimestamp(),
              closedAtMs: nowMs,
              closedByUid: user.uid,
              closedByName: user.displayName ?? user.email ?? null,
            })
          }
          return { already: true, markedClosed: !hasClosed }
        }
        tx.set(ref, {
          dayKey,
          createdAt: serverTimestamp(),
          createdAtMs: nowMs,
          createdByUid: user.uid,
          createdByName: user.displayName ?? user.email ?? null,
          summary,
          closedAt: serverTimestamp(),
          closedAtMs: nowMs,
          closedByUid: user.uid,
          closedByName: user.displayName ?? user.email ?? null,
        })
        return { already: false, markedClosed: true }
      })

      if (result?.already) {
        setClosingMsg(result?.markedClosed ? 'Jornada cerrada.' : 'Ya existe un cierre para hoy.')
      } else {
        setClosingMsg('Jornada cerrada.')
      }
      navigate(`/cierre?d=${encodeURIComponent(dayKey)}&m=day`)
    } catch {
      setClosingMsg('No se pudo guardar el cierre. Revisa conexión o permisos.')
    } finally {
      setClosingBusy(false)
    }
  }, [navigate, now, reportDetails.day, user?.displayName, user?.email, user?.uid])

  const reportDayDrilldown = React.useMemo(() => {
    const dayMs = 24 * 60 * 60 * 1000
    const d = new Date(now)
    const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()

    const mk = (startMs: number, endMs: number) => {
      const tabsInDay = paidOrLegacyTabs
        .filter((t) => {
          const paidAtMs = (t as any)?.paidAt?.toMillis ? (t as any).paidAt.toMillis() : null
          const legacyAtMs = (t as any)?.closedAt?.toMillis ? (t as any).closedAt.toMillis() : null
          const ms = paidAtMs ?? legacyAtMs
          return ms != null && ms >= startMs && ms < endMs
        })
        .sort((a, b) => {
          const aMs = ((a as any)?.paidAt?.toMillis ? (a as any).paidAt.toMillis() : (a as any)?.closedAt?.toMillis ? (a as any).closedAt.toMillis() : 0) as number
          const bMs = ((b as any)?.paidAt?.toMillis ? (b as any).paidAt.toMillis() : (b as any)?.closedAt?.toMillis ? (b as any).closedAt.toMillis() : 0) as number
          return bMs - aMs
        })

      let sum = 0
      for (const t of tabsInDay) {
        const isPaid = Boolean((t as any)?.paidAt?.toMillis)
        const total = isPaid ? Number((t as any).paidTotal ?? (t as any).total ?? 0) : Number((t as any).total ?? 0)
        sum += total
      }

      const label = new Date(startMs).toLocaleDateString('es-MX', { weekday: 'short', day: '2-digit', month: '2-digit' })
      return { startMs, endMs, label, tabs: tabsInDay, sum }
    }

    const weekDays = Array.from({ length: 7 }, (_, i) => {
      const startMs = todayStart - i * dayMs
      return mk(startMs, startMs + dayMs)
    })

    const monthDays = Array.from({ length: 31 }, (_, i) => {
      const startMs = todayStart - i * dayMs
      return mk(startMs, startMs + dayMs)
    })

    return { weekDays, monthDays }
  }, [now, paidOrLegacyTabs])

  const tabOrdersBreakdown = React.useCallback(
    (t: Tab) => {
      const sourceOrders = view === 'report' ? reportOrders : orders
      const tableId = (t as any).tableId
      const openedAtMs = (t as any)?.openedAt?.toMillis ? (t as any).openedAt.toMillis() : null
      const paidAtMs = (t as any)?.paidAt?.toMillis ? (t as any).paidAt.toMillis() : null
      const legacyAtMs = (t as any)?.closedAt?.toMillis ? (t as any).closedAt.toMillis() : null
      const endMs = paidAtMs ?? legacyAtMs

      const within = (ms: number | null) => {
        if (ms == null) return false
        if (openedAtMs != null && ms < openedAtMs) return false
        if (endMs != null && ms > endMs) return false
        return true
      }

      const foodQty = new Map<string, number>()
      const drinksQty = new Map<string, number>()
      const foodAmt = new Map<string, number>()
      const drinksAmt = new Map<string, number>()

      for (const o of sourceOrders) {
        if (!o || o.tableId !== tableId) continue
        const ms = o?.createdAt?.toMillis ? o.createdAt.toMillis() : null
        if (!within(ms)) continue
        const its = Array.isArray(o.items) ? o.items : []
        const targetQty = o.area === 'bar' ? drinksQty : foodQty
        const targetAmt = o.area === 'bar' ? drinksAmt : foodAmt
        for (const it of its) {
          const name = String(it?.name ?? '').trim()
          const qty = Number(it?.qty ?? 0)
          const unitPrice = Number(it?.unitPrice ?? 0)
          const size = it?.size === 'cm20' ? '20' : it?.size === 'cm30' ? '30' : null
          const label = size ? `${name} (${size})` : name
          if (!label || !Number.isFinite(qty) || qty <= 0) continue
          targetQty.set(label, (targetQty.get(label) ?? 0) + qty)
          if (Number.isFinite(unitPrice) && unitPrice > 0) {
            targetAmt.set(label, Math.round(((targetAmt.get(label) ?? 0) + unitPrice * qty) * 100) / 100)
          }
        }
      }

      const toList = (qtyM: Map<string, number>, amtM: Map<string, number>) =>
        Array.from(qtyM.entries())
          .map(([name, qty]) => ({ name, qty, amount: Number(amtM.get(name) ?? 0) }))
          .sort((a, b) => b.amount - a.amount || b.qty - a.qty || a.name.localeCompare(b.name))

      const food = toList(foodQty, foodAmt)
      const drinks = toList(drinksQty, drinksAmt)
      const foodTotal = food.reduce((s, x) => s + Number(x.amount ?? 0), 0)
      const drinksTotal = drinks.reduce((s, x) => s + Number(x.amount ?? 0), 0)
      return {
        food,
        drinks,
        foodTotal: Math.round(foodTotal * 100) / 100,
        drinksTotal: Math.round(drinksTotal * 100) / 100,
      }
    },
    [orders, reportOrders, view],
  )

  const removeOrderItem = React.useCallback(
    async (opts: { tabId: string; orderId: string; itemId: string }) => {
      const { tabId, orderId, itemId } = opts
      if (!tabId || !orderId || !itemId) return

      await runTransaction(db, async (tx) => {
        const tabRef = doc(db, 'tabs', tabId)
        const orderRef = doc(db, 'orders', orderId)

        const [tabSnap, orderSnap] = await Promise.all([tx.get(tabRef), tx.get(orderRef)])
        if (!tabSnap.exists() || !orderSnap.exists()) return

        const tab = tabSnap.data() as any
        const order = orderSnap.data() as any

        if (String(tab?.status ?? '') !== 'open') return
        if (String(order?.tabId ?? '') !== String(tabId)) return

        const items: any[] = Array.isArray(order?.items) ? [...order.items] : []
        const idx = items.findIndex((x) => String(x?.itemId ?? '') === String(itemId))
        if (idx < 0) return

        const cur = items[idx] ?? {}
        const curQty = Number(cur?.qty ?? 0)
        if (!Number.isFinite(curQty) || curQty <= 0) return

        const unitPrice = Number(cur?.unitPrice ?? 0)
        const unitFromLineTotal = curQty > 0 ? Number(cur?.lineTotal ?? 0) / curQty : 0
        const unit = unitPrice > 0 ? unitPrice : unitFromLineTotal
        const delta = Math.max(0, Math.round(unit * 100) / 100)

        const afterQty = Math.max(0, curQty - 1)
        const voidRef = doc(collection(db, 'orderVoids'))
        tx.set(voidRef, {
          tabId,
          orderId,
          tableId: String(tab?.tableId ?? ''),
          itemId,
          itemName: String(cur?.name ?? ''),
          orderArea: String(order?.area ?? ''),
          wasPrinted: Boolean(order?.printedAt?.toMillis ? order.printedAt.toMillis() : order?.printedAt),
          beforeQty: curQty,
          afterQty,
          qtyRemoved: 1,
          unitPrice: Number.isFinite(unit) ? unit : 0,
          delta,
          createdAt: serverTimestamp(),
          createdByUid: user?.uid ?? null,
          createdByName: user?.displayName ?? user?.email ?? null,
        })

        if (curQty > 1) {
          const nextQty = curQty - 1
          items[idx] = {
            ...cur,
            qty: nextQty,
            lineTotal: Math.round((Number(unitPrice > 0 ? unitPrice : unit) * nextQty) * 100) / 100,
          }
        } else {
          items.splice(idx, 1)
        }

        const nextStatus = items.length === 0 ? 'resolved' : String(order?.status ?? 'pending')
        tx.update(orderRef, {
          items,
          status: nextStatus,
          updatedAt: serverTimestamp(),
          adjustedAt: serverTimestamp(),
          adjustedByUid: user?.uid ?? null,
          adjustedByName: user?.displayName ?? user?.email ?? null,
          voidedAt: items.length === 0 ? serverTimestamp() : (order?.voidedAt ?? null),
          voidedByUid: items.length === 0 ? (user?.uid ?? null) : (order?.voidedByUid ?? null),
          voidedByName: items.length === 0 ? (user?.displayName ?? user?.email ?? null) : (order?.voidedByName ?? null),
        })

        const prevTotal = Number(tab?.total ?? 0)
        const nextTotal = Math.max(0, Math.round((prevTotal - delta) * 100) / 100)
        tx.update(tabRef, { total: nextTotal, updatedAt: serverTimestamp() })
      })
    },
    [user?.displayName, user?.email, user?.uid],
  )

  const downloadCsv = React.useCallback((rows: Tab[], filename: string) => {
    const esc = (v: any) => {
      const s = String(v ?? '')
      if (s.includes('"') || s.includes(',') || s.includes('\n')) return `"${s.replaceAll('"', '""')}"`
      return s
    }
    const out: string[] = []
    out.push(['fecha', 'hora', 'mesa', 'cuenta', 'metodo', 'subtotal_mxn', 'propina_mxn', 'total_mxn'].map(esc).join(','))
    for (const t of rows) {
      const dt = (t as any)?.paidAt?.toDate ? (t as any).paidAt.toDate() : (t as any)?.closedAt?.toDate ? (t as any).closedAt.toDate() : null
      const dateStr = dt ? dt.toLocaleDateString('es-MX') : ''
      const timeStr = dt ? dt.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }) : ''
      const isPaid = Boolean((t as any)?.paidAt?.toMillis)
      const subtotal = Number((t as any).total ?? 0)
      const total = isPaid ? Number((t as any).paidTotal ?? (t as any).total ?? 0) : Number((t as any).total ?? 0)
      const method = isPaid ? String((t as any).paymentMethod ?? '') : 'legacy'
      const tip = isPaid ? Number((t as any).tipAmount ?? 0) : 0
      out.push([
        dateStr,
        timeStr,
        (t as any).tableId ?? '',
        (t as any).tabName ?? '',
        method,
        subtotal.toFixed(2),
        tip.toFixed(2),
        total.toFixed(2),
      ].map(esc).join(','))
    }
    const blob = new Blob([out.join('\n')], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }, [])

  const money = React.useCallback((n: number) => {
    return new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(n)
  }, [])

  const isActiveStyle = React.useCallback(
    (active: boolean) => ({
      background: active ? '#111827' : undefined,
      color: active ? '#f9fafb' : undefined,
      borderColor: active ? '#111827' : '#e5e7eb',
      opacity: active ? 1 : 0.95,
    }),
    [],
  )

  const openTabsByTable: Record<string, Tab[]> = {}
  for (const t of openTabsAll) {
    if (!t.tableId) continue
    if (!openTabsByTable[t.tableId]) openTabsByTable[t.tableId] = []
    openTabsByTable[t.tableId].push(t)
  }

  const mesaTableIds = baseTableIds

  const takeoutTableIds = Object.keys(openTabsByTable)
    .filter((id) => id.startsWith('togo-'))
    .map((id) => ({ id, n: Number(id.replace('togo-', '')) }))
    .sort((a, b) => (Number.isFinite(a.n) ? a.n : 0) - (Number.isFinite(b.n) ? b.n : 0))
    .map((x) => x.id)

  const takeoutOpenTabsAll = takeoutTableIds.flatMap((id) => openTabsByTable[id] ?? [])
  const takeoutOpenTabs = takeoutOpenTabsAll.filter((t) => !isInternalTab(t))
  const internalTakeoutOpenTabs = takeoutOpenTabsAll.filter((t) => isInternalTab(t))
  const takeoutOpenNonInternalTabIds = React.useMemo(() => new Set(takeoutOpenTabs.map((t) => String((t as any)?.id ?? ''))), [takeoutOpenTabs])
  const takeoutOpenInternalTabIds = React.useMemo(
    () => new Set(internalTakeoutOpenTabs.map((t) => String((t as any)?.id ?? ''))),
    [internalTakeoutOpenTabs],
  )
  const takeoutPendingKitchen = orders.filter(
    (o: any) =>
      o.status === 'pending' &&
      o.area === 'kitchen' &&
      String(o.tableId ?? '').startsWith('togo-') &&
      takeoutOpenNonInternalTabIds.has(String(o.tabId ?? '')),
  ).length
  const takeoutPendingBar = orders.filter(
    (o: any) =>
      o.status === 'pending' &&
      o.area === 'bar' &&
      String(o.tableId ?? '').startsWith('togo-') &&
      takeoutOpenNonInternalTabIds.has(String(o.tabId ?? '')),
  ).length
  const internalTakeoutPendingKitchen = orders.filter(
    (o: any) =>
      o.status === 'pending' &&
      o.area === 'kitchen' &&
      String(o.tableId ?? '').startsWith('togo-') &&
      takeoutOpenInternalTabIds.has(String(o.tabId ?? '')),
  ).length
  const internalTakeoutPendingBar = orders.filter(
    (o: any) =>
      o.status === 'pending' &&
      o.area === 'bar' &&
      String(o.tableId ?? '').startsWith('togo-') &&
      takeoutOpenInternalTabIds.has(String(o.tabId ?? '')),
  ).length

  const internalTakeoutPendingOrders = React.useMemo(
    () =>
      orders
        .filter(
          (o: any) =>
            o.status === 'pending' &&
            String(o.tableId ?? '').startsWith('togo-') &&
            takeoutOpenInternalTabIds.has(String(o.tabId ?? '')),
        )
        .slice(0, 12),
    [orders, takeoutOpenInternalTabIds],
  )

  const payOverlayStyle: React.CSSProperties = {
    position: 'fixed',
    inset: 0,
    zIndex: 90,
    background: 'rgba(0,0,0,0.35)',
    display: 'grid',
    placeItems: 'center',
    padding: 14,
  }

  const payPanelStyle: React.CSSProperties = {
    width: 'min(720px, 100%)',
    maxHeight: '82vh',
    overflow: 'auto',
    background: 'rgba(255,255,255,0.96)',
    border: '2px solid rgba(0,0,0,0.10)',
    borderRadius: 18,
    padding: 14,
    boxShadow: '0 20px 60px rgba(0,0,0,0.25)',
  }

  return (
    <div className="container">
      <SessionBar
        title="Caja"
        showMenuButton={false}
        rightSlot={
          user?.role === 'admin' ? (
            <>
              <Link className="button secondary" to="/admin?v=dashboard" style={{ borderColor: '#e5e7eb' }}>
                Dashboard
              </Link>
              <Link className="button secondary" to="/admin?v=mesas" style={{ borderColor: '#e5e7eb' }}>
                Mesas
              </Link>
              <button
                className="button secondary"
                style={isActiveStyle(true)}
                onClick={() => {
                  setView('dashboard')
                  navigate('/caja?v=dashboard')
                }}
              >
                Caja
              </button>
              <Link className="button secondary" to="/admin?v=report" style={{ borderColor: '#e5e7eb' }}>
                Reporte
              </Link>
              <Link className="button secondary" to="/almacen" style={{ borderColor: '#e5e7eb' }}>
                Almacén
              </Link>
              <Link className="button secondary" to="/menu-config" style={{ borderColor: '#e5e7eb' }}>
                Menú (Config)
              </Link>
              <Link className="button secondary" to="/menu" style={{ borderColor: '#e5e7eb' }}>
                Menú
              </Link>
            </>
          ) : user?.role === 'gerente' ? (
            <>
              <button
                className="button secondary"
                style={isActiveStyle(view === 'dashboard')}
                onClick={() => {
                  setView('dashboard')
                  navigate('/caja?v=dashboard')
                }}
              >
                Caja
              </button>
              <button
                className="button secondary"
                style={isActiveStyle(view === 'report')}
                onClick={() => {
                  setView('report')
                  navigate('/caja?v=report')
                }}
              >
                Reporte
              </button>
              <Link className="button secondary" to="/almacen" style={{ borderColor: '#e5e7eb' }}>
                Almacén
              </Link>
              <Link className="button secondary" to="/menu" style={{ borderColor: '#e5e7eb' }}>
                Menú
              </Link>
            </>
          ) : user?.role === 'caja' ? (
            <>
              <button
                className="button secondary"
                style={isActiveStyle(view === 'dashboard')}
                onClick={() => {
                  setView('dashboard')
                  navigate('/caja?v=dashboard')
                }}
              >
                Caja
              </button>
              <button
                className="button secondary"
                style={isActiveStyle(view === 'report')}
                onClick={() => {
                  setView('report')
                  navigate('/caja?v=report')
                }}
              >
                Reporte
              </button>
              <Link className="button secondary" to="/menu" style={{ borderColor: '#e5e7eb' }}>
                Menú
              </Link>
            </>
          ) : null
        }
      />

      {waiterCallOpen && waiterCallTop ? (
        <div
          role="dialog"
          aria-modal="true"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(185, 28, 28, 0.96)',
            color: 'white',
            display: 'grid',
            placeItems: 'center',
            padding: 18,
          }}
        >
          <div style={{ width: 'min(860px, 100%)' }}>
            <div style={{ fontSize: 56, fontWeight: 1000, letterSpacing: -1, lineHeight: 1.02 }}>LLAMADO DE MESERO</div>
            <div style={{ height: 10 }} />
            <div style={{ fontSize: 44, fontWeight: 950, lineHeight: 1.06 }}>
              {tableLabel(String((waiterCallTop as any)?.tableId ?? ''))}
            </div>
            <div style={{ height: 10 }} />
            <div style={{ fontSize: 18, opacity: 0.95 }}>Cliente solicita mesero</div>

            <div style={{ height: 18 }} />

            <div className="row" style={{ gap: 12, justifyContent: 'flex-start', flexWrap: 'wrap' }}>
              <button
                className="button"
                style={{
                  background: 'white',
                  color: '#7f1d1d',
                  borderColor: 'rgba(255,255,255,0.0)',
                  fontSize: 20,
                  padding: '12px 18px',
                  fontWeight: 900,
                }}
                onClick={async () => {
                  try {
                    if (!user?.uid) return
                    await updateDoc(doc(db, 'waiterCalls', String((waiterCallTop as any)?.id ?? '')), {
                      status: 'acknowledged',
                      ackByUid: user.uid,
                      ackAt: serverTimestamp(),
                    })
                    const key = 'caja:lastSeenWaiterCallId'
                    const id = String((waiterCallTop as any)?.id ?? '')
                    lastWaiterCallIdRef.current = id
                    localStorage.setItem(key, id)
                    setWaiterCallOpen(false)
                  } catch {
                    // ignore
                  }
                }}
              >
                Atender
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {view === 'report' ? (
        <div className="card" style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 900 }}>Reporte</div>
          <div className="muted" style={{ fontSize: 12 }}>Ventas por cierres (tabs cerrados).</div>
          <div style={{ height: 12 }} />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <button className="card" style={{ margin: 0, textAlign: 'left', cursor: 'pointer' }} onClick={() => setReportOpen((p) => (p === 'day' ? null : 'day'))}>
              <div className="muted" style={{ fontSize: 12 }}>Hoy</div>
              <div style={{ fontWeight: 950, fontSize: 22 }}>{money(report.daySum)}</div>
              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                Efectivo: <strong style={{ color: '#111827' }}>{money(reportDetails.day.byMethod.efectivo)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina efectivo: <strong style={{ color: '#111827' }}>{money(reportDetails.day.byMethod.propinaEfectivo)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Tarjeta: <strong style={{ color: '#111827' }}>{money(reportDetails.day.byMethod.terminal)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina tarjeta: <strong style={{ color: '#111827' }}>{money(reportDetails.day.byMethod.propinaTerminal)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Transferencia: <strong style={{ color: '#111827' }}>{money(reportDetails.day.byMethod.transferencia)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina transferencia: <strong style={{ color: '#111827' }}>{money(reportDetails.day.byMethod.propinaTransferencia)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Masa 20: <strong style={{ color: '#111827' }}>{String(reportDetails.day.masa.cm20)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Masa 30: <strong style={{ color: '#111827' }}>{String(reportDetails.day.masa.cm30)}</strong>
              </div>
            </button>
            <button className="card" style={{ margin: 0, textAlign: 'left', cursor: 'pointer' }} onClick={() => setReportOpen((p) => (p === 'week' ? null : 'week'))}>
              <div className="muted" style={{ fontSize: 12 }}>Semana</div>
              <div style={{ fontWeight: 950, fontSize: 22 }}>{money(report.weekSum)}</div>
              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                Efectivo: <strong style={{ color: '#111827' }}>{money(reportDetails.week.byMethod.efectivo)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina efectivo: <strong style={{ color: '#111827' }}>{money(reportDetails.week.byMethod.propinaEfectivo)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Tarjeta: <strong style={{ color: '#111827' }}>{money(reportDetails.week.byMethod.terminal)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina tarjeta: <strong style={{ color: '#111827' }}>{money(reportDetails.week.byMethod.propinaTerminal)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Transferencia: <strong style={{ color: '#111827' }}>{money(reportDetails.week.byMethod.transferencia)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina transferencia: <strong style={{ color: '#111827' }}>{money(reportDetails.week.byMethod.propinaTransferencia)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Masa 20: <strong style={{ color: '#111827' }}>{String(reportDetails.week.masa.cm20)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Masa 30: <strong style={{ color: '#111827' }}>{String(reportDetails.week.masa.cm30)}</strong>
              </div>
            </button>
            <button className="card" style={{ margin: 0, textAlign: 'left', cursor: 'pointer' }} onClick={() => setReportOpen((p) => (p === 'month' ? null : 'month'))}>
              <div className="muted" style={{ fontSize: 12 }}>Mes</div>
              <div style={{ fontWeight: 950, fontSize: 22 }}>{money(report.monthSum)}</div>
              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                Efectivo: <strong style={{ color: '#111827' }}>{money(reportDetails.month.byMethod.efectivo)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina efectivo: <strong style={{ color: '#111827' }}>{money(reportDetails.month.byMethod.propinaEfectivo)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Tarjeta: <strong style={{ color: '#111827' }}>{money(reportDetails.month.byMethod.terminal)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina tarjeta: <strong style={{ color: '#111827' }}>{money(reportDetails.month.byMethod.propinaTerminal)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Transferencia: <strong style={{ color: '#111827' }}>{money(reportDetails.month.byMethod.transferencia)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Propina transferencia: <strong style={{ color: '#111827' }}>{money(reportDetails.month.byMethod.propinaTransferencia)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Masa 20: <strong style={{ color: '#111827' }}>{String(reportDetails.month.masa.cm20)}</strong>
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Masa 30: <strong style={{ color: '#111827' }}>{String(reportDetails.month.masa.cm30)}</strong>
              </div>
            </button>
          </div>

          {reportOpen ? (
            <>
              <div style={{ height: 12 }} />
              <div className="card" style={{ margin: 0 }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <div style={{ fontWeight: 900 }}>Detalle · {reportOpen === 'day' ? 'Hoy' : reportOpen === 'week' ? 'Semana' : 'Mes'}</div>
                    <div className="muted" style={{ fontSize: 12 }}>{reportDetails[reportOpen].tabs.length} venta(s)</div>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    {reportOpen === 'day' ? (
                      <button className="button" disabled={closingBusy} onClick={doClosing}>
                        Cierre de caja
                      </button>
                    ) : null}
                    <button
                      className="button secondary"
                      onClick={() => downloadCsv(reportDetails[reportOpen].tabs, `reporte_caja_${reportOpen}_${new Date(now).toISOString().slice(0, 10)}.csv`)}
                    >
                      Descargar CSV
                    </button>
                  </div>
                </div>

                {reportOpen === 'day' && closingMsg ? (
                  <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>{closingMsg}</div>
                ) : null}

                <div style={{ height: 12 }} />

                <div className="card" style={{ margin: 0 }}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Efectivo</div>
                    <div style={{ fontWeight: 950 }}>{money(reportDetails[reportOpen].byMethod.efectivo)}</div>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Propina efectivo</div>
                    <div style={{ fontWeight: 950 }}>{money(reportDetails[reportOpen].byMethod.propinaEfectivo)}</div>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Tarjeta</div>
                    <div style={{ fontWeight: 950 }}>{money(reportDetails[reportOpen].byMethod.terminal)}</div>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Propina tarjeta</div>
                    <div style={{ fontWeight: 950 }}>{money(reportDetails[reportOpen].byMethod.propinaTerminal)}</div>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Transferencia</div>
                    <div style={{ fontWeight: 950 }}>{money(reportDetails[reportOpen].byMethod.transferencia)}</div>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Propina transferencia</div>
                    <div style={{ fontWeight: 950 }}>{money(reportDetails[reportOpen].byMethod.propinaTransferencia)}</div>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Masa 20</div>
                    <div style={{ fontWeight: 950 }}>{String(reportDetails[reportOpen].masa.cm20)}</div>
                  </div>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div className="muted" style={{ fontSize: 12 }}>Masa 30</div>
                    <div style={{ fontWeight: 950 }}>{String(reportDetails[reportOpen].masa.cm30)}</div>
                  </div>
                </div>

                <div style={{ height: 12 }} />

                <div style={{ display: 'grid', gap: 8 }}>
                  {reportOpen === 'day' ? (
                    <>
                      {reportDetails[reportOpen].tabs.length === 0 ? <div className="muted">Sin ventas en este rango.</div> : null}
                      {reportDetails[reportOpen].tabs.slice(0, 200).map((t) => {
                        const dt = (t as any)?.paidAt?.toDate ? (t as any).paidAt.toDate() : (t as any)?.closedAt?.toDate ? (t as any).closedAt.toDate() : null
                        const isPaid = Boolean((t as any)?.paidAt?.toMillis)
                        const subtotal = Number((t as any).total ?? 0)
                        const tip = isPaid ? Number((t as any).tipAmount ?? 0) : 0
                        const paidTotal = isPaid ? Number((t as any).paidTotal ?? subtotal ?? 0) : subtotal
                        return (
                          <div key={String((t as any)?.id ?? '')}>
                            <button
                              className="card"
                              style={{ margin: 0, width: '100%', textAlign: 'left', cursor: 'pointer' }}
                              onClick={() => setExpandedSaleId((p) => (p === String((t as any)?.id ?? '') ? null : String((t as any)?.id ?? '')))}
                            >
                              <div className="row" style={{ justifyContent: 'space-between', gap: 12 }}>
                                <div className="muted" style={{ fontSize: 12 }}>
                                  {String((t as any)?.tableId ?? '—')}
                                  {(t as any)?.tabName ? ` · ${String((t as any)?.tabName ?? '')}` : ''}
                                  {dt ? ` · ${dt.toLocaleString('es-MX', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}` : ''}
                                </div>
                                <div style={{ fontWeight: 950 }}>{money(paidTotal)}</div>
                              </div>
                              {String((t as any)?.billFolio ?? '').trim() ? (
                                <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                                  Folio: <strong style={{ color: '#111827' }}>{String((t as any).billFolio)}</strong>
                                </div>
                              ) : null}
                              {isPaid ? (
                                <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                                  Método: <strong style={{ color: '#111827' }}>{String((t as any)?.paymentMethod ?? '—')}</strong>
                                  {tip ? ` · Propina: ${money(tip)}` : ''}
                                </div>
                              ) : (
                                <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>Cierre legacy (sin método)</div>
                              )}
                            </button>

                            {expandedSaleId === String((t as any)?.id ?? '') ? (
                              <div style={{ marginTop: 8 }}>
                                <div className="card" style={{ margin: 0, padding: 10 }}>
                                  {String((t as any)?.billFolio ?? '').trim() ? (
                                    <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                                      Folio: <strong style={{ color: '#111827' }}>{String((t as any).billFolio)}</strong>
                                    </div>
                                  ) : null}
                                  {(() => {
                                    const breakdown = tabOrdersBreakdown(t)
                                    return (
                                      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                        <div style={{ flex: 1 }}>
                                          <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Alimentos</div>
                                          {breakdown.food.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                          <div style={{ display: 'grid', gap: 4 }}>
                                            {breakdown.food.slice(0, 60).map((x) => (
                                              <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                                <div>{x.name}</div>
                                                <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                                  <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                                  <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                        </div>

                                        <div style={{ width: 14 }} />

                                        <div style={{ flex: 1 }}>
                                          <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Bebidas</div>
                                          {breakdown.drinks.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                          <div style={{ display: 'grid', gap: 4 }}>
                                            {breakdown.drinks.slice(0, 60).map((x) => (
                                              <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                                <div>{x.name}</div>
                                                <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                                  <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                                  <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      </div>
                                    )
                                  })()}
                                </div>
                              </div>
                            ) : null}
                          </div>
                        )
                      })}
                    </>
                  ) : (
                    <>
                      {((reportOpen === 'week' ? reportDayDrilldown.weekDays : reportDayDrilldown.monthDays) as any[]).map((dayRow: any) => {
                        const dayKey = String(dayRow.startMs)
                        const isOpen = reportDayOpen === dayKey
                        return (
                          <div key={dayKey}>
                            <button
                              className="card"
                              style={{ margin: 0, width: '100%', textAlign: 'left', cursor: 'pointer' }}
                              onClick={() => {
                                setReportDayOpen((p) => (p === dayKey ? null : dayKey))
                                setReportTabOpen(null)
                                setExpandedSaleId(null)
                              }}
                            >
                              <div className="row" style={{ justifyContent: 'space-between', gap: 12 }}>
                                <div className="muted" style={{ fontSize: 12 }}>{dayRow.label}</div>
                                <div style={{ fontWeight: 950 }}>{money(Number(dayRow.sum ?? 0))}</div>
                              </div>
                              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>{Number(dayRow.tabs?.length ?? 0)} cuenta(s)</div>
                            </button>

                            {isOpen ? (
                              <div style={{ marginTop: 8, display: 'grid', gap: 8 }}>
                                {Array.isArray(dayRow.tabs) && dayRow.tabs.length === 0 ? <div className="muted">Sin ventas en este día.</div> : null}
                                {(Array.isArray(dayRow.tabs) ? dayRow.tabs : []).slice(0, 200).map((t: any) => {
                                  const tabId = String((t as any)?.id ?? '')
                                  const dt = (t as any)?.paidAt?.toDate ? (t as any).paidAt.toDate() : (t as any)?.closedAt?.toDate ? (t as any).closedAt.toDate() : null
                                  const isPaid = Boolean((t as any)?.paidAt?.toMillis)
                                  const subtotal = Number((t as any).total ?? 0)
                                  const tip = isPaid ? Number((t as any).tip ?? 0) : 0
                                  const paidTotal = isPaid ? Number((t as any).paidTotal ?? subtotal ?? 0) : subtotal
                                  const openTab = reportTabOpen === tabId

                                  return (
                                    <div key={tabId}>
                                      <button
                                        className="card"
                                        style={{ margin: 0, width: '100%', textAlign: 'left', cursor: 'pointer' }}
                                        onClick={() => setReportTabOpen((p) => (p === tabId ? null : tabId))}
                                      >
                                        <div className="row" style={{ justifyContent: 'space-between', gap: 12 }}>
                                          <div className="muted" style={{ fontSize: 12 }}>
                                            {String((t as any)?.tableId ?? '—')}
                                            {(t as any)?.tabName ? ` · ${String((t as any)?.tabName ?? '')}` : ''}
                                            {dt ? ` · ${dt.toLocaleString('es-MX', { hour: '2-digit', minute: '2-digit' })}` : ''}
                                          </div>
                                          <div style={{ fontWeight: 950 }}>{money(paidTotal)}</div>
                                        </div>
                                        {isPaid ? (
                                          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                                            Método: <strong style={{ color: '#111827' }}>{String((t as any)?.paymentMethod ?? '—')}</strong>
                                            {tip ? ` · Propina: ${money(tip)}` : ''}
                                          </div>
                                        ) : (
                                          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>Cierre legacy (sin método)</div>
                                        )}
                                      </button>

                                      {openTab ? (
                                        <div style={{ marginTop: 8 }}>
                                          <div className="card" style={{ margin: 0, padding: 10 }}>
                                            {(() => {
                                              const breakdown = tabOrdersBreakdown(t)
                                              return (
                                                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                                  <div style={{ flex: 1 }}>
                                                    <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Alimentos</div>
                                                    {breakdown.food.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                                    <div style={{ display: 'grid', gap: 4 }}>
                                                      {breakdown.food.slice(0, 60).map((x) => (
                                                        <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                                          <div>{x.name}</div>
                                                          <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                                            <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                                            <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                                          </div>
                                                        </div>
                                                      ))}
                                                    </div>
                                                  </div>

                                                  <div style={{ width: 14 }} />

                                                  <div style={{ flex: 1 }}>
                                                    <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Bebidas</div>
                                                    {breakdown.drinks.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                                    <div style={{ display: 'grid', gap: 4 }}>
                                                      {breakdown.drinks.slice(0, 60).map((x) => (
                                                        <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                                          <div>{x.name}</div>
                                                          <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                                            <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                                            <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                                          </div>
                                                        </div>
                                                      ))}
                                                    </div>
                                                  </div>
                                                </div>
                                              )
                                            })()}
                                          </div>
                                        </div>
                                      ) : null}
                                    </div>
                                  )
                                })}
                              </div>
                            ) : null}
                          </div>
                        )
                      })}
                    </>
                  )}
                </div>
              </div>
            </>
          ) : null}
        </div>
      ) : (
        <div className="card" style={{ marginBottom: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, width: '100%' }}>
              <div>
                <div style={{ fontWeight: 800 }}>Mesas</div>
                <div className="muted" style={{ fontSize: 12 }}>
                  Cuentas abiertas: <strong style={{ color: '#111827' }}>{openTabs.length}</strong>
                </div>
                {internalOpenTabs.length ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    Internas: <strong style={{ color: '#111827' }}>{internalOpenTabs.length}</strong>
                  </div>
                ) : null}
                <div className="muted" style={{ fontSize: 12 }}>
                  Órdenes pendientes: <strong style={{ color: '#111827' }}>{pendingKitchen}</strong> cocina · <strong style={{ color: '#111827' }}>{pendingBar}</strong> barra
                </div>
                {internalPendingKitchen || internalPendingBar ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    Pendientes internas: <strong style={{ color: '#111827' }}>{internalPendingKitchen}</strong> cocina · <strong style={{ color: '#111827' }}>{internalPendingBar}</strong> barra
                  </div>
                ) : null}
                {internalPendingOrders.length ? (
                  <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
                    {internalPendingOrders.map((o: any) => (
                      <div key={String(o.id ?? '')} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {String(o.area ?? '').toUpperCase()} · {String(o.tableLabel ?? o.tableId ?? '—')} · order:{String(o.id ?? '').slice(-6)} · tab:{String(o.tabId ?? '').slice(-6)}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              <div>
                <div style={{ fontWeight: 800 }}>Para llevar</div>
                <div className="muted" style={{ fontSize: 12 }}>
                  Cuentas abiertas: <strong style={{ color: '#111827' }}>{takeoutOpenTabs.length}</strong>
                </div>
                {internalTakeoutOpenTabs.length ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    Internas: <strong style={{ color: '#111827' }}>{internalTakeoutOpenTabs.length}</strong>
                  </div>
                ) : null}
                <div className="muted" style={{ fontSize: 12 }}>
                  Órdenes pendientes: <strong style={{ color: '#111827' }}>{takeoutPendingKitchen}</strong> cocina · <strong style={{ color: '#111827' }}>{takeoutPendingBar}</strong> barra
                </div>
                {internalTakeoutPendingKitchen || internalTakeoutPendingBar ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    Pendientes internas: <strong style={{ color: '#111827' }}>{internalTakeoutPendingKitchen}</strong> cocina · <strong style={{ color: '#111827' }}>{internalTakeoutPendingBar}</strong> barra
                  </div>
                ) : null}
                {internalTakeoutPendingOrders.length ? (
                  <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
                    {internalTakeoutPendingOrders.map((o: any) => (
                      <div key={String(o.id ?? '')} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {String(o.area ?? '').toUpperCase()} · {String(o.tableLabel ?? o.tableId ?? '—')} · order:{String(o.id ?? '').slice(-6)} · tab:{String(o.tabId ?? '').slice(-6)}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div style={{ height: 10 }} />

          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              className="button secondary"
              onClick={async () => {
                if (testPrintBusyRef.current) return
                const ok = window.confirm('Esto mandará 2 tickets de prueba (Cocina y Barra). ¿Continuar?')
                if (!ok) return
                testPrintBusyRef.current = true

                const testId = `togo-test-${String(Date.now()).slice(-6)}`
                const byName = user?.displayName ?? user?.email ?? null
                const byUid = user?.uid ?? null
                const byStaff = String((user as any)?.staffId ?? '').trim() || null

                const kitchenOrderRef = doc(collection(db, 'orders'))
                const barOrderRef = doc(collection(db, 'orders'))

                const kitchenPayload = {
                  status: 'pending',
                  area: 'kitchen',
                  tableId: testId,
                  tableLabel: `PRUEBA ${testId}`,
                  tabId: null,
                  createdAt: serverTimestamp(),
                  createdByUid: byUid,
                  createdByName: byName,
                  createdByStaffId: byStaff,
                  printedAt: null,
                  items: [
                    {
                      itemId: 'test-pizza',
                      name: 'Pepperoni',
                      qty: 1,
                      unitPrice: 0,
                      lineTotal: 0,
                      size: 'cm30',
                      categoryName: 'Pizzas',
                      extras: [{ name: 'Queso de cabra', qty: 1 }],
                      note: 'PRUEBA',
                    },
                  ],
                }

                const barPayload = {
                  status: 'pending',
                  area: 'bar',
                  tableId: testId,
                  tableLabel: `PRUEBA ${testId}`,
                  tabId: null,
                  createdAt: serverTimestamp(),
                  createdByUid: byUid,
                  createdByName: byName,
                  createdByStaffId: byStaff,
                  printedAt: null,
                  items: [
                    {
                      itemId: 'test-bebida',
                      name: 'Sangría',
                      qty: 1,
                      unitPrice: 0,
                      lineTotal: 0,
                      categoryName: 'Bebidas',
                      extras: [],
                      note: 'PRUEBA',
                    },
                    {
                      itemId: 'test-bebida-2',
                      name: 'Tinto de Verano',
                      qty: 1,
                      unitPrice: 0,
                      lineTotal: 0,
                      categoryName: 'Bebidas',
                      extras: [],
                      note: 'PRUEBA',
                    },
                  ],
                }

                const batch = writeBatch(db)
                batch.set(kitchenOrderRef, kitchenPayload as any)
                batch.set(barOrderRef, barPayload as any)
                try {
                  await batch.commit()
                } finally {
                  testPrintBusyRef.current = false
                }
              }}
            >
              Impresión de prueba
            </button>
            <button
              className="button secondary"
              disabled={!payTab}
              onClick={async () => {
                if (!payTab) return
                const example = 'mesa-02'
                const target = String(window.prompt('Mover cuenta a mesa (ej. mesa-02)', example) ?? '').trim()
                if (!target) return
                try {
                  await moveTabToTable(payTab, target)
                } catch {
                  // ignore
                }
              }}
            >
              Cambiar mesa
            </button>
          </div>
        </div>
      )}

      {view === 'dashboard' ? (
        <>
          {(user?.role === 'caja' || user?.role === 'gerente') && closingMsg ? (
            <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>{closingMsg}</div>
          ) : null}
          {(user?.role === 'caja' || user?.role === 'gerente') ? (
            <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 10 }}>
              <button
                className="button"
                disabled={closingBusy}
                onClick={() => {
                  const ok = window.confirm('¿Cerrar jornada? Esto guardará el cierre del día y marcará la hora de cierre.')
                  if (!ok) return
                  void doClosing()
                }}
              >
                Cerrar jornada
              </button>
            </div>
          ) : null}
          <div className="tableGrid">
            {mesaTableIds.map((tableId) => {
              const tableTabs = openTabsByTable[tableId] ?? []
              const oldestOpenedAtMs =
                tableTabs.length
                  ? tableTabs.reduce<number | null>((min, t) => {
                      const ms = (t as any)?.openedAt?.toMillis ? (t as any).openedAt.toMillis() : null
                      if (ms == null) return min
                      if (min == null) return ms
                      return Math.min(min, ms)
                    }, null)
                  : null
              const isOpen = tableTabs.length > 0
              const hasBillRequest = tableTabs.some((t) => {
                const req = (t as any)?.billRequestedAt
                const printed = (t as any)?.billPrintedAt
                const requested = Boolean(req?.toMillis ? req.toMillis() : req)
                const done = Boolean(printed?.toMillis ? printed.toMillis() : printed)
                return requested && !done
              })
              return (
                <div
                  key={tableId}
                  className={`tableCard${isOpen ? ' open' : ''}`}
                  style={{ borderColor: isOpen ? 'rgba(245, 158, 11, 0.85)' : undefined }}
                >
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ fontWeight: 900 }}>{tableLabel(tableId)}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {isOpen ? (
                          <>
                            <strong style={{ color: '#111827' }}>{tableTabs.length}</strong> cuenta(s)
                            {oldestOpenedAtMs != null ? ` · ${formatClock(oldestOpenedAtMs)}` : ''}
                          </>
                        ) : (
                          'Libre'
                        )}
                      </div>
                    </div>
                    {hasBillRequest ? (
                      <div
                        style={{
                          fontSize: 11,
                          fontWeight: 900,
                          padding: '4px 8px',
                          borderRadius: 999,
                          background: 'rgba(245, 158, 11, 0.15)',
                          border: '1px solid rgba(245, 158, 11, 0.35)',
                        }}
                      >
                        Cuenta solicitada
                      </div>
                    ) : null}
                  </div>

                  <div style={{ height: 10 }} />

                  <div style={{ display: 'grid', gap: 10 }}>
                    {tableTabs.map((t) => (
                      <div key={t.id} className="tabRow">
                        <div>
                          <div style={{ fontWeight: 900 }}>{t.tabName ? t.tabName : 'Cuenta'}</div>
                          <div className="muted" style={{ fontSize: 12 }}>
                            {t.createdByName ? `Mesero: ${t.createdByName}${t.createdByStaffId ? ` (${t.createdByStaffId})` : ''}` : '—'}
                          </div>
                          <div className="muted" style={{ fontSize: 12 }}>
                            Consumo: <strong style={{ color: '#111827' }}>{money(Number(t.total ?? 0))}</strong>
                          </div>
                        </div>

                        <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                          <Link className="button secondary" to={`/menu?mesa=${String(t.tableId ?? '').trim()}`}>
                            Agregar pedido
                          </Link>
                          <button
                            className="button secondary"
                            onClick={() => setExpandedTabId((p) => (p === t.id ? null : t.id))}
                          >
                            Ver consumo
                          </button>
                          <button
                            className="button secondary"
                            onClick={async () => {
                              try {
                                await updateDoc(doc(db, 'tabs', String(t.id)), {
                                  billRequestedAt: serverTimestamp(),
                                  billRequestedByUid: user?.uid ?? null,
                                  billRequestedByName: user?.displayName ?? user?.email ?? null,
                                  updatedAt: serverTimestamp(),
                                })
                              } catch {
                                // ignore
                              }
                            }}
                          >
                            {(t as any)?.billPrintedAt?.toMillis || (t as any)?.billPrintedAt != null ? 'Reimprimir consumo' : 'Imprimir consumo'}
                          </button>
                          <button
                            className="button secondary"
                            onClick={async () => {
                              const example = 'mesa-02'
                              const target = String(window.prompt('Mover cuenta a mesa (ej. mesa-02)', example) ?? '').trim()
                              if (!target) return
                              try {
                                await moveTabToTable(t, target)
                              } catch {
                                // ignore
                              }
                            }}
                          >
                            Cambiar mesa
                          </button>
                          <button
                            className="button secondary"
                            onClick={() => {
                              setPayMsg(null)
                              setPayMethod('efectivo')
                              setPayCourtesy(false)
                              setPayCourtesyPct(100)
                              setPayCourtesyName('')
                              setPayTab({ ...t })
                              setPayOpen(true)
                            }}
                          >
                            Cobrar
                          </button>
                        </div>

                        {expandedTabId === t.id ? (
                          <div style={{ gridColumn: '1 / -1', marginTop: 10 }}>
                            <div className="card" style={{ margin: 0, padding: 10 }}>
                              {String((t as any)?.billFolio ?? '').trim() ? (
                                <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                                  Folio: <strong style={{ color: '#111827' }}>{String((t as any).billFolio)}</strong>
                                </div>
                              ) : null}
                              {(() => {
                                const breakdown = tabOrdersBreakdown(t)
                                return (
                                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                    <div style={{ flex: 1 }}>
                                      <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Alimentos</div>
                                      {breakdown.food.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                      <div style={{ display: 'grid', gap: 4 }}>
                                        {breakdown.food.slice(0, 30).map((x) => (
                                          <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                            <div>{x.name}</div>
                                            <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                              <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                              <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                            </div>
                                          </div>
                                        ))}
                                      </div>
                                      <div style={{ height: 6 }} />
                                      <div className="row" style={{ justifyContent: 'space-between' }}>
                                        <div className="muted" style={{ fontSize: 12 }}>Total alimentos</div>
                                        <div style={{ fontWeight: 950 }}>{breakdown.foodTotal ? money(Number(breakdown.foodTotal)) : '—'}</div>
                                      </div>
                                    </div>

                                    <div style={{ width: 14 }} />

                                    <div style={{ flex: 1 }}>
                                      <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Bebidas</div>
                                      {breakdown.drinks.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                      <div style={{ display: 'grid', gap: 4 }}>
                                        {breakdown.drinks.slice(0, 30).map((x) => (
                                          <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                            <div>{x.name}</div>
                                            <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                              <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                              <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                            </div>
                                          </div>
                                        ))}
                                      </div>
                                      <div style={{ height: 6 }} />
                                      <div className="row" style={{ justifyContent: 'space-between' }}>
                                        <div className="muted" style={{ fontSize: 12 }}>Total bebidas</div>
                                        <div style={{ fontWeight: 950 }}>{breakdown.drinksTotal ? money(Number(breakdown.drinksTotal)) : '—'}</div>
                                      </div>
                                    </div>
                                  </div>
                                )
                              })()}
                            </div>

                            <div style={{ height: 10 }} />

                            <details style={{ border: '1px solid rgba(0,0,0,0.08)', borderRadius: 12, padding: 10 }}>
                              <summary style={{ cursor: 'pointer', fontWeight: 900 }}>Quitar productos (cuenta abierta)</summary>
                              <div style={{ height: 10 }} />
                              <div className="card" style={{ margin: 0, padding: 10 }}>
                                {(() => {
                                  const tabOrders = orders
                                    .filter((o) => String(o?.tabId ?? '') === String(t.id))
                                    .filter((o) => {
                                      const its = Array.isArray((o as any)?.items) ? (o as any).items : []
                                      return its.length > 0
                                    })
                                    .sort((a, b) => {
                                      const aMs = (a as any)?.createdAt?.toMillis ? (a as any).createdAt.toMillis() : 0
                                      const bMs = (b as any)?.createdAt?.toMillis ? (b as any).createdAt.toMillis() : 0
                                      return bMs - aMs
                                    })

                                  if (!tabOrders.length) return <div className="muted" style={{ fontSize: 12 }}>Sin comandas.</div>

                                  return (
                                    <div style={{ display: 'grid', gap: 10 }}>
                                      {tabOrders.slice(0, 20).map((o) => (
                                        <div key={String(o.id)} className="card" style={{ margin: 0, padding: 10 }}>
                                          <div className="row" style={{ justifyContent: 'space-between' }}>
                                            <div style={{ fontWeight: 900 }}>{String(o?.area ?? '') === 'bar' ? 'Barra' : 'Cocina'}</div>
                                            <div className="muted" style={{ fontSize: 12 }}>
                                              {(o as any)?.createdAt?.toDate
                                                ? (o as any).createdAt.toDate().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })
                                                : ''}
                                            </div>
                                          </div>
                                          {(() => {
                                            const printedAt = (o as any)?.printedAt
                                            const isPrinted = Boolean(printedAt?.toMillis ? printedAt.toMillis() : printedAt)
                                            return isPrinted ? (
                                              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Ya impreso</div>
                                            ) : (
                                              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>No impreso</div>
                                            )
                                          })()}
                                          <div style={{ height: 8 }} />
                                          <div style={{ display: 'grid', gap: 6 }}>
                                            {(Array.isArray((o as any)?.items) ? (o as any).items : []).map((it: any) => (
                                              <div key={String(it?.itemId ?? '')} className="row" style={{ justifyContent: 'space-between', gap: 10 }}>
                                                <div>
                                                  <div style={{ fontWeight: 700 }}>{String(it?.name ?? it?.itemId ?? '')}</div>
                                                  <div className="muted" style={{ fontSize: 12 }}>x{Number(it?.qty ?? 0)}</div>
                                                </div>
                                                <button
                                                  className="button secondary"
                                                  onClick={async () => {
                                                    const printedAt = (o as any)?.printedAt
                                                    const isPrinted = Boolean(printedAt?.toMillis ? printedAt.toMillis() : printedAt)
                                                    const msg = isPrinted
                                                      ? 'Esta comanda ya se imprimió. ¿Quitar 1 unidad de este producto de la cuenta de todas formas?'
                                                      : '¿Quitar 1 unidad de este producto?'
                                                    const ok = window.confirm(msg)
                                                    if (!ok) return
                                                    try {
                                                      await removeOrderItem({
                                                        tabId: String(t.id),
                                                        orderId: String(o.id),
                                                        itemId: String(it?.itemId ?? ''),
                                                      })
                                                    } catch (e: any) {
                                                      const msg = String(
                                                        e?.code
                                                          ? `${String(e.code)}: ${String(e.message ?? '')}`
                                                          : e?.message ?? e ?? '',
                                                      )
                                                      window.alert(msg ? `No se pudo quitar el producto: ${msg}` : 'No se pudo quitar el producto.')
                                                    }
                                                  }}
                                                >
                                                  Quitar
                                                </button>
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )
                                })()}
                              </div>
                            </details>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>

          <div style={{ height: 14 }} />

          <div className="card" style={{ marginBottom: 12, borderColor: 'rgba(239, 68, 68, 0.35)' }}>
            <div style={{ fontWeight: 900, marginBottom: 6, fontSize: 13 }}>Para llevar</div>
            {takeoutTableIds.length === 0 ? (
              <div className="muted" style={{ fontSize: 12 }}>Sin para llevar.</div>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {takeoutTableIds.map((tableId) => {
                  const tableTabs = openTabsByTable[tableId] ?? []
                  const oldestOpenedAtMs =
                    tableTabs.length
                      ? tableTabs.reduce<number | null>((min, t) => {
                          const ms = (t as any)?.openedAt?.toMillis ? (t as any).openedAt.toMillis() : null
                          if (ms == null) return min
                          if (min == null) return ms
                          return Math.min(min, ms)
                        }, null)
                      : null

                  return (
                    <div key={tableId} style={{ border: '1px solid rgba(239, 68, 68, 0.25)', borderRadius: 12, padding: 10 }}>
                      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                        <div>
                          <div style={{ fontWeight: 950, fontSize: 13 }}>{tabDisplayLabel(tableTabs[0])}</div>
                          <div className="muted" style={{ fontSize: 11 }}>
                            <strong style={{ color: '#111827' }}>{tableTabs.length}</strong> cuenta(s)
                            {oldestOpenedAtMs != null ? ` · ${formatClock(oldestOpenedAtMs)}` : ''}
                          </div>
                        </div>
                        <div className="muted" style={{ fontSize: 11, textAlign: 'right' }}>{tableId}</div>
                      </div>

                      <div style={{ height: 8 }} />

                      <div style={{ display: 'grid', gap: 8 }}>
                        {tableTabs.map((t) => (
                          <div key={t.id} style={{ borderTop: '1px dashed rgba(0,0,0,0.10)', paddingTop: 8 }}>
                            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontWeight: 900, fontSize: 12 }}>{t.tabName ? t.tabName : 'Cuenta'}</div>
                                <div className="muted" style={{ fontSize: 11 }}>
                                  {t.createdByName ? `Mesero: ${t.createdByName}${t.createdByStaffId ? ` (${t.createdByStaffId})` : ''}` : '—'}
                                </div>
                                <div className="muted" style={{ fontSize: 11 }}>
                                  Consumo: <strong style={{ color: '#111827' }}>{money(Number(t.total ?? 0))}</strong>
                                </div>
                              </div>

                              <div className="row" style={{ gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                                <button
                                  className="button secondary"
                                  onClick={() => setExpandedTabId((p) => (p === t.id ? null : t.id))}
                                >
                                  Ver consumo
                                </button>
                                <button
                                  className="button secondary"
                                  onClick={async () => {
                                    try {
                                      await updateDoc(doc(db, 'tabs', String(t.id)), {
                                        billRequestedAt: serverTimestamp(),
                                        billRequestedByUid: user?.uid ?? null,
                                        billRequestedByName: user?.displayName ?? user?.email ?? null,
                                        updatedAt: serverTimestamp(),
                                      })
                                    } catch {
                                      // ignore
                                    }
                                  }}
                                >
                                  {(t as any)?.billPrintedAt?.toMillis || (t as any)?.billPrintedAt != null
                                    ? 'Reimprimir consumo'
                                    : 'Imprimir consumo'}
                                </button>
                                <button
                                  className="button secondary"
                                  onClick={() => {
                                    setPayMsg(null)
                                    setPayMethod('efectivo')
                                    setPayCourtesy(false)
                                    setPayCourtesyPct(100)
                                    setPayCourtesyName('')
                                    setPayTab({ ...t })
                                    setPayOpen(true)
                                  }}
                                >
                                  Cobrar
                                </button>
                              </div>
                            </div>

                            {expandedTabId === t.id ? (
                              <div style={{ marginTop: 10 }}>
                                <div className="card" style={{ margin: 0, padding: 10 }}>
                                  {String((t as any)?.billFolio ?? '').trim() ? (
                                    <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                                      Folio: <strong style={{ color: '#111827' }}>{String((t as any).billFolio)}</strong>
                                    </div>
                                  ) : null}
                                  {(() => {
                                    const breakdown = tabOrdersBreakdown(t)
                                    return (
                                      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                        <div style={{ flex: 1 }}>
                                          <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Alimentos</div>
                                          {breakdown.food.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                          <div style={{ display: 'grid', gap: 4 }}>
                                            {breakdown.food.slice(0, 30).map((x) => (
                                              <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                                <div>{x.name}</div>
                                                <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                                  <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                                  <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                          <div style={{ height: 6 }} />
                                          <div className="row" style={{ justifyContent: 'space-between' }}>
                                            <div className="muted" style={{ fontSize: 12 }}>Total alimentos</div>
                                            <div style={{ fontWeight: 950 }}>{breakdown.foodTotal ? money(Number(breakdown.foodTotal)) : '—'}</div>
                                          </div>
                                        </div>

                                        <div style={{ width: 14 }} />

                                        <div style={{ flex: 1 }}>
                                          <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>Bebidas</div>
                                          {breakdown.drinks.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>Sin items.</div> : null}
                                          <div style={{ display: 'grid', gap: 4 }}>
                                            {breakdown.drinks.slice(0, 30).map((x) => (
                                              <div key={x.name} className="row" style={{ justifyContent: 'space-between' }}>
                                                <div>{x.name}</div>
                                                <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
                                                  <div style={{ fontWeight: 900 }}>x{x.qty}</div>
                                                  <div style={{ fontWeight: 950 }}>{x.amount ? money(Number(x.amount)) : '—'}</div>
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                          <div style={{ height: 6 }} />
                                          <div className="row" style={{ justifyContent: 'space-between' }}>
                                            <div className="muted" style={{ fontSize: 12 }}>Total bebidas</div>
                                            <div style={{ fontWeight: 950 }}>{breakdown.drinksTotal ? money(Number(breakdown.drinksTotal)) : '—'}</div>
                                          </div>
                                        </div>
                                      </div>
                                    )
                                  })()}
                                </div>

                                <div style={{ height: 10 }} />

                                <details style={{ border: '1px solid rgba(0,0,0,0.08)', borderRadius: 12, padding: 10 }}>
                                  <summary style={{ cursor: 'pointer', fontWeight: 900 }}>Quitar productos (cuenta abierta)</summary>
                                  <div style={{ height: 10 }} />
                                  <div className="card" style={{ margin: 0, padding: 10 }}>
                                    {(() => {
                                      const tabOrders = orders
                                        .filter((o) => String(o?.tabId ?? '') === String(t.id))
                                        .filter((o) => {
                                          const its = Array.isArray((o as any)?.items) ? (o as any).items : []
                                          return its.length > 0
                                        })
                                        .sort((a, b) => {
                                          const aMs = (a as any)?.createdAt?.toMillis ? (a as any).createdAt.toMillis() : 0
                                          const bMs = (b as any)?.createdAt?.toMillis ? (b as any).createdAt.toMillis() : 0
                                          return bMs - aMs
                                        })

                                      if (!tabOrders.length) return <div className="muted" style={{ fontSize: 12 }}>Sin comandas.</div>

                                      return (
                                        <div style={{ display: 'grid', gap: 10 }}>
                                          {tabOrders.slice(0, 20).map((o) => (
                                            <div key={String(o.id)} className="card" style={{ margin: 0, padding: 10 }}>
                                              <div className="row" style={{ justifyContent: 'space-between' }}>
                                                <div style={{ fontWeight: 900 }}>{String(o?.area ?? '') === 'bar' ? 'Barra' : 'Cocina'}</div>
                                                <div className="muted" style={{ fontSize: 12 }}>
                                                  {(o as any)?.createdAt?.toDate
                                                    ? (o as any).createdAt.toDate().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })
                                                    : ''}
                                                </div>
                                              </div>
                                              {(() => {
                                                const printedAt = (o as any)?.printedAt
                                                const isPrinted = Boolean(printedAt?.toMillis ? printedAt.toMillis() : printedAt)
                                                return isPrinted ? (
                                                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>Ya impreso</div>
                                                ) : (
                                                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>No impreso</div>
                                                )
                                              })()}
                                              <div style={{ height: 8 }} />
                                              <div style={{ display: 'grid', gap: 6 }}>
                                                {(Array.isArray((o as any)?.items) ? (o as any).items : []).map((it: any) => (
                                                  <div
                                                    key={String(it?.itemId ?? '')}
                                                    className="row"
                                                    style={{ justifyContent: 'space-between', gap: 10 }}
                                                  >
                                                    <div>
                                                      <div style={{ fontWeight: 700 }}>{String(it?.name ?? it?.itemId ?? '')}</div>
                                                      <div className="muted" style={{ fontSize: 12 }}>x{Number(it?.qty ?? 0)}</div>
                                                    </div>
                                                    <button
                                                      className="button secondary"
                                                      onClick={async () => {
                                                        const printedAt = (o as any)?.printedAt
                                                        const isPrinted = Boolean(printedAt?.toMillis ? printedAt.toMillis() : printedAt)
                                                        const msg = isPrinted
                                                          ? 'Esta comanda ya se imprimió. ¿Quitar 1 unidad de este producto de la cuenta de todas formas?'
                                                          : '¿Quitar 1 unidad de este producto?'
                                                        const ok = window.confirm(msg)
                                                        if (!ok) return
                                                        try {
                                                          await removeOrderItem({
                                                            tabId: String(t.id),
                                                            orderId: String(o.id),
                                                            itemId: String(it?.itemId ?? ''),
                                                          })
                                                        } catch (e: any) {
                                                          const msg = String(
                                                            e?.code
                                                              ? `${String(e.code)}: ${String(e.message ?? '')}`
                                                              : e?.message ?? e ?? '',
                                                          )
                                                          window.alert(
                                                            msg ? `No se pudo quitar el producto: ${msg}` : 'No se pudo quitar el producto.',
                                                          )
                                                        }
                                                      }}
                                                    >
                                                      Quitar
                                                    </button>
                                                  </div>
                                                ))}
                                              </div>
                                            </div>
                                          ))}
                                        </div>
                                      )
                                    })()}
                                  </div>
                                </details>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      ) : null}

      {payOpen && payTab ? (
        <div style={payOverlayStyle} onClick={() => (payBusy ? null : setPayOpen(false))}>
          <div style={payPanelStyle} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div>
                <strong>Cobro</strong>
                <div className="muted" style={{ fontSize: 12 }}>{tabDisplayLabel(payTab)}</div>
              </div>
              <button className="button secondary" disabled={payBusy} onClick={() => setPayOpen(false)}>
                Cerrar
              </button>
            </div>

            <div style={{ height: 10 }} />

            {payMsg ? <div className="muted" style={{ marginBottom: 10 }}>{payMsg}</div> : null}

            <div className="card" style={{ margin: 0 }}>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
                <div>
                  <div className="muted" style={{ fontSize: 12 }}>Subtotal</div>
                  <div style={{ fontWeight: 950, fontSize: 18 }}>{money(payComputed.baseTotal)}</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div className="muted" style={{ fontSize: 12 }}>Total</div>
                  <div style={{ fontWeight: 950, fontSize: 22 }}>{money(paySplitComputed.grandTotal)}</div>
                </div>
              </div>

              <div style={{ height: 10 }} />

              {payCourtesy ? (
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <div className="muted" style={{ fontSize: 12 }}>Cortesía ({payComputed.courtesyPct}%)</div>
                  <div style={{ fontWeight: 900 }}>-{money(payComputed.courtesyAmount)}</div>
                </div>
              ) : null}

              {payCourtesy ? <div style={{ height: 6 }} /> : null}

              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div className="muted" style={{ fontSize: 12 }}>Propina</div>
                <div style={{ fontWeight: 900 }}>{money(paySplitComputed.tipSum)}</div>
              </div>
            </div>

            <div style={{ height: 10 }} />

            <div className="card" style={{ margin: 0 }}>
              <label className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div>
                  <div style={{ fontWeight: 900 }}>Cortesía</div>
                  <div className="muted" style={{ fontSize: 12 }}>Aplicar descuento por cortesía.</div>
                </div>
                <input
                  type="checkbox"
                  checked={payCourtesy}
                  disabled={payBusy}
                  onChange={(e) => {
                    const on = Boolean(e.target.checked)
                    setPayCourtesy(on)
                    if (on) {
                      if (payCourtesyPct === 100) setPayMethod('cortesia')
                    } else {
                      setPayMethod('efectivo')
                    }
                  }}
                />
              </label>

              {payCourtesy ? (
                <>
                  <div style={{ height: 10 }} />
                  <div className="muted" style={{ fontSize: 12 }}>Descuento</div>
                  <div style={{ height: 8 }} />
                  <div className="row" style={{ gap: 8, justifyContent: 'flex-start', flexWrap: 'wrap' }}>
                    <button
                      className="button secondary"
                      style={isActiveStyle(payCourtesyPct === 10)}
                      disabled={payBusy}
                      onClick={() => {
                        setPayCourtesyPct(10)
                        if (payMethod === 'cortesia') setPayMethod('efectivo')
                      }}
                    >
                      10%
                    </button>
                    <button
                      className="button secondary"
                      style={isActiveStyle(payCourtesyPct === 30)}
                      disabled={payBusy}
                      onClick={() => {
                        setPayCourtesyPct(30)
                        if (payMethod === 'cortesia') setPayMethod('efectivo')
                      }}
                    >
                      30%
                    </button>
                    <button
                      className="button secondary"
                      style={isActiveStyle(payCourtesyPct === 50)}
                      disabled={payBusy}
                      onClick={() => {
                        setPayCourtesyPct(50)
                        if (payMethod === 'cortesia') setPayMethod('efectivo')
                      }}
                    >
                      50%
                    </button>
                    <button
                      className="button secondary"
                      style={isActiveStyle(payCourtesyPct === 100)}
                      disabled={payBusy}
                      onClick={() => {
                        setPayCourtesyPct(100)
                        setPayMethod('cortesia')
                      }}
                    >
                      100%
                    </button>
                  </div>

                  <div style={{ height: 10 }} />
                  <div className="muted" style={{ fontSize: 12 }}>Nombre (a quién se da la cortesía)</div>
                  <div style={{ height: 6 }} />
                  <input
                    className="input"
                    placeholder="Ej. Cortesía para Juan"
                    value={payCourtesyName}
                    disabled={payBusy}
                    onChange={(e) => setPayCourtesyName(e.target.value)}
                  />
                </>
              ) : null}
            </div>

            <div style={{ height: 10 }} />

            {!payCourtesy || payCourtesyPct !== 100 ? (
              <div className="card" style={{ margin: 0 }}>
                <div style={{ fontWeight: 900 }}>Pagos</div>
                <div className="muted" style={{ fontSize: 12 }}>
                  Restante: <strong style={{ color: '#111827' }}>{money(Math.max(0, paySplitComputed.remainingBase))}</strong>
                </div>
                <div style={{ height: 10 }} />

                <div style={{ display: 'grid', gap: 8 }}>
                  {paySplits.map((p, idx) => (
                    <div key={idx} className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        className="input"
                        value={p.method}
                        disabled={payBusy}
                        onChange={(e) => {
                          const v = e.target.value as any
                          setPaySplits((prev) => prev.map((x, i) => (i === idx ? { ...x, method: v } : x)))
                        }}
                        style={{ width: 160 }}
                      >
                        <option value="efectivo">Efectivo</option>
                        <option value="terminal">Terminal</option>
                        <option value="transferencia">Transferencia</option>
                      </select>
                      <input
                        className="input"
                        inputMode="decimal"
                        placeholder="Pago"
                        value={p.amount}
                        disabled={payBusy}
                        onChange={(e) => setPaySplits((prev) => prev.map((x, i) => (i === idx ? { ...x, amount: e.target.value } : x)))}
                        style={{ width: 160 }}
                      />
                      <input
                        className="input"
                        inputMode="decimal"
                        placeholder="Propina"
                        value={p.tip}
                        disabled={payBusy}
                        onChange={(e) => setPaySplits((prev) => prev.map((x, i) => (i === idx ? { ...x, tip: e.target.value } : x)))}
                        style={{ width: 160 }}
                      />
                      <button
                        className="button secondary"
                        disabled={payBusy || paySplits.length <= 1}
                        onClick={() => setPaySplits((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        Quitar
                      </button>
                    </div>
                  ))}

                  <div>
                    <button
                      className="button secondary"
                      disabled={payBusy}
                      onClick={() => setPaySplits((prev) => [...prev, { method: 'efectivo', amount: '', tip: '' }])}
                    >
                      Agregar pago
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            <div style={{ height: 12 }} />

            <button
              className="button"
              disabled={payBusy}
              onClick={async () => {
                const baseTotal = payComputed.baseTotal
                const netBaseTotal = payComputed.netBaseTotal
                const basePaidSum = paySplitComputed.basePaidSum
                const tip = paySplitComputed.tipSum
                const paidTotal = paySplitComputed.grandTotal
                const courtesyName = String(payCourtesyName ?? '').trim()
                if (payCourtesy && !courtesyName) {
                  setPayMsg('Ingresa el nombre de a quién se le da la cortesía.')
                  return
                }

                if (!(payCourtesy && payCourtesyPct === 100)) {
                  const diff = Math.abs(Math.round((netBaseTotal - basePaidSum) * 100) / 100)
                  if (diff > 0.01) {
                    setPayMsg(`Falta por cubrir ${money(Math.max(0, netBaseTotal - basePaidSum))} (solo base, sin propina).`)
                    return
                  }
                }

                const paidByMethod: any = {
                  efectivo: Math.round(Number(paySplitComputed.basePaidByMethod.efectivo ?? 0) * 100) / 100,
                  terminal: Math.round(Number(paySplitComputed.basePaidByMethod.terminal ?? 0) * 100) / 100,
                  transferencia: Math.round(Number(paySplitComputed.basePaidByMethod.transferencia ?? 0) * 100) / 100,
                  cortesia: payCourtesy && payCourtesyPct === 100 ? netBaseTotal : 0,
                }
                const tipByMethodOut: any = {
                  efectivo: Math.round(Number(paySplitComputed.tipPaidByMethod.efectivo ?? 0) * 100) / 100,
                  terminal: Math.round(Number(paySplitComputed.tipPaidByMethod.terminal ?? 0) * 100) / 100,
                  transferencia: Math.round(Number(paySplitComputed.tipPaidByMethod.transferencia ?? 0) * 100) / 100,
                }

                const methodsUsed = ['efectivo', 'terminal', 'transferencia'].filter((m) => Number(paidByMethod[m] ?? 0) > 0)
                const effectiveMethod: any =
                  payCourtesy && payCourtesyPct === 100
                    ? 'cortesia'
                    : methodsUsed.length === 1
                      ? methodsUsed[0]
                      : 'mixed'

                setPayBusy(true)
                setPayMsg(null)
                try {
                  await updateDoc(doc(db, 'tabs', payTab.id), {
                    total: Number.isFinite(baseTotal) ? baseTotal : 0,
                    status: 'closed',
                    closedAt: serverTimestamp(),
                    paymentStatus: 'paid',
                    paymentMethod: effectiveMethod,
                    isCourtesy: payCourtesy,
                    courtesyPercent: payCourtesy ? payCourtesyPct : 0,
                    courtesyAmount: payCourtesy ? Number(payComputed.courtesyAmount ?? 0) : 0,
                    courtesyName: payCourtesy ? courtesyName : null,
                    tipAmount: tip,
                    paidTotal,
                    paidByMethod,
                    tipByMethod: tipByMethodOut,
                    paidAt: serverTimestamp(),
                    paidByUid: user?.uid ?? null,
                    paidByName: user?.displayName ?? user?.email ?? null,
                  })

                  try {
                    const snap = await getDocs(query(collection(db, 'orders'), where('tabId', '==', payTab.id)))
                    if (snap.size) {
                      const batch = writeBatch(db)
                      for (const d of snap.docs) {
                        const o = d.data() as any
                        const status = String(o?.status ?? '')
                        if (status === 'resolved') continue
                        batch.update(doc(db, 'orders', d.id), {
                          status: 'resolved',
                          resolvedAt: serverTimestamp(),
                          resolvedByUid: user?.uid ?? null,
                          resolvedByName: user?.displayName ?? user?.email ?? null,
                        })
                      }
                      await batch.commit()
                    }
                  } catch {
                    // If resolving orders fails, the payment is still registered. Pending orders may still appear until resolved manually.
                  }

                  setPayOpen(false)
                  setPayTab(null)
                } catch (e: any) {
                  const msg = String(e?.code ? `${String(e.code)}: ${String(e.message ?? '')}` : e?.message ?? e ?? '')
                  setPayMsg(msg ? `No se pudo registrar el cobro: ${msg}` : 'No se pudo registrar el cobro. Revisa permisos o conexión.')
                } finally {
                  setPayBusy(false)
                }
              }}
            >
              Confirmar cobro
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
