import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import { Pool } from 'pg';
import { jwtVerify, createRemoteJWKSet } from 'jose';
import fs from 'fs/promises';

const app = express();
app.use(cors());
app.use(express.json());
app.use(morgan('dev'));

const DATABASE_URL = process.env.DATABASE_URL;
const JWKS_URL = process.env.JWKS_URL || 'http://localhost:4000/.well-known/jwks.json';
const ISSUER = process.env.TOKEN_ISSUER || 'http://localhost:4000';
const AUDIENCE = process.env.TOKEN_AUDIENCE || 'enrollment-system';

const pool = new Pool({ connectionString: DATABASE_URL });
const JWKS = createRemoteJWKSet(new URL(JWKS_URL));

async function initDb() {
  const schema = await fs.readFile(new URL('./db.sql', import.meta.url));
  await pool.query(schema.toString());
}

async function authenticate(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing token' });
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: ISSUER,
      audience: AUDIENCE
    });
    req.user = payload;
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  } catch {
    res.status(500).json({ status: 'db_error' });
  }
});

// Internal endpoint for service-to-service calls (no auth required)
app.get('/internal/courses', async (req, res) => {
  try {
    const { rows: courses } = await pool.query(
      'SELECT id, title, units, capacity, open, enrolled_count FROM courses WHERE open = TRUE ORDER BY id'
    );
    res.json({ data: courses });
  } catch (e) {
    console.error('Error fetching courses:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Return only open courses with enrolled students and faculty
app.get('/courses', authenticate, async (req, res) => {
  const { rows: courses } = await pool.query(
    'SELECT id, title, units, capacity, open, enrolled_count FROM courses WHERE open = TRUE ORDER BY id'
  );
  
  try {
    const ENROLLMENT_SERVICE_BASE = process.env.ENROLLMENT_SERVICE_BASE || 'http://enrollment-service:7000';
    const GRADES_SERVICE_BASE = process.env.GRADES_SERVICE_BASE || 'http://grades-service:8000';
    
    // Helper function to fetch with timeout (2 seconds)
    const fetchWithTimeout = (url, options = {}, timeoutMs = 2000) => {
      return Promise.race([
        fetch(url, options),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Request timeout')), timeoutMs)
        )
      ]);
    };
    
    // Enrich each course with student and faculty data
    const enrichedCourses = await Promise.all(
      courses.map(async (course) => {
        try {
          // Get enrolled students via backend-api (which calls enrollment-service via gRPC)
          const BACKEND_API_BASE = process.env.BACKEND_API_BASE || 'http://backend-api:5000';
          const enrollRes = await fetchWithTimeout(`${BACKEND_API_BASE}/course/${course.id}/students`, {
            headers: { Authorization: req.headers.authorization }
          }, 3000);
          const enrollData = enrollRes.ok ? await enrollRes.json() : { data: [] };
          const studentIds = (enrollData.data || []).map(e => e.student_id);
          
          // Fetch student details with short IDs and names
          const students = await Promise.all(
            studentIds.map(async (id) => {
              try {
                const res = await fetchWithTimeout(`${GRADES_SERVICE_BASE}/students/${id}`, {}, 2000);
                const data = res.ok ? await res.json() : { student_number: id, name: 'Unknown' };
                const shortId = data.student_number || id.substring(0, 8);
                const name = data.name;
                return `${name}, ${shortId}`;
              } catch {
                return `Unknown, ${id.substring(0, 8)}`;
              }
            })
          );
          
          // Get faculty assigned to course (public endpoint, no auth needed)
          const facultyRes = await fetchWithTimeout(`${GRADES_SERVICE_BASE}/courses/${course.id}/faculty`, {}, 2000);
          const facultyData = facultyRes.ok ? await facultyRes.json() : { faculty_id: null };
          const facultyId = facultyData.faculty_id;
          
          // Fetch faculty details with name
          let faculty = null;
          if (facultyId) {
            try {
              const fRes = await fetchWithTimeout(`${GRADES_SERVICE_BASE}/faculty/${facultyId}`, {}, 2000);
              const fData = fRes.ok ? await fRes.json() : { name: 'Unknown' };
              const shortId = facultyId.substring(0, 8);
              faculty = `${fData.name}, ${shortId}`;
            } catch {
              faculty = `Unknown, ${facultyId.substring(0, 8)}`;
            }
          }
          
          return {
            ...course,
            students,
            faculty
          };
        } catch (e) {
          console.warn(`Error enriching course ${course.id}:`, e.message);
          return {
            ...course,
            students: [],
            faculty: null
          };
        }
      })
    );
    
    res.json({ data: enrichedCourses });
  } catch (e) {
    console.error('Error fetching courses:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Increment enrolled_count when enrollment-service calls (internal service-to-service, no auth required)
app.post('/courses/:id/increment', async (req, res) => {
  const { id } = req.params;
  console.log(`[COURSES] Increment request for course: ${id}`);
  try {
    const result = await pool.query('UPDATE courses SET enrolled_count = enrolled_count + 1, updated_at = now() WHERE id=$1 RETURNING enrolled_count', [id]);
    console.log(`[COURSES] Updated course ${id}, new enrolled_count: ${result.rows[0]?.enrolled_count}`);
    res.status(200).json({ message: 'enrolled_count incremented' });
  } catch (e) {
    console.error(`[COURSES] Error incrementing course ${id}:`, e);
    res.status(500).json({ error: 'Failed to increment' });
  }
});

const port = 6000;
(async () => {
  await initDb();
  app.listen(port, () => console.log(`Courses service on :${port}`));
})();
