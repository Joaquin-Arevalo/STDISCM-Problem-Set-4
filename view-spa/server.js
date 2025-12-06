import express from 'express';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { jwtVerify, createRemoteJWKSet } from 'jose';

const app = express();
app.use(morgan('dev'));
app.use(express.json());
app.use(cookieParser());

// Use localhost for browser calls, since service names only resolve inside Docker
const API_BASE = process.env.API_BASE || 'http://localhost:5000';
const AUTH_BASE = process.env.AUTH_BASE || 'http://localhost:4000';
const JWKS_URL = process.env.JWKS_URL || 'http://localhost:4000/.well-known/jwks.json';
const ISSUER = process.env.TOKEN_ISSUER || 'http://auth-service:4000';
const AUDIENCE = process.env.TOKEN_AUDIENCE || 'enrollment-system';

const JWKS = createRemoteJWKSet(new URL(JWKS_URL));

// Middleware to check authentication and role
async function requireAuth(req, res, next) {
  const token = req.cookies.authToken || null;
  if (!token) {
    return res.redirect('/');
  }
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: ISSUER,
      audience: AUDIENCE
    });
    req.user = payload;
    next();
  } catch (e) {
    console.error('Token verification failed:', e.message);
    res.clearCookie('authToken');
    return res.redirect('/');
  }
}

function requireRole(requiredRole) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== requiredRole) {
      return res.redirect('/');
    }
    next();
  };
}

// Login page (/)
app.get('/', (req, res) => {
  res.type('html').send(`
<!doctype html>
<html>
<head><meta charset="utf-8"><title>Enrollment System - Login</title></head>
<body>
  <h1>Login / Registration</h1>
  <div>
    <label>Email <input id="email" value="student@example.com"/></label><br/>
    <label>Password <input id="password" type="password" value="Password123!"/></label><br/>
    <button id="register">Register Student</button>
    <button id="register-faculty">Register Faculty</button>
    <button id="login">Login</button>
  </div>
  <pre id="out"></pre>
<script>
  const AUTH_BASE='${AUTH_BASE}';
  const out = document.getElementById('out');

  function print(obj){ out.textContent = JSON.stringify(obj, null, 2); }
  function handleError(err){ print({ error: err.message || String(err) }); }

  document.getElementById('register').onclick = async () => {
    try {
      const email = document.getElementById('email').value;
      const password = document.getElementById('password').value;
      const r = await fetch(AUTH_BASE + '/auth/register', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email, password, role: 'student' })
      });
      print(await r.json());
    } catch (err) { handleError(err); }
  };

  document.getElementById('register-faculty').onclick = async () => {
    try {
      const email = document.getElementById('email').value;
      const password = document.getElementById('password').value;
      const r = await fetch(AUTH_BASE + '/auth/register', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email, password, role: 'faculty' })
      });
      print(await r.json());
    } catch (err) { handleError(err); }
  };

  document.getElementById('login').onclick = async () => {
    try {
      const email = document.getElementById('email').value;
      const password = document.getElementById('password').value;
      const r = await fetch(AUTH_BASE + '/auth/login', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email, password })
      });
      const data = await r.json();
      if (data.access_token) {
        localStorage.setItem('accessToken', data.access_token);
        localStorage.setItem('refreshToken', data.refresh_token);
        localStorage.setItem('role', data.role);
        print(data);
        setTimeout(() => {
          const token = encodeURIComponent(data.access_token);
          const url = data.role === 'student' ? '/set-auth?token=' + token + '&redirect=/student' : '/set-auth?token=' + token + '&redirect=/faculty';
          window.location.href = url;
        }, 1000);
      } else {
        print(data);
      }
    } catch (err) { handleError(err); }
  };
</script>
</body>
</html>
  `);
});

// Set authentication cookie and redirect
app.get('/set-auth', async (req, res) => {
  const token = req.query.token || null;
  const redirect = req.query.redirect || '/';
  
  if (!token) {
    return res.redirect('/');
  }
  
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: ISSUER,
      audience: AUDIENCE
    });
    
    // Set HTTP-only cookie (secure: not accessible to JavaScript)
    res.cookie('authToken', token, {
      httpOnly: true,
      secure: false, // set to true in production with HTTPS
      sameSite: 'lax',
      maxAge: 15 * 60 * 1000 // 15 minutes
    });
    
    return res.redirect(redirect);
  } catch (e) {
    console.error('Token verification in /set-auth failed:', e.message);
    return res.redirect('/');
  }
});

// Logout endpoint - clears the auth cookie
app.get('/logout', (req, res) => {
  res.clearCookie('authToken');
  res.redirect('/');
});

// Student dashboard (/student)
app.get('/student', requireAuth, requireRole('student'), (req, res) => {
  res.type('html').send(`
<!doctype html>
<html>
<head><meta charset="utf-8"><title>Enrollment System - Student</title></head>
<body>
  <h1>Student Dashboard</h1>
  <button id="logout">Logout</button>
  <hr/>
  <h2>Courses</h2>
  <button id="view-courses">View available courses</button>
  <hr/>
  <h2>Enroll</h2>
  <label>Course ID <input id="courseId"/></label>
  <button id="enroll">Enroll</button>
  <hr/>
  <h2>Grades</h2>
  <button id="view-grades">View my grades</button>
  <pre id="out"></pre>
<script>
  const API_BASE='${API_BASE}';
  const AUTH_BASE='${AUTH_BASE}';
  let accessToken = localStorage.getItem('accessToken');
  let refreshToken = localStorage.getItem('refreshToken');
  const out = document.getElementById('out');

  function print(obj){ out.textContent = JSON.stringify(obj, null, 2); }
  function handleError(err){ print({ error: err.message || String(err) }); }

  document.getElementById('logout').onclick = async () => {
    try {
      await fetch(AUTH_BASE + '/auth/logout', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      localStorage.clear();
      print({ message: 'Logged out' });
      setTimeout(() => { window.location.href = '/logout'; }, 1000);
    } catch (err) { handleError(err); }
  };

  document.getElementById('view-courses').onclick = async () => {
    try {
      const r = await fetch(API_BASE + '/courses', {
        headers: { Authorization: 'Bearer ' + accessToken }
      });
      print(await r.json());
    } catch (err) { handleError(err); }
  };

  document.getElementById('enroll').onclick = async () => {
    try {
      const courseId = document.getElementById('courseId').value;
      const r = await fetch(API_BASE + '/enroll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
        body: JSON.stringify({ course_id: courseId })
      });
      print(await r.json());
    } catch (err) { handleError(err); }
  };

  document.getElementById('view-grades').onclick = async () => {
    try {
      const r = await fetch(API_BASE + '/grades', {
        headers: { Authorization: 'Bearer ' + accessToken }
      });
      print(await r.json());
    } catch (err) { handleError(err); }
  };
</script>
</body>
</html>
  `);
});

// Faculty dashboard (/faculty)
app.get('/faculty', requireAuth, requireRole('faculty'), (req, res) => {
  res.type('html').send(`
<!doctype html>
<html>
<head><meta charset="utf-8"><title>Enrollment System - Faculty</title></head>
<body>
  <h1>Faculty Dashboard</h1>
  <button id="logout">Logout</button>
  <hr/>
  <h2>Courses</h2>
  <button id="view-courses">View available courses</button>
  <hr/>
  <h2>Faculty Course Registration</h2>
  <label>Faculty UUID <input id="facultyId" readonly/></label><br/>
  <label>Faculty Name <input id="facultyName"/></label><br/>
  <label>Courses (comma-separated) <input id="facultyCourses"/></label><br/>
  <button id="register-faculty-courses">Register Faculty to Courses</button>
  <hr/>
  <h2>Faculty Upload Grade</h2>
  <label>Student UUID <input id="studentId"/></label><br/>
  <label>Course ID <input id="facultyCourseId"/></label><br/>
  <label>Grade <input id="facultyGrade"/></label><br/>
  <button id="upload-grade">Upload Grade</button>
  <pre id="out"></pre>
<script>
  const API_BASE='${API_BASE}';
  const AUTH_BASE='${AUTH_BASE}';
  let accessToken = localStorage.getItem('accessToken');
  let refreshToken = localStorage.getItem('refreshToken');
  const out = document.getElementById('out');

  function print(obj){ out.textContent = JSON.stringify(obj, null, 2); }
  function handleError(err){ print({ error: err.message || String(err) }); }
  
  // Decode JWT to get user ID
  function decodeJWT(token) {
    try {
      const parts = token.split('.');
      const payload = parts[1];
      const decoded = JSON.parse(atob(payload));
      return decoded;
    } catch (e) {
      return null;
    }
  }
  
  // Auto-populate faculty ID from JWT
  if (accessToken) {
    const decoded = decodeJWT(accessToken);
    if (decoded && decoded.sub) {
      document.getElementById('facultyId').value = decoded.sub;
    }
  }

  document.getElementById('logout').onclick = async () => {
    try {
      await fetch(AUTH_BASE + '/auth/logout', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      localStorage.clear();
      print({ message: 'Logged out' });
      setTimeout(() => { window.location.href = '/logout'; }, 1000);
    } catch (err) { handleError(err); }
  };

  document.getElementById('view-courses').onclick = async () => {
    try {
      const r = await fetch(API_BASE + '/courses', {
        headers: { Authorization: 'Bearer ' + accessToken }
      });
      print(await r.json());
    } catch (err) { handleError(err); }
  };

  document.getElementById('register-faculty-courses').onclick = async () => {
    try {
      const facultyId = document.getElementById('facultyId').value;
      const facultyName = document.getElementById('facultyName').value;
      const coursesInput = document.getElementById('facultyCourses').value;
      const courses = coursesInput.split(',').map(c => c.trim()).filter(c => c);
      if (!facultyId || !facultyName || courses.length === 0) {
        print({ error: 'Please fill in all fields' });
        return;
      }
      const r = await fetch(API_BASE + '/faculty/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: facultyId, name: facultyName, courses })
      });
      const data = await r.json();
      // Format response with clear sections
      const result = {
        message: data.message,
        successfully_assigned: data.successfully_assigned || [],
        already_assigned: data.already_assigned || [],
        faculty: { id: data.id, name: data.name, email: data.email }
      };
      print(result);
    } catch (err) { handleError(err); }
  };

  document.getElementById('upload-grade').onclick = async () => {
    try {
      const studentId = document.getElementById('studentId').value;
      const courseId = document.getElementById('facultyCourseId').value;
      const grade = document.getElementById('facultyGrade').value;
      const r = await fetch(API_BASE + '/grades/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
        body: JSON.stringify({ student_id: studentId, course_id: courseId, grade })
      });
      print(await r.json());
    } catch (err) { handleError(err); }
  };
</script>
</body>
</html>
  `);
});

const port = 3000;
app.listen(port, () => console.log(`View SPA on :${port}`));
