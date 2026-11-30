// Vitest setup (see vitest.config.mjs). Every supertest request starts and
// stops its own tiny HTTP server, and Node keeps client sockets alive by
// default, so under parallel test files a pooled socket can outlive the server
// it was opened to and a request lands on the wrong server or gets reset.
// Turning keep-alive off for the test client makes each request self-contained.
import http from 'node:http';
import https from 'node:https';

// aa-71 sessions in memory here, the MySQL store is tested in session-store.test.js
process.env.SESSION_STORE = 'memory';

// mail never leaves a test run, even if .env has real SMTP settings
process.env.MAIL_TRANSPORT = 'console';

http.globalAgent = new http.Agent({ keepAlive: false });
https.globalAgent = new https.Agent({ keepAlive: false });
