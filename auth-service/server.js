import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import { exportJWK, generateKeyPair } from 'jose';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import fetch from 'node-fetch';

const app = express();
app.use(express.json());
app.use(cors());
app.use(morgan('dev'));

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ISSUER = process.env.TOKEN_ISSUER || 'http://localhost:4000';
const AUDIENCE = process.env.TOKEN_AUDIENCE || 'enrollment-system';
const ACCESS_TTL = parseInt(process.env.ACCESS_TOKEN_TTL_SEC || '900', 10);
const REFRESH_TTL = parseInt(process.env.REFRESH_TOKEN_TTL_SEC || '1209600', 10);

let keyPair;
let kid;
let publicJWK;

async function initKeys() {
  keyPair = await generateKeyPair('RS256');
  kid = uuidv4();
  publicJWK = await exportJWK(keyPair.publicKey);
  publicJWK.use = 'sig';
  publicJWK.kid = kid;
}

async function initDb() {
  const fs = await import('fs/promises');
  const schema = await fs.readFile(new URL('./db.sql', import.meta.url));
  await pool.query(schema.toString());
}

function signAccessToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: user.id,
    email: user.email,
    role: user.role,
    iat: now,
    iss: ISSUER,
    aud: AUDIENCE
  };

  return jwt.sign(payload, keyPair.privateKey, {
    algorithm: 'RS256',
    keyid: kid,
    expiresIn: ACCESS_TTL
  });
}

async function createRefreshToken(userId) {
  const token = uuidv4();
  const expiresAt = new Date(Date.now() + REFRESH_TTL * 1000);
  await pool.query(
    'INSERT INTO refresh_tokens(token, user_id, expires_at) VALUES ($1, $2, $3)',
    [token, userId, expiresAt]
  );
  return token;
}

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.get('/.well-known/jwks.json', (req, res) => {
  res.json({ keys: [publicJWK] });
});

// Internal endpoint: Export all users for service-to-service sync
app.get('/internal/users', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, email, role FROM users ORDER BY created_at'
    );
    res.json({ users: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Demo register (email/password). In production, use external IdP or hardened flows.
app.post('/auth/register', async (req, res) => {
  const { email, password, role = 'student' } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Missing fields' });
  const hash = await bcrypt.hash(password, 10);
  const id = uuidv4();
  try {
    await pool.query(
      'INSERT INTO users(id, email, password_hash, role) VALUES ($1, $2, $3, $4)',
      [id, email, hash, role]
    );

    // If student role, create corresponding record in grades-service
    if (role === 'student') {
      try {
        const gradesServiceUrl = process.env.GRADES_SERVICE_URL || 'http://grades-service:8000';
        const studentRes = await fetch(`${gradesServiceUrl}/internal/students`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, email, name: email, role })
        });
        if (!studentRes.ok) {
          console.warn(`[AUTH] Failed to create student in grades-service: ${studentRes.status}`);
        } else {
          console.log(`[AUTH] Student record created in grades-service for ${email}`);
        }
      } catch (e) {
        console.warn('[AUTH] Error calling grades-service:', e.message);
        // Don't fail registration if grades-service is unreachable, just warn
      }
    }

    res.status(201).json({ user_id: id, email, role });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Email exists' });
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Missing fields' });
  const { rows } = await pool.query('SELECT * FROM users WHERE email=$1', [email]);
  if (!rows[0]) return res.status(401).json({ error: 'Invalid credentials' });
  const user = rows[0];
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

  const accessToken = signAccessToken(user);
  const refreshToken = await createRefreshToken(user.id);

  res.json({
    token_type: 'Bearer',
    user_id: user.id,
    email: user.email,
    role: user.role,
    access_token: accessToken,
    expires_in: ACCESS_TTL,
    refresh_token: refreshToken
  });
});

app.post('/auth/refresh', async (req, res) => {
  const { refresh_token } = req.body || {};
  if (!refresh_token) return res.status(400).json({ error: 'Missing refresh_token' });
  const { rows } = await pool.query(
    'SELECT rt.*, u.email, u.role FROM refresh_tokens rt JOIN users u ON rt.user_id=u.id WHERE token=$1',
    [refresh_token]
  );
  const rt = rows[0];
  if (!rt) return res.status(401).json({ error: 'Invalid refresh token' });
  if (rt.revoked) return res.status(401).json({ error: 'Token revoked' });
  if (new Date(rt.expires_at) < new Date()) return res.status(401).json({ error: 'Token expired' });

  const user = { id: rt.user_id, email: rt.email, role: rt.role };
  const accessToken = signAccessToken(user);

  res.json({
    token_type: 'Bearer',
    access_token: accessToken,
    expires_in: ACCESS_TTL
  });
});

app.post('/auth/logout', async (req, res) => {
  const { refresh_token } = req.body || {};
  if (!refresh_token) return res.status(400).json({ error: 'Missing refresh_token' });
  await pool.query('UPDATE refresh_tokens SET revoked=TRUE WHERE token=$1', [refresh_token]);
  res.status(204).end();
});

const port = 4000;
(async () => {
  await initDb();
  await initKeys();
  app.listen(port, () => console.log(`Auth service on :${port}`));
})();
