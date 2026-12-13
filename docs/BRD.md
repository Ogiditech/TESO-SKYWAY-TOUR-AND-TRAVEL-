# Teso Skyway — Business Requirements (from Teso_Skyway_Agent_Team_Prompts.pdf)

Online travel agency based in Dubai. Prices in AED by default; USD, EUR, GBP options.

## Goal
A traveller searches flights, hotels, car rentals and cruises from one search page, compares prices, adds any mix of them to one trip basket, pays once, and gets one itinerary with an e-ticket, hotel voucher, car voucher and cruise confirmation. Later they manage the trip in My Trips and see live in-app alerts about flight delays, hotel changes, car pick-up reminders and cruise itinerary changes. If a supplier cancels anything, the traveller is moved to the best alternative automatically or offered a one-tap refund. Staff run the agency from an operations dashboard.

No real supplier connections. Each supplier (airlines, hotels, car rental companies, cruise lines) is a mock service inside the app with a realistic API, real-looking stock, random delays up to 3 seconds and a 5% random failure rate.

## Ten screens (one look: deep sky-blue header, sunset-orange buttons, white cards, green/yellow/red status labels)
Traveller (phone-first):
1. Search hub — Flights, Hotels, Cars, Cruises tabs + Flight+Hotel package. Proves: results < 3 s even in a sale
2. Flight results + seat map — fares by day, Basic/Standard/Flex, free & taken seats. Proves: seats held 15 min, never sold twice
3. Hotel results + room picker — room types, board types, free-cancellation date, total for stay. Proves: each room-night sold once
4. Car results — car groups, extras, pick-up timed to flight. Proves: one car per booking, no overlapping rentals
5. Cruise cabin picker — deck plan, cabin categories, deposit & final-payment date. Proves: cabin held 15 min, never sold twice
6. Trip basket checkout — every item, one total in AED, 15-min countdown. Proves: charged once even on double tap
7. My Trips + alerts panel — one itinerary with e-ticket & vouchers, live in-app alerts. Proves: rebooked/refunded within 1 min
Staff (desktop):
8. Operations dashboard — live bookings by product, revenue, margin, one-click supplier cancellation. Proves: automatic rebooking watched live
9. Help queue + trip search — trips needing a person, search by ref/name/supplier. Proves: traveller data shown only to right roles
10. Hard-rules test report — each rule, what the test did, result, PASS/FAIL

## Five hard rules
1. Never sell the same flight seat, hotel room-night, rental car or cruise cabin to two travellers, and never sell more than the supplier has, even when thousands book at the same second.
2. Charge every trip basket exactly once. Confirm every item with its supplier before charging. If any item fails, release every hold in the basket and charge nothing, or let the traveller choose to keep the rest. If payment works but a booking fails, refund that item automatically.
3. Stay fast in a holiday sale: 10,000 people searching and 1,000 people booking in the same minute, with search results on screen within 3 seconds even when a supplier is slow.
4. When a supplier cancels or changes a booking (flight cancelled, hotel overbooked, car not available, cruise sailing changed), rebook the traveller on the best alternative of the same or better class, or offer a one-tap full refund, and show an in-app alert within 1 minute.
5. Keep passport, driving licence and card details safe: encrypted, never in logs, and visible only to people who need them.

## Agent responsibilities
Agent 1 Lead architect: ARCHITECTURE.md first (services, data model, APIs, mock supplier contracts, how each rule is enforced); one shared trip basket + booking core all four products plug into; split work so nobody edits the same files; choose stack (web front end, backend API, database, search cache, background job runner with automatic retries; no mail/SMS, all alerts in-app); review every part against the five rules and approve.

Agent 2 Front-end: search hub with 4 tabs + Flight+Hotel package; results pages with filters & sort by price, rating, time, stops or distance, price calendar for flights and cruises; trip basket for any mix, one total with taxes & fees, 15-min countdown; checkout for traveller details, driver details, cruise guest details, extras and payment; My Trips (one itinerary per trip with e-ticket, vouchers, cruise documents, change/cancel/add buttons); notifications bell + panel, live status of every booking and receipt without refresh; phone-friendly, screen-reader usable, English and Arabic (RTL).

Agent 3 Flights: airports, airlines, routes, flights, seat layouts, fare types Basic/Standard/Flex and inclusions (bags, seat choice, changes, refunds); one-way, return, multi-city search across all mock airlines, merged without duplicates; seat map (free, taken, extra-legroom, exit-row); hold seats 15 min, locked with DB transactions; 6-letter booking reference + e-ticket number per passenger after airline confirms; on airline cancel/change, background job rebooks every affected traveller on next flight with free seats, keeping families together, and adjusts linked hotel and car dates in the same trip.

Agent 4 Hotels: hotels, room types, board types (room only, breakfast, half board, all inclusive), photos, star rating, guest rating, map location; search by city or landmark, dates, rooms, guests, total price for whole stay; stock per room type per night (3-night stay holds 3 room-nights, never oversell any night); cancellation rule shown clearly (free until date, or non-refundable); hotel voucher with supplier confirmation number; on overbook/close move guest to same-or-better star hotel nearby at no extra cost, or full refund.

Agent 5 Car rental: companies, branches (airport and city), car groups (economy, compact, SUV, luxury, van), extras (child seat, extra driver, GPS, full insurance); search by pick-up, drop-off, dates & times, driver age, with one-way and young-driver fees; stock per group per branch per day, no overlapping double rental; auto-suggest a car when a flight is in the basket, pick-up timed to arrival; car voucher listing what to bring (driving licence, passport, card used to pay); when branch has no car, upgrade to next group free or full refund.

Agent 6 Cruise: cruise lines, ships, deck plans, cabin categories (inside, oceanview, balcony, suite), sailings, ports of call, day-by-day itineraries; search by destination, month, length, departure port, cruise line; cabin picker on deck plan with size and max guests, hold 15 min; price per cabin with port taxes & gratuities, deposit now + final payment due 90 days before sailing; passport details for every guest, valid 6 months after sailing ends; on port change/cancel: alert every guest, offer new itinerary, different sailing or full refund, and update linked flights.

Agent 7 Payments: card payments via a test-mode payment provider in AED, USD, EUR, GBP; idempotency key (double-click, retry, dropped connection never double-charge); charge only after every item supplier-confirmed, auto refund when payment works but booking fails; cruise deposits & scheduled final payments, change fees, fare differences, refunds, ledger of every money movement; agency service fee and 5% UAE VAT on it as separate lines; in-app receipt for every payment and refund, downloadable PDF.

Agent 8 Security & identity: sign-up/login/logout for travellers and staff with authenticator-app 2-step login (no email/SMS); password reset via authenticator code; admin resets staff accounts; roles traveller, travel consultant, operations staff, finance, admin; encrypt passport and licence numbers, never store full card numbers; never in logs or error messages; rate limits on login and search (bots, scrapers); audit log of who viewed each traveller's data.

Agent 9 Operations dashboard: manage mock suppliers, markups per product and route, promotions and promo codes; simulate supplier cancellation (flight, hotel, car, cruise) and watch auto-rebooking live; today's bookings by product, revenue, margin, cancellations, refunds, supplier failure rate; live queue of trips needing a person (failed rebooking, help request); search trips by reference, traveller name, product, supplier or date; book on a traveller's behalf.

Agent 10 QA & load test: automated tests for every hard rule; holiday-sale test (1,000 people booking last 50 flight seats, 20 hotel rooms, 10 cars, 5 cruise cabins at same moment; prove nothing sold twice); kill payment service and a supplier mid-basket, prove nobody charged without confirmed booking; cancel full flight of 180 passengers with hotels and cars, prove all rebooked or offered refund with in-app alert within 1 minute; search logs and DB for plaintext passport/licence/card numbers, prove none; end-to-end journeys on phone & desktop (search, basket, pay, change, cancel, refund) per product and mixed trip; report bugs to owning agent, re-test, build test report page (each rule, what test did, result, PASS/FAIL).

Final: live demo — run holiday-sale test, cancel a full flight with hotels and cars attached, show five hard rules passing.
