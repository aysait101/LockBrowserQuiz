// Try the site on your own computer without Google login: npm run demo
process.env.DEMO = "1"; process.env.PUBLIC_URL = "http://localhost:3000"; process.env.PORT = "3000";
process.env.ALLOWED_DOMAINS ||= "school.test"; process.env.DB_FILE ||= "demo.db";
await import("./server.js");
