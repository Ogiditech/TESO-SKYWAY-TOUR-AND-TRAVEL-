# Teso Skyway — Tour & Travel

An online travel agency: flights, hotels, cars and cruises in **one trip basket, paid once**, with My Trips, live in-app alerts, automatic rebooking or one-tap refunds, and an ops dashboard. Prices are in AED by default, with USD, EUR and GBP. The interface is in English and Arabic.

## Run it

Requires **Node.js 24+** (it uses the built-in `node:sqlite`).

```bash
npm install
SKYWAY_DEMO=1 npm start        # Windows cmd: set SKYWAY_DEMO=1 && npm start
```

| Page | Link |
|---|---|
| App | http://localhost:3000 |
| Ops dashboard | http://localhost:3000/ops/ |
| Five hard rules report | http://localhost:3000/report/ |
| Demo logins (demo mode) | http://localhost:3000/api/auth/demo-accounts |

On first start the server creates `data/`, which holds the database, the encryption keys and the logs, and seeds about 120 days of flights for 233 airports worldwide. The `data/` folder is never committed.

## Features

- **Flights:**
  - search 233 airports worldwide by code, city or airport name;
  - non-stop and one-stop connections;
  - one-way, return and multi-city trips;
  - fare families (Basic, Standard, Flex);
  - seat maps and a price calendar.
- **Search results show:** the flight number, departure and arrival times, seats left, and a rate breakdown: airline rate + **consultancy fee (5%)** + VAT on the fee = total payable.
- **Hotels, car hire and cruises,** with mock suppliers that take up to 3 s to answer and fail 5% of the time.
- **One basket, one payment:** an idempotent checkout, receipts, itinerary and documents.
- **Disruptions:** automatic rebooking or a one-tap refund, an in-app alert within 1 minute, and linked hotels and cars moved to match.
- **Self-service changes,** charged according to each fare's rules.
- **Security:** two-step login (TOTP), AES-256-GCM encryption of personal data, and logs that redact personal details.

## The five hard rules

1. No overselling.
2. Charge exactly once.
3. Fast search during a sale (results in under 3 s).
4. Rebook or refund with an alert within 1 minute.
5. Personal data kept safe.

```bash
npm test                           # 57 tests
node scripts/loadtest/run-all.js   # holiday sale + full-flight cancellation; writes the report
```

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `SKYWAY_DEMO` | off | demo accounts and ops simulation tools |
| `CONSULTANCY_PCT` | `{"flights":5,"hotels":5,"cars":5,"cruises":5}` | consultancy fee as a % of the supplier rate |
| `SERVICE_FEES` | flights 35 AED, … | minimum fee per item (AED minor units) |
| `FX_RATES` | USD 3.6725, EUR 4.02, GBP 4.68 | AED per unit of currency |
| `SKYWAY_DATA_DIR` | `./data` | database, keys and logs |

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): design, modules and API
- [docs/architecture-diagram.html](docs/architecture-diagram.html): architecture diagram
- [docs/AGENTS.md](docs/AGENTS.md): the agents layer
- [docs/BRD.md](docs/BRD.md): business requirements
