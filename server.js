const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const db = require("./db");
const { HttpError } = require("./errors");
const guard = require("./guard"); // FlightGuard: passenger-rights protection for delays and cancellations

const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");
if (!process.env.JWT_SECRET) console.warn("JWT_SECRET is not set: using a temporary secret, so sessions end on restart.");
const HOLD_MINUTES = 15;                       // unpaid bookings keep their seats this long
const METHODS = ["Card", "Bank transfer"];
const DUMMY_HASH = bcrypt.hashSync("dummy-password-1", 10); // keeps login timing the same for unknown emails

const { nigeriaNow } = guard;
const cleanName = (s) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ") : "");
const okName = (s) => s.length >= 2 && s.length <= 80;
const isEmail = (s) => typeof s === "string" && s.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const isId = (n) => Number.isInteger(n) && n > 0;

const app = express();
app.disable("x-powered-by");
app.use(cors({ origin: process.env.CORS_ORIGIN || true }));
app.use(express.json({ limit: "10kb" }));
app.use((req, res, next) => { res.set("X-Content-Type-Options", "nosniff"); next(); });

// ---------- seat holds ----------
const releaseExpired = db.transaction(() => {
  const rows = db.prepare("SELECT id, flight_id, seats FROM bookings WHERE status = 'pending' AND expires_at < ?")
    .all(new Date().toISOString());
  for (const b of rows) {
    db.prepare("UPDATE flights SET seats_available = seats_available + ? WHERE id = ?").run(b.seats, b.flight_id);
    db.prepare("UPDATE bookings SET status = 'expired' WHERE id = ?").run(b.id);
  }
  db.prepare("DELETE FROM revoked_tokens WHERE expires_at < ?").run(Date.now());
});

// ---------- auth ----------
const fails = new Map(); // simple brute-force guard, per IP
const limited = (ip) => {
  const f = fails.get(ip);
  if (f && Date.now() >= f.until) { fails.delete(ip); return false; }
  return !!f && f.n >= 10;
};
const noteFail = (ip) => { const f = fails.get(ip) || { n: 0 }; f.n++; f.until = Date.now() + 15 * 60e3; fails.set(ip, f); };

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) throw new HttpError(401, "Log in to continue.");
  let p;
  try { p = jwt.verify(h.slice(7), SECRET); } catch { throw new HttpError(401, "Your session has expired. Log in again."); }
  if (db.prepare("SELECT 1 FROM revoked_tokens WHERE jti = ?").get(p.jti)) throw new HttpError(401, "You are logged out. Log in again.");
  const user = db.prepare("SELECT id, name, email, role FROM users WHERE id = ?").get(Number(p.sub));
  if (!user) throw new HttpError(401, "Account not found.");
  req.user = user; req.token = p;
  next();
}
function adminOnly(req, res, next) {
  if (req.user.role !== "admin") throw new HttpError(403, "Admins only.");
  next();
}

app.use(express.static(path.join(__dirname, "public"))); // serves the web app at /

app.get("/api/health", (req, res) => res.json({ ok: true }));

app.post("/api/auth/register", (req, res) => {
  const name = cleanName(req.body.name);
  const email = String(req.body.email || "").trim().toLowerCase();
  const pw = req.body.password;
  if (!okName(name)) throw new HttpError(400, "Enter your full name (2 to 80 characters).");
  if (!isEmail(email)) throw new HttpError(400, "Enter a valid email address.");
  if (typeof pw !== "string" || pw.length < 8 || pw.length > 72 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw))
    throw new HttpError(400, "Use a password of 8 to 72 characters with letters and numbers.");
  try {
    const r = db.prepare("INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)")
      .run(name, email, bcrypt.hashSync(pw, 10));
    res.status(201).json({ id: Number(r.lastInsertRowid), name, email });
  } catch (e) {
    if (String(e.code).startsWith("SQLITE_CONSTRAINT")) throw new HttpError(409, "That email already has an account.");
    throw e;
  }
});

app.post("/api/auth/login", (req, res) => {
  if (limited(req.ip)) throw new HttpError(429, "Too many failed attempts. Try again in 15 minutes.");
  const email = String(req.body.email || "").trim().toLowerCase();
  const u = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  const ok = bcrypt.compareSync(String(req.body.password || ""), u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) { noteFail(req.ip); throw new HttpError(401, "Email or password is incorrect."); }
  fails.delete(req.ip);
  const token = jwt.sign({ role: u.role }, SECRET, { subject: String(u.id), jwtid: crypto.randomUUID(), expiresIn: "2h" });
  res.json({ token, user: { id: u.id, name: u.name, email: u.email, role: u.role } });
});

app.post("/api/auth/logout", auth, (req, res) => {
  db.prepare("INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)").run(req.token.jti, req.token.exp * 1000);
  res.json({ ok: true });
});

// ---------- flights ----------
app.get("/api/flights", (req, res) => {
  const { from, to, date } = req.query;
  if (!/^[A-Z]{3}$/.test(from || "") || !/^[A-Z]{3}$/.test(to || "")) throw new HttpError(400, "Use three-letter airport codes for from and to, for example ABV.");
  if (from === to) throw new HttpError(400, "Choose different departure and arrival airports.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) throw new HttpError(400, "Use a date in the form YYYY-MM-DD.");
  releaseExpired();
  const rows = db.prepare(`SELECT id, flight_no AS flightNo, origin, destination, depart_at AS departAt,
      arrive_at AS arriveAt, price, seats_available AS seatsAvailable, status, sched_depart_at AS scheduledDepartAt
    FROM flights WHERE origin = ? AND destination = ? AND substr(COALESCE(sched_depart_at, depart_at), 1, 10) = ?
      AND depart_at > ? AND status <> 'cancelled'
    ORDER BY depart_at`).all(from, to, date, nigeriaNow());
  const score = guard.reliability(from, to); // on-time record of each flight number, last 30 days
  res.json(rows.map((r) => ({
    ...r,
    delayMinutes: r.scheduledDepartAt ? guard.diffMin(r.departAt, r.scheduledDepartAt) : 0,
    reliability: score[r.flightNo] || null,
  })));
});

// ---------- bookings ----------
const SELECT_BOOKING = `SELECT b.*, f.flight_no, f.origin, f.destination, f.depart_at, f.arrive_at,
    f.status AS flight_status, f.sched_depart_at
  FROM bookings b JOIN flights f ON f.id = b.flight_id`;
const shape = (b) => ({
  id: b.id, reference: b.reference, status: b.status, seats: b.seats, total: b.total,
  holdExpiresAt: b.status === "pending" ? b.expires_at : null, createdAt: b.created_at,
  flight: { id: b.flight_id, flightNo: b.flight_no, origin: b.origin, destination: b.destination, departAt: b.depart_at, arriveAt: b.arrive_at,
    status: b.flight_status, scheduledDepartAt: b.sched_depart_at || b.depart_at },
  passengers: db.prepare("SELECT full_name FROM passengers WHERE booking_id = ? ORDER BY id").all(b.id).map((p) => p.full_name),
  protection: guard.bookingProtection(b),
});
function newReference() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (;;) {
    const ref = Array.from({ length: 6 }, () => chars[crypto.randomInt(chars.length)]).join("");
    if (!db.prepare("SELECT 1 FROM bookings WHERE reference = ?").get(ref)) return ref;
  }
}

// Reserve seats and create a pending booking in ONE transaction, so two people can never take the same seat.
const createBooking = db.transaction((userId, flightId, names) => {
  const flight = db.prepare("SELECT * FROM flights WHERE id = ?").get(flightId);
  if (!flight || flight.status === "cancelled") throw new HttpError(404, "Flight not found.");
  if (flight.depart_at <= nigeriaNow()) throw new HttpError(409, "This flight has already departed.");
  const taken = db.prepare("UPDATE flights SET seats_available = seats_available - ? WHERE id = ? AND seats_available >= ?")
    .run(names.length, flightId, names.length);
  if (taken.changes === 0) throw new HttpError(409, "Not enough seats left on this flight.");
  const expires = new Date(Date.now() + HOLD_MINUTES * 60e3).toISOString();
  const r = db.prepare("INSERT INTO bookings (reference, user_id, flight_id, seats, total, status, expires_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
    .run(newReference(), userId, flightId, names.length, flight.price * names.length, expires);
  const ins = db.prepare("INSERT INTO passengers (booking_id, full_name) VALUES (?, ?)");
  names.forEach((n) => ins.run(r.lastInsertRowid, n));
  return Number(r.lastInsertRowid);
});

app.post("/api/bookings", auth, (req, res) => {
  const flightId = Number(req.body.flightId);
  const names = Array.isArray(req.body.passengers) ? req.body.passengers.map(cleanName) : [];
  if (!isId(flightId)) throw new HttpError(400, "Choose a flight to book.");
  if (names.length < 1 || names.length > 9) throw new HttpError(400, "Add between 1 and 9 passengers.");
  if (names.some((n) => !okName(n))) throw new HttpError(400, "Enter each passenger’s full name.");
  releaseExpired();
  const id = createBooking(req.user.id, flightId, names);
  res.status(201).json(shape(db.prepare(SELECT_BOOKING + " WHERE b.id = ?").get(id)));
});

app.get("/api/bookings", auth, (req, res) => {
  releaseExpired();
  res.json(db.prepare(SELECT_BOOKING + " WHERE b.user_id = ? ORDER BY b.id DESC").all(req.user.id).map(shape));
});

const pay = db.transaction((userId, bookingId, method) => {
  const b = db.prepare("SELECT * FROM bookings WHERE id = ? AND user_id = ?").get(bookingId, userId);
  if (!b) throw new HttpError(404, "Booking not found.");
  if (b.status === "expired") throw new HttpError(409, "The seat hold ran out. Search again to rebook.");
  if (b.status !== "pending") throw new HttpError(409, "This booking is not waiting for payment.");
  db.prepare("INSERT INTO payments (booking_id, amount, method, status) VALUES (?, ?, ?, 'paid')").run(b.id, b.total, method); // simulated
  db.prepare("UPDATE bookings SET status = 'confirmed', expires_at = NULL WHERE id = ?").run(b.id);
});

app.post("/api/payments", auth, (req, res) => {
  const bookingId = Number(req.body.bookingId);
  if (!isId(bookingId)) throw new HttpError(400, "Choose a booking to pay for.");
  if (!METHODS.includes(req.body.method)) throw new HttpError(400, "Choose Card or Bank transfer.");
  releaseExpired();
  pay(req.user.id, bookingId, req.body.method);
  res.status(201).json(shape(db.prepare(SELECT_BOOKING + " WHERE b.id = ?").get(bookingId)));
});

const cancel = db.transaction((userId, bookingId) => {
  const b = db.prepare(SELECT_BOOKING + " WHERE b.id = ? AND b.user_id = ?").get(bookingId, userId);
  if (!b) throw new HttpError(404, "Booking not found.");
  if (b.status !== "pending" && b.status !== "confirmed") throw new HttpError(409, "This booking can no longer be cancelled.");
  if (b.depart_at <= nigeriaNow()) throw new HttpError(409, "This flight has already departed.");
  if (b.flight_status !== "cancelled")
    db.prepare("UPDATE flights SET seats_available = seats_available + ? WHERE id = ?").run(b.seats, b.flight_id);
  db.prepare("UPDATE bookings SET status = 'cancelled', expires_at = NULL WHERE id = ?").run(b.id);
  // FlightGuard: taking the refund uses up the "rebook or refund" choice
  db.prepare("UPDATE entitlements SET status = 'used', used_at = ? WHERE booking_id = ? AND kind = 'choice' AND status = 'issued'").run(new Date().toISOString(), b.id);
  const paid = db.prepare("UPDATE payments SET status = 'refunded' WHERE booking_id = ? AND status = 'paid'").run(b.id);
  return paid.changes ? b.total : 0;
});

app.delete("/api/bookings/:id", auth, (req, res) => {
  const id = Number(req.params.id);
  if (!isId(id)) throw new HttpError(404, "Booking not found.");
  const refund = cancel(req.user.id, id);
  res.json({ booking: shape(db.prepare(SELECT_BOOKING + " WHERE b.id = ?").get(id)), refund });
});

// ---------- FlightGuard: passenger side ----------
// The rules, so the app can explain them from a single source
app.get("/api/rights", (req, res) => res.json({ regulation: guard.REG, rules: guard.RULES, vouchers: guard.VOUCHERS }));

// Use the free rebooking right after a long delay or a cancellation
app.post("/api/bookings/:id/rebook", auth, (req, res) => {
  const id = Number(req.params.id), flightId = Number(req.body.flightId);
  if (!isId(id)) throw new HttpError(404, "Booking not found.");
  if (!isId(flightId)) throw new HttpError(400, "Choose a flight to move to.");
  guard.rebook(req.user.id, id, flightId);
  res.json(shape(db.prepare(SELECT_BOOKING + " WHERE b.id = ?").get(id)));
});

// Replacement flights on the same route for a disrupted booking, with their on-time score
app.get("/api/bookings/:id/alternatives", auth, (req, res) => {
  const id = Number(req.params.id);
  const b = isId(id) && db.prepare(SELECT_BOOKING + " WHERE b.id = ? AND b.user_id = ?").get(id, req.user.id);
  if (!b) throw new HttpError(404, "Booking not found.");
  const now = nigeriaNow(), sched = b.sched_depart_at || b.depart_at;
  const rows = db.prepare(`SELECT id, flight_no AS flightNo, depart_at AS departAt, arrive_at AS arriveAt, seats_available AS seatsAvailable, status
    FROM flights WHERE origin = ? AND destination = ? AND id <> ? AND status <> 'cancelled'
      AND depart_at > ? AND depart_at <= ? AND seats_available >= ? ORDER BY depart_at LIMIT 8`)
    .all(b.origin, b.destination, b.flight_id, guard.addMin(now, 60), guard.addMin(sched, guard.RULES.rebookWindowHours * 60), b.seats);
  const score = guard.reliability(b.origin, b.destination);
  res.json(rows.map((r) => ({ ...r, reliability: score[r.flightNo] || null })));
});

app.get("/api/notifications", auth, (req, res) => {
  res.json(db.prepare(`SELECT id, booking_id AS bookingId, title, body, created_at AS createdAt, read_at AS readAt
    FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50`).all(req.user.id));
});
app.post("/api/notifications/read", auth, (req, res) => {
  db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL").run(req.user.id);
  res.json({ ok: true });
});

// ---------- admin ----------
app.post("/api/admin/flights", auth, adminOnly, (req, res) => {
  const { flightNo, origin, destination, departAt, arriveAt } = req.body;
  const price = Number(req.body.price), seats = Number(req.body.seats);
  const when = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
  if (!/^[A-Z0-9]{3,8}$/.test(flightNo || "")) throw new HttpError(400, "Flight number must be 3 to 8 capital letters or digits.");
  if (!/^[A-Z]{3}$/.test(origin || "") || !/^[A-Z]{3}$/.test(destination || "") || origin === destination)
    throw new HttpError(400, "Use two different three-letter airport codes.");
  if (!when.test(departAt || "") || !when.test(arriveAt || "") || arriveAt <= departAt)
    throw new HttpError(400, "Use times like 2026-12-01T08:30, with arrival after departure.");
  if (!Number.isInteger(price) || price <= 0) throw new HttpError(400, "Price must be a whole number of naira above 0.");
  if (!Number.isInteger(seats) || seats < 1 || seats > 500) throw new HttpError(400, "Seats must be between 1 and 500.");
  try {
    const r = db.prepare("INSERT INTO flights (flight_no, origin, destination, depart_at, arrive_at, price, seats_total, seats_available) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(flightNo, origin, destination, departAt, arriveAt, price, seats, seats);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  } catch (e) {
    if (String(e.code).startsWith("SQLITE_CONSTRAINT")) throw new HttpError(409, "That flight number already departs at that time.");
    throw e;
  }
});

app.get("/api/admin/bookings", auth, adminOnly, (req, res) => {
  res.json(db.prepare(SELECT_BOOKING + " ORDER BY b.id DESC LIMIT 200").all().map(shape));
});

// ---------- FlightGuard: operations side ----------
// Departures for one day with how many passengers are booked, for the operations screen
app.get("/api/admin/flights", auth, adminOnly, (req, res) => {
  const date = String(req.query.date || nigeriaNow().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Use a date in the form YYYY-MM-DD.");
  res.json(db.prepare(`SELECT f.id, f.flight_no AS flightNo, f.origin, f.destination, f.depart_at AS departAt, f.status,
      COALESCE(f.sched_depart_at, f.depart_at) AS scheduledDepartAt, f.seats_total - f.seats_available AS seatsSold,
      (SELECT COALESCE(SUM(seats), 0) FROM bookings b WHERE b.flight_id = f.id AND b.status = 'confirmed') AS passengers
    FROM flights f WHERE substr(COALESCE(f.sched_depart_at, f.depart_at), 1, 10) = ? ORDER BY COALESCE(f.sched_depart_at, f.depart_at), f.flight_no`).all(date));
});

// Report a delay or cancellation; FlightGuard protects every passenger in the same transaction
app.post("/api/admin/flights/:id/disruptions", auth, adminOnly, (req, res) => {
  const id = Number(req.params.id);
  const kind = req.body.kind, minutes = Number(req.body.minutes), reason = cleanName(req.body.reason);
  if (!isId(id)) throw new HttpError(404, "Flight not found.");
  if (kind !== "delay" && kind !== "cancel") throw new HttpError(400, "Kind must be delay or cancel.");
  if (kind === "delay" && (!Number.isInteger(minutes) || minutes < 15 || minutes > 720))
    throw new HttpError(400, "Delay must be a whole number of minutes from 15 to 720.");
  if (reason.length < 3 || reason.length > 200) throw new HttpError(400, "Give passengers the reason (3 to 200 characters), as Part 19 requires.");
  releaseExpired();
  res.status(201).json(guard.applyDisruption(id, { kind, minutes, reason }));
});

// Compliance ledger: what was owed for each disruption, what has been delivered
app.get("/api/admin/disruptions", auth, adminOnly, (req, res) => res.json(guard.complianceLedger()));

// Airport desk redeems a voucher code
app.post("/api/admin/entitlements/redeem", auth, adminOnly, (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  if (!/^FG-[A-Z0-9]{8}$/.test(code)) throw new HttpError(400, "Enter a voucher code like FG-AB12CD34.");
  const e = guard.redeem(code);
  res.json({ code: e.code, kind: e.kind, title: e.title, amount: e.amount, status: "used" });
});

// ---------- errors ----------
app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === "entity.parse.failed" || err.type === "entity.too.large") return res.status(400).json({ error: "Invalid request body." });
  console.error(err);
  res.status(500).json({ error: "Something went wrong on our side. Try again." });
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`Ease API on http://localhost:${port}`));
  setInterval(releaseExpired, 60e3).unref();
}
module.exports = { app, releaseExpired };
