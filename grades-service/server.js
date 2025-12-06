import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import { Pool } from 'pg';
import fs from 'fs/promises';
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { jwtVerify, createRemoteJWKSet } from 'jose';
import fetch from 'node-fetch';

const app = express();
app.use(cors());
app.use(express.json());
app.use(morgan('dev'));

const DATABASE_URL = process.env.DATABASE_URL;
const COURSES_SERVICE_BASE = process.env.COURSES_SERVICE_BASE || 'http://courses-service:6000';
const pool = new Pool({ connectionString: DATABASE_URL });

// JWT verification setup
const JWKS_URL = process.env.JWKS_URL || 'http://auth-service:4000/.well-known/jwks.json';
const ISSUER = process.env.TOKEN_ISSUER || 'http://auth-service:4000';
const AUDIENCE = process.env.TOKEN_AUDIENCE || 'enrollment-system';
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
    req.user = payload; // contains sub, email, role
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

function requireAnyRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  };
}

// Helper function to resolve student ID (accepts UUID or student_number)
async function resolveStudentId(identifier) {
  // First try as student_number (string match)
  let { rows } = await pool.query(
    'SELECT id FROM students WHERE student_number = $1',
    [identifier]
  );
  if (rows.length) return rows[0].id;
  
  // Then try as UUID (only if it looks like a UUID)
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(identifier)) {
    ({ rows } = await pool.query(
      'SELECT id FROM students WHERE id = $1',
      [identifier]
    ));
    if (rows.length) return rows[0].id;
    
    // If not in students table but looks like valid UUID, try to fetch from auth-service
    // This creates a placeholder student record
    try {
      const syncRes = await fetch(`http://auth-service:4000/internal/users`);
      if (syncRes.ok) {
        const { users } = await syncRes.json();
        const user = users.find(u => u.id === identifier);
        if (user) {
          // Create a placeholder student record
          const studentNumber = `STU_${identifier.substring(0, 8).toUpperCase()}`;
          await pool.query(
            'INSERT INTO students (id, student_number, name, email, role) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING',
            [identifier, studentNumber, user.email || 'Unknown', user.email || `user-${identifier.substring(0, 8)}@example.com`, 'student']
          );
          return identifier;
        }
      }
    } catch (e) {
      console.error('Error fetching from auth-service:', e);
    }
  }
  
  return null;
}

// gRPC setup
const PROTO_PATH = new URL('./grades.proto', import.meta.url).pathname;
const packageDef = protoLoader.loadSync(PROTO_PATH);
const grpcObj = grpc.loadPackageDefinition(packageDef);
const gradesPackage = grpcObj.grades;

// gRPC service implementation
const gradesImpl = {
  GetGrades: async (call, callback) => {
    try {
      const { student_id } = call.request;
      const { rows } = await pool.query(
        'SELECT course_id, grade, recorded_at FROM grades WHERE student_id=$1 ORDER BY recorded_at DESC',
        [student_id]
      );
      callback(null, { grades: rows });
    } catch (e) {
      console.error(e);
      callback(e);
    }
  },
  UploadGrade: async (call, callback) => {
    try {
      const { student_id, course_id, grade, faculty_id } = call.request;
      
      // Verify faculty is assigned to this course
      const { rows: assignments } = await pool.query(
        'SELECT * FROM faculty_course_assignments WHERE faculty_id = $1 AND course_id = $2',
        [faculty_id, course_id]
      );
      
      if (!assignments.length) {
        return callback(new Error('Faculty not assigned to this course'));
      }

      await pool.query(
        `INSERT INTO grades (student_id, course_id, grade, faculty_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (student_id, course_id)
         DO UPDATE SET grade = EXCLUDED.grade, faculty_id = EXCLUDED.faculty_id, recorded_at = NOW()`,
        [student_id, course_id, grade, faculty_id]
      );
      callback(null, { ok: true });
    } catch (e) {
      console.error(e);
      callback(e);
    }
  }
};

// Start gRPC server
const grpcServer = new grpc.Server();
grpcServer.addService(gradesPackage.GradesService.service, gradesImpl);
grpcServer.bindAsync('0.0.0.0:50051', grpc.ServerCredentials.createInsecure(), () => {
  grpcServer.start();
  console.log('gRPC GradesService running on :50051');
});

// REST endpoints for SPA
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// Admin endpoint: Sync user data from auth-service (internal service-to-service)
app.post('/admin/sync/users', async (req, res) => {
  let users = req.body?.users;
  
  // If no users provided, fetch from auth-service
  if (!Array.isArray(users) || users.length === 0) {
    try {
      const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://auth-service:4000';
      const authRes = await fetch(`${AUTH_SERVICE_URL}/internal/users`);
      if (authRes.ok) {
        const data = await authRes.json();
        users = data.users || [];
      } else {
        return res.status(500).json({ error: 'Could not fetch users from auth-service' });
      }
    } catch (e) {
      console.error('Error fetching from auth-service:', e);
      return res.status(500).json({ error: 'Failed to fetch users from auth-service' });
    }
  }
  
  if (!Array.isArray(users)) {
    return res.status(400).json({ error: 'Expected array of users' });
  }

  try {
    for (const user of users) {
      const { id, email, role, name } = user;
      if (!id || !email || !role) continue;

      if (role === 'student') {
        // Generate student_number from email or use existing
        const studentNumber = user.student_number || `STU_${id.substring(0, 8).toUpperCase()}`;
        await pool.query(
          `INSERT INTO students (id, student_number, name, email, role)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name`,
          [id, studentNumber, name || email.split('@')[0], email, role]
        );
      } else if (role === 'faculty') {
        await pool.query(
          `INSERT INTO faculty (id, name, email, role)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name`,
          [id, name || email.split('@')[0], email, role]
        );
      }
    }
    res.json({ ok: true, synced: users.length });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Sync failed' });
  }
});

// Internal endpoint to create/upsert student (called by auth-service on registration)
app.post('/internal/students', async (req, res) => {
  const { id, email, name, role = 'student' } = req.body;
  if (!id || !email) {
    return res.status(400).json({ error: 'Missing id or email' });
  }
  try {
    const studentNumber = `STU_${id.substring(0, 8).toUpperCase()}`;
    await pool.query(
      `INSERT INTO students (id, student_number, name, email, role)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE
       SET name = COALESCE(EXCLUDED.name, students.name),
           email = COALESCE(EXCLUDED.email, students.email),
           role = COALESCE(EXCLUDED.role, students.role)`,
      [id, studentNumber, name || email, email, role]
    );
    console.log(`[GRADES] Created/updated student: ${id} (${email})`);
    res.status(201).json({ ok: true, student_id: id });
  } catch (e) {
    console.error('[GRADES] Error creating student:', e);
    res.status(500).json({ error: 'Failed to create student' });
  }
});

// POST /internal/enrollments - Receive enrollment records from enrollment-service (no auth required)
app.post('/internal/enrollments', async (req, res) => {
  const { student_id, course_id } = req.body;
  if (!student_id || !course_id) {
    return res.status(400).json({ error: 'Missing student_id or course_id' });
  }
  try {
    await pool.query(
      `INSERT INTO enrollments (student_id, course_id, enrolled_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (student_id, course_id) DO NOTHING`,
      [student_id, course_id]
    );
    console.log(`[GRADES] Enrolled student ${student_id} in course ${course_id}`);
    res.status(201).json({ ok: true, student_id, course_id });
  } catch (e) {
    console.error('[GRADES] Error recording enrollment:', e);
    res.status(500).json({ error: 'Failed to record enrollment' });
  }
});

// Get all students (for admin/internal queries)
app.get('/admin/students', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, student_number, name, email, role FROM students ORDER BY name'
    );
    res.json({ data: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get student details by ID (public - no auth required)
app.get('/students/:student_id', async (req, res) => {
  const { student_id } = req.params;
  try {
    const { rows } = await pool.query(
      'SELECT id, student_number, name, email FROM students WHERE id = $1',
      [student_id]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'Student not found' });
    }
    res.json(rows[0]);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get all faculty (for admin/internal queries)
app.get('/admin/faculty', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, name, email FROM faculty ORDER BY name'
    );
    res.json({ data: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get faculty details by ID (public - no auth required)
app.get('/faculty/:faculty_id', async (req, res) => {
  const { faculty_id } = req.params;
  try {
    const { rows } = await pool.query(
      'SELECT id, name, email FROM faculty WHERE id = $1',
      [faculty_id]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'Faculty not found' });
    }
    res.json(rows[0]);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Register a faculty member (admin endpoint - no auth required for manual testing)
app.post('/faculty/register', async (req, res) => {
  let { id, name, email, courses = [] } = req.body || {};
  
  // Trim the ID to remove any extra whitespace or quotes
  if (id) {
    id = id.trim().replace(/^"|"$/g, '');
  }
  
  if (!id) {
    return res.status(400).json({ error: 'Missing required field: id' });
  }
  
  try {
    // If name and email provided, insert/update faculty record
    if (name || email) {
      await pool.query(
        'INSERT INTO faculty (id, name, email, role) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET name=COALESCE($2, faculty.name), email=COALESCE($3, faculty.email)',
        [id, name || null, email || null, 'faculty']
      );
    }
    
    // Track assignment results
    const successfully_assigned = [];
    const already_assigned = [];
    const not_found = [];
    
    // Assign to courses if provided
    if (Array.isArray(courses) && courses.length > 0) {
      for (const course_id of courses) {
        // First, validate course exists
        try {
          const courseRes = await fetch(`${COURSES_SERVICE_BASE}/internal/courses`);
          if (courseRes.ok) {
            const courseData = await courseRes.json();
            const coursesList = courseData?.data;
            const courseExists = coursesList && Array.isArray(coursesList) && coursesList.some(c => c.id === course_id);
            
            if (!courseExists) {
              not_found.push(course_id);
              continue;
            }
          } else {
            console.warn(`Could not validate course ${course_id}: courses-service returned ${courseRes.status}`);
            // If we can't reach courses-service, still try to assign but note the risk
          }
        } catch (e) {
          console.warn(`Could not reach courses-service to validate course ${course_id}:`, e.message);
          // If we can't reach courses-service, still try to assign but note the risk
        }
        
        // Check if course already has a faculty assigned
        const existingAssignment = await pool.query(
          'SELECT faculty_id FROM faculty_course_assignments WHERE course_id = $1',
          [course_id]
        );
        
        if (existingAssignment.rows.length > 0) {
          // Course already has a faculty assigned
          already_assigned.push(course_id);
        } else {
          // Course is available, assign to this faculty
          const result = await pool.query(
            'INSERT INTO faculty_course_assignments (faculty_id, course_id) VALUES ($1, $2) RETURNING course_id',
            [id, course_id]
          );
          if (result.rows.length > 0) {
            successfully_assigned.push(course_id);
          }
        }
      }
    }
    
    // Determine response message based on results
    let message = 'Faculty registered successfully';
    if (not_found.length > 0 && successfully_assigned.length === 0 && already_assigned.length === 0) {
      message = `Course(s) not found: ${not_found.join(', ')}`;
    } else if (not_found.length > 0) {
      message = `Partial success: Course(s) ${not_found.join(', ')} not found`;
    } else if (successfully_assigned.length === 0 && already_assigned.length > 0) {
      message = 'A faculty is already assigned to this course';
    } else if (already_assigned.length > 0) {
      message = 'Partial success: Some courses were already assigned to other faculty';
    }
    
    res.status(201).json({ 
      id, 
      name: name || 'Not provided', 
      email: email || 'Not provided', 
      successfully_assigned,
      already_assigned,
      not_found,
      message
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/grades', authenticate, requireRole('student'), async (req, res) => {
  const studentId = req.user.sub; // sub claim = UUID from auth-service
  try {
    const { rows } = await pool.query(
      'SELECT course_id, grade, recorded_at FROM grades WHERE student_id=$1 ORDER BY recorded_at DESC',
      [studentId]
    );
    res.json({ data: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to fetch grades' });
  }
});

// Admin endpoints for managing faculty-course assignments

// GET faculty assignments for a course (public - no auth required)
app.get('/courses/:course_id/faculty', async (req, res) => {
  const { course_id } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT fca.faculty_id 
       FROM faculty_course_assignments fca
       WHERE fca.course_id = $1`,
      [course_id]
    );
    const faculty_id = rows[0]?.faculty_id || null;
    res.json({ faculty_id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET faculty assignments for a course (admin endpoint)
app.get('/admin/courses/:course_id/faculty', authenticate, requireRole('admin'), async (req, res) => {
  const { course_id } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT fca.id, fca.faculty_id, f.name, f.email, fca.assigned_at 
       FROM faculty_course_assignments fca
       JOIN faculty f ON fca.faculty_id = f.id
       WHERE fca.course_id = $1`,
      [course_id]
    );
    res.json({ data: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET all courses assigned to a faculty member
app.get('/admin/faculty/:faculty_id/courses', authenticate, requireRole('admin'), async (req, res) => {
  const { faculty_id } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT course_id, assigned_at FROM faculty_course_assignments WHERE faculty_id = $1 ORDER BY course_id`,
      [faculty_id]
    );
    res.json({ data: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ASSIGN faculty to a course (only 1 faculty per course)
app.post('/admin/faculty/:faculty_id/assign/:course_id', authenticate, requireRole('admin'), async (req, res) => {
  const { faculty_id, course_id } = req.params;
  try {
    // Verify faculty exists
    const { rows: facultyRows } = await pool.query(
      'SELECT id FROM faculty WHERE id = $1',
      [faculty_id]
    );
    if (!facultyRows.length) {
      return res.status(404).json({ error: 'Faculty not found' });
    }

    // Insert or replace assignment (UNIQUE constraint ensures 1 faculty per course)
    await pool.query(
      `INSERT INTO faculty_course_assignments (faculty_id, course_id)
       VALUES ($1, $2)
       ON CONFLICT (course_id) 
       DO UPDATE SET faculty_id = EXCLUDED.faculty_id, assigned_at = NOW()`,
      [faculty_id, course_id]
    );
    res.status(201).json({ ok: true, faculty_id, course_id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// UNASSIGN faculty from a course
app.delete('/admin/faculty/:faculty_id/unassign/:course_id', authenticate, requireRole('admin'), async (req, res) => {
  const { faculty_id, course_id } = req.params;
  try {
    await pool.query(
      'DELETE FROM faculty_course_assignments WHERE faculty_id = $1 AND course_id = $2',
      [faculty_id, course_id]
    );
    res.status(204).end();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Faculty endpoints

// GET courses assigned to the current faculty member
app.get('/faculty/courses', authenticate, requireRole('faculty'), async (req, res) => {
  const faculty_id = req.user.sub;
  try {
    const { rows } = await pool.query(
      'SELECT course_id, assigned_at FROM faculty_course_assignments WHERE faculty_id = $1 ORDER BY course_id',
      [faculty_id]
    );
    res.json({ data: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET students and grades for a specific course (faculty can only access their assigned courses)
// Also includes enrollment verification from enrollment-service
app.get('/faculty/courses/:course_id/students', authenticate, requireRole('faculty'), async (req, res) => {
  const faculty_id = req.user.sub;
  const { course_id } = req.params;
  
  try {
    // Verify faculty is assigned to this course
    const { rows: assignments } = await pool.query(
      'SELECT * FROM faculty_course_assignments WHERE faculty_id = $1 AND course_id = $2',
      [faculty_id, course_id]
    );
    
    if (!assignments.length) {
      return res.status(403).json({ 
        error: 'Forbidden: You are not assigned to teach this course' 
      });
    }

    // Get all students and their grades for this course
    const { rows } = await pool.query(
      `SELECT 
        s.id, 
        s.student_number,
        s.name, 
        s.email, 
        COALESCE(g.grade, 'Not yet graded') as grade, 
        g.recorded_at,
        g.faculty_id
       FROM students s
       LEFT JOIN grades g ON s.id = g.student_id AND g.course_id = $1
       ORDER BY s.student_number`,
      [course_id]
    );
    
    res.json({ data: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Faculty-only grade upload (REST)
app.post('/grades/upload', authenticate, requireRole('faculty'), async (req, res) => {
  const { student_id, course_id, grade } = req.body;
  const faculty_id = req.user.sub; // Faculty's UUID from token

  // Validate grade input
  const allowedGrades = [
    0, 1, 1.25, 1.5, 1.75,
    2, 2.25, 2.5, 2.75,
    3, 3.25, 3.5, 3.75, 4
  ];
  if (!allowedGrades.includes(Number(grade))) {
    return res.status(400).json({ error: 'Invalid grade value' });
  }

  try {
    // Resolve student_id (accept UUID or student_number)
    const resolvedStudentId = await resolveStudentId(student_id);
    if (!resolvedStudentId) {
      return res.status(404).json({ error: 'Student not found' });
    }

    // Verify this faculty is assigned to this course
    const { rows: assignments } = await pool.query(
      'SELECT * FROM faculty_course_assignments WHERE faculty_id = $1 AND course_id = $2',
      [faculty_id, course_id]
    );

    if (!assignments.length) {
      return res.status(403).json({ 
        error: 'Forbidden: You are not assigned to teach this course' 
      });
    }

    // Verify student is enrolled in this course
    const { rows: enrollments } = await pool.query(
      'SELECT * FROM enrollments WHERE student_id = $1 AND course_id = $2',
      [resolvedStudentId, course_id]
    );

    if (!enrollments.length) {
      return res.status(403).json({ 
        error: 'Forbidden: This student is not enrolled in this course' 
      });
    }

    // Insert/update grade with faculty_id
    await pool.query(
      `INSERT INTO grades (student_id, course_id, grade, faculty_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (student_id, course_id)
       DO UPDATE SET grade = EXCLUDED.grade, faculty_id = EXCLUDED.faculty_id, recorded_at = NOW()`,
      [resolvedStudentId, course_id, grade, faculty_id]
    );

    // Get student_number for response
    const { rows: studentRows } = await pool.query(
      'SELECT student_number FROM students WHERE id = $1',
      [resolvedStudentId]
    );

    res.status(201).json({ 
      ok: true, 
      student_id: resolvedStudentId,
      student_number: studentRows[0].student_number,
      course_id, 
      grade 
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

const port = 8000;
(async () => {
  const schema = await fs.readFile(new URL('./db.sql', import.meta.url));
  await pool.query(schema.toString());

  app.listen(port, async () => {
    console.log(`Grades REST service on :${port}`);

    // Sync users from auth-service on startup (after server is listening)
    const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://auth-service:4000';
    try {
      const authRes = await fetch(`${AUTH_SERVICE_URL}/internal/users`);
      if (authRes.ok) {
        const { users } = await authRes.json();
        // Perform sync via internal endpoint
        const syncRes = await fetch(`http://localhost:${port}/admin/sync/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ users })
        });
        const result = await syncRes.json();
        console.log(`Synced ${result.synced} users from auth-service`);
      }
    } catch (e) {
      console.warn('Could not sync users from auth-service:', e.message);
    }
  });
})();