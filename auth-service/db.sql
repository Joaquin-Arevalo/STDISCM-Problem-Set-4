CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'student',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMP NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);

-- Seed demo users (students) - NOTE: Using placeholder hashes, will be replaced by init script
INSERT INTO users (id, email, password_hash, role)
VALUES
  ('d1277bba-7c9d-4d1d-b1c1-f7fb04d82363', 'alice@example.com', '$2a$10$dummy_hash_alice', 'student'),
  ('fe1ffb38-24f9-4bb4-acb8-a461f67b08bf', 'bob@example.com', '$2a$10$dummy_hash_bob', 'student'),
  ('f11b012b-0d0f-4cc5-9b76-89b68c88e654', 'charlie@example.com', '$2a$10$dummy_hash_charlie', 'student')
ON CONFLICT (id) DO NOTHING;

-- Seed demo faculty with known passwords (hashes for password "faculty123")
INSERT INTO users (id, email, password_hash, role)
VALUES
  ('a1111111-1111-1111-1111-111111111111', 'jane@example.com', '$2a$10$QRIlRFJ4NxsvNKe4YxVxY.Q9YgZLLI30ZmgLv3LBdNc2yHhv0/qYS', 'faculty'),
  ('a2222222-2222-2222-2222-222222222222', 'john@example.com', '$2a$10$QRIlRFJ4NxsvNKe4YxVxY.Q9YgZLLI30ZmgLv3LBdNc2yHhv0/qYS', 'faculty'),
  ('a3333333-3333-3333-3333-333333333333', 'sarah@example.com', '$2a$10$QRIlRFJ4NxsvNKe4YxVxY.Q9YgZLLI30ZmgLv3LBdNc2yHhv0/qYS', 'faculty'),
  ('a4444444-4444-4444-4444-444444444444', 'admin@example.com', '$2a$10$QRIlRFJ4NxsvNKe4YxVxY.Q9YgZLLI30ZmgLv3LBdNc2yHhv0/qYS', 'admin')
ON CONFLICT (id) DO NOTHING;
