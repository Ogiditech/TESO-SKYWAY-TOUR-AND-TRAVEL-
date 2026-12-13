# Security (Agent 8) - change requests for Agent 1 (core)

None of these block the module: it works today with the core as it is.

1. **`config.demoMode`**: please add `demoMode: process.env.SKYWAY_DEMO === '1'` to `src/core/config.js`
   (and to §16 of ARCHITECTURE.md). Until then, security reads `ctx.config.demoMode === true || process.env.SKYWAY_DEMO === '1'`.
2. **Error handler** (optional): `app.js` may use `security.sanitizeError(err)` (returns `{status, body}`) or
   `security.errorHandler(logger)`. It also redacts AppError messages and details, and handles body-parser 413.
3. **ARCHITECTURE.md §16 additions** (env read by security):
   `SKYWAY_DEMO`, `SKYWAY_SEED_DEMO_USERS` (0 = never seed demo accounts), `SEC_SCRYPT_LOG_N` (default 15),
   `SEC_SESSION_TTL_MS` (12 h), `SEC_TICKET_TTL_MS` (5 min), `SEC_LOCKOUT_ATTEMPTS` (5), `SEC_LOCKOUT_MS` (15 min),
   `RATE_LIMIT_<NAME>_PER_MIN` (e.g. `RATE_LIMIT_SEARCH_PER_MIN`, `RATE_LIMIT_LOGIN_PER_MIN`; 0 = off),
   `RATE_LIMIT_DISABLED=1`, `RATE_LIMIT_TRUST_PROXY` (unset = trust X-Forwarded-For only from loopback peers; 1 = always; 0 = never),
   `SKYWAY_LOADTEST=1` (honour the `X-Skyway-Client` header, which is also honoured when `SKYWAY_TEST_HOOKS=1`).
4. **canViewPII signature**: it is now `canViewPII(user, subjectUserId, kind = 'passport')`. `kind: 'contact'` lets finance
   see names and e-mail but never passport or licence numbers. The current call in `trips.travellersPII` is correct as it is.
