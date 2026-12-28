import React, { useState } from 'react'
import axios from 'axios'
import { Loader2, QrCode, Save } from 'lucide-react'
import { showSuccess, showError } from '../../utils/toast'
import { API_ENDPOINTS } from '../../config/Api'

const formatStaff = (gateStaff = []) =>
  gateStaff.map((person) => person?.email || person).filter(Boolean).join(', ')

const inputClass =
  'w-full rounded-xl border border-[var(--color-border-medium)] bg-white px-3.5 py-2.5 font-sans text-sm outline-none transition-[border-color,box-shadow] duration-160 ease-out focus:border-[var(--color-primary)] focus:ring-4 focus:ring-[rgba(255,106,0,0.18)] disabled:cursor-not-allowed disabled:opacity-60'

const GateStaffManager = ({ eventId, gateStaff = [], disabled = false, onChanged }) => {
  const [emails, setEmails] = useState(() => formatStaff(gateStaff))
  const [saving, setSaving] = useState(false)

  const save = async (event) => {
    event.preventDefault()
    setSaving(true)
    try {
      const res = await axios.put(
        API_ENDPOINTS.foodfest.organizerGateStaff(eventId),
        {
          gateStaff: emails
            .split(',')
            .map((email) => email.trim())
            .filter(Boolean)
        },
        { withCredentials: true }
      )
      setEmails(formatStaff(res.data?.gateStaff || []))
      showSuccess('Gate staff updated')
      onChanged?.()
    } catch (err) {
      showError(err?.response?.data?.message || 'Could not update gate staff')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save} className="org-panel rounded-xl p-5 sk-surface" aria-label="Gate staff">
      <div className="flex items-start gap-2">
        <QrCode className="mt-1 h-5 w-5 shrink-0" style={{ color: 'var(--color-primary)' }} aria-hidden="true" />
        <div>
          <h2 className="font-serif text-2xl font-bold" style={{ color: 'var(--color-text-base)' }}>
            Gate volunteers
          </h2>
          <p className="mt-1 font-sans text-sm" style={{ color: 'var(--color-text-muted)' }}>
            Add registered users by email to scan and check out tickets for this event. They only get gate tools, not event editing.
          </p>
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="flex-1">
          <span
            className="mb-1.5 block font-sans text-[11px] font-bold uppercase tracking-widest"
            style={{ color: 'var(--color-text-muted)' }}
          >
            Gate staff emails
          </span>
          <input
            type="text"
            value={emails}
            onChange={(event) => setEmails(event.target.value)}
            disabled={disabled}
            className={inputClass}
            placeholder="volunteer1@example.com, volunteer2@example.com"
            autoComplete="off"
          />
        </label>
        <button
          type="submit"
          disabled={saving || disabled}
          className="pressable inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 font-sans text-sm font-bold disabled:cursor-not-allowed disabled:opacity-60"
          style={{ background: 'var(--color-primary)', color: '#fffcef' }}
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />}
          Save gate staff
        </button>
      </div>
      <p className="mt-1.5 font-sans text-xs leading-relaxed" style={{ color: 'var(--color-text-muted)' }}>
        {disabled
          ? 'Gate staff cannot be changed on a completed or cancelled event.'
          : 'Comma-separated emails of registered users. Leave empty to remove all gate staff.'}
      </p>
    </form>
  )
}

export default GateStaffManager
