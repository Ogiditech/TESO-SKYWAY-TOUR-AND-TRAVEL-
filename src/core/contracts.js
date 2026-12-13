// OWNED BY AGENT 1 — interface contracts (JSDoc only, no runtime code). Mirrors ARCHITECTURE.md §5.
// Import types with: /** @typedef {import('../../core/contracts.js').ProductPlugin} ProductPlugin */
export {};

/**
 * @typedef {object} Config  see src/core/config.js and ARCHITECTURE.md §16
 * @property {number} port @property {string} dataDir @property {string} dbPath @property {number} holdMinutes
 * @property {number} checkoutLockMs @property {number} holdSweepMs @property {number} confirmRetries
 * @property {{delayMinMs:number, delayMaxMs:number, failureRate:number, timeoutMs:number}} supplier
 * @property {{deadlineMs:number, ttlMs:number, staleMs:number}} search
 * @property {{pollMs:number, concurrency:number, baseBackoffMs:number}} jobs
 * @property {Record<string,number>} fx AED per 1 unit @property {Record<string,number>} serviceFees AED minor per item
 * @property {number} vatRate @property {boolean} seedOnStart @property {boolean} testHooks @property {string} logLevel
 * @property {boolean} logToFile @property {boolean} startWorkers
 */

/**
 * @typedef {import('node:sqlite').DatabaseSync & {
 *   stmt:(sql:string)=>import('node:sqlite').StatementSync,
 *   get:(sql:string, ...p:any[])=>any, all:(sql:string, ...p:any[])=>any[], run:(sql:string, ...p:any[])=>{changes:number|bigint, lastInsertRowid:number|bigint}
 * }} Db
 */

/**
 * @typedef {object} Logger
 * @property {(msg:string, fields?:object)=>void} debug @property {(msg:string, fields?:object)=>void} info
 * @property {(msg:string, fields?:object)=>void} warn @property {(msg:string, fields?:object)=>void} error
 * @property {(bindings:object)=>Logger} child @property {(fn:(v:any)=>any)=>void} setRedactor
 */

/**
 * @typedef {object} Money
 * @property {(aedMinor:number, currency:string)=>number} convert
 * @property {(minor:number, currency:string)=>number} toAed
 * @property {(product:string, priceMinor?:number)=>number} feeFor  consultancy fee per item (pct of rate, flat minimum), AED minor
 * @property {(feeMinor:number)=>number} vatOn   5% VAT on the fee
 * @property {(items:{id?:string,title?:string,product?:string,priceMinor:number,feeMinor:number,vatMinor:number}[], opts?:{currency?:string, discountMinor?:number})=>Totals} totals
 * @property {(minor:number, currency?:string)=>string} format
 * @property {(total:number, weights:number[])=>number[]} allocate
 */

/**
 * @typedef {object} Totals
 * @property {string} currency
 * @property {{subtotalMinor:number, feesMinor:number, vatMinor:number, discountMinor:number, totalMinor:number}} aed
 * @property {{subtotalMinor:number, feesMinor:number, vatMinor:number, discountMinor:number, totalMinor:number}} display
 * @property {PaymentLine[]} lines
 */

/**
 * @typedef {object} PaymentLine
 * @property {'item'|'fee'|'vat'|'discount'} kind @property {string|null} ref basket item id
 * @property {string} description @property {number} amountMinor charge currency @property {number} amountAedMinor
 */

/**
 * @typedef {object} Cache
 * @property {(key:string)=>any} get @property {(key:string, value:any, ttlMs?:number, staleMs?:number)=>void} set
 * @property {<T>(key:string, loader:()=>Promise<T>|T, opts?:{ttlMs?:number, staleMs?:number})=>Promise<{value:T, cache:'hit'|'stale'|'miss'}>} wrap
 * @property {(key:string)=>void} del @property {(prefix:string)=>void} delPrefix @property {()=>void} clear @property {()=>object} stats
 */

/**
 * @typedef {object} Jobs
 * @property {(type:string, handler:(ctx:Ctx, payload:any, job:any)=>Promise<any>, opts?:{onDead?:Function, leaseMs?:number})=>void} register
 * @property {(type:string, payload?:object, opts?:{delayMs?:number, runAt?:number, maxAttempts?:number, dedupeKey?:string})=>string} enqueue
 * @property {(name:string, intervalMs:number, fn:(ctx:Ctx)=>any)=>()=>void} every
 * @property {(opts?:{timeoutMs?:number})=>Promise<boolean>} drain
 */

/**
 * @typedef {object} Events
 * @property {(userId:string, n:{kind:string, title:string, body?:string, severity?:'info'|'success'|'warning'|'danger', data?:object})=>{id:string, createdAt:number}} notify
 * @property {(userId:string, event:string, data:object)=>void} pushToUser  live only, not persisted
 * @property {(topic:string, event:string, data:object)=>void} publish     staff topics, e.g. 'ops'
 * @property {(fn:(e:{channel:string, event:string, data:any})=>void)=>()=>void} on  in-process listener
 */

/**
 * The shared context passed to every module function.
 * @typedef {object} Ctx
 * @property {Config} config @property {Db} db @property {<T>(fn:(db:Db)=>T)=>T} tx  BEGIN IMMEDIATE; fn must be synchronous
 * @property {Logger} logger @property {Money} money @property {Cache} cache
 * @property {{fanOut:(o:{key:string, suppliers:any[], query:object, merge?:(a:any[])=>any[], deadlineMs?:number, ttlMs?:number, staleMs?:number})=>Promise<{results:any[], partial:boolean, suppliersFailed:string[], cache:string, tookMs:number}>}} search
 * @property {Jobs} jobs @property {Events} events
 * @property {{register:Function, get:(n:string)=>any, list:()=>any[], byProduct:(p:string)=>any[], killAll:()=>void, reviveAll:()=>void, stats:()=>any[]}} suppliers
 * @property {Map<string, ProductPlugin>} products @property {PaymentsProvider} payments @property {SecurityModule} security @property {OpsModule} ops
 * @property {{markupMinor:(a:{product:string, baseMinor:number, meta?:object})=>number, promo:(a:object)=>Promise<{discountMinor:number,label:string}|null>}} pricing
 * @property {any} baskets @property {any} booking @property {any} trips @property {any} disruptions
 * @property {()=>number} now
 */

/**
 * Basket item as passed to product plugins (see basket.js itemFromRow).
 * @typedef {object} BasketItem
 * @property {string} id @property {string} basketId @property {string} product @property {string} status
 * @property {string} holdRef @property {string} [supplier] @property {number} priceMinor @property {number} feeMinor @property {number} vatMinor
 * @property {string} title @property {object} summary @property {object} params @property {object} meta
 * @property {number|null} startAt @property {number|null} endAt @property {number} holdExpiresAt @property {string|null} linkedToItemId
 * @property {string|null} supplierRef @property {object|null} confirm
 */

/**
 * Trip item (see trips.js tripItemFromRow).
 * @typedef {object} TripItem
 * @property {string} id @property {string} tripId @property {string} product @property {string} status
 * @property {string} supplierRef @property {string} holdRef @property {string} title @property {number|null} startAt @property {number|null} endAt
 * @property {number} priceMinor @property {number} paidAedMinor @property {string|null} chargeId
 * @property {object} params @property {object} data @property {object[]} documents @property {object[]} history
 */

/**
 * @typedef {object} HoldResult
 * @property {string} holdRef unique, product-generated @property {string} [supplier] supplier name
 * @property {number} priceMinor AED minor incl. markup (ctx.pricing.markupMinor) @property {string} title
 * @property {object} [summary] shown in basket @property {number} [startAt] @property {number} [endAt] @property {object} [meta]
 */

/**
 * @typedef {object} ConfirmResult
 * @property {string} supplierRef supplier confirmation / PNR
 * @property {{type:'e-ticket'|'hotel-voucher'|'car-voucher'|'cruise-confirmation'|string, number:string, title?:string, data?:object}[]} documents
 * @property {object} [data] stored on the trip item
 */

/**
 * @typedef {object} DisruptionEvent
 * @property {string} id @property {string} product @property {'cancel'|'change'} kind
 * @property {object} resource e.g. {flightId} / {hotelId, from, to} / {branchId, group, day} / {sailingId}
 * @property {object} details @property {number} createdAt
 */

/**
 * @typedef {object} DisruptionOutcome
 * @property {string} itemId @property {'rebooked'|'refund_offered'|'needs_human'} outcome @property {string} [message]
 * @property {{supplierRef:string, title?:string, startAt?:number, endAt?:number, data?:object, documents?:object[], priceDeltaMinor?:number}} [replacement]
 * @property {boolean} [skipLinkedShift] set true if the plugin already shifted linked items itself
 */

/**
 * PRODUCT PLUGIN — default export of src/products/<name>/index.js. Auto-loaded by src/core/registry.js.
 * @typedef {object} ProductPlugin
 * @property {string} name lowercase; route prefix /api/<name>; basket item `product`
 * @property {{en:string, ar?:string}} [label]
 * @property {{id:string, up:(db:Db)=>void}[]} [migrations] ids prefixed with the product name; tables prefixed flt_/htl_/car_/crz_
 * @property {(ctx:Ctx, opts:{size:string})=>void|Promise<void>} [seed] idempotent
 * @property {(ctx:Ctx)=>void|Promise<void>} [init]
 * @property {(router:import('express').Router, ctx:Ctx)=>void} [routes] mounted at /api/<name>
 * @property {import('./supplierBase.js').MockSupplier[]} [suppliers]
 * @property {Record<string, Function|{handler:Function, onDead?:Function}>} [jobs] names prefixed '<name>.'
 * @property {(ctx:Ctx, a:{basketId:string, userId:string, params:object, expiresAt:number, linkedItem:BasketItem|null})=>Promise<HoldResult>} holdItem
 *   Atomic local inventory hold inside ctx.tx() FIRST, then supplier.hold(); roll back local on supplier failure. Throw SOLD_OUT (409).
 * @property {(ctx:Ctx, a:{item:BasketItem, expiresAt:number})=>Promise<void>} extendHold  throw HOLD_EXPIRED if hold no longer active
 * @property {(ctx:Ctx, a:{item:BasketItem, reason:string})=>Promise<void>} releaseHold  idempotent; never throws for released holds; also cancel supplier side
 * @property {(ctx:Ctx, a:{item:BasketItem, travellers:object[], checkoutId:string})=>Promise<ConfirmResult>} confirmItem
 *   idempotent per item.holdRef; converts held→sold with conditional UPDATE; throw SupplierError (transient) on supplier failure
 * @property {(ctx:Ctx, a:{item:BasketItem|TripItem, reason:string})=>Promise<{refundableMinor:number}>} cancelItem
 *   cancels a confirmed booking with the supplier and returns stock; idempotent; refundableMinor in AED per cancellation rules
 * @property {(ctx:Ctx, event:DisruptionEvent)=>Promise<string[]>} listAffected  trip_item ids hit by the event
 * @property {(ctx:Ctx, a:{event:DisruptionEvent, items:TripItem[]})=>Promise<DisruptionOutcome[]>} handleDisruption  items of ONE trip
 * @property {(ctx:Ctx, a:{item:TripItem, deltaMs:number, reason:string})=>Promise<{startAt:number, endAt:number, data?:object, documents?:object[], message?:string}>} [shiftDates]
 * @property {(ctx:Ctx, a:{item:BasketItem, tripId:string, travellers:object[]})=>Promise<{documents?:object[]}>} [finalizeItem]
 *   post-charge step (e.g. issue e-ticket numbers); a throw here triggers supplier cancel + automatic refund of that item
 * @property {(item:BasketItem, travellers:object[])=>void} [validateTravellers] throw VALIDATION before checkout starts
 * @property {object} [testkit] helpers for QA (stock inspection, fixtures)
 */

/**
 * PAYMENTS PROVIDER — default export of src/payments/index.js.
 * @typedef {object} PaymentsProvider
 * @property {string} name @property {any[]} [migrations] pay_ tables @property {Function} [seed] @property {Function} [init]
 * @property {(router:import('express').Router, ctx:Ctx)=>void} [routes] mounted at /api/payments (tokenize, receipts, PDF)
 * @property {(card:{cardNumber:string, expMonth:number, expYear:number, cvc:string, holder?:string})=>Promise<{token:string, brand:string, last4:string}>} tokenize
 * @property {(r:{idempotencyKey:string, userId:string, checkoutId:string, currency:string, amountMinor:number, amountAedMinor:number, lines:PaymentLine[], paymentToken:string})=>Promise<{chargeId:string, status:'succeeded'|'failed', currency:string, amountMinor:number, failureReason?:string}>} charge
 *   MUST be idempotent on idempotencyKey; throws (or returns failed) when the provider is down
 * @property {(idempotencyKey:string)=>Promise<object|null>} getCharge
 * @property {(r:{idempotencyKey:string, chargeId:string, amountMinor:number, amountAedMinor:number, reason:string, lines:PaymentLine[]})=>Promise<{refundId:string, status:'succeeded'|'failed'}>} refund  idempotent
 * @property {(r:{idempotencyKey:string, tripItemId:string, userId:string, amountAedMinor:number, dueAt:number, paymentToken:string})=>Promise<{scheduleId:string}>} [scheduleFinalPayment]
 * @property {()=>{up:boolean}} health
 * @property {(down:boolean)=>void} [setDown] kill switch for tests
 */

/**
 * SECURITY MODULE — default export of src/security/index.js.
 * @typedef {object} SecurityModule
 * @property {any[]} [migrations] sec_ tables @property {Function} [seed] @property {Function} [init]
 * @property {(router:import('express').Router, ctx:Ctx)=>void} [routes] mounted at /api/auth
 * @property {import('express').RequestHandler} authenticate sets req.user = {id, role, name}; never rejects; Bearer or ?access_token= (SSE)
 * @property {import('express').RequestHandler} requireAuth 401
 * @property {(...roles:string[])=>import('express').RequestHandler} requireRole 403; admin always allowed
 * @property {(o:{name:string, windowMs:number, max:number, key?:(req:any)=>string})=>import('express').RequestHandler} rateLimit 429
 * @property {(plaintext:string)=>string} encrypt AES-256-GCM envelope @property {(envelope:string)=>string} decrypt
 * @property {(value:string, kind?:string)=>string} mask @property {(value:any)=>any} redact deep redactor for logs
 * @property {(ctx:Ctx, e:{actorId:string, actorRole:string, action:string, subjectUserId?:string, subjectRef?:string, details?:object})=>Promise<void>} audit
 * @property {(user:{id:string, role:string}, subjectUserId:string)=>boolean} canViewPII
 */

/**
 * OPS MODULE — default export of src/ops/index.js.
 * @typedef {object} OpsModule
 * @property {any[]} [migrations] ops_ tables @property {Function} [seed] @property {Function} [init]
 * @property {(router:import('express').Router, ctx:Ctx)=>void} [routes] mounted at /api/ops (protect with requireRole)
 * @property {{markupMinor:(ctx:Ctx, a:{product:string, baseMinor:number, meta?:object})=>number,
 *             promo:(ctx:Ctx, a:{code:string, basket:object, totals:Totals})=>Promise<{discountMinor:number, label:string}|null>}} [pricing]
 */
