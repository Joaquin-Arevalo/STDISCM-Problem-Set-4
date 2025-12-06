DROP TABLE IF EXISTS courses;

CREATE TABLE courses (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  units INTEGER NOT NULL,
  capacity INTEGER NOT NULL,
  open BOOLEAN NOT NULL DEFAULT TRUE,
  enrolled_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Seed data
INSERT INTO courses (id, title, units, capacity, open, enrolled_count)
VALUES
  ('CS101', 'Introduction to Computer Science', 3, 50, TRUE, 0),
  ('MATH201', 'Discrete Mathematics', 3, 40, TRUE, 0),
  ('ENG150', 'Technical Writing', 2, 30, TRUE, 0),
  ('PHY110', 'Physics I', 4, 35, FALSE, 0)
ON CONFLICT (id) DO NOTHING;
