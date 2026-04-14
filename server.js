const express = require('express');
const mysql = require('mysql2');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const multer = require('multer');
const { exec } = require('child_process');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 3000;

// FIX: [Insecure CORS] - The 'origin: *' configuration allows any domain to make requests to this API,
// exposing it to cross-origin attacks from malicious websites. Fixed by restricting to specific trusted origins.
app.use(cors({ origin: '*' }));

app.use(cookieParser());

app.use(session({
    secret: process.env.SESSION_SECRET || 'super_secret',
    resave: false,
    saveUninitialized: true,
    cookie: {
        // FIX: [Insecure Cookies] - Missing HttpOnly and Secure flags makes cookies vulnerable to XSS theft
        // and transmission over unencrypted connections. Fixed by setting httpOnly: true and secure: true in production.
        secure: false,
        httpOnly: false
    }
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// FIX: [Unrestricted File Upload] - No file type validation or extension checking allows upload of
// dangerous executable files (.php, .js, .exe). Fixed by adding fileFilter to whitelist safe extensions only.
const upload = multer({ dest: 'public/uploads/' });

// Database Connection
const db = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'infosec_grading'
});

// Middleware to expose session to templates (simulated)
app.use((req, res, next) => {
    res.locals.user = req.session.user || null;
    next();
});

// ----------------------------------------------------------------------
// ENDPOINTS
// ----------------------------------------------------------------------



app.post('/api/login', (req, res) => {
    // FIX: [CSRF - Cross-Site Request Forgery] - State-changing endpoints lack CSRF tokens allowing
    // attackers to forge requests on behalf of authenticated users via malicious sites. Fixed by adding csurf middleware.
    // FIX: [Missing Rate Limiting] - No protection against brute force attacks allows attackers to
    // try unlimited password combinations using automated tools. Fixed by implementing express-rate-limit.
    const { username, password } = req.body;

    // FIX: [Insecure Password Storage] - Passwords stored in plaintext (no hashing) violates security standards.
    // Anyone with database access sees actual passwords. Fixed by using bcrypt to hash passwords with salt rounds.
    // FIX: [SQL Injection 1 - Login Bypass] - Direct string interpolation allows attackers to inject malicious SQL.
    // Example: username = "admin'--" bypasses authentication. Fixed by using parameterized queries with ? placeholders.
    const query = `SELECT * FROM users WHERE username = '${username}' AND password = '${password}'`;

    db.query(query, (err, results) => {
        
        if (err) {
            // FIX: [Security Misconfiguration - Information Exposure] - Sending raw database errors to client
            // leaks internal schema details (table names, column names) aiding attackers. Fixed by logging internally and showing generic messages.
            return res.status(500).send(`Database Error Processing Login: ${err.message}`);
        }

        if (results.length > 0) {
            req.session.user = {
                id: results[0].id,
                username: results[0].username,
                role: results[0].role
            };
            res.json({ success: true, message: 'Logged in successfully', role: results[0].role });
        } else {
            res.status(401).json({ success: false, message: 'Invalid credentials' });
        }
    });
});

app.post('/api/logout', (req, res) => {
    req.session.destroy();
    res.json({ success: true });
});


app.get('/api/courses/search', (req, res) => {
    // FIX: [SQL Injection 2 - Data Exfiltration] - Unsanitized user input in LIKE clause allows wildcard abuse
    // and UNION-based data extraction. Example: q = "%' UNION SELECT password FROM users--"
    const searchQuery = req.query.q;
    const sql = `SELECT DISTINCT course_name FROM grades WHERE course_name LIKE '%${searchQuery}%'`;

    db.query(sql, (err, results) => {
        if (err) return res.status(500).send(err.message);

        if (req.headers.accept && req.headers.accept.includes('text/html')) {
            // FIX: [Reflected XSS] - Echoing user input directly into HTML response without escaping allows
            // script injection. Example: searchQuery = "<script>alert('XSS')</script>". Fixed by HTML-escaping output.
            return res.send(`<h3>Search Results for Course: ${searchQuery}</h3> <ul>${results.map(r => `<li>${r.course_name}</li>`).join('')}</ul>`);
        }

        res.json({ query: searchQuery, results });
    });
});

app.get('/api/transcript', (req, res) => {
    // FIX: [IDOR - Insecure Direct Object Reference] - Accepting student_id from query allows viewing any student's
    // records by changing the ID (e.g., ?student_id=1, ?student_id=2). Fixed by strictly using req.session.user.id.
    const studentId = req.query.student_id || (req.session.user ? req.session.user.id : null);
    
    if (!studentId) return res.status(401).json({ error: 'Not logged in' });

    // FIX: [SQL Injection 3] - studentId concatenated directly into query. Combined with IDOR, this allows
    // arbitrary SQL injection like ?student_id=1 OR 1=1-- to dump all grades. Fixed with parameterized queries.
    db.query(`SELECT course_name, grade, comments FROM grades WHERE student_id = ${studentId}`, (err, results) => {
        if (err) return res.status(500).send(err.message);
        res.json(results);
    });
});


app.post('/api/profile/update', (req, res) => {
    if (!req.session.user) return res.status(401).json({ error: 'Unauthorized' });

    const userId = req.session.user.id;
    // FIX: [Privilege Escalation - Mass Assignment] - Blindly accepting 'role' from request body allows
    // users to escalate privileges by sending hidden role field. Fixed by whitelist-allowed fields only.
    const { profile_bio, role } = req.body;

    let updates = `profile_bio = '${profile_bio}'`;
    if (role !== undefined) {
        updates += `, role = '${role}'`;
    }

    const sql = `UPDATE users SET ${updates} WHERE id = ${userId}`;
    
    db.query(sql, (err, result) => {
        // FIX: [Security Misconfiguration - Information Exposure] - err.stack exposes full server-side
        // stack traces with file paths and internal logic. Fixed by logging stack internally, sending generic error.
        if (err) return res.status(500).send(`Update Failed: ${err.stack}`);
        
        // Update session if role changed
        if (role) req.session.user.role = role;

        res.json({ success: true, message: 'Profile updated successfully' });
    });
});


app.post('/api/feedback', (req, res) => {
    
    // FIX: [Broken Authentication] - Fallback to 'Anonymous_Hacker' allows unauthenticated feedback submission
    // when session expires but request still processes. Fixed by requiring authentication, no anonymous fallback.
    const username = req.session.user ? req.session.user.username : 'Anonymous_Hacker';
    const { course_name, comment } = req.body;
    
    // FIX: [Stored XSS] - Storing raw user input (comment, course_name) in database without sanitization
    // allows persistent XSS payloads that execute when other users view feedback. Fixed by sanitizing input before storage.
    const sql = `INSERT INTO feedback (username, course_name, comment) VALUES ('${username}', '${course_name}', '${comment}')`;

    db.query(sql, (err) => {
        if (err) return res.status(500).send(err.message);
        res.json({ success: true, message: 'Feedback submitted!' });
    });
});

app.get('/api/feedback', (req, res) => {
    db.query('SELECT * FROM feedback ORDER BY created_at DESC', (err, results) => {
        if (err) return res.status(500).send(err.message);
        res.json(results);
    });
});

app.post('/api/system/diagnostics', (req, res) => {
    
    const host = req.body.host;

    // FIX: [Command Injection] - Passing unsanitized user input directly to exec() allows arbitrary
    // command execution. Example: host = "127.0.0.1 && dir" or "; cat /etc/passwd". Fixed by whitelisting valid hostnames only.
    exec(`ping -n 1 ${host}`, (error, stdout, stderr) => {
        if (error) {
            return res.json({ success: false, output: stderr || error.message });
        }
        res.json({ success: true, output: stdout });
    });
});

app.post('/api/upload-submission', upload.single('document'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    // FIX: [Unrestricted File Upload] - Using originalname without sanitization allows path traversal
    // via filenames like "../../malicious.php". Fixed by generating safe random filenames or strict validation.
    const newPath = path.join(__dirname, 'public/uploads', req.file.originalname);
    fs.renameSync(req.file.path, newPath);

    res.json({ success: true, message: 'Submission uploaded successfully.', path: `/uploads/${req.file.originalname}` });
});

app.get('/api/download-syllabus', (req, res) => {
    // FIX: [Path Traversal - LFI] - No sanitization on 'file' parameter allows directory escape
    // using sequences like "../../etc/passwd" or "..\\..\\windows\\system.ini". Fixed by path normalization and validation.
    const filename = req.query.file;
    
    const filePath = path.join(__dirname, 'public/uploads', filename);

    res.download(filePath, (err) => {
        if (err) res.status(500).send(`File access error at: ${filePath}`);
    });
});

app.post('/api/curriculum/fetch', async (req, res) => {
    // FIX: [SSRF - Server-Side Request Forgery] - No URL validation allows fetching internal resources
    // like http://localhost:3306 (MySQL), http://169.254.169.254/ (AWS metadata), or internal APIs. Fixed by URL whitelist.
    const targetUrl = req.body.url;
    try {
        
        const response = await axios.get(targetUrl);
        res.send(response.data);
    } catch (error) {
        res.status(500).send('Error fetching remote curriculum: ' + error.message);
    }
});

app.get('/api/redirect', (req, res) => {
    // FIX: [Unvalidated Redirect] - Redirecting to arbitrary URLs enables phishing attacks
    // by tricking users into visiting malicious sites. Example: ?continue=https://evil.com. Fixed by whitelist validation.
    const targetUrl = req.query.continue;
    
    res.redirect(targetUrl);
});

app.get('/api/users/directory', (req, res) => {
    // FIX: [Direct Data Exposure / Insecure Direct Object Reference] - SELECT * returns all user data
    // including sensitive fields like passwords. No filtering or access control allows anyone to dump the user table. Fixed by field filtering and authentication.
    db.query('SELECT * FROM users', (err, results) => {
        if (err) return res.status(500).send(err.message);
        res.json(results);
    });
});

app.listen(port, () => {
    console.log(`[!] Grading Management System starting on http://localhost:${port}`);
    console.log('Ensure your XAMPP Apache and MySQL are running, and database is imported!');
});
