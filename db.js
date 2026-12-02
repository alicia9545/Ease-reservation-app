const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

const db = new Database(process.env.DB_FILE || path.join(__dirname, "ease.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Databases created before FlightGuard lack the flight status columns: add them first,
// so schema.sql (which may reference them) runs cleanly on old and new databases alike.
const hasFlights = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'flights'").get();
if (hasFlights) {
  const cols = db.prepare("PRAGMA table_info(flights)").all().map((c) => c.name);
  if (!cols.includes("status"))
    db.exec("ALTER TABLE flights ADD COLUMN status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','delayed','cancelled'))");
  if (!cols.includes("sched_depart_at")) db.exec("ALTER TABLE flights ADD COLUMN sched_depart_at TEXT");
  if (!cols.includes("sched_arrive_at")) db.exec("ALTER TABLE flights ADD COLUMN sched_arrive_at TEXT");
}
db.exec(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));

module.exports = db;
