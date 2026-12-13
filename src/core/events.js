// OWNED BY AGENT 1 — in-app alerts: notifications table + Server-Sent Events (per-user and staff topics).
// No mail / SMS anywhere in the system.
import { newId } from './ids.js';

const STAFF_ROLES = new Set(['consultant', 'ops', 'finance', 'admin']);

/**
 * @param {{db:any, logger:any, now?:()=>number}} deps
 * @returns {import('./contracts.js').Events}
 */
export function createEvents({ db, logger, now = Date.now }) {
  /** userId -> Set<res> */
  const userStreams = new Map();
  /** topic -> Set<res> */
  const topicStreams = new Map();
  /** in-process listeners (tests, ops module) */
  const listeners = new Set();
  let seq = 0;

  function send(res, event, data) {
    try { res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ }
  }

  function emitLocal(channel, event, data) {
    for (const l of listeners) { try { l({ channel, event, data }); } catch { /* ignore */ } }
  }

  /**
   * Push a live event to a user's open streams (not persisted). Use for status updates (basket/booking).
   * @param {string} userId @param {string} event @param {object} data
   */
  function pushToUser(userId, event, data) {
    const set = userStreams.get(String(userId));
    if (set) for (const res of set) send(res, event, data);
    emitLocal(`user:${userId}`, event, data);
  }

  /** Publish to a staff topic, e.g. 'ops' (live dashboard). */
  function publish(topic, event, data) {
    const set = topicStreams.get(topic);
    if (set) for (const res of set) send(res, event, data);
    emitLocal(`topic:${topic}`, event, data);
  }

  /**
   * Persist an in-app notification and push it live.
   * @param {string} userId
   * @param {{kind:string, title:string, body?:string, severity?:'info'|'success'|'warning'|'danger', data?:object}} n
   * @returns {{id:string, createdAt:number}}
   */
  function notify(userId, { kind, title, body = '', severity = 'info', data = {} }) {
    const id = newId('ntf');
    const createdAt = now();
    db.run(`INSERT INTO notifications (id, user_id, kind, severity, title, body, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id, String(userId), kind, severity, title, body, JSON.stringify(data), createdAt);
    const payload = { id, kind, severity, title, body, data, createdAt, readAt: null };
    pushToUser(userId, 'notification', payload);
    return { id, createdAt };
  }

  function list(userId, { limit = 100, unreadOnly = false } = {}) {
    const rows = db.all(
      `SELECT * FROM notifications WHERE user_id = ? ${unreadOnly ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC LIMIT ?`,
      String(userId), Math.min(500, limit));
    return rows.map((r) => ({ id: r.id, kind: r.kind, severity: r.severity, title: r.title, body: r.body, data: JSON.parse(r.data_json || '{}'), createdAt: r.created_at, readAt: r.read_at }));
  }

  function unreadCount(userId) {
    return db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', String(userId)).n;
  }

  function markRead(userId, id) {
    return db.run('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL', now(), id, String(userId)).changes;
  }
  function markAllRead(userId) {
    return db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now(), String(userId)).changes;
  }

  /**
   * Express handler for GET /api/events/stream. Requires req.user (security.authenticate).
   * Staff may add ?topics=ops to also receive staff topics.
   */
  function streamHandler(req, res) {
    const user = req.user;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const uid = String(user.id);
    if (!userStreams.has(uid)) userStreams.set(uid, new Set());
    userStreams.get(uid).add(res);
    const topics = String(req.query.topics || '').split(',').filter(Boolean)
      .filter(() => STAFF_ROLES.has(user.role));
    for (const t of topics) {
      if (!topicStreams.has(t)) topicStreams.set(t, new Set());
      topicStreams.get(t).add(res);
    }
    send(res, 'hello', { userId: uid, unread: unreadCount(uid), topics });
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25_000);
    ping.unref?.();
    req.on('close', () => {
      clearInterval(ping);
      userStreams.get(uid)?.delete(res);
      for (const t of topics) topicStreams.get(t)?.delete(res);
    });
  }

  /** Subscribe in-process (tests / ops). Returns unsubscribe. */
  function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  function closeAll() {
    for (const set of [...userStreams.values(), ...topicStreams.values()]) for (const res of set) { try { res.end(); } catch { /* ignore */ } }
    userStreams.clear(); topicStreams.clear();
  }

  function stats() {
    let users = 0; for (const s of userStreams.values()) users += s.size;
    return { userStreams: users, topics: Object.fromEntries([...topicStreams].map(([k, v]) => [k, v.size])) };
  }

  return { notify, pushToUser, publish, list, unreadCount, markRead, markAllRead, streamHandler, on, closeAll, stats };
}

export { STAFF_ROLES };
