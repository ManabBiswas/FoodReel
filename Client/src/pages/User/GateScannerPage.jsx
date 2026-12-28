import React, { useCallback, useEffect, useState } from 'react'
import axios from 'axios'
import { CalendarDays, Loader2, MapPin, QrCode, RefreshCw } from 'lucide-react'
import Navbar from '../../Components/Navbar'
import Footer from '../../Components/Footer'
import ErrorBoundary from '../../Components/ErrorBoundary'
import GateScanner from '../../Components/organizer/GateScanner'
import { API_ENDPOINTS } from '../../config/Api'
import { showError } from '../../utils/toast'
import { formatDateRange } from '../../utils/foodfest'

const STATUS_META = {
  draft: { label: 'Draft', bg: 'rgba(148,163,184,0.18)', color: '#475569' },
  published: { label: 'Published', bg: 'rgba(59,130,246,0.15)', color: '#1d4ed8' },
  live: { label: 'Live', bg: 'rgba(34,197,94,0.16)', color: '#15803d' },
  completed: { label: 'Completed', bg: 'rgba(139,92,246,0.16)', color: '#6d28d9' },
  cancelled: { label: 'Cancelled', bg: 'rgba(239,68,68,0.14)', color: '#b91c1c' }
}

const GateScannerPage = () => {
  const [events, setEvents] = useState([])
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true)
    try {
      const res = await axios.get(API_ENDPOINTS.foodfest.organizerGateEvents, {
        withCredentials: true
      })
      const next = res.data?.events || []
      setEvents(next)
      setSelectedId((current) => (
        next.some((event) => event._id === current) ? current : (next[0]?._id || '')
      ))
    } catch (err) {
      console.error('Failed to load gate assignments:', err)
      if (!silent) showError(err?.response?.data?.message || 'Could not load your gate assignments')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const selected = events.find((event) => event._id === selectedId) || null

  return (
    <div className="min-h-screen" style={{ background: 'var(--color-background-light)' }}>
      <Navbar />

      <main className="mx-auto max-w-4xl px-4 py-10 sm:px-6 lg:px-8">
        <div className="mb-8">
          <span
            className="inline-flex items-center gap-2 rounded-full px-4 py-1.5 font-sans text-xs font-bold uppercase tracking-widest"
            style={{ background: 'rgba(255,106,0,0.1)', color: 'var(--color-primary)' }}
          >
            <QrCode className="h-3.5 w-3.5" aria-hidden="true" /> Gate
          </span>
          <h1
            className="mt-3 font-serif text-4xl font-black leading-[1.05] tracking-[-0.02em]"
            style={{ color: 'var(--color-text-base)' }}
          >
            Scan tickets
          </h1>
          <p className="mt-2 max-w-2xl font-sans text-base leading-relaxed" style={{ color: 'var(--color-text-muted)' }}>
            Events you can admit or check out guests for. Keep this open on the door.
          </p>
        </div>

        <ErrorBoundary>
          {loading ? (
            <div className="flex items-center gap-2 font-sans text-sm" style={{ color: 'var(--color-text-muted)' }}>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading your gate assignments
            </div>
          ) : events.length === 0 ? (
            <div className="rounded-xl p-10 text-center sk-surface">
              <span className="mx-auto flex h-16 w-16 items-center justify-center rounded-3xl bg-[#ffe8cc]">
                <QrCode className="h-8 w-8" style={{ color: 'var(--color-primary)' }} aria-hidden="true" />
              </span>
              <h2
                className="mt-4 font-serif text-2xl font-black tracking-[-0.02em]"
                style={{ color: 'var(--color-text-base)' }}
              >
                No gate assignments yet
              </h2>
              <p className="mx-auto mt-2 max-w-md font-sans text-sm leading-relaxed" style={{ color: 'var(--color-text-muted)' }}>
                Ask the event organizer to add the email on your account as gate staff for their event.
              </p>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="flex flex-wrap gap-2" aria-label="Assigned events">
                {events.map((event) => {
                  const meta = STATUS_META[event.status] || STATUS_META.draft
                  const active = event._id === selectedId
                  return (
                    <button
                      key={event._id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedId(event._id)}
                      className="pressable rounded-2xl px-4 py-3 text-left"
                      style={{
                        background: 'var(--color-background-white)',
                        border: `1px solid ${active ? 'var(--color-primary)' : 'var(--color-border-light)'}`,
                        boxShadow: active
                          ? 'inset 0 0 0 1px var(--color-primary), 0 8px 20px rgba(26,18,8,0.08)'
                          : 'none'
                      }}
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-serif text-base font-bold" style={{ color: 'var(--color-text-base)' }}>
                          {event.name}
                        </span>
                        <span
                          className="rounded-full px-2 py-0.5 font-sans text-[10px] font-bold"
                          style={{ background: meta.bg, color: meta.color }}
                        >
                          {meta.label}
                        </span>
                      </div>
                      <p className="mt-1 font-sans text-xs" style={{ color: 'var(--color-text-muted)' }}>
                        {formatDateRange(event.startTime, event.endTime)}
                      </p>
                    </button>
                  )
                })}
              </div>

              {selected && (
                <>
                  <div
                    className="rounded-2xl p-4"
                    style={{
                      background: 'var(--color-background-white)',
                      border: '1px solid var(--color-border-light)'
                    }}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h2 className="font-serif text-xl font-bold" style={{ color: 'var(--color-text-base)' }}>
                          {selected.name}
                        </h2>
                        <p
                          className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-sans text-xs"
                          style={{ color: 'var(--color-text-muted)' }}
                        >
                          <span className="inline-flex items-center gap-1">
                            <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                            {selected.venue?.address}, {selected.venue?.city}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
                            {formatDateRange(selected.startTime, selected.endTime)}
                          </span>
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => load({ silent: true })}
                        className="pressable inline-flex items-center gap-2 rounded-xl px-3 py-2 font-sans text-sm font-bold"
                        style={{ background: 'rgba(255,184,0,0.16)', color: '#8a5a00' }}
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" /> Refresh
                      </button>
                    </div>
                  </div>

                  <GateScanner
                    key={selected._id}
                    eventStatus={selected.status}
                    zones={selected.zones || []}
                    onChanged={() => load({ silent: true })}
                  />
                </>
              )}
            </div>
          )}
        </ErrorBoundary>
      </main>

      <Footer />
    </div>
  )
}

export default GateScannerPage
