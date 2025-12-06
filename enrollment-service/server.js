import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import fs from 'fs/promises';
import fetch from 'node-fetch';

const DATABASE_URL = process.env.DATABASE_URL;
const COURSES_SERVICE_BASE = process.env.COURSES_SERVICE_BASE;
const GRADES_SERVICE_BASE = process.env.GRADES_SERVICE_BASE || 'http://grades-service:8000';

const pool = new Pool({ connectionString: DATABASE_URL });

async function initDb() {
  const schema = await fs.readFile(new URL('./db.sql', import.meta.url));
  await pool.query(schema.toString());
}

// ==================== gRPC Setup ====================
// Load enrollment proto with keepCaseOriginal to preserve field names
const PROTO_PATH = new URL('./enrollment.proto', import.meta.url).pathname;
console.log(`[gRPC] Loading enrollment proto from: ${PROTO_PATH}`);

let enrollmentClient;

try {
  // CRITICAL: Use keepCaseOriginal: true to preserve snake_case field names
  const packageDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true
  });
  
  const grpcObj = grpc.loadPackageDefinition(packageDef);
  const enrollmentPackage = grpcObj.enrollment;
  
  console.log('[gRPC] Proto loaded successfully');
  console.log('[gRPC] Available services:', Object.keys(enrollmentPackage));

  // gRPC service implementation - shared logic with REST endpoints
  const enrollmentImpl = {
    Enroll: async (call, callback) => {
      try {
        const { student_id, course_id } = call.request;
        console.log(`[gRPC Enroll] Received - student_id: "${student_id}", course_id: "${course_id}"`);
        
        if (!student_id || !course_id) {
          console.error('[gRPC Enroll] Missing fields');
          return callback(new Error('Missing student_id or course_id'));
        }

        try {
          // Try to validate course exists (graceful degradation if courses-service is down)
          let courseValidated = false;
          try {
            const courseRes = await fetch(`${COURSES_SERVICE_BASE}/internal/courses`);
            if (courseRes.ok) {
              const courseData = await courseRes.json();
              const courses = courseData?.data;
              if (courses && Array.isArray(courses)) {
                const course = courses.find(c => c.id === course_id);
                if (course) {
                  courseValidated = true;
                  console.log(`[gRPC Enroll] Course validated: ${course_id}`);
                } else {
                  console.warn(`[gRPC Enroll] Course not found in courses-service: ${course_id}, proceeding anyway (courses-service may be degraded)`);
                }
              }
            } else {
              console.warn(`[gRPC Enroll] Could not fetch courses (courses-service may be down), proceeding with enrollment: ${course_id}`);
            }
          } catch (e) {
            console.warn(`[gRPC Enroll] Could not validate course (courses-service unavailable): ${e.message}, proceeding with enrollment`);
          }

          // Insert enrollment (even if course validation failed - graceful degradation)
          const enrollmentId = uuidv4();
          await pool.query(
            'INSERT INTO enrollments(id, student_id, course_id) VALUES ($1, $2, $3)',
            [enrollmentId, student_id, course_id]
          );

          // Update course counter
          try {
            await fetch(`${COURSES_SERVICE_BASE}/courses/${course_id}/increment`, {
              method: 'POST'
            });
          } catch (e) {
            console.error('Error incrementing counter:', e);
          }

          // Sync enrollment to grades-service
          try {
            await fetch(`${GRADES_SERVICE_BASE}/internal/enrollments`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ student_id, course_id })
            });
            console.log(`[gRPC Enroll] Synced enrollment to grades-service: ${student_id} -> ${course_id}`);
          } catch (e) {
            console.error('[gRPC Enroll] Error syncing to grades-service:', e.message);
            // Don't fail enrollment if sync fails, just log it
          }

          callback(null, {
            enrollment_id: enrollmentId,
            message: `Enrolled in ${course_id}`
          });
        } catch (dbErr) {
          if (dbErr.code === '23505') {
            return callback(new Error('Already enrolled'));
          }
          throw dbErr;
        }
      } catch (e) {
        console.error('[gRPC Enroll] Error:', e.message || e);
        callback(e);
      }
    },

    GetCourseStudents: async (call, callback) => {
      try {
        const { course_id } = call.request;
        
        const { rows } = await pool.query(
          'SELECT student_id, enrolled_at FROM enrollments WHERE course_id = $1 ORDER BY enrolled_at',
          [course_id]
        );
        
        const students = await Promise.all(rows.map(async (row) => {
          try {
            const studentRes = await fetch(`http://grades-service:8000/students/${row.student_id}`);
            const student = await studentRes.json();
            return {
              student_id: row.student_id,
              student_number: student.student_number,
              name: student.name,
              enrolled_at: row.enrolled_at
            };
          } catch (e) {
            return {
              student_id: row.student_id,
              student_number: 'Unknown',
              name: 'Unknown',
              enrolled_at: row.enrolled_at
            };
          }
        }));
        
        callback(null, { students });
      } catch (e) {
        console.error('[gRPC GetCourseStudents] Error:', e);
        callback(e);
      }
    },

    GetStudentCourses: async (call, callback) => {
      try {
        const { student_id } = call.request;
        
        const { rows } = await pool.query(
          'SELECT course_id, enrolled_at FROM enrollments WHERE student_id = $1 ORDER BY enrolled_at',
          [student_id]
        );
        
        callback(null, {
          courses: rows.map(row => ({
            course_id: row.course_id,
            enrolled_at: row.enrolled_at
          }))
        });
      } catch (e) {
        console.error('[gRPC GetStudentCourses] Error:', e);
        callback(e);
      }
    },

    CheckEnrollment: async (call, callback) => {
      try {
        const { student_id, course_id } = call.request;
        
        const { rows } = await pool.query(
          'SELECT id FROM enrollments WHERE student_id = $1 AND course_id = $2',
          [student_id, course_id]
        );
        
        callback(null, { enrolled: rows.length > 0 });
      } catch (e) {
        console.error('[gRPC CheckEnrollment] Error:', e);
        callback(e);
      }
    }
  };

  // Start gRPC server
  const grpcServer = new grpc.Server();
  grpcServer.addService(enrollmentPackage.EnrollmentService.service, enrollmentImpl);
  grpcServer.bindAsync('0.0.0.0:50052', grpc.ServerCredentials.createInsecure(), async () => {
    await initDb();
    grpcServer.start();
    console.log('[gRPC] EnrollmentService running on :50052');
  });
} catch (e) {
  console.error('[gRPC] Failed to initialize:', e);
  process.exit(1);
}
