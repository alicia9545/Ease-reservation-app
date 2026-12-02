// FlightGuard: automatic passenger-rights protection for flight delays and cancellations.
//
// The problem: Nigerian domestic flights are delayed or cancelled very often, and the
// passenger rights in the Nigeria Civil Aviation Regulations 2023, Part 19 (refreshments,
// meals, hotel, refund or rebooking, 25% compensation) are rarely claimed, because
// passengers do not know them and airlines do not volunteer them.
//
// The idea: the moment operations report a disruption, Ease works out every passenger's
// rights itself, rebooks them onto the next flight with free seats ("protect first, ask
// later"), issues voucher codes the airport desk can redeem, alerts the passenger, and keeps
// a compliance ledger. Past disruptions also feed an on-time score shown in flight search,
// so passengers can pick the flight most likely to leave on time.
const crypto = require("crypto");
const db = require("./db");
const { HttpError } = require("./errors");

// ---------- the rules (Nig.CARs 2023 Part 19, domestic flights) ----------
// Thresholds come from the regulation. Voucher values are airline policy (Part 19 says
// "refreshments" and "meals" without naming an amount), so set them to your own figures.
const RULES = {
  refreshmentAfterMin: 120,  // delay of 2 hours or more: refreshments, plus free calls, SMS and email
  choiceAfterMin: 180,       // beyond 3 hours: passenger chooses reimbursement or re-routing
  mealAfterMin: 240,         // 4 hours or more: meals
  overnightFromHour: 22,     // new departure between 22:00 and 04:00, or on a later day:
  overnightToHour: 4,        //   hotel accommodation and transport to and from it
  cancelNoticeHours: 24,     // cancellation: compensation unless told at least 24 hours ahead
  compensationRate: 0.25,    // compensation is at least 25% of the fare on domestic flights
  noticeGraceMin: 30,        // the reason for a delay is due within 30 minutes of scheduled departure
  lateAfterMin: 15,          // a flight counts as late in the on-time score after 15 minutes
  rebookWindowHours: 48,     // look this far ahead for a replacement flight
  reliabilityDays: 30,       // the on-time score covers this many past days
};
const VOUCHERS = { refreshment: 3000, meal: 7500 }; // naira per passenger
const REG = "Nig.CARs 2023 Part 19";

// ---------- time helpers (all flight times are Nigeria local time, YYYY-MM-DDTHH:MM) ----------
const nigeriaNow = () => new Date(Date.now() + 36e5).toISOString().slice(0, 16);
const addMin = (t, m) => new Date(Date.parse(t + ":00Z") + m * 6e4).toISOString().slice(0, 16);
const diffMin = (a, b) => Math.round((Date.parse(a + ":00Z") - Date.parse(b + ":00Z")) / 6e4);
const hourOf = (t) => Number(t.slice(11, 13));
const overnight = (newDep, sched) =>
  newDep.slice(0, 10) > sched.slice(0, 10) || hourOf(newDep) >= RULES.overnightFromHour || hourOf(newDep) < RULES.overnightToHour;
const voucherCode = () => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "FG-" + Array.from({ length: 8 }, () => chars[crypto.randomInt(chars.length)]).join("");
};
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const fmtDelay = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? " " + (m % 60) + " min" : ""}` : `${m} min`);

/**
 * Pure rules engine: what a booking is owed for one disruption.
 * kind        'delay' | 'cancel'
 * waitMinutes how long past the original departure the passenger now leaves
 *             (delay length, or the gap to the replacement flight); null if not rebooked
 * newDepartAt the departure the passenger now has (null if not rebooked)
 * schedAt     the original scheduled departure
 * noticeMin   minutes between the report and the original departure
 * seats, fare passengers on the booking, and the booking total in naira
 */
function entitlementsFor({ kind, waitMinutes, newDepartAt, schedAt, noticeMin, seats, fare }) {
  const out = [];
  const add = (k, title, rule, amount = null) => out.push({ kind: k, title, rule, amount });
  const shortNotice = noticeMin < RULES.cancelNoticeHours * 60;
  const waiting = kind === "delay" || shortNotice; // passengers likely already travelling to, or at, the airport

  if (kind === "cancel") {
    add("choice", "Free rebooking or a full refund, your choice", `${REG}: cancelled flight, passenger chooses re-routing or reimbursement`);
    if (shortNotice)
      add("compensation", "Cash compensation, 25% of your fare", `${REG}: domestic cancellation with less than ${RULES.cancelNoticeHours} hours' notice`,
        Math.round(fare * RULES.compensationRate));
  }
  const wait = waitMinutes == null ? 0 : waitMinutes;
  if (waiting && (wait >= RULES.refreshmentAfterMin || (kind === "cancel" && shortNotice))) {
    add("refreshment", `Refreshments for ${plural(seats, "passenger")}`, `${REG}: delay of 2 hours or more, or late cancellation`, VOUCHERS.refreshment * seats);
    add("communication", "Free calls, SMS and email", `${REG}: delay of 2 hours or more, or late cancellation`);
  }
  if (kind === "delay" && wait >= RULES.choiceAfterMin)
    add("choice", "Free rebooking or a full refund, your choice", `${REG}: delay beyond 3 hours, passenger chooses reimbursement or re-routing`);
  if (waiting && wait >= RULES.mealAfterMin)
    add("meal", `Meals for ${plural(seats, "passenger")}`, `${REG}: delay of 4 hours or more`, VOUCHERS.meal * seats);
  if (waiting && newDepartAt && wait >= RULES.refreshmentAfterMin && overnight(newDepartAt, schedAt)) {
    add("hotel", "Hotel room for the night", `${REG}: new departure between 22:00 and 04:00, or the next day`);
    add("transport", "Transport to and from the hotel", `${REG}: new departure between 22:00 and 04:00, or the next day`);
  }
  return out;
}

// ---------- database work ----------
const issue = (bookingId, flightId, disruptionId, e) => {
  const used = e.kind === "refund"; // refunds are paid at once, nothing to redeem
  return db.prepare(`INSERT OR IGNORE INTO entitlements (booking_id, flight_id, disruption_id, kind, title, rule, amount, code, status, used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(bookingId, flightId, disruptionId, e.kind, e.title, e.rule, e.amount, voucherCode(), used ? "used" : "issued", used ? new Date().toISOString() : null)
    .changes === 1;
};
const notify = (userId, bookingId, title, body) =>
  db.prepare("INSERT INTO notifications (user_id, booking_id, title, body) VALUES (?, ?, ?, ?)").run(userId, bookingId, title, body);
const moveBooking = (bookingId, from, to, reason) => {
  db.prepare("UPDATE bookings SET flight_id = ? WHERE id = ?").run(to, bookingId);
  db.prepare("INSERT INTO booking_changes (booking_id, from_flight_id, to_flight_id, reason) VALUES (?, ?, ?, ?)").run(bookingId, from, to, reason);
};
const takeSeats = (flightId, n) =>
  db.prepare("UPDATE flights SET seats_available = seats_available - ? WHERE id = ? AND status <> 'cancelled' AND seats_available >= ?").run(n, flightId, n).changes === 1;

// Next flight on the same route that can carry the whole booking.
function findAlternative(flight, schedAt, seats, now) {
  return db.prepare(`SELECT * FROM flights
    WHERE origin = ? AND destination = ? AND id <> ? AND status <> 'cancelled'
      AND depart_at > ? AND depart_at >= ? AND depart_at <= ? AND seats_available >= ?
    ORDER BY depart_at LIMIT 1`)
    .get(flight.origin, flight.destination, flight.id, addMin(now, 60), addMin(schedAt, -120), addMin(schedAt, RULES.rebookWindowHours * 60), seats);
}

/**
 * Operations report a delay or cancellation. Everything happens in one transaction:
 * the flight is updated, every booking is protected, rights are issued and passengers alerted.
 */
const applyDisruption = db.transaction((flightId, { kind, minutes, reason }) => {
  const now = nigeriaNow();
  const flight = db.prepare("SELECT * FROM flights WHERE id = ?").get(flightId);
  if (!flight) throw new HttpError(404, "Flight not found.");
  if (flight.status === "cancelled") throw new HttpError(409, "This flight is already cancelled.");
  if (flight.depart_at <= now) throw new HttpError(409, "This flight has already departed.");
  const schedAt = flight.sched_depart_at || flight.depart_at;
  const schedArr = flight.sched_arrive_at || flight.arrive_at;
  const noticeMin = diffMin(schedAt, now);

  let totalDelay = 0;
  if (kind === "delay") {
    const newDep = addMin(flight.depart_at, minutes);
    totalDelay = diffMin(newDep, schedAt);
    try {
      db.prepare(`UPDATE flights SET status = 'delayed', sched_depart_at = ?, sched_arrive_at = ?, depart_at = ?, arrive_at = ? WHERE id = ?`)
        .run(schedAt, schedArr, newDep, addMin(flight.arrive_at, minutes), flight.id);
    } catch (e) {
      if (String(e.code).startsWith("SQLITE_CONSTRAINT")) throw new HttpError(409, "That delay clashes with another departure of the same flight number.");
      throw e;
    }
  } else {
    db.prepare("UPDATE flights SET status = 'cancelled', sched_depart_at = ?, sched_arrive_at = ?, seats_available = 0 WHERE id = ?")
      .run(schedAt, schedArr, flight.id);
  }
  const d = db.prepare("INSERT INTO disruptions (flight_id, kind, delay_minutes, reason, reported_at) VALUES (?, ?, ?, ?, ?)")
    .run(flight.id, kind, totalDelay, reason, now);
  const disruptionId = Number(d.lastInsertRowid);

  const summary = { disruptionId, kind, delayMinutes: totalDelay, noticeMinutes: noticeMin, bookings: 0, rerouted: 0, refunded: 0, holdsReleased: 0, entitlementsIssued: 0, compensation: 0 };
  const bookings = db.prepare("SELECT * FROM bookings WHERE flight_id = ? AND status IN ('pending','confirmed') ORDER BY created_at, id").all(flight.id);
  const label = `${flight.flight_no} ${flight.origin} to ${flight.destination}`;

  for (const b of bookings) {
    summary.bookings++;
    if (b.status === "pending") { // unpaid holds: nothing is owed yet, just tell them
      if (kind === "cancel") {
        db.prepare("UPDATE bookings SET status = 'cancelled', expires_at = NULL WHERE id = ?").run(b.id);
        summary.holdsReleased++;
        notify(b.user_id, b.id, `${label} is cancelled`, `Your unpaid hold ${b.reference} was released, so you have not been charged. Reason given: ${reason}. Search again to book another flight.`);
      } else {
        notify(b.user_id, b.id, `${label} is delayed ${fmtDelay(totalDelay)}`, `New departure ${addMin(flight.depart_at, minutes).slice(11)}. Reason given: ${reason}. Your hold ${b.reference} is still waiting for payment.`);
      }
      continue;
    }

    let rights, body;
    if (kind === "delay") {
      const newDep = addMin(flight.depart_at, minutes);
      rights = entitlementsFor({ kind, waitMinutes: totalDelay, newDepartAt: newDep, schedAt, noticeMin, seats: b.seats, fare: b.total });
      body = `New departure ${newDep.slice(0, 10) === schedAt.slice(0, 10) ? newDep.slice(11) : newDep.replace("T", " ")}. Reason given: ${reason}.`;
    } else {
      const alt = findAlternative(flight, schedAt, b.seats, now);
      if (alt && takeSeats(alt.id, b.seats)) {
        moveBooking(b.id, flight.id, alt.id, `Automatic rebooking: ${flight.flight_no} cancelled`);
        summary.rerouted++;
        rights = entitlementsFor({ kind, waitMinutes: diffMin(alt.depart_at, schedAt), newDepartAt: alt.depart_at, schedAt, noticeMin, seats: b.seats, fare: b.total });
        body = `We have already moved you to ${alt.flight_no}, departing ${alt.depart_at.replace("T", " ")}, at no cost. Prefer a refund or another flight? Choose in My trips. Reason given: ${reason}.`;
      } else { // no seats anywhere soon: refund in full straight away
        db.prepare("UPDATE bookings SET status = 'cancelled', expires_at = NULL WHERE id = ?").run(b.id);
        db.prepare("UPDATE payments SET status = 'refunded' WHERE booking_id = ? AND status = 'paid'").run(b.id);
        summary.refunded++;
        rights = entitlementsFor({ kind, waitMinutes: null, newDepartAt: null, schedAt, noticeMin, seats: b.seats, fare: b.total })
          .filter((e) => e.kind !== "choice");
        rights.unshift({ kind: "refund", title: "Full refund of your fare", rule: `${REG}: reimbursement when no re-routing is available`, amount: b.total });
        body = `No replacement flight had enough seats in the next ${RULES.rebookWindowHours} hours, so your ${b.total.toLocaleString("en-NG")} naira fare has been refunded in full. Reason given: ${reason}.`;
      }
    }
    for (const e of rights) {
      if (issue(b.id, flight.id, disruptionId, e)) {
        summary.entitlementsIssued++;
        if (e.kind === "compensation") summary.compensation += e.amount;
      }
    }
    const owed = rights.filter((e) => e.kind !== "refund").map((e) => e.title.toLowerCase());
    notify(b.user_id, b.id,
      kind === "delay" ? `${label} is delayed ${fmtDelay(totalDelay)}` : `${label} is cancelled`,
      body + (owed.length ? ` Under ${REG} you are owed: ${owed.join("; ")}. Your voucher codes are in My trips.` : ""));
  }
  return summary;
});

// Passenger uses their free rebooking right (long delay or cancellation): no fare difference charged.
const rebook = db.transaction((userId, bookingId, newFlightId) => {
  const now = nigeriaNow();
  const b = db.prepare("SELECT * FROM bookings WHERE id = ? AND user_id = ?").get(bookingId, userId);
  if (!b) throw new HttpError(404, "Booking not found.");
  if (b.status !== "confirmed") throw new HttpError(409, "Only confirmed bookings can be moved.");
  const right = db.prepare("SELECT * FROM entitlements WHERE booking_id = ? AND kind = 'choice' AND status = 'issued'").get(b.id);
  if (!right) throw new HttpError(403, "Free flight changes open up after a delay of over 3 hours or a cancellation.");
  const from = db.prepare("SELECT * FROM flights WHERE id = ?").get(b.flight_id);
  const to = db.prepare("SELECT * FROM flights WHERE id = ?").get(newFlightId);
  if (!to || to.status === "cancelled") throw new HttpError(404, "Flight not found.");
  if (to.id === from.id) throw new HttpError(409, "You are already on this flight.");
  if (to.origin !== from.origin || to.destination !== from.destination) throw new HttpError(409, "Choose a flight on the same route.");
  if (to.depart_at <= addMin(now, 60)) throw new HttpError(409, "Choose a flight leaving at least an hour from now.");
  if (!takeSeats(to.id, b.seats)) throw new HttpError(409, "Not enough seats left on that flight.");
  if (from.status !== "cancelled")
    db.prepare("UPDATE flights SET seats_available = seats_available + ? WHERE id = ?").run(b.seats, from.id);
  moveBooking(b.id, from.id, to.id, "Passenger chose another flight (free under " + REG + ")");
  db.prepare("UPDATE entitlements SET status = 'used', used_at = ? WHERE id = ?").run(new Date().toISOString(), right.id);
  notify(userId, b.id, `Moved to ${to.flight_no}`, `Booking ${b.reference} now departs ${to.depart_at.replace("T", " ")}. No extra charge.`);
});

// Airport desk redeems a voucher code (refreshment, meal, hotel, transport, compensation).
const redeem = db.transaction((code) => {
  const e = db.prepare("SELECT * FROM entitlements WHERE code = ?").get(code);
  if (!e) throw new HttpError(404, "Voucher not found.");
  if (e.kind === "choice") throw new HttpError(400, "The passenger makes this choice in the app.");
  if (e.status === "used") throw new HttpError(409, "This voucher was already used.");
  db.prepare("UPDATE entitlements SET status = 'used', used_at = ? WHERE id = ?").run(new Date().toISOString(), e.id);
  return e;
});

// On-time score per flight number over the last 30 days, from the flights' own history.
function reliability(origin, destination) {
  const now = nigeriaNow();
  const rows = db.prepare(`SELECT flight_no, status, depart_at, COALESCE(sched_depart_at, depart_at) AS sched
    FROM flights WHERE origin = ? AND destination = ?
      AND COALESCE(sched_depart_at, depart_at) >= ? AND COALESCE(sched_depart_at, depart_at) < ?`)
    .all(origin, destination, addMin(now, -RULES.reliabilityDays * 1440), now);
  const by = {};
  for (const r of rows) {
    const s = (by[r.flight_no] ||= { flights: 0, late: 0, cancelled: 0, lateMinutes: 0 });
    s.flights++;
    const delay = diffMin(r.depart_at, r.sched);
    if (r.status === "cancelled") s.cancelled++;
    else if (delay > RULES.lateAfterMin) { s.late++; s.lateMinutes += delay; }
  }
  const out = {};
  for (const [no, s] of Object.entries(by)) {
    const onTime = s.flights - s.late - s.cancelled;
    const pct = Math.round((onTime / s.flights) * 100);
    out[no] = {
      onTimePct: pct, flights: s.flights, late: s.late, cancelled: s.cancelled,
      avgDelayMin: s.late ? Math.round(s.lateMinutes / s.late) : 0,
      label: pct >= 80 ? "Usually on time" : pct >= 60 ? "Often delayed" : "Frequently delayed",
    };
  }
  return out;
}

// What a booking shows the passenger: disruption, rights and change history.
function bookingProtection(booking) {
  const ents = db.prepare(`SELECT e.kind, e.title, e.rule, e.amount, e.code, e.status, e.issued_at AS issuedAt, e.used_at AS usedAt, f.flight_no AS flightNo
    FROM entitlements e JOIN flights f ON f.id = e.flight_id WHERE e.booking_id = ? ORDER BY e.id`).all(booking.id);
  const changes = db.prepare(`SELECT c.reason, c.created_at AS at, f1.flight_no AS fromFlight, f2.flight_no AS toFlight, f2.depart_at AS toDepartAt
    FROM booking_changes c JOIN flights f1 ON f1.id = c.from_flight_id JOIN flights f2 ON f2.id = c.to_flight_id
    WHERE c.booking_id = ? ORDER BY c.id`).all(booking.id);
  const last = db.prepare("SELECT kind, reason, delay_minutes AS delayMinutes, reported_at AS reportedAt FROM disruptions WHERE flight_id = ? ORDER BY id DESC LIMIT 1").get(booking.flight_id);
  return {
    disruption: last || null,
    canChangeFree: booking.status === "confirmed" && ents.some((e) => e.kind === "choice" && e.status === "issued"),
    entitlements: ents,
    changes,
  };
}

// Compliance ledger: did every disrupted passenger get what Part 19 requires?
function complianceLedger(limit = 100) {
  const rows = db.prepare(`SELECT d.id, d.kind, d.delay_minutes AS delayMinutes, d.reason, d.reported_at AS reportedAt,
      f.flight_no AS flightNo, f.origin, f.destination, f.sched_depart_at AS schedDepartAt
    FROM disruptions d JOIN flights f ON f.id = d.flight_id ORDER BY d.id DESC LIMIT ?`).all(limit);
  return rows.map((r) => {
    const ents = db.prepare("SELECT kind, status, amount FROM entitlements WHERE disruption_id = ?").all(r.id);
    const noticeMin = diffMin(r.schedDepartAt, r.reportedAt);
    return {
      ...r,
      noticeMinutes: noticeMin,
      noticeOnTime: noticeMin >= -RULES.noticeGraceMin,
      passengersBookings: new Set(db.prepare("SELECT booking_id FROM entitlements WHERE disruption_id = ?").all(r.id).map((x) => x.booking_id)).size,
      issued: ents.length,
      used: ents.filter((e) => e.status === "used").length,
      outstanding: ents.filter((e) => e.status === "issued" && e.kind !== "choice").length,
      compensationOwed: ents.filter((e) => e.kind === "compensation").reduce((s, e) => s + e.amount, 0),
      compensationPaid: ents.filter((e) => e.kind === "compensation" && e.status === "used").reduce((s, e) => s + e.amount, 0),
    };
  });
}

module.exports = {
  RULES, VOUCHERS, REG, nigeriaNow, addMin, diffMin,
  entitlementsFor, applyDisruption, rebook, redeem, reliability, bookingProtection, complianceLedger,
};
