# Ease API (Node.js, Express, SQLite)

Backend and database for the Group 8 airline reservation system (INS 401). It implements the ERD, REST API, booking rules and security checklist from the project pack.

## Run it
```bash
npm install
cp .env.example .env      # then set JWT_SECRET and ADMIN_PASSWORD
npm run seed              # creates tables, 14 days of flights, and the admin user
npm start                 # API and web app at http://localhost:3000
npm test                  # 56 checks: the passenger journey plus FlightGuard
```
Node 18 or newer. Load `.env` with `node --env-file=.env server.js` (Node 20+) or set the variables in your host. Run `npm run seed` daily to extend the schedule.

## Endpoints
| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | /api/auth/register | none | `{name,email,password}` |
| POST | /api/auth/login | none | returns `{token,user}`, valid 2 hours |
| POST | /api/auth/logout | token | ends the session for good |
| GET | /api/flights?from=ABV&to=LOS&date=2026-12-01 | none | upcoming flights on that day |
| POST | /api/bookings | token | `{flightId,passengers:[names]}` holds seats for 15 minutes (status `pending`) |
| GET | /api/bookings | token | my bookings |
| POST | /api/payments | token | `{bookingId,method:"Card"|"Bank transfer"}` simulated, status becomes `confirmed` |
| DELETE | /api/bookings/:id | token | cancel, return seats, refund if paid |
| POST | /api/admin/flights | admin | add a flight |
| GET | /api/admin/bookings | admin | latest 200 bookings |
| GET | /api/rights | none | the Part 19 rules FlightGuard applies |
| GET | /api/notifications | token | my flight alerts |
| POST | /api/notifications/read | token | mark alerts as read |
| GET | /api/bookings/:id/alternatives | token | replacement flights on the same route, with on-time scores |
| POST | /api/bookings/:id/rebook | token | `{flightId}` free change after a 3-hour+ delay or a cancellation |
| GET | /api/admin/flights?date=2026-12-01 | admin | the day's departures with passenger counts |
| POST | /api/admin/flights/:id/disruptions | admin | `{kind:"delay"|"cancel",minutes,reason}` report a disruption |
| GET | /api/admin/disruptions | admin | compliance ledger |
| POST | /api/admin/entitlements/redeem | admin | `{code}` airport desk redeems a voucher |

Send the token as `Authorization: Bearer <token>`. Errors are `{ "error": "message" }` with a matching HTTP status.

## Novelty: FlightGuard, automatic passenger-rights protection

**The real-world problem.** Delays and cancellations are routine on Nigerian domestic flights. The NCAA reported 45,320 delays and 5,480 cancellations from 87,650 domestic flights in 2025, so more than half of all flights were disrupted (Daily Trust, September 2026). The Nigeria Civil Aviation Regulations 2023, Part 19, already give passengers rights for this: refreshments, meals, a hotel, a refund or a free change, and cash compensation. But few passengers know these rights, airlines rarely offer them unprompted, and in September 2026 the NCAA publicly criticised airlines for disregarding Part 19. Claiming them means arguing at a counter or filing a complaint weeks later.

**What Ease does about it.** Ease enforces the rules itself, at the moment of the disruption, without the passenger having to ask:

1. **Rules engine (`guard.js`).** When operations report a delay or cancellation, Ease works out what every booking is owed under Part 19 (domestic):

   | Situation | Passenger gets |
   |---|---|
   | Delay of 2 hours or more | refreshments for every passenger, free calls, SMS and email |
   | Delay beyond 3 hours | free change to another flight or a full refund, their choice |
   | Delay of 4 hours or more | meals for every passenger |
   | New departure between 22:00 and 04:00, or the next day | hotel room and transport |
   | Cancellation | free change or full refund; 25% of the fare as compensation if told less than 24 hours ahead |

2. **Protect first, ask later.** When a flight is cancelled, Ease moves each paid booking to the next flight on the route with enough seats, in the same database transaction. The passenger keeps their reference and pays nothing more, and can still pick another flight or take a refund. If no flight has seats within 48 hours, the fare is refunded at once. Unpaid holds are released, so no one is charged.
3. **Voucher codes.** Each right becomes a code like `FG-7K2MQX9A` shown in My trips. The airport desk redeems it once in the Operations screen, so rights can't be quietly skipped or claimed twice.
4. **Alerts with reasons.** Passengers get an alert with the reason for the disruption, which Part 19 requires, and a list of what they are owed. Alerts are stored in-app for now; SMS or email can be added in the same place.
5. **Compliance ledger.** For every disruption, admins and regulators see whether notice came in time, how many rights were issued and delivered, and how much compensation is owed and paid.
6. **On-time scores in search.** Each flight number shows its on-time record for the last 30 days, and the most reliable departure is marked. Passengers can avoid flights that are usually late, and airlines feel pressure to keep to their timetables. The seed creates 30 days of history so the scores work from the first run.

Thresholds are in `RULES` at the top of `guard.js`. Voucher values (`VOUCHERS`) are airline policy, because Part 19 does not set an amount for refreshments or meals. Check the thresholds against the current regulation before real use.

**Try it.** Log in as the admin, open **Operations**, choose a date and click **Delay** (3 hours or more) or **Cancel** on a flight that has a booking. Then log in as the passenger and open **My trips** to see the rights, voucher codes and free-change button.

## Booking rules
1. Seats are reserved with one guarded `UPDATE ... WHERE seats_available >= n` inside a database transaction, so two people can never take the same seat.
2. References are six random letters and digits, checked for uniqueness.
3. An unpaid booking holds its seats for 15 minutes, then it expires and the seats return.
4. Only the owner can pay for or cancel a booking, and only before departure. Cancelling twice is rejected.

## Security
Disruption reports, flight lists, the ledger and voucher redemption are admin only, and each voucher works once. Passwords hashed with bcrypt, JWT sessions with a server-side revoke list, parameterised SQL only, input validation on every route, 10 KB body limit, role check on admin routes, login lockout after 10 failures per IP for 15 minutes, no card data stored (payment is simulated).

## Front end
`public/index.html` is the Ease web app, already wired to these endpoints and served by the same server, so open http://localhost:3000 after `npm start`. Flow: register or log in, search, enter passengers (this holds the seats), pay, then manage or cancel from My Trips. If you host the page elsewhere, change the `/api` prefix in `api()` and set `CORS_ORIGIN`.

## Before real use
Add HTTPS, a real payment provider, email or SMS for confirmations and FlightGuard alerts, real refund and compensation payouts, and move to PostgreSQL if several server instances are needed.
