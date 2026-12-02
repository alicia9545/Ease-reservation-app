PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'passenger' CHECK (role IN ('passenger','admin')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS flights (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  flight_no       TEXT NOT NULL,
  origin          TEXT NOT NULL,
  destination     TEXT NOT NULL,
  depart_at       TEXT NOT NULL,            -- local Nigeria time, YYYY-MM-DDTHH:MM
  arrive_at       TEXT NOT NULL,
  price           INTEGER NOT NULL CHECK (price > 0),   -- naira per seat
  seats_total     INTEGER NOT NULL CHECK (seats_total > 0),
  seats_available INTEGER NOT NULL CHECK (seats_available >= 0 AND seats_available <= seats_total),
  -- FlightGuard: live status, and the original timetable once a flight is disrupted
  status          TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','delayed','cancelled')),
  sched_depart_at TEXT,                     -- original departure, set on the first disruption
  sched_arrive_at TEXT,
  CHECK (origin <> destination),
  UNIQUE (flight_no, depart_at)
);
CREATE INDEX IF NOT EXISTS idx_flights_search ON flights (origin, destination, depart_at);

CREATE TABLE IF NOT EXISTS bookings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  reference  TEXT NOT NULL UNIQUE,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  flight_id  INTEGER NOT NULL REFERENCES flights(id),
  seats      INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 9),
  total      INTEGER NOT NULL CHECK (total > 0),
  status     TEXT NOT NULL CHECK (status IN ('pending','confirmed','cancelled','expired')),
  expires_at TEXT,                          -- UTC ISO time; only while pending
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings (user_id, created_at);

CREATE TABLE IF NOT EXISTS passengers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  full_name  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id),
  amount     INTEGER NOT NULL CHECK (amount > 0),
  method     TEXT NOT NULL CHECK (method IN ('Card','Bank transfer')),
  status     TEXT NOT NULL CHECK (status IN ('paid','refunded')),
  paid_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Logged-out tokens, so logout really ends a session
CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti        TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL               -- ms since epoch
);

-- ================= FlightGuard: automatic passenger-rights protection =================
-- One row each time operations report a delay or cancellation for a flight
CREATE TABLE IF NOT EXISTS disruptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  flight_id     INTEGER NOT NULL REFERENCES flights(id),
  kind          TEXT NOT NULL CHECK (kind IN ('delay','cancel')),
  delay_minutes INTEGER NOT NULL DEFAULT 0, -- total delay against the original timetable after this report
  reason        TEXT NOT NULL,
  reported_at   TEXT NOT NULL,              -- local Nigeria time, used for the notice rules
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_disruptions_flight ON disruptions (flight_id);

-- What each passenger booking is owed under Nig.CARs 2023 Part 19, issued automatically
CREATE TABLE IF NOT EXISTS entitlements (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id    INTEGER NOT NULL REFERENCES bookings(id),
  flight_id     INTEGER NOT NULL REFERENCES flights(id),     -- the disrupted flight
  disruption_id INTEGER NOT NULL REFERENCES disruptions(id),
  kind          TEXT NOT NULL CHECK (kind IN ('refreshment','communication','choice','meal','hotel','transport','compensation','refund')),
  title         TEXT NOT NULL,
  rule          TEXT NOT NULL,              -- the regulation that requires it
  amount        INTEGER,                    -- naira; NULL when provided in kind
  code          TEXT NOT NULL UNIQUE,       -- voucher code shown to airport staff
  status        TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','used')),
  issued_at     TEXT NOT NULL DEFAULT (datetime('now')),
  used_at       TEXT,
  UNIQUE (booking_id, flight_id, kind)      -- a longer delay adds new rights, never duplicates
);
CREATE INDEX IF NOT EXISTS idx_entitlements_booking ON entitlements (booking_id);

-- Audit trail when a booking is moved to another flight
CREATE TABLE IF NOT EXISTS booking_changes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id     INTEGER NOT NULL REFERENCES bookings(id),
  from_flight_id INTEGER NOT NULL REFERENCES flights(id),
  to_flight_id   INTEGER NOT NULL REFERENCES flights(id),
  reason         TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- In-app alerts (the place to plug in SMS or email later)
CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  booking_id INTEGER REFERENCES bookings(id),
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, id);
