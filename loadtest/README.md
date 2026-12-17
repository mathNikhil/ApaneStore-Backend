# Load test kit: storefront and store admin

Everything here is read-only. No orders, bookings, customers or payments get created.
k6 is the load tool. Install on your Mac (Terminal on the Mac, not the server):

    brew install k6

If you don't have Homebrew, tell me and I'll give the other way.

## Step 1. Baseline (30 seconds, tiny load) — Mac

    bash 01_baseline.sh https://api.aapnaestore.com rentalhouse 107

Paste the output back to me. Watch three things: first-byte time, downloaded bytes for /catalog
(that is the page-weight problem if it's in megabytes), and whether content-encoding says gzip or br.

## Step 2. Smoke test (30 seconds, 2 visitors) — Mac

    k6 run -e API=https://api.aapnaestore.com -e SUB=rentalhouse -e STORE_ID=107 storefront_read.js

Paste only the block at the bottom that starts with "checks" or "THRESHOLDS". Nothing else.

## Step 3. Admin smoke test — Mac

Use the TEST store only. Log in to store admin in your browser, copy your session token yourself
(DevTools, Application, Local Storage, key "storeAdminToken"), then in the same Terminal window:

    export ADMIN_TOKEN='paste-it-here'
    k6 run -e API=https://api.aapnaestore.com -e STORE_ID=107 admin_read.js

Never paste the token into chat or into a file. It stops working when you log out.
Do not run the admin test through a login loop: store-admin login allows only 3 tries per 15 minutes.

## What the numbers mean
- p(95) is "95 of 100 visitors were faster than this". Judge on p(95), not the average.
- Targets used in the scripts: store info under 0.8 s, catalogue under 2 s, admin lists under 1 to 1.5 s, analytics under 2.5 s.
- http_req_failed above 1 percent = something is breaking.
- rate_limited_429 above 0 = your own rate limiter blocked the test. That is a finding about the limiter, not about speed.

## Bigger tests (profiles)
Only after steps 1 to 3 look clean and I've seen the numbers:

    k6 run -e PROFILE=load   -e VUS=20 ...     # 20 visitors for 5 minutes
    k6 run -e PROFILE=stress -e VUS=20 ...     # climbs 20, 40, 80, 120
    k6 run -e PROFILE=soak   -e VUS=20 ...     # 30 minutes, finds memory leaks

From one Mac every request has the same IP, so anything above about 2 to 3 visitors will hit
the per-IP limits (60 requests a minute on /api/store/*, 3000 per 15 minutes on /api/public/*).
A bigger test needs a different setup. Do not run PROFILE=load or stress against the live site until we agree it.

## While a test runs (second Terminal, server) — read-only
    uptime
    free -m
    pm2 status
    top -b -n1 | head -15

## Running ON THE SERVER against the live backend (read-only)

Used when the Mac is the bottleneck. Everything below is read-only: no orders, customers or bookings get created.
k6 lives in ~/k6tool/k6. The test talks straight to the backend on port 5002, so Cloudflare and nginx are skipped,
and every request pretends to come from a different visitor (SPOOF_IP=1) so the per-IP limits are not what gets measured.

Run it only when no real customer is using the shop. It shares two CPU cores with the live site and will slow it down.
Stop any run at any time with Ctrl+C.

    cd ~/apps/ApaneStore-Backend/loadtest

Step A, 25 shoppers for 5 minutes:

    ~/k6tool/k6 run -e API=http://127.0.0.1:5002 -e SUB=rentalhouse -e STORE_ID=107 -e SPOOF_IP=1 -e PROFILE=load -e VUS=25 storefront_read.js

Step B, only if A is clean. Climbs 25, 50, 100, 150 shoppers over 4 minutes:

    ~/k6tool/k6 run -e API=http://127.0.0.1:5002 -e SUB=rentalhouse -e STORE_ID=107 -e SPOOF_IP=1 -e PROFILE=stress -e VUS=25 storefront_read.js

In a second Terminal window on the server, during the run (read-only):

    top -b -n1 | head -12 ; pm2 status ; free -m | head -2
