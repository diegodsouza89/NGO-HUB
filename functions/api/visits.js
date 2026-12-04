/**
 * Cloudflare Pages Function - /api/visits
 *
 * Public website visit counter shown in the site footer.
 *
 * METHODS
 *   POST /api/visits  public - records one visit (counted once per visitor per day)
 *   GET  /api/visits  public - { total, today }
 *
 * PRIVACY
 *   No IP address is stored. A visitor is identified only by
 *   SHA-256(IP + user-agent + date), which changes every day - the same
 *   approach as /api/metrics.
 *
 * ENV
 *   DB  D1 binding (same database as tickets / users / metrics)
 *
 * Same-origin and body-size limits for POST come from functions/_middleware.js.
 */

// Dates are bucketed in India time.
const TZ_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function json(body, status, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign(
      { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      extraHeaders || {}
    ),
  });
}

function istDate(ms) {
  return new Date(ms + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(
      'CREATE TABLE IF NOT EXISTS site_visits (' +
        'visitor_hash TEXT NOT NULL, date TEXT NOT NULL, timestamp INTEGER NOT NULL, ' +
        'PRIMARY KEY (visitor_hash, date))'
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_site_visits_date ON site_visits (date)'),
  ]);
  schemaReady = true;
}

async function readCounts(db) {
  const today = istDate(Date.now());
  const [all, day] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM site_visits'),
    db.prepare('SELECT COUNT(*) AS n FROM site_visits WHERE date = ?').bind(today),
  ]);
  return {
    total: Number(((all.results || [])[0] || {}).n) || 0,
    today: Number(((day.results || [])[0] || {}).n) || 0,
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

  const db = env && env.DB;
  if (!db || typeof db.prepare !== 'function') {
    return json({ error: 'Visit counter is not connected yet.' }, 503);
  }

  try {
    await ensureSchema(db);

    if (request.method === 'POST') {
      const now = Date.now();
      const date = istDate(now);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const ua = request.headers.get('User-Agent') || '';
      const visitorHash = await sha256Hex(ip + '|' + ua + '|' + date);
      await db
        .prepare('INSERT OR IGNORE INTO site_visits (visitor_hash, date, timestamp) VALUES (?, ?, ?)')
        .bind(visitorHash, date, now)
        .run();
      return json(await readCounts(db));
    }

    if (request.method === 'GET') {
      return json(await readCounts(db), 200, { 'Cache-Control': 'public, max-age=60' });
    }

    return json({ error: 'Method not allowed.' }, 405);
  } catch (e) {
    return json({ error: 'The visit counter could not be reached.' }, 502);
  }
}
