import React, { useState, useEffect, useCallback } from 'react'
import axios from 'axios'
import { showSuccess, showError, showWarning } from '../../../utils/toast'
import { formatDateRange } from '../../../utils/foodfest'
import { API_ENDPOINTS } from '../../../config/Api'
import ModalShell from '../../foodfest/ModalShell'
import { promptAuditNote } from '../adminConstants'

const STATUS_STYLES = {
  draft: { bg: 'rgba(26,18,8,0.07)', color: '#6b6460', label: 'Draft' },
  published: { bg: 'rgba(255,106,0,0.12)', color: '#e55a00', label: 'Published' },
  live: { bg: 'rgba(22,163,74,0.12)', color: '#16a34a', label: 'Live' },
  completed: { bg: 'rgba(26,18,8,0.10)', color: '#1a1208', label: 'Completed' },
  cancelled: { bg: 'rgba(220,38,38,0.10)', color: '#dc2626', label: 'Cancelled' }
}

// A revoked organizer keeps the event and its ticket sales; only management is paused. The reason is stored with the audit trail and shown back to the host.
const REVOKE_REASONS = [
  'Policy or safety violation',
  'Fraud or payment concern',
  'Event quality or misrepresentation',
  'Repeated non-compliance',
  'Other'
]

const EventManagementTab = ({ setError }) => {
  const [events, setEvents] = useState([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState(null)
  const [revokeTarget, setRevokeTarget] = useState(null)
  const [revokeReason, setRevokeReason] = useState(REVOKE_REASONS[0])
  const [revokeNote, setRevokeNote] = useState('')
  const [revoking, setRevoking] = useState(false)
  const [cancelTarget, setCancelTarget] = useState(null)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelling, setCancelling] = useState(false)

  const fetchEvents = useCallback(async () => {
    try {
      const res = await axios.get(API_ENDPOINTS.foodfest.adminEventsList, {
        withCredentials: true
      })
      if (res.data?.success) {
        setEvents(res.data.events || [])
      } else {
        setError('Failed to load events')
      }
    } catch (err) {
      console.error('Failed to fetch events:', err)
      showError('Failed to load events')
      setError('Failed to load events')
    } finally {
      setLoading(false)
    }
  }, [setError])

  useEffect(() => {
    fetchEvents()
  }, [fetchEvents])

  const runAction = async (eventId, endpoint, confirmText, body = {}) => {
    if (!window.confirm(confirmText)) return
    const note = promptAuditNote('Update event')
    if (!note) return

    setBusyId(eventId)
    try {
      const res = await axios.patch(endpoint, { ...body, note }, { withCredentials: true })
      if (res.data?.success) {
        showSuccess(res.data.message || 'Event updated')
        if (res.data.warnings?.length) {
          res.data.warnings.forEach((warning) => showWarning(warning))
        }
        fetchEvents()
      } else {
        showError(res.data?.message || 'Action failed')
      }
    } catch (err) {
      console.error('Event action error:', err)
      showError(err?.response?.data?.message || 'Action failed')
    } finally {
      setBusyId(null)
    }
  }

  const openRevoke = (event) => {
    setRevokeTarget(event)
    setRevokeReason(REVOKE_REASONS[0])
    setRevokeNote('')
  }

  const openCancel = (event) => {
    setCancelTarget(event)
    setCancelReason('')
  }

  const submitCancel = async () => {
    const reason = cancelReason.trim()
    if (reason.length < 5) {
      showError('Add a reason of at least 5 characters.')
      return
    }

    setCancelling(true)
    try {
      const res = await axios.patch(
        API_ENDPOINTS.foodfest.adminCancelEvent(cancelTarget._id),
        { reason },
        { withCredentials: true }
      )
      if (res.data?.success) {
        showSuccess(res.data.message || 'Event cancelled')
        setCancelTarget(null)
        fetchEvents()
      } else {
        showError(res.data?.message || 'Could not cancel the event')
      }
    } catch (err) {
      console.error('Cancel event error:', err)
      showError(err?.response?.data?.message || 'Could not cancel the event')
    } finally {
      setCancelling(false)
    }
  }

  const submitRevoke = async () => {
    const note = revokeNote.trim()
    if (revokeReason === 'Other' && note.length < 5) {
      showError('Add a short reason for the revocation.')
      return
    }

    setRevoking(true)
    try {
      const reason = note ? `${revokeReason}: ${note}` : revokeReason
      const res = await axios.patch(
        API_ENDPOINTS.foodfest.adminOrganizerAccess(revokeTarget._id),
        { granted: false, reason },
        { withCredentials: true }
      )
      if (res.data?.success) {
        showSuccess(res.data.message || 'Organizer access revoked')
        setRevokeTarget(null)
        fetchEvents()
      } else {
        showError(res.data?.message || 'Could not revoke access')
      }
    } catch (err) {
      console.error('Revoke organizer access error:', err)
      showError(err?.response?.data?.message || 'Could not revoke access')
    } finally {
      setRevoking(false)
    }
  }

  if (loading) {
    return (
      <div className="p-8">
        <div className="grid grid-cols-1 gap-4 animate-pulse sm:grid-cols-2">
          <div className="h-28 rounded-2xl bg-[var(--surface2)]" />
          <div className="h-28 rounded-2xl bg-[var(--surface2)]" />
        </div>
      </div>
    )
  }

  if (events.length === 0) {
    return (
      <div className="py-12 text-center">
        <p className="text-[var(--text2)]">No FoodFest events yet</p>
        <p className="mt-2 text-sm text-[var(--text3)]">
          Approve a user proposal to create the first draft event.
        </p>
      </div>
    )
  }

  return (
    <div className="p-6">
      <div className="space-y-4">
        {events.map((event) => {
          const meta = STATUS_STYLES[event.status] || STATUS_STYLES.draft
          const busy = busyId === event._id
          return (
            <div
              key={event._id}
              className="overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-sm"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 p-5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-serif text-lg font-bold text-[var(--text)]">
                      {event.name}
                    </h3>
                    <span
                      className="rounded-full px-2.5 py-0.5 text-[11px] font-bold"
                      style={{ background: meta.bg, color: meta.color }}
                    >
                      {meta.label}
                    </span>
                    <span className="rounded-full bg-[var(--surface2)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text2)]">
                      {event.organizerType === 'user' ? 'User-hosted' : 'Admin'}
                    </span>
                    {event.organizerType === 'user' && (
                      <span
                        className="rounded-full px-2.5 py-0.5 text-[11px] font-bold"
                        style={{
                          background: event.organizerAccess ? 'rgba(22,163,74,0.12)' : 'rgba(220,38,38,0.10)',
                          color: event.organizerAccess ? '#16a34a' : '#dc2626'
                        }}
                      >
                        {event.organizerAccess ? 'Organizer access' : 'Access revoked'}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-[var(--text2)]">
                    {event.venue?.address}, {event.venue?.city}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--text3)]">
                    {formatDateRange(event.startTime, event.endTime)}
                  </p>
                  {event.organizerNotes && (
                    <p className="mt-1 text-xs text-[var(--text2)]">
                      <span className="font-medium text-[var(--text3)]">Host notes: </span>
                      {event.organizerNotes}
                    </p>
                  )}
                  {event.organizerAccessRevokedReason && (
                    <p className="mt-1 text-xs font-semibold text-red-600">
                      Access revoked: {event.organizerAccessRevokedReason}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap gap-2">
                  {event.organizerType === 'user' && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        event.organizerAccess
                          ? openRevoke(event)
                          : runAction(
                              event._id,
                              API_ENDPOINTS.foodfest.adminOrganizerAccess(event._id),
                              `Grant organizer access for "${event.name}"? The host will be able to manage tiers, zones, and sales.`,
                              { granted: true }
                            )
                      }
                      className={`rounded-lg px-3 py-1.5 text-xs font-bold transition-colors disabled:opacity-50 ${
                        event.organizerAccess
                          ? 'bg-red-100 text-red-700 hover:bg-red-200'
                          : 'bg-green-100 text-green-700 hover:bg-green-200'
                      }`}
                    >
                      {event.organizerAccess ? 'Revoke access' : 'Grant access'}
                    </button>
                  )}
                  {event.status === 'draft' && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        runAction(
                          event._id,
                          API_ENDPOINTS.foodfest.adminPublishEvent(event._id),
                          `Publish "${event.name}"? It will appear on the public events page.`
                        )
                      }
                      className="rounded-lg bg-orange-100 px-3 py-1.5 text-xs font-bold text-orange-700 transition-colors hover:bg-orange-200 disabled:opacity-50"
                    >
                      Publish
                    </button>
                  )}
                  {event.status === 'published' && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        runAction(
                          event._id,
                          API_ENDPOINTS.foodfest.adminGoLive(event._id),
                          `Mark "${event.name}" as live?`
                        )
                      }
                      className="rounded-lg bg-green-100 px-3 py-1.5 text-xs font-bold text-green-700 transition-colors hover:bg-green-200 disabled:opacity-50"
                    >
                      Go live
                    </button>
                  )}
                  {(event.status === 'published' || event.status === 'live') && (
                    <>
                      <button
                        disabled={busy}
                        onClick={() =>
                          runAction(
                            event._id,
                            API_ENDPOINTS.foodfest.adminCompleteEvent(event._id),
                            `Mark "${event.name}" as completed?`
                          )
                        }
                        className="rounded-lg bg-purple-100 px-3 py-1.5 text-xs font-bold text-purple-700 transition-colors hover:bg-purple-200 disabled:opacity-50"
                      >
                        Complete
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => openCancel(event)}
                        className="rounded-lg bg-red-100 px-3 py-1.5 text-xs font-bold text-red-700 transition-colors hover:bg-red-200 disabled:opacity-50"
                      >
                        Cancel event
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {revokeTarget && (
        <ModalShell
          title={`Revoke access — ${revokeTarget.name}`}
          onClose={() => !revoking && setRevokeTarget(null)}
          busy={revoking}
        >
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-[var(--text2)]">
              The event and its ticket sales stay intact. The host loses management
              access, and this reason is saved in the audit trail and shown to them.
            </p>

            <div>
              <label htmlFor="revoke-reason" className="mb-1.5 block text-xs font-bold uppercase tracking-widest text-[var(--text3)]">
                Reason
              </label>
              <select
                id="revoke-reason"
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--text)] outline-none"
              >
                {REVOKE_REASONS.map((reason) => (
                  <option key={reason} value={reason}>{reason}</option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="revoke-note" className="mb-1.5 block text-xs font-bold uppercase tracking-widest text-[var(--text3)]">
                Details {revokeReason === 'Other' ? '(required)' : '(optional)'}
              </label>
              <textarea
                id="revoke-note"
                value={revokeNote}
                onChange={(e) => setRevokeNote(e.target.value)}
                maxLength={200}
                rows={3}
                placeholder="What happened?"
                className="w-full resize-none rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--text)] outline-none"
              />
            </div>

            <div className="flex flex-col gap-2 sm:flex-row-reverse">
              <button
                type="button"
                onClick={submitRevoke}
                disabled={revoking}
                className="flex-1 rounded-xl bg-red-600 px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
              >
                {revoking ? 'Revoking...' : 'Revoke access'}
              </button>
              <button
                type="button"
                onClick={() => setRevokeTarget(null)}
                disabled={revoking}
                className="flex-1 rounded-xl bg-[var(--surface2)] px-4 py-2.5 text-sm font-bold text-[var(--text2)] transition-colors hover:bg-[var(--border)] disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
          </div>
        </ModalShell>
      )}
      {cancelTarget && (
        <ModalShell
          title={`Cancel event — ${cancelTarget.name}`}
          onClose={() => !cancelling && setCancelTarget(null)}
          busy={cancelling}
        >
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-[var(--text2)]">
              Sales stop immediately. Every paid, unused ticket is queued for a full
              refund in the background. Scanned tickets are not refunded. This cannot
              be undone.
            </p>

            <div>
              <label htmlFor="cancel-reason" className="mb-1.5 block text-xs font-bold uppercase tracking-widest text-[var(--text3)]">
                Reason (saved on the event)
              </label>
              <textarea
                id="cancel-reason"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                maxLength={300}
                rows={3}
                placeholder="Why is this event being cancelled?"
                className="w-full resize-none rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-sm text-[var(--text)] outline-none"
              />
            </div>

            <div className="flex flex-col gap-2 sm:flex-row-reverse">
              <button
                type="button"
                onClick={submitCancel}
                disabled={cancelling}
                className="flex-1 rounded-xl bg-red-600 px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
              >
                {cancelling ? 'Cancelling...' : 'Cancel event & refund'}
              </button>
              <button
                type="button"
                onClick={() => setCancelTarget(null)}
                disabled={cancelling}
                className="flex-1 rounded-xl bg-[var(--surface2)] px-4 py-2.5 text-sm font-bold text-[var(--text2)] transition-colors hover:bg-[var(--border)] disabled:opacity-50"
              >
                Keep event
              </button>
            </div>
          </div>
        </ModalShell>
      )}
    </div>
  )
}

export default EventManagementTab