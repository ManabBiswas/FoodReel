import React, { useState, useEffect, useCallback } from 'react'
import axios from 'axios'
import { API_ENDPOINTS, axiosConfig } from '../../../config/Api'
import { Mail, MailOpen, Send } from 'lucide-react'
import { Spinner, Empty, Pagination } from '../AdminUI'
import { promptAuditNote } from '../adminConstants'
import { showSuccess, showError } from '../../../utils/toast'

const PAGE_SIZE = 10

const FILTERS = [
  { id: '', label: 'All' },
  { id: 'new', label: 'New' },
  { id: 'read', label: 'Read' },
  { id: 'replied', label: 'Replied' },
]

const STATUS_STYLES = {
  new: { bg: 'rgba(255,184,0,0.15)', color: '#b45309', label: 'New' },
  read: { bg: 'rgba(255,106,0,0.12)', color: '#e55a00', label: 'Read' },
  replied: { bg: 'rgba(22,163,74,0.12)', color: '#16a34a', label: 'Replied' },
}

/**
 * Public contact-form messages. Replying sends the visitor an email and moves
 * the message to `replied`; there is no local draft, so the textarea is cleared
 * only after the server confirms the send.
 */
const ContactInboxTab = ({ navigate, setError, onDataChanged }) => {
  const [messages, setMessages] = useState([])
  const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0 })
  const [page, setPage] = useState(1)
  const [statusFilter, setStatusFilter] = useState('')
  const [loading, setLoading] = useState(false)
  const [actingId, setActingId] = useState(null)
  // One reply draft per message, same as the per-row notes in CancelRequestsTab
  const [replies, setReplies] = useState({})

  const fetchMessages = useCallback(async (pg = 1) => {
    try {
      setLoading(true); setError('')
      const query = `?page=${pg}&limit=${PAGE_SIZE}${statusFilter ? `&status=${statusFilter}` : ''}`
      const res = await axios.get(`${API_ENDPOINTS.admin.contactMessages}${query}`, axiosConfig)
      setMessages(res.data.messages || [])
      const total = res.data.pagination?.total || 0
      const limit = res.data.pagination?.limit || PAGE_SIZE
      // The controller returns page/limit/total but no page count, unlike the order queues.
      setPagination({
        page: res.data.pagination?.page || pg,
        pages: Math.max(1, Math.ceil(total / limit)),
        total,
      })
    } catch (err) {
      if (err.response?.status === 401) navigate('/admin-login')
      else setError('Failed to load contact messages')
    } finally { setLoading(false) }
  }, [navigate, setError, statusFilter])

  useEffect(() => { fetchMessages(page) }, [page, fetchMessages])

  // Removing the last row on a later page would leave it empty, so step back first.
  const refreshAfterChange = useCallback(() => {
    if (messages.length === 1 && page > 1) setPage(page - 1)
    else fetchMessages(page)
  }, [messages.length, page, fetchMessages])

  const markRead = useCallback(async (message) => {
    const note = promptAuditNote('Mark message as read')
    if (!note) return
    try {
      setActingId(`read:${message._id}`)
      await axios.patch(
        API_ENDPOINTS.admin.updateContactMessageStatus(message._id),
        { status: 'read', note },
        axiosConfig
      )
      refreshAfterChange()
      onDataChanged?.()
    } catch (err) {
      showError(err.response?.data?.error || 'Failed to update the message')
    } finally { setActingId(null) }
  }, [refreshAfterChange, onDataChanged])

  const sendReply = useCallback(async (message) => {
    const text = (replies[message._id] || '').trim()
    if (!text) return
    if (!window.confirm(`Send this reply to ${message.email}?`)) return

    try {
      setActingId(`reply:${message._id}`)
      await axios.post(
        API_ENDPOINTS.admin.replyContactMessage(message._id),
        { message: text },
        axiosConfig
      )
      showSuccess('Reply sent')
      setReplies(prev => ({ ...prev, [message._id]: '' }))
      refreshAfterChange()
      onDataChanged?.()
    } catch (err) {
      showError(err.response?.data?.error || 'Failed to send the reply')
    } finally { setActingId(null) }
  }, [replies, refreshAfterChange, onDataChanged])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, background: 'var(--surface)', padding: '8px 10px', borderRadius: 12, border: '1px solid var(--border)' }}>
        {FILTERS.map(f => (
          <button
            key={f.id || 'all'}
            className={`tab-pill ${statusFilter === f.id ? 'active' : ''}`}
            onClick={() => { setStatusFilter(f.id); setPage(1) }}
          >
            {f.label}
          </button>
        ))}
      </div>

      <p style={{ color: 'var(--text3)', fontSize: 12, fontWeight: 600 }}>
        {pagination.total} message{pagination.total === 1 ? '' : 's'}
      </p>

      {loading ? <Spinner /> : messages.length === 0 ? (
        <Empty text="No contact messages" />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {messages.map(m => {
            const meta = STATUS_STYLES[m.status] || STATUS_STYLES.new
            const reply = replies[m._id] || ''
            return (
              <div key={m._id} className="card" style={{ padding: 18 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14, flexWrap: 'wrap' }}>
                  <div style={{
                    width: 38, height: 38, borderRadius: 10, flexShrink: 0,
                    background: 'rgba(255,106,0,0.1)', border: '1px solid rgba(255,106,0,0.25)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center'
                  }}>
                    <Mail style={{ width: 17, height: 17, color: '#ff6a00' }} />
                  </div>

                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3, flexWrap: 'wrap' }}>
                      <p style={{ fontWeight: 700, fontSize: 13, color: 'var(--text)', margin: 0 }}>
                        {m.name}
                      </p>
                      <span style={{ display: 'inline-flex', alignItems: 'center', fontSize: 10, fontWeight: 700, padding: '3px 8px', borderRadius: 20, background: meta.bg, color: meta.color }}>
                        {meta.label}
                      </span>
                    </div>

                    <p style={{ fontSize: 12, color: 'var(--text3)', margin: '0 0 10px' }}>
                      {m.email}
                      {' · '}
                      {m.createdAt ? new Date(m.createdAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'}
                      {m.repliedAt ? ` · replied ${new Date(m.repliedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : ''}
                    </p>

                    <p style={{ fontSize: 13, color: 'var(--text2)', margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {m.message}
                    </p>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
                  <textarea
                    value={reply}
                    onChange={e => setReplies(prev => ({ ...prev, [m._id]: e.target.value.slice(0, 5000) }))}
                    rows={2}
                    placeholder={`Reply to ${m.name}…`}
                    aria-label={`Reply to ${m.name}`}
                    style={{
                      flex: 1, minWidth: 220, resize: 'vertical', background: 'var(--surface)', border: '1px solid var(--border)',
                      borderRadius: 8, padding: '8px 10px', color: 'var(--text)', fontSize: 12, outline: 'none', fontFamily: 'var(--font-body)'
                    }}
                  />
                  {m.status === 'new' && (
                    <button
                      className="btn-icon"
                      disabled={actingId === `read:${m._id}`}
                      onClick={() => markRead(m)}
                      title="Mark this message as read"
                      style={{ background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text2)', display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                    >
                      <MailOpen style={{ width: 13, height: 13 }} /> Mark read
                    </button>
                  )}
                  <button
                    className="btn-icon"
                    disabled={actingId === `reply:${m._id}` || !reply.trim()}
                    onClick={() => sendReply(m)}
                    title="Send this reply by email"
                    style={{ background: 'rgba(22,163,74,0.1)', border: '1px solid rgba(22,163,74,0.3)', color: '#16a34a', display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                  >
                    <Send style={{ width: 13, height: 13 }} /> {actingId === `reply:${m._id}` ? 'Sending…' : 'Send reply'}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <Pagination page={pagination.page} pages={pagination.pages} setPage={setPage} />
    </div>
  )
}

export default ContactInboxTab
