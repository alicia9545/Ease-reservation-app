// Fills the flights table for the next 14 days and creates an admin user.
// Also adds the last 30 days of flights with a delay and cancellation history, which
// FlightGuard uses for each flight's on-time score in search results.
// Safe to run again: existing flights are skipped, so run it daily to extend the schedule.
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const db = require("./db");

const AIRPORTS = ["ABV", "ENU", "KAN", "LOS", "PHC"];
const ROUTES = { // [minutes, base price in naira]
  "ABV-ENU": [55, 65000], "ABV-KAN": [60, 70000], "ABV-LOS": [75, 85000], "ABV-PHC": [70, 80000],
  "ENU-KAN": [90, 85000], "ENU-LOS": [70, 80000], "ENU-PHC": [40, 55000],
  "KAN-LOS": [100, 95000], "KAN-PHC": [110, 98000], "LOS-PHC": [65, 78000],
};
const SLOTS = [["06:45", 1], ["12:30", 0.92], ["18:15", 1.08]];

function hash(s) { let x = 0; for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x; }

// Pretend history: evening flights wait for late aircraft, so they run late more often,
// and some routes are worse than others. Deterministic, so every team member sees the same data.
const SLOT_DELAY_PCT = [12, 26, 44];
const addMins = (t, m) => new Date(Date.parse(t + ":00Z") + m * 60000).toISOString().slice(0, 16);

function seed(days = 14, pastDays = 30) {
  const insert = db.prepare(`INSERT OR IGNORE INTO flights
    (flight_no, origin, destination, depart_at, arrive_at, price, seats_total, seats_available)
    VALUES (?, ?, ?, ?, ?, ?, 30, ?)`);
  const disrupt = db.prepare(`UPDATE flights SET status = ?, sched_depart_at = depart_at, sched_arrive_at = arrive_at,
    depart_at = ?, arrive_at = ? WHERE id = ?`);
  const lagosNow = Date.now() + 36e5; // Nigeria is UTC+1 all year
  db.transaction(() => {
    for (let i = -pastDays; i < days; i++) {
      const day = new Date(lagosNow + i * 864e5).toISOString().slice(0, 10);
      let pair = 0;
      for (const from of AIRPORTS) for (const to of AIRPORTS) {
        if (from === to) continue;
        const [mins, base] = ROUTES[[from, to].sort().join("-")];
        SLOTS.forEach(([time, mult], k) => {
          const dep = `${day}T${time}`;
          const arr = new Date(Date.parse(dep + ":00Z") + mins * 60000).toISOString().slice(0, 16);
          const taken = 5 + (hash(`${day}-${from}${to}-${k}`) % 14); // pretend some seats are sold
          const r = insert.run(`SB${100 + pair * 10 + k}`, from, to, dep, arr, Math.round((base * mult) / 500) * 500, 30 - taken);
          if (i < 0 && r.changes === 1) { // past flight: give it an operating record
            const roll = hash(`${day}-${from}${to}-${k}-ops`) % 100;
            const routePenalty = hash(from + to) % 12;
            if (roll < 2) disrupt.run("cancelled", dep, arr, r.lastInsertRowid);
            else if (roll < SLOT_DELAY_PCT[k] + routePenalty) {
              const late = 20 + (hash(`${day}-${from}${to}-${k}-min`) % 200);
              disrupt.run("delayed", addMins(dep, late), addMins(arr, late), r.lastInsertRowid);
            }
          }
        });
        pair++;
      }
    }
  })();

  const email = (process.env.ADMIN_EMAIL || "admin@ease.test").toLowerCase();
  if (!db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) {
    const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString("base64url") + "7a";
    db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'admin')")
      .run("Ease Admin", email, bcrypt.hashSync(pw, 10));
    if (!process.env.ADMIN_PASSWORD) console.log(`Admin created: ${email} / ${pw}  (save this now, it is not shown again)`);
  }
}

module.exports = { seed };
if (require.main === module) { seed(); console.log("Flights seeded."); }
