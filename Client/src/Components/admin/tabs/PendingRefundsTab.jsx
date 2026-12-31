import React, { useState, useEffect, useCallback } from 'react'
import axios from 'axios'
import { API_ENDPOINTS, axiosConfig } from '../../../config/Api'
import { IndianRupee, Check, X, Clock } from 'lucide-react'
import { Spinner, Empty, Pagination } from '../AdminUI'
import { fmtCur } from '../adminConstants'

/**
 * The approval queue for refunds a partner cancellation left pending.
 * Approving calls the same atomic refund path as every other refund, so a
 * double-click still produces exactly one gateway call.
 */
const PendingRefundsTab = ({ navigate, setError, onDataChanged }) => {
  const [refunds, setRefunds] = useState([])
  const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0 })
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [deciding, setDeciding] = useState(null)
  // One note per order. A single shared note used to leak across the queue
  const [notes, setNotes] = useState({})

  const fetchRefunds = useCallback(async (pg = 1) => {
    try {
      setLoading(true); setError('')
      const res = await axios.get(`${API_ENDPOINTS.admin.pendingRefunds}?page=${pg}&limit=10`, axiosConfig)
      setRefunds(res.data.refunds || [])
      setPagination(res.data.pagination || { page: 1, pages: 1, total: 0 })
    } catch (err) {
      if (err.response?.status === 401) navigate('/admin-login')
      else setError('Failed to load pending refunds')
    } finally { setLoading(false) }
  }, [navigate, setError])

  useEffect(() => { fetchRefunds(page) }, [page, fetchRefunds])

  const decide = useCallback(async (orderId, decision) => {
    const note = (notes[orderId] || '').trim()
    if (note.length < 3) {
      setError('Add a note of at least 3 characters; it is shown in order notes and saved to the audit log.')
      return
    }
    try {
      setDeciding(`${orderId}:${decision}`)
      await axios.post(
        API_ENDPOINTS.admin.decideRefund(orderId),
        { decision, note },
        axiosConfig
      )
      setNotes(prev => ({ ...prev, [orderId]: '' }))
      // Removing the last row on a later page would leave it empty, so step back first.
      if (refunds.length === 1 && page > 1) setPage(page - 1)
      else fetchRefunds(page)
      onDataChanged?.()
    } catch (err) {
      setError(err.response?.data?.error || err.response?.data?.message || 'Failed to process refund decision')
    } finally { setDeciding(null) }
  }, [notes, refunds.length, page, fetchRefunds, setError, onDataChanged])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <p style={{ color: 'var(--text3)', fontSize: 12, fontWeight: 600 }}>
        {pagination.total} refund{pagination.total === 1 ? '' : 's'} awaiting approval
      </p>

      {loading ? <Spinner /> : refunds.length === 0 ? (
        <Empty text="No pending refunds" />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {refunds.map(r => (
            <div key={r.orderId} className="card" style={{ padding: 18 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14, flexWrap: 'wrap' }}>
                <div style={{
                  width: 38, height: 38, borderRadius: 10, flexShrink: 0,
                  background: 'rgba(255,106,0,0.1)', border: '1px solid rgba(255,106,0,0.25)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center'
                }}>
                  <IndianRupee style={{ width: 17, height: 17, color: '#e55a00' }} />
                </div>

                <div style={{ flex: 1, minWidth: 220 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3, flexWrap: 'wrap' }}>
                    <p style={{ fontFamily: 'monospace', fontWeight: 700, fontSize: 13, color: 'var(--text)', margin: 0 }}>
                      #{String(r.orderId).slice(-8).toUpperCase()}
                    </p>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10, fontWeight: 700, textTransform: 'capitalize', padding: '3px 8px', borderRadius: 20, background: 'rgba(245,158,11,0.15)', color: '#b45309' }}>
                      <Clock style={{ width: 10, height: 10 }} /> pending approval
                    </span>
                  </div>

                  <p style={{ fontSize: 12, color: 'var(--text3)', margin: '0 0 8px' }}>
                    {r.customer?.name || r.customer?.email || 'Unknown customer'}
                    {' · '}
                    Cancelled by {r.cancelledBy || 'partner'}
                    {' · '}
                    {r.cancelledAt ? new Date(r.cancelledAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'}
                  </p>

                  <p style={{ fontSize: 12, color: 'var(--text2)', margin: '0 0 4px' }}>
                    <strong style={{ color: 'var(--text)' }}>Reason:</strong> {r.reason || 'Not specified'}
                  </p>
                  <p style={{ fontSize: 11, color: 'var(--text3)', margin: 0 }}>
                    {(r.items || []).map(i => `${i.quantity}× ${i.name}`).join(', ')}
                  </p>
                </div>

                <p style={{ fontFamily: 'var(--font-display)', fontWeight: 800, fontSize: 15, color: 'var(--text)', margin: 0 }}>
                  {fmtCur(r.amount)}
                </p>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
                <input
                  value={notes[r.orderId] || ''}
                  onChange={e => setNotes(prev => ({ ...prev, [r.orderId]: e.target.value.slice(0, 300) }))}
                  placeholder="Decision note (required, min 3; shown in order notes and audit log)…"
                  aria-label={`Decision note for refund ${String(r.orderId).slice(-8).toUpperCase()}, shown in order notes`}
                  style={{
                    flex: 1, minWidth: 200, background: 'var(--surface)', border: '1px solid var(--border)',
                    borderRadius: 8, padding: '8px 10px', color: 'var(--text)', fontSize: 12, outline: 'none'
                  }}
                />
                <button
                  className="btn-icon"
                  disabled={deciding === `${r.orderId}:approve`}
                  onClick={() => decide(r.orderId, 'approve')}
                  title="Approve — initiate the Razorpay refund"
                  style={{ background: 'rgba(22,163,74,0.1)', border: '1px solid rgba(22,163,74,0.3)', color: '#16a34a', display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                >
                  <Check style={{ width: 13, height: 13 }} /> Approve Refund
                </button>
                <button
                  className="btn-icon"
                  disabled={deciding === `${r.orderId}:reject`}
                  onClick={() => decide(r.orderId, 'reject')}
                  title="Decline — mark the refund as rejected"
                  style={{ background: 'rgba(220,38,38,0.08)', border: '1px solid rgba(220,38,38,0.3)', color: '#dc2626', display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                >
                  <X style={{ width: 13, height: 13 }} /> Decline
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <Pagination page={pagination.page} pages={pagination.pages} setPage={setPage} />
    </div>
  )
}

export default PendingRefundsTab
