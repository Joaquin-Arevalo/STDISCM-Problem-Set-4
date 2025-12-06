CREATE TABLE IF NOT EXISTS enrollments (
  id UUID PRIMARY KEY,
  student_id UUID NOT NULL,
  course_id TEXT NOT NULL,
  enrolled_at TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE(student_id, course_id)
);

CREATE INDEX IF NOT EXISTS idx_enrollments_student ON enrollments(student_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_course ON enrollments(course_id);
