const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT) || 3000;
const TITLES = ["The Basics", "Grids & layout", "Typography", "Color", "Gradients",
  "Shadows", "Buttons", "Forms", "White space", "Personality & words"];
const FILE = path.join(__dirname, "data", "db.json");
const MAX_BODY = 10 * 1024;
let db = { learners: {} };
try {
  db = JSON.parse(fs.readFileSync(FILE, "utf8"));
  if (!db || typeof db.learners !== "object" || !db.learners) db = { learners: {} };
} catch (error) {
  if (error.code !== "ENOENT") console.warn("Could not read saved progress; starting fresh.");
}

const jobs = new Map();
const clients = new Set();
const seen = new Map();

function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const temp = `${FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(db), "utf8");
  fs.renameSync(temp, FILE);
}

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); }
      catch { reject(Object.assign(new Error("invalid JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function getLearner(req, url, res) {
  const id = req.headers["x-learner-id"] || url.searchParams.get("uid");
  if (!id || !/^[\w-]{3,64}$/.test(id)) {
    json(res, 400, { error: "missing learner id" });
    return null;
  }
  const learner = db.learners[id] ||= { done: [], best: 0 };
  if (!Array.isArray(learner.done)) learner.done = [];
  return { id, learner };
}

function broadcast(data) {
  const message = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) client.write(message);
}

function startPlan(learner) {
  const minutes = Math.max(10, Math.min(240, Number(learner.minutes) || 30));
  const todo = TITLES.filter((_, i) => !learner.done.includes(i));
  const perDay = Math.max(1, Math.floor(minutes / 15));
  const id = crypto.randomUUID();
  const job = { status: "running", progress: 0, result: null };
  jobs.set(id, job);
  const timer = setInterval(() => {
    job.progress += 25;
    if (job.progress >= 100) {
      clearInterval(timer);
      const days = [];
      for (let i = 0; i < todo.length; i += perDay)
        days.push({ day: days.length + 1, lessons: todo.slice(i, i + perDay) });
      job.result = { days };
      job.status = "done";
    }
  }, 700);
  setTimeout(() => jobs.delete(id), 10 * 60 * 1000).unref();
  return id;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === "GET" && pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
  }
  if (req.method === "GET" && pathname === "/api/health")
    return json(res, 200, { ok: true });
  if (!pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });

  const identity = getLearner(req, url, res);
  if (!identity) return;
  const { id, learner } = identity;

  if (req.method === "GET" && pathname === "/api/progress")
    return json(res, 200, { done: learner.done });

  if (req.method === "PUT" && /^\/api\/progress\/\d+$/.test(pathname)) {
    const i = Number(pathname.split("/").at(-1));
    if (i < 0 || i >= TITLES.length) return json(res, 400, { error: "bad lesson" });
    let body;
    try { body = await readBody(req); }
    catch (error) { return json(res, error.status || 400, { error: error.message }); }
    const set = new Set(learner.done);
    const had = set.has(i);
    body.done === false ? set.delete(i) : set.add(i);
    learner.done = [...set].sort((a, b) => a - b);
    try { save(); } catch { return json(res, 500, { error: "could not save progress" }); }
    if (!had && set.has(i)) broadcast({ by: id, msg: `Someone just learned “${TITLES[i]}”` });
    return json(res, 200, { done: learner.done });
  }

  if (req.method === "GET" && pathname === "/api/stats") {
    const lessons = TITLES.map(() => 0);
    const all = Object.values(db.learners);
    all.forEach((item) => (item.done || []).forEach((i) => { if (Number.isInteger(i) && lessons[i] !== undefined) lessons[i]++; }));
    return json(res, 200, { learners: all.length, lessons });
  }

  if (req.method === "POST" && pathname === "/api/quiz") {
    const key = req.headers["idempotency-key"];
    if (key && seen.has(key)) return json(res, 200, seen.get(key));
    let body;
    try { body = await readBody(req); }
    catch (error) { return json(res, error.status || 400, { error: error.message }); }
    const score = Math.max(0, Math.min(5, Math.floor(Number(body.score)) || 0));
    learner.best = Math.max(learner.best || 0, score);
    try { save(); } catch { return json(res, 500, { error: "could not save score" }); }
    const result = { best: learner.best };
    if (key) {
      seen.set(key, result);
      if (seen.size > 5000) seen.delete(seen.keys().next().value);
    }
    return json(res, 200, result);
  }

  if (req.method === "POST" && pathname === "/api/study-plan") {
    let body;
    try { body = await readBody(req); }
    catch (error) { return json(res, error.status || 400, { error: error.message }); }
    const jobId = startPlan({ ...learner, minutes: body.minutes });
    return json(res, 202, { jobId });
  }

  const jobMatch = pathname.match(/^\/api\/jobs\/([\w-]+)$/);
  if (req.method === "GET" && jobMatch) {
    const job = jobs.get(jobMatch[1]);
    return job ? json(res, 200, job) : json(res, 404, { error: "unknown job" });
  }

  if (req.method === "GET" && pathname === "/api/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write("retry: 5000\n\n");
    clients.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  return json(res, 404, { error: "not found" });
});

server.listen(PORT, () => console.log(`UI Notebook running at http://localhost:${PORT}`));
