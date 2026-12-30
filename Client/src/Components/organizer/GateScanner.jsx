import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import axios from 'axios'
import { Html5Qrcode } from 'html5-qrcode'
import {
  Camera,
  CameraOff,
  CircleAlert,
  CircleCheck,
  Loader2,
  LogIn,
  LogOut,
  QrCode,
  ScanLine
} from 'lucide-react'
import { API_ENDPOINTS } from '../../config/Api'
import { showError, showSuccess } from '../../utils/toast'

const MODES = [
  { id: 'admit', label: 'Admit', icon: LogIn },
  { id: 'checkout', label: 'Checkout', icon: LogOut }
]

const inputClass =
  'w-full rounded-xl border border-[var(--color-border-medium)] bg-white px-3.5 py-2.5 font-sans text-sm outline-none transition-[border-color,box-shadow] duration-160 ease-out focus:border-[var(--color-primary)] focus:ring-4 focus:ring-[rgba(255,106,0,0.18)]'

const GateScanner = ({ eventStatus, zones, onChanged }) => {
  const [mode, setMode] = useState('admit')
  const [chosenZoneId, setChosenZoneId] = useState('')
  const [cameraOn, setCameraOn] = useState(false)
  const [cameraStarting, setCameraStarting] = useState(false)
  const [cameraStopping, setCameraStopping] = useState(false)
  const [busy, setBusy] = useState(false)
  const [manualToken, setManualToken] = useState('')
  const [result, setResult] = useState(null)

  const scannerRef = useRef(null)
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)
  const lastScanRef = useRef(null)
  const submitRef = useRef(null)
  const readerId = `gate-reader-${useId().replace(/[^a-zA-Z0-9]/g, '')}`

  const isLive = eventStatus === 'live'
  const zonesForMode = useMemo(
    () => (mode === 'checkout' ? zones.filter((zone) => zone.tracksExit) : zones),
    [mode, zones]
  )
  const zoneId = zonesForMode.some((zone) => zone._id === chosenZoneId)
    ? chosenZoneId
    : (zonesForMode[0]?._id || '')
  const zone = zones.find((item) => item._id === zoneId) || null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const scanner = scannerRef.current
      scannerRef.current = null
      if (scanner) {
        scanner.stop().catch(() => {}).finally(() => {
          try {
            scanner.clear()
          } catch {
            // the reader element is already gone with the unmounted tab
          }
        })
      }
    }
  }, [])

  const stopCamera = useCallback(async () => {
    const scanner = scannerRef.current
    scannerRef.current = null
    setCameraOn(false)
    if (!scanner) return
    setCameraStopping(true)
    try {
      await scanner.stop()
    } catch {
      // camera was not running
    }
    try {
      scanner.clear()
    } catch {
      // reader element already removed
    } finally {
      if (mountedRef.current) setCameraStopping(false)
    }
  }, [])

  const submit = useCallback(async (rawToken) => {
    const qrToken = String(rawToken || '').trim()
    if (!qrToken || submittingRef.current) return
    if (!zoneId) {
      showError(mode === 'checkout' ? 'Choose a zone that tracks exits' : 'Add a zone to the event before scanning')
      return
    }

    submittingRef.current = true
    setBusy(true)
    try {
      const url = mode === 'admit'
        ? API_ENDPOINTS.foodfest.organizerGateScan
        : API_ENDPOINTS.foodfest.organizerGateCheckout
      const res = await axios.post(url, { qrToken, zoneId }, { withCredentials: true })
      const zoneInfo = res.data?.zone
      const counts = zoneInfo ? ` · ${zoneInfo.currentCount}/${zoneInfo.capacity} inside` : ''
      setResult({ ok: true, message: `${mode === 'admit' ? 'Ticket admitted' : 'Checkout recorded'}${counts}` })
      setManualToken('')
      showSuccess(mode === 'admit' ? 'Ticket admitted' : 'Checkout recorded')
      onChanged?.()
    } catch (err) {
      const message = err?.response?.data?.message || 'Scan failed'
      setResult({ ok: false, message })
      showError(message)
    } finally {
      submittingRef.current = false
      setBusy(false)
    }
  }, [mode, onChanged, zoneId])

  useEffect(() => {
    submitRef.current = submit
  }, [submit])

  const handleDecoded = useCallback((text) => {
    const now = Date.now()
    const last = lastScanRef.current
    if (last && last.text === text && now - last.at < 2500) return
    lastScanRef.current = { text, at: now }
    submitRef.current?.(text)
  }, [])

  const startCamera = async () => {
    if (!isLive || cameraStarting || cameraStopping || cameraOn) return
    if (!zoneId) {
      showError(mode === 'checkout' ? 'Choose a zone that tracks exits' : 'Add a zone to the event before scanning')
      return
    }

    setCameraStarting(true)
    const scanner = new Html5Qrcode(readerId)
    scannerRef.current = scanner
    try {
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        handleDecoded,
        () => {}
      )
      if (!mountedRef.current) {
        await scanner.stop().catch(() => {})
        return
      }
      setCameraOn(true)
    } catch (err) {
      console.error('Camera start failed:', err)
      scannerRef.current = null
      try {
        scanner.clear()
      } catch {
        // reader element already removed
      }
      showError('Could not start the camera. Allow camera access or paste the QR code manually.')
    } finally {
      if (mountedRef.current) setCameraStarting(false)
    }
  }

  const handleManualSubmit = (event) => {
    event.preventDefault()
    submit(manualToken)
  }

  return (
    <div className="org-panel rounded-xl p-5 sk-surface">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-serif text-2xl font-bold" style={{ color: 'var(--color-text-base)' }}>
            Gate scanning
          </h2>
          <p className="mt-1 font-sans text-sm" style={{ color: 'var(--color-text-muted)' }}>
            Scan attendee QR passes to admit or check them out of a zone.
          </p>
        </div>
        <div
          className="inline-flex rounded-xl border border-border-light bg-white/70 p-1"
          role="group"
          aria-label="Scan action"
        >
          {MODES.map((item) => {
            const ModeIcon = item.icon
            const active = mode === item.id
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setMode(item.id)}
                className={`pressable inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-sans text-sm font-bold ${
                  active ? '' : 'hover:bg-[#fff3e6]'
                }`}
                style={{
                  background: active ? 'var(--color-primary)' : 'transparent',
                  color: active ? '#fffcef' : 'var(--color-text-muted)'
                }}
              >
                <ModeIcon className="h-4 w-4" aria-hidden="true" /> {item.label}
              </button>
            )
          })}
        </div>
      </div>

      {!isLive && (
        <p
          className="mt-4 rounded-xl px-3 py-2 font-sans text-sm"
          style={{ background: 'rgba(255,184,0,0.14)', color: '#8a5a00' }}
        >
          Go live to start scanning tickets. Check-in only works while the event is live.
        </p>
      )}

      <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <label className="block">
          <span
            className="mb-1.5 block font-sans text-[11px] font-bold uppercase tracking-widest"
            style={{ color: 'var(--color-text-muted)' }}
          >
            Zone
          </span>
          <select
            value={zoneId}
            onChange={(event) => setChosenZoneId(event.target.value)}
            disabled={zonesForMode.length === 0}
            className={inputClass}
          >
            {zonesForMode.length === 0 ? (
              <option value="">
                {mode === 'checkout' ? 'No zone tracks exits' : 'No zones configured'}
              </option>
            ) : (
              zonesForMode.map((item) => (
                <option key={item._id} value={item._id}>
                  {item.name} ({item.currentCount ?? 0}/{item.capacity})
                </option>
              ))
            )}
          </select>
        </label>
        {zone && (
          <p className="font-sans text-sm" style={{ color: 'var(--color-text-muted)' }}>
            {zone.currentCount ?? 0} / {zone.capacity} inside
          </p>
        )}
      </div>

      {mode === 'checkout' && zonesForMode.length === 0 && (
        <p className="mt-2 font-sans text-xs" style={{ color: 'var(--color-text-muted)' }}>
          Enable “Track exit” on a zone to use checkout.
        </p>
      )}

      <div
        className="relative mt-4 overflow-hidden rounded-2xl border border-border-light bg-black"
        style={{ minHeight: 220 }}
      >
        <div id={readerId} className="mx-auto w-full max-w-sm" />
        {!cameraOn && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
            {cameraStarting || cameraStopping ? (
              <>
                <Loader2 className="h-8 w-8 animate-spin text-white/80" aria-hidden="true" />
                <p className="font-sans text-sm text-white/80">
                  {cameraStopping ? 'Stopping camera…' : 'Starting camera…'}
                </p>
              </>
            ) : (
              <>
                <QrCode className="h-8 w-8 text-white/70" aria-hidden="true" />
                <p className="font-sans text-sm text-white/70">Camera preview appears here</p>
              </>
            )}
          </div>
        )}
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {cameraOn ? (
          <button
            type="button"
            onClick={stopCamera}
            className="pressable inline-flex items-center gap-2 rounded-xl border border-border-medium bg-white px-4 py-2.5 font-sans text-sm font-bold"
            style={{ color: 'var(--color-text-muted)' }}
          >
            <CameraOff className="h-4 w-4" aria-hidden="true" /> Stop camera
          </button>
        ) : (
          <button
            type="button"
            onClick={startCamera}
            disabled={!isLive || cameraStarting || cameraStopping || zonesForMode.length === 0 || !zoneId}
            className="pressable inline-flex items-center gap-2 rounded-xl px-4 py-2.5 font-sans text-sm font-bold disabled:cursor-not-allowed disabled:opacity-60"
            style={{ background: 'var(--color-primary)', color: '#fffcef' }}
          >
            {cameraStarting || cameraStopping ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Camera className="h-4 w-4" aria-hidden="true" />
            )}
            {cameraStopping ? 'Stopping…' : cameraStarting ? 'Starting…' : 'Start camera'}
          </button>
        )}
      </div>

      <form onSubmit={handleManualSubmit} className="mt-4 flex flex-col gap-2 sm:flex-row">
        <label className="flex-1">
          <span
            className="mb-1.5 block font-sans text-[11px] font-bold uppercase tracking-widest"
            style={{ color: 'var(--color-text-muted)' }}
          >
            QR token
          </span>
          <input
            type="text"
            value={manualToken}
            onChange={(event) => setManualToken(event.target.value)}
            placeholder="Paste the pass token from the attendee's QR"
            autoComplete="off"
            spellCheck={false}
            className={inputClass}
          />
        </label>
        <button
          type="submit"
          disabled={busy || !manualToken.trim() || !isLive || !zoneId}
          className="pressable inline-flex items-center justify-center gap-2 self-end rounded-xl px-4 py-2.5 font-sans text-sm font-bold disabled:cursor-not-allowed disabled:opacity-60"
          style={{ background: 'rgba(255,184,0,0.16)', color: '#8a5a00' }}
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <ScanLine className="h-4 w-4" aria-hidden="true" />
          )}
          {mode === 'admit' ? 'Admit ticket' : 'Record checkout'}
        </button>
      </form>

      {result && (
        <p
          role="status"
          aria-live="polite"
          className="mt-4 flex items-center gap-2 rounded-xl px-3 py-2 font-sans text-sm font-bold"
          style={{
            background: result.ok ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.1)',
            color: result.ok ? '#15803d' : '#b91c1c'
          }}
        >
          {result.ok ? (
            <CircleCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <CircleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          {result.message}
        </p>
      )}
    </div>
  )
}

export default GateScanner
