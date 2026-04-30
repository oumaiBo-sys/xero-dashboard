const http = require('http');
const https = require('https');
const url = require('url');
const crypto = require('crypto');

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const CLIENT_ID     = 'DE3D2D8CCA42410BBA4CC2E88C7A1BF5';
const CLIENT_SECRET = 'TF9ZB1_uxj2AE0fQvfg0YKfxFTcAoM5xqcA2krUg4h3lzCyT';
const REDIRECT_URI  = 'https://xero-dashboard-arbo.onrender.com/callback';
const PORT          = 3000;
const SCOPES        = 'openid profile email accounting.reports.read accounting.contacts.read accounting.transactions.read offline_access';

// ─── STATE (in-memory) ────────────────────────────────────────────────────────
let tokens     = null;   // { access_token, refresh_token, expires_at }
let tenantId   = null;
let tenantName = null;
let oauthState = null;

// ─── HELPERS ──────────────────────────────────────────────────────────────────
function httpsPost(hostname, path, headers, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body);
    const req = https.request({ hostname, path, method: 'POST', headers: { ...headers, 'Content-Length': data.length } }, res => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, body: raw }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function httpsGet(hostname, path, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method: 'GET', headers }, res => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, body: raw }); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function refreshAccessToken() {
  const creds = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  const r = await httpsPost(
    'identity.xero.com', '/connect/token',
    { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${creds}` },
    `grant_type=refresh_token&refresh_token=${encodeURIComponent(tokens.refresh_token)}`
  );
  if (r.status === 200) {
    tokens = { access_token: r.body.access_token, refresh_token: r.body.refresh_token, expires_at: Date.now() + (r.body.expires_in - 60) * 1000 };
    return true;
  }
  return false;
}

async function getValidToken() {
  if (!tokens) return null;
  if (Date.now() > tokens.expires_at) {
    const ok = await refreshAccessToken();
    if (!ok) { tokens = null; return null; }
  }
  return tokens.access_token;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function json(res, code, data) {
  cors(res);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function serveFile(res, content, type) {
  res.writeHead(200, { 'Content-Type': type });
  res.end(content);
}

// ─── SERVER ───────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const path   = parsed.pathname;

  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }

  // ── Serve dashboard HTML
  if (path === '/' || path === '/index.html') {
    const fs = require('fs');
    const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
    return serveFile(res, html, 'text/html; charset=utf-8');
  }

  // ── Step 1: redirect browser to Xero login
  if (path === '/auth/login') {
    oauthState = crypto.randomBytes(16).toString('hex');
    const authUrl = `https://login.xero.com/identity/connect/authorize?response_type=code&client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&scope=${encodeURIComponent(SCOPES)}&state=${oauthState}`;
    res.writeHead(302, { Location: authUrl });
    res.end();
    return;
  }

  // ── Step 2: Xero redirects back with ?code=
  if (path === '/callback') {
    const { code, state } = parsed.query;
    if (state !== oauthState) return json(res, 400, { error: 'Invalid state' });

    const creds = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
    const r = await httpsPost(
      'identity.xero.com', '/connect/token',
      { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${creds}` },
      `grant_type=authorization_code&code=${encodeURIComponent(code)}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}`
    );

    if (r.status !== 200) return json(res, 500, { error: 'Token exchange failed', detail: r.body });

    tokens = { access_token: r.body.access_token, refresh_token: r.body.refresh_token, expires_at: Date.now() + (r.body.expires_in - 60) * 1000 };

    // Get tenant
    const t = await httpsGet('api.xero.com', '/connections', { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' });
    if (t.status === 200 && t.body.length > 0) {
      tenantId   = t.body[0].tenantId;
      tenantName = t.body[0].tenantName;
    }

    res.writeHead(302, { Location: '/?connected=1' });
    res.end();
    return;
  }

  // ── Status check
  if (path === '/api/status') {
    const token = await getValidToken();
    return json(res, 200, { connected: !!token, org: tenantName || null });
  }

  // ── Xero API proxy — all /xero/* calls
  if (path.startsWith('/xero/')) {
    const token = await getValidToken();
    if (!token) return json(res, 401, { error: 'Not authenticated' });

    const xeroPath = '/api.xro/2.0/' + path.slice(6) + (parsed.search || '');
    const r = await httpsGet('api.xero.com', xeroPath, {
      'Authorization': `Bearer ${token}`,
      'Xero-tenant-id': tenantId,
      'Accept': 'application/json'
    });
    cors(res);
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.body));
    return;
  }

  json(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => {
  console.log(`\n✅  Xero Dashboard démarré !`);
  console.log(`👉  Ouvre http://localhost:${PORT} dans ton navigateur\n`);
});
