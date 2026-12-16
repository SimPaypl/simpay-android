# Merchant backend example

The server half of a mobile payment with the SimPay Android SDK. It does the two jobs
an app can never do itself:

1. **Issues the mobile session.** The session endpoint needs the merchant API key, so
   the backend exchanges it for a short lived `mobsdk_` token and hands only the token
   to the app.
2. **Decides that an order is paid.** It verifies the SimPay notification (IPN) and
   compares it with its own order. The app's result is never proof of payment.

By default it runs against a **local SimPay stub**: no credentials, no real API, no
money. Node.js 22 or newer.

```zsh
cd examples/merchant-backend
npm ci
npm start          # merchant on :8080, SimPay stub on :8081
npm run check      # typecheck, lint, tests
```

---

## Where the line runs

```text
 Android app (untrusted)              merchant backend (trusted)            SimPay
 -----------------------              --------------------------            ------
 POST /orders {productId} ──────────> price from the server catalog
                          <────────── orderId, amount, currency
 POST /orders/{id}/mobile-session ──> user owns order? still unpaid?
                                      rate limit, payer IP from the socket
                                      POST /payment/{sid}/mobile-sdk/session ──> API key
                          <────────── token, expiresAt, payerIp  <────────────── mobsdk_ token
 SDK: channels, transaction,
      BLIK / redirect  ──────────────────────────────────────────────────────> (mobsdk_ token)
                                      POST /ipn  <───────────────────────────── signed notification
                                      verify signature, compare with order,
                                      mark paid once, release goods
 GET /orders/{id}  ─────────────────> status: awaiting_payment | paid
```

What the app sends is a claim. The API does not bind amount, currency or order id to
the token, so a modified app can create a transaction for any amount. The backend
therefore trusts only the signed notification, and only if it matches the order:

| IPN field | must equal |
| --- | --- |
| `data.service_id` | `SIMPAY_SERVICE_ID` |
| `data.status` | `transaction_paid`, anything else leaves the order open |
| `data.control` | an existing order id (the app sends it as `control`) |
| `data.amount.original_currency` | the order currency |
| `data.amount.original_value` | the order amount, compared in grosze, never as a float |

A repeated notification for the same transaction is answered `OK` and releases
nothing. A second, different payment for an already paid order is logged as
`ipn.second_payment` for a refund, never released again.

---

## Endpoints

All but `/ipn` require `Authorization: Bearer <DEMO_USER_TOKEN>`, a stand-in for your
own user authentication.

| Endpoint | Answer |
| --- | --- |
| `POST /orders` `{"productId":"headphones"}` | `201` order: `orderId`, `serviceId`, `amount`, `currency`, `description`, `customerEmail`, `status` |
| `GET /orders/{id}` | `200` the same; `404` for a missing **or someone else's** order |
| `POST /orders/{id}/mobile-session` | `200` `{token, expiresAt, payerIp}`; `401`, `404`, `409` paid order, `429` with `Retry-After`, `502` SimPay unavailable |
| `POST /ipn` | `200 OK` for every authentic notification; `400` bad signature or payload |

`token` and `expiresAt` come straight from the SimPay response (`data.token`,
`data.expires_at`); `token_type` is ignored because the SDK always sends `Bearer`.
The API does not report the caller's address, so `payerIp` is what this server saw.

### The payer IP and proxies

The address comes from the TCP connection. `X-Forwarded-For` is a header any client can
write, so it is read only when the connection comes from a proxy listed in
`TRUSTED_PROXIES`, and then from the right: the first address that is not one of your
proxies is the client.

If the API rejects the payer IP as local or private, a proxy in front of this server is
missing from `TRUSTED_PROXIES`.

### Rate limits

Per minute: 5 sessions per user, 20 session attempts per IP (counted before
authentication, so token guessing is limited too), 20 orders per user. The counters
live in memory; run several instances and they need a shared store.

---

## Running the Android demo against it

The emulator reaches your machine as `10.0.2.2`; debug builds of the demo allow plain
HTTP to that address only. See the demo section of the repository
[README](../../README.md).

In stub mode:

- **BLIK**: any six digits pay after a moment; `000000` is rejected by the "bank".
- **Bank (stub)**: the payment page `https://stub-gateway.invalid/…` cannot open; the
  transaction pays itself after three seconds. Close the browser tab to return.
- Each notification is delivered **twice**, so the log shows `order.paid` followed by
  `ipn.duplicate`.

---

## Real mode

> Real mode calls the real SimPay API and can move real money. Use a test service and
> get approval first. Never use production secrets for local testing.

```zsh
cp .env.example .env    # fill in; .env is git-ignored
npm run start:real
```

It refuses to start when a value is missing. SimPay must reach
`POST /ipn` over the internet: set that URL as the notification address of the service
in the merchant panel.

**IPN source IP check.** `SIMPAY_IPN_VALIDATE_SOURCE_IP=true` asks `@simpay/typescript`
to compare the sender with the SimPay allowlist. That check **fails open** (if the
allowlist cannot be fetched every address passes) and accepts localhost, so it is
defence in depth only. The signature is what protects `/ipn`.

---

## What to change before using this for real

| Here | In your shop |
| --- | --- |
| `OrderStore` in memory | your database; `markPaid` as one conditional `UPDATE … WHERE status = 'awaiting_payment'` |
| `DEMO_USER_TOKEN` | your user sessions or tokens |
| `CATALOG` | your products and prices |
| `fulfil` logs a line | ship, grant access, send the e-mail |
| in-memory rate limits | a shared store when running more than one instance |

Restoring an interrupted payment after the app was killed is not covered here.

## Layout

```text
src/
  main.ts            starts the merchant server (and the stub in stub mode)
  config.ts          environment, stub defaults, real mode guards
  server.ts          routes, authentication, ownership, rate limits
  mobileSession.ts   POST /mobile-sdk/session with the API key
  ipn.ts             signature check (@simpay/typescript) and order comparison
  clientIp.ts        payer IP behind trusted proxies only
  orders.ts          catalog and the single transition to "paid"
  stub/              local SimPay API stand-in and its notification signer
test/                endpoint, IPN and end-to-end tests against the stub
```
