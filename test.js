// Smoke test: runs the whole passenger journey against an in-memory database.  npm test
process.env.DB_FILE = ":memory:";
process.env.JWT_SECRET = "test-secret";
process.env.ADMIN_PASSWORD = "AdminPass123";
const assert = require("node:assert/strict");
const { app } = require("./server");
const { seed } = require("./seed");
seed(3);

const server = app.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, body, token) => {
    const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const date = new Date(Date.now() + 36e5 + 864e5).toISOString().slice(0, 10);
  let n = 0;
  const t = (name) => console.log(`ok ${++n} ${name}`);
  try {
    assert.equal((await call("POST", "/auth/register", { name: "Ada Obi", email: "ada@test.com", password: "Passw0rdx" })).status, 201); t("register");
    assert.equal((await call("POST", "/auth/register", { name: "Ada Obi", email: "ADA@test.com", password: "Passw0rdx" })).status, 409); t("duplicate email rejected");
    assert.equal((await call("POST", "/auth/register", { name: "A", email: "bad", password: "short" })).status, 400); t("invalid registration rejected");
    assert.equal((await call("POST", "/auth/login", { email: "ada@test.com", password: "wrongpass1" })).status, 401); t("wrong password rejected");
    const login = await call("POST", "/auth/login", { email: "ada@test.com", password: "Passw0rdx" });
    assert.equal(login.status, 200); const token = login.body.token; t("login");
    assert.equal((await call("GET", "/bookings")).status, 401); t("no token rejected");
    assert.equal((await call("GET", "/flights?from=ABV&to=ABV&date=" + date)).status, 400); t("same origin and destination rejected");
    const flights = await call("GET", `/flights?from=ABV&to=LOS&date=${date}`);
    assert.equal(flights.body.length, 3); const f = flights.body[0]; t("search flights");
    assert.equal((await call("GET", `/flights?from=ABV&to=LOS&date=1999-01-01`)).body.length, 0); t("empty search returns empty list");
    const b = await call("POST", "/bookings", { flightId: f.id, passengers: ["Ada Obi", "Chidi Obi"] }, token);
    assert.equal(b.status, 201); assert.equal(b.body.status, "pending"); assert.equal(b.body.total, f.price * 2); t("book 2 seats");
    const after = (await call("GET", `/flights?from=ABV&to=LOS&date=${date}`)).body[0];
    assert.equal(after.seatsAvailable, f.seatsAvailable - 2); t("seats reduced");
    assert.equal((await call("POST", "/bookings", { flightId: f.id, passengers: ["", "x"] }, token)).status, 400); t("blank passenger name rejected");
    const paid = await call("POST", "/payments", { bookingId: b.body.id, method: "Card" }, token);
    assert.equal(paid.body.status, "confirmed"); t("payment confirms booking");
    assert.equal((await call("POST", "/payments", { bookingId: b.body.id, method: "Card" }, token)).status, 409); t("double payment rejected");
    const mine = await call("GET", "/bookings", null, token);
    assert.ok(mine.body.some((x) => x.id === b.body.id)); t("booking history");
    const other = await call("POST", "/auth/register", { name: "Eve Ade", email: "eve@test.com", password: "Passw0rdx" });
    const eveToken = (await call("POST", "/auth/login", { email: "eve@test.com", password: "Passw0rdx" })).body.token;
    assert.equal((await call("DELETE", "/bookings/" + b.body.id, null, eveToken)).status, 404); t("cannot cancel someone else's booking");
    const c = await call("DELETE", "/bookings/" + b.body.id, null, token);
    assert.equal(c.body.booking.status, "cancelled"); assert.equal(c.body.refund, f.price * 2); t("cancel and refund");
    const restored = (await call("GET", `/flights?from=ABV&to=LOS&date=${date}`)).body[0];
    assert.equal(restored.seatsAvailable, f.seatsAvailable); t("seats restored on cancel");
    assert.equal((await call("POST", "/bookings", { flightId: f.id, passengers: Array(9).fill("Too Many") }, token)).status, f.seatsAvailable - 2 >= 9 ? 201 : 409); t("seat limit respected");
    assert.equal((await call("DELETE", "/bookings/" + b.body.id, null, token)).status, 409); t("second cancel rejected");
    assert.equal((await call("POST", "/admin/flights", {}, token)).status, 403); t("passenger blocked from admin");
    const admin = (await call("POST", "/auth/login", { email: "admin@ease.test", password: "AdminPass123" })).body.token;
    assert.equal((await call("GET", "/admin/bookings", null, admin)).status, 200); t("admin can list bookings");

    // ---------- FlightGuard ----------
    const { entitlementsFor } = require("./guard");
    const kinds = (o) => entitlementsFor({ seats: 1, fare: 80000, schedAt: "2026-12-01T08:00", noticeMin: 60, ...o }).map((e) => e.kind).sort().join(",");
    assert.equal(kinds({ kind: "delay", waitMinutes: 90, newDepartAt: "2026-12-01T09:30" }), ""); t("rules: under 2 hours owes nothing");
    assert.equal(kinds({ kind: "delay", waitMinutes: 130, newDepartAt: "2026-12-01T10:10" }), "communication,refreshment"); t("rules: 2 hours gives refreshments and calls");
    assert.equal(kinds({ kind: "delay", waitMinutes: 200, newDepartAt: "2026-12-01T11:20" }), "choice,communication,refreshment"); t("rules: over 3 hours adds refund-or-rebook choice");
    assert.equal(kinds({ kind: "delay", waitMinutes: 250, newDepartAt: "2026-12-01T12:10" }), "choice,communication,meal,refreshment"); t("rules: 4 hours adds meals");
    assert.equal(kinds({ kind: "delay", waitMinutes: 300, newDepartAt: "2026-12-01T23:00", schedAt: "2026-12-01T18:00" }), "choice,communication,hotel,meal,refreshment,transport"); t("rules: late-night departure adds hotel and transport");
    assert.equal(kinds({ kind: "cancel", waitMinutes: 60, newDepartAt: "2026-12-01T09:00", noticeMin: 3000 }), "choice"); t("rules: cancellation with 24h+ notice owes no compensation");
    const comp = entitlementsFor({ kind: "cancel", waitMinutes: 60, newDepartAt: "2026-12-01T09:00", schedAt: "2026-12-01T08:00", noticeMin: 300, seats: 2, fare: 160000 }).find((e) => e.kind === "compensation");
    assert.equal(comp.amount, 40000); t("rules: late cancellation pays 25% compensation");

    const bookAndPay = async (from, to, names, tok = token, pick = 0) => {
      const fl = (await call("GET", `/flights?from=${from}&to=${to}&date=${date}`)).body[pick];
      const bk = await call("POST", "/bookings", { flightId: fl.id, passengers: names }, tok);
      return { fl, bk: (await call("POST", "/payments", { bookingId: bk.body.id, method: "Card" }, tok)).body };
    };
    assert.equal((await call("POST", "/admin/flights/1/disruptions", { kind: "delay", minutes: 60, reason: "Weather" }, token)).status, 403); t("passengers cannot report disruptions");
    assert.equal((await call("POST", "/admin/flights/1/disruptions", { kind: "delay", minutes: 60, reason: "" }, admin)).status, 400); t("a reason is required");

    // Long delay: rights issued automatically, then a free move to another flight
    const d1 = await bookAndPay("ABV", "PHC", ["Ada Obi", "Chidi Obi"]);
    const rep1 = await call("POST", `/admin/flights/${d1.fl.id}/disruptions`, { kind: "delay", minutes: 200, reason: "Late inbound aircraft" }, admin);
    assert.equal(rep1.status, 201); assert.equal(rep1.body.bookings, 1); t("delay reported");
    let mineNow = (await call("GET", "/bookings", null, token)).body.find((x) => x.id === d1.bk.id);
    const ek = mineNow.protection.entitlements.map((e) => e.kind).sort().join(",");
    assert.ok(ek.startsWith("choice,communication") && ek.includes("refreshment")); t("delayed passenger gets Part 19 rights without asking");
    assert.equal(mineNow.protection.entitlements.find((e) => e.kind === "refreshment").amount, 6000); t("refreshment voucher covers every passenger");
    assert.equal(mineNow.flight.status, "delayed"); assert.equal(mineNow.protection.disruption.reason, "Late inbound aircraft"); t("booking shows delay and reason");
    const searchD = (await call("GET", `/flights?from=ABV&to=PHC&date=${date}`)).body.find((x) => x.id === d1.fl.id);
    assert.equal(searchD.delayMinutes, 200); assert.ok(searchD.reliability && searchD.reliability.flights > 0); t("search shows delay and on-time score");
    const alerts = (await call("GET", "/notifications", null, token)).body;
    assert.ok(alerts.some((n) => /delayed 3 h 20 min/.test(n.title) && /owed/.test(n.body))); t("passenger alerted with what they are owed");
    const alts = (await call("GET", `/bookings/${d1.bk.id}/alternatives`, null, token)).body;
    assert.ok(alts.length > 0); t("alternative flights offered");
    const moved = await call("POST", `/bookings/${d1.bk.id}/rebook`, { flightId: alts[0].id }, token);
    assert.equal(moved.status, 200); assert.equal(moved.body.flight.id, alts[0].id); assert.equal(moved.body.total, d1.bk.total); t("free rebooking, no fare difference");
    assert.equal((await call("POST", `/bookings/${d1.bk.id}/rebook`, { flightId: d1.fl.id }, token)).status, 403); t("free change can be used once");

    // Cancellation: passengers are moved to the next flight straight away
    const d2 = await bookAndPay("ABV", "KAN", ["Ada Obi"]);
    const notice = (Date.parse(d2.fl.departAt + ":00Z") - (Date.now() + 36e5)) / 6e4;
    const rep2 = await call("POST", `/admin/flights/${d2.fl.id}/disruptions`, { kind: "cancel", reason: "Aircraft technical fault" }, admin);
    assert.equal(rep2.body.rerouted, 1); t("cancelled passenger rebooked automatically");
    const after2 = (await call("GET", "/bookings", null, token)).body.find((x) => x.id === d2.bk.id);
    assert.equal(after2.status, "confirmed"); assert.notEqual(after2.flight.id, d2.fl.id); assert.equal(after2.protection.changes.length, 1); t("booking keeps its reference on the new flight");
    assert.equal(!!after2.protection.entitlements.find((e) => e.kind === "compensation"), notice < 1440); t("25% compensation only when notice is under 24 hours");
    assert.ok(!(await call("GET", `/flights?from=ABV&to=KAN&date=${date}`)).body.some((x) => x.id === d2.fl.id)); t("cancelled flight hidden from search");
    assert.equal((await call("POST", "/bookings", { flightId: d2.fl.id, passengers: ["Ada Obi"] }, token)).status, 404); t("cancelled flight cannot be booked");
    assert.equal((await call("POST", `/admin/flights/${d2.fl.id}/disruptions`, { kind: "cancel", reason: "Again" }, admin)).status, 409); t("cannot cancel twice");

    // No seats anywhere: refund in full automatically, unpaid holds released
    const lone = (await call("POST", "/admin/flights", { flightNo: "SB999", origin: "ABV", destination: "QOW", departAt: date + "T10:00", arriveAt: date + "T11:00", price: 50000, seats: 3 }, admin)).body.id;
    const paidLone = (await call("POST", "/bookings", { flightId: lone, passengers: ["Ada Obi", "Chidi Obi"] }, token)).body;
    await call("POST", "/payments", { bookingId: paidLone.id, method: "Card" }, token);
    const holdLone = (await call("POST", "/bookings", { flightId: lone, passengers: ["Eve Ade"] }, eveToken)).body;
    const rep3 = await call("POST", `/admin/flights/${lone}/disruptions`, { kind: "cancel", reason: "Crew shortage" }, admin);
    assert.equal(rep3.body.refunded, 1); assert.equal(rep3.body.holdsReleased, 1); t("no replacement: full refund issued automatically");
    const ref3 = (await call("GET", "/bookings", null, token)).body.find((x) => x.id === paidLone.id);
    assert.equal(ref3.status, "cancelled"); assert.equal(ref3.protection.entitlements.find((e) => e.kind === "refund").amount, 100000); t("refund recorded against the booking");
    assert.equal((await call("GET", "/bookings", null, eveToken)).body.find((x) => x.id === holdLone.id).status, "cancelled"); t("unpaid hold released, nothing charged");

    // Airport desk and compliance ledger
    const code = mineNow.protection.entitlements.find((e) => e.kind === "refreshment").code;
    assert.equal((await call("POST", "/admin/entitlements/redeem", { code }, admin)).status, 200); t("airport desk redeems voucher");
    assert.equal((await call("POST", "/admin/entitlements/redeem", { code }, admin)).status, 409); t("voucher cannot be used twice");
    assert.equal((await call("POST", "/admin/entitlements/redeem", { code }, token)).status, 403); t("passengers cannot redeem vouchers");
    const ledger = (await call("GET", "/admin/disruptions", null, admin)).body;
    assert.equal(ledger.length, 3); assert.ok(ledger.every((x) => x.issued > 0)); assert.ok(ledger.some((x) => x.used >= 1)); t("compliance ledger tracks what was owed and delivered");
    assert.equal((await call("GET", "/rights")).body.rules.compensationRate, 0.25); t("rights endpoint explains the rules");

    assert.equal((await call("POST", "/auth/logout", null, token)).status, 200); t("logout");
    assert.equal((await call("GET", "/bookings", null, token)).status, 401); t("token rejected after logout");
    console.log(`\nAll ${n} checks passed.`);
  } catch (e) { console.error("\nFAILED after", n, "checks:", e.message); process.exitCode = 1; }
  server.close();
});
