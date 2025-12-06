-- Students table (reference only, no password needed here)
CREATE TABLE IF NOT EXISTS students (
  id UUID PRIMARY KEY,
  student_number TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL DEFAULT 'student'
);

-- Faculty table
CREATE TABLE IF NOT EXISTS faculty (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  role TEXT NOT NULL DEFAULT 'faculty'
);

-- Faculty-Course assignment table (only 1 faculty per course)
CREATE TABLE IF NOT EXISTS faculty_course_assignments (
  id SERIAL PRIMARY KEY,
  faculty_id UUID NOT NULL REFERENCES faculty(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL,
  assigned_at TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE(course_id)
);

CREATE INDEX IF NOT EXISTS idx_faculty_course ON faculty_course_assignments(faculty_id, course_id);
CREATE INDEX IF NOT EXISTS idx_course_assignment ON faculty_course_assignments(course_id);

-- Enrollments table (synced from enrollment-service)
CREATE TABLE IF NOT EXISTS enrollments (
  id SERIAL PRIMARY KEY,
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL,
  enrolled_at TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE(student_id, course_id)
);

CREATE INDEX IF NOT EXISTS idx_enrollments_student ON enrollments(student_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_course ON enrollments(course_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_composite ON enrollments(student_id, course_id);

-- Grades table
CREATE TABLE IF NOT EXISTS grades (
  id SERIAL PRIMARY KEY,
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  course_id TEXT NOT NULL,
  grade TEXT NOT NULL,
  faculty_id UUID NOT NULL REFERENCES faculty(id) ON DELETE SET NULL,
  recorded_at TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE(student_id, course_id)
);

CREATE INDEX IF NOT EXISTS idx_grades_student ON grades(student_id);
CREATE INDEX IF NOT EXISTS idx_grades_course ON grades(course_id);
CREATE INDEX IF NOT EXISTS idx_grades_faculty ON grades(faculty_id);

-- Seed demo students (UUIDs must match auth-service users)
INSERT INTO students (id, student_number, name, email, role)
VALUES
  ('d1277bba-7c9d-4d1d-b1c1-f7fb04d82363', 'STU001', 'Alice Johnson', 'alice@example.com', 'student'),
  ('fe1ffb38-24f9-4bb4-acb8-a461f67b08bf', 'STU002', 'Bob Smith', 'bob@example.com', 'student'),
  ('f11b012b-0d0f-4cc5-9b76-89b68c88e654', 'STU003', 'Charlie Lee', 'charlie@example.com', 'student')
ON CONFLICT (id) DO NOTHING;

-- Seed demo faculty (UUIDs must match auth-service users)
-- INSERT INTO faculty (id, name, email, role)
-- VALUES
--   ('a1111111-1111-1111-1111-111111111111', 'Dr. Jane Doe', 'jane@example.com', 'faculty'),
--   ('a2222222-2222-2222-2222-222222222222', 'Prof. John Smith', 'john@example.com', 'faculty'),
--   ('a3333333-3333-3333-3333-333333333333', 'Dr. Sarah Wilson', 'sarah@example.com', 'faculty')
-- ON CONFLICT (id) DO NOTHING;

-- Assign faculty to courses (1 faculty per course)
-- INSERT INTO faculty_course_assignments (faculty_id, course_id)
-- VALUES
--   ('a1111111-1111-1111-1111-111111111111', 'CS101'),
--   ('a2222222-2222-2222-2222-222222222222', 'MATH201'),
--   ('a3333333-3333-3333-3333-333333333333', 'STDISCM'),
--   ('a1111111-1111-1111-1111-111111111111', 'ENG150'),
--   ('a1111111-1111-1111-1111-111111111111', 'PHY110')
-- ON CONFLICT (course_id) DO NOTHING;

-- Seed grades aligned to UUIDs with faculty_id
-- INSERT INTO grades (student_id, course_id, grade, faculty_id)
-- VALUES
--   ('d1277bba-7c9d-4d1d-b1c1-f7fb04d82363', 'CS101', '4', 'a1111111-1111-1111-1111-111111111111'),
--   ('d1277bba-7c9d-4d1d-b1c1-f7fb04d82363', 'MATH201', '4', 'a2222222-2222-2222-2222-222222222222'),
--   ('d1277bba-7c9d-4d1d-b1c1-f7fb04d82363', 'STDISCM', '4', 'a3333333-3333-3333-3333-333333333333'),
--   ('fe1ffb38-24f9-4bb4-acb8-a461f67b08bf', 'ENG150', '4', 'a1111111-1111-1111-1111-111111111111'),
--   ('fe1ffb38-24f9-4bb4-acb8-a461f67b08bf', 'STDISCM', '4', 'a3333333-3333-3333-3333-333333333333'),
--   ('f11b012b-0d0f-4cc5-9b76-89b68c88e654', 'PHY110', '4', 'a1111111-1111-1111-1111-111111111111'),
--   ('f11b012b-0d0f-4cc5-9b76-89b68c88e654', 'STDISCM', '4', 'a3333333-3333-3333-3333-333333333333')
-- ON CONFLICT (student_id, course_id) DO NOTHING;