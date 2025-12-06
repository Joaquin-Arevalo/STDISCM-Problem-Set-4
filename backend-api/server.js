import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import fetch from 'node-fetch';
import { jwtVerify, createRemoteJWKSet } from 'jose';
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';

const app = express();
app.use(cors());
app.use(express.json());
app.use(morgan('dev'));

const JWKS_URL = process.env.JWKS_URL || 'http://auth-service:4000/.well-known/jwks.json';
const ISSUER = process.env.TOKEN_ISSUER || 'http://auth-service:4000';
const AUDIENCE = process.env.TOKEN_AUDIENCE || 'enrollment-system';
const COURSES_SERVICE_BASE = process.env.COURSES_SERVICE_BASE || 'http://courses-service:6000';
//const ENROLLMENT_SERVICE_BASE = process.env.ENROLLMENT_SERVICE_BASE || 'http://enrollment-service:7000';
const GRADES_SERVICE_BASE = process.env.GRADES_SERVICE_BASE || 'http://grades-service:8000';

// gRPC client setup for both services
const GRADES_PROTO_PATH = new URL('./grades.proto', import.meta.url).pathname;
const ENROLLMENT_PROTO_PATH = new URL('./enrollment.proto', import.meta.url).pathname;

console.log(`[gRPC] Loading grades proto from: ${GRADES_PROTO_PATH}`);
console.log(`[gRPC] Loading enrollment proto from: ${ENROLLMENT_PROTO_PATH}`);

let gradesClient, enrollmentClient;

const ENROLLMENT_GRPC_TARGET = process.env.ENROLLMENT_GRPC_TARGET || 'enrollment-service:50052';

try {
  // Load grades proto
  const gradesPackageDef = protoLoader.loadSync(GRADES_PROTO_PATH, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true
  });
  const gradesGrpcObj = grpc.loadPackageDefinition(gradesPackageDef);
  gradesClient = new gradesGrpcObj.grades.GradesService(
    'grades-service:50051',
    grpc.credentials.createInsecure()
  );
  console.log('[gRPC] Grades client initialized');

  // Load enrollment proto
  const enrollmentPackageDef = protoLoader.loadSync(ENROLLMENT_PROTO_PATH, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true
  });
  const enrollmentGrpcObj = grpc.loadPackageDefinition(enrollmentPackageDef);
  // use configurable target
  enrollmentClient = new enrollmentGrpcObj.enrollment.EnrollmentService(
    ENROLLMENT_GRPC_TARGET,
    grpc.credentials.createInsecure()
  );
  console.log(`[gRPC] Enrollment client initialized -> ${ENROLLMENT_GRPC_TARGET}`);

  // Wait briefly for readiness and log result to help debug connection issues
  const readyDeadline = new Date(Date.now() + 5000);
  if (typeof enrollmentClient.waitForReady === 'function') {
    enrollmentClient.waitForReady(readyDeadline, (err) => {
      if (err) {
        console.error(`[gRPC] Enrollment client NOT ready (${ENROLLMENT_GRPC_TARGET}):`, err.message || err);
      } else {
        console.log(`[gRPC] Enrollment client ready -> ${ENROLLMENT_GRPC_TARGET}`);
      }
    });
  } else {
    console.log('[gRPC] enrollmentClient.waitForReady not available on this client instance');
  }
} catch (e) {
  console.error('[gRPC] Failed to initialize clients:', e);
  process.exit(1);
}

const JWKS = createRemoteJWKSet(new URL(JWKS_URL));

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

function requireRole(role) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) return res.status(403).json({ error: 'Forbidden' });
    next();
  };
}

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.get('/protected', authenticate, (req, res) => {
  res.json({ message: 'Protected data', user: req.user });
});

app.get('/faculty-only', authenticate, requireRole('faculty'), (req, res) => {
  res.json({ message: 'Faculty restricted content' });
});

// Proxy to courses-service (REST)
app.get('/courses', authenticate, async (req, res) => {
  try {
    const r = await fetch(`${COURSES_SERVICE_BASE}/courses`, {
      headers: { Authorization: req.headers.authorization || '' }
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting courses-service:', e);
    res.status(502).json({ error: 'Courses service unavailable' });
  }
});

// Proxy to enrollment-service via gRPC

// Helper to promisify gRPC calls
function callGRPC(client, method, request) {
  return new Promise((resolve, reject) => {
    client[method](request, (err, response) => {
      if (err) reject(err);
      else resolve(response);
    });
  });
}

// Proxy to enrollment-service via gRPC

// GET enrolled students for a course
app.get('/course/:course_id/students', authenticate, async (req, res) => {
  try {
    const response = await callGRPC(enrollmentClient, 'GetCourseStudents', {
      course_id: req.params.course_id
    });
    res.json({ data: response.students || [] });
  } catch (e) {
    console.error('[gRPC] GetCourseStudents error:', e.message);
    res.status(502).json({ error: 'Enrollment service unavailable' });
  }
});

// GET courses enrolled by a student
app.get('/student/:student_id/courses', authenticate, async (req, res) => {
  try {
    const response = await callGRPC(enrollmentClient, 'GetStudentCourses', {
      student_id: req.params.student_id
    });
    res.json({ data: response.courses || [] });
  } catch (e) {
    console.error('[gRPC] GetStudentCourses error:', e.message);
    res.status(502).json({ error: 'Enrollment service unavailable' });
  }
});

// Check if student is enrolled in a course
app.get('/check/:student_id/:course_id', authenticate, async (req, res) => {
  try {
    const response = await callGRPC(enrollmentClient, 'CheckEnrollment', {
      student_id: req.params.student_id,
      course_id: req.params.course_id
    });
    res.json({ enrolled: response.enrolled });
  } catch (e) {
    console.error('[gRPC] CheckEnrollment error:', e.message);
    res.status(502).json({ error: 'Enrollment service unavailable' });
  }
});

// POST enroll student in a course
app.post('/enroll', authenticate, async (req, res) => {
  const { course_id } = req.body;
  const student_id = req.user.sub; // From JWT token
  
  if (!course_id) {
    return res.status(400).json({ error: 'Missing course_id' });
  }

  // Ensure gRPC client exists and log clearly that its using gRPC
  if (!enrollmentClient) {
    console.error('[gRPC Enroll] enrollmentClient is not initialized - refusing to use REST fallback');
    return res.status(502).json({ error: 'Enrollment service unavailable (no gRPC client)' });
  }

  try {
    console.log(`[gRPC Enroll] Using gRPC client (${ENROLLMENT_GRPC_TARGET}) to enroll student_id=${student_id}, course_id=${course_id}`);
    const response = await callGRPC(enrollmentClient, 'Enroll', {
      student_id,
      course_id
    });
    res.status(201).json({
      message: response.message,
      enrollment_id: response.enrollment_id
    });
  } catch (e) {
    // Improved error logging with gRPC code/details for easier diagnosis
    const code = e.code || (e.details && e.details.code) || 'UNKNOWN';
    const details = e.details || e.message || e;
    console.error(`[gRPC Enroll] Error (target=${ENROLLMENT_GRPC_TARGET}, code=${code}):`, details);
    if (String(details).includes('Already enrolled') || (e.message && e.message.includes('Already enrolled'))) {
      return res.status(409).json({ error: 'Already enrolled' });
    }
    // If ECONNREFUSED/UNAVAILABLE show clear message
    if (code === grpc.status.UNAVAILABLE || String(details).toLowerCase().includes('connect')) {
      return res.status(502).json({ error: `Enrollment service unavailable (target=${ENROLLMENT_GRPC_TARGET})` });
    }
    res.status(502).json({ error: e.message || 'Enrollment service error' });
  }
});

// Proxy to grades-service

// GET student's grades
app.get('/grades', authenticate, async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/grades`, {
      headers: { Authorization: req.headers.authorization || '' }
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// GET students and grades for a specific course (faculty only)
app.get('/faculty/courses/:course_id/students', authenticate, async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/faculty/courses/${req.params.course_id}/students`, {
      headers: { Authorization: req.headers.authorization || '' }
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// GET courses assigned to the current faculty member
app.get('/faculty/courses', authenticate, async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/faculty/courses`, {
      headers: { Authorization: req.headers.authorization || '' }
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// GET faculty assigned to a course (public - no auth)
app.get('/courses/:course_id/faculty', async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/courses/${req.params.course_id}/faculty`);
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// GET student details by ID (public - no auth)
app.get('/students/:student_id', async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/students/${req.params.student_id}`);
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// GET faculty details by ID (public - no auth)
app.get('/faculty/:faculty_id', async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/faculty/${req.params.faculty_id}`);
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// POST faculty registration
app.post('/faculty/register', async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/faculty/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// POST upload grade (faculty only)
app.post('/grades/upload', authenticate, async (req, res) => {
  try {
    const r = await fetch(`${GRADES_SERVICE_BASE}/grades/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: req.headers.authorization || ''
      },
      body: JSON.stringify(req.body)
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    console.error('Error contacting grades-service:', e);
    res.status(502).json({ error: 'Grades service unavailable' });
  }
});

// NEW: Call grades-service via gRPC
app.get('/grades-via-grpc/:studentId', authenticate, async (req, res) => {
  gradesClient.GetGrades({ student_id: req.params.studentId }, (err, response) => {
    if (err) {
      console.error('Error contacting grades-service via gRPC:', err);
      return res.status(502).json({ error: 'Grades service unavailable' });
    }
    res.json(response);
  });
});

const port = 5000;
app.listen(port, () => console.log(`Backend API on :${port}`));
