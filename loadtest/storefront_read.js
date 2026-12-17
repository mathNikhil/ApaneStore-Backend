// STOREFRONT, read-only. Creates no orders, no bookings, no customers.
// What a visitor does: open the store, load the catalogue, look at rental availability.
//
// Run (smoke first):  k6 run -e API=https://api.aapnaestore.com -e SUB=rentalhouse -e STORE_ID=107 storefront_read.js
// Bigger:             k6 run -e PROFILE=load -e VUS=20 ...
import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { stages, note429, fakeIp } from './common.js';

const API = (__ENV.API || 'https://api.aapnaestore.com').replace(/\/$/, '');
const SUB = __ENV.SUB || 'rentalhouse';
const STORE_ID = __ENV.STORE_ID || '107';
const PRODUCT_ID = __ENV.PRODUCT_ID || '';       // optional: a rentable product id, for the availability calendar call
const SPOOF = __ENV.SPOOF_IP === '1';              // only valid when hitting the backend directly (port), never through Cloudflare

export const options = {
  scenarios: { visitors: { executor: 'ramping-vus', startVUs: 0, stages: stages(__ENV.PROFILE, __ENV.VUS), gracefulRampDown: '15s' } },
  thresholds: {
    'http_req_failed{kind:ok}': ['rate<0.01'],
    'http_req_duration{name:store}': ['p(95)<800'],
    'http_req_duration{name:catalog}': ['p(95)<2000'],
    'http_req_duration{name:availability}': ['p(95)<800'],
    'rate_limited_429': ['count==0'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function get(url, name) {
  const headers = { Accept: 'application/json', 'Accept-Encoding': 'gzip, br' };
  if (SPOOF) headers['X-Forwarded-For'] = fakeIp();
  const res = http.get(url, { headers, tags: { name, kind: 'ok' } });
  note429(res);
  return res;
}

export default function () {
  group('open store', () => {
    const r = get(`${API}/api/public/store/${SUB}`, 'store');
    check(r, { 'store 200': (x) => x.status === 200 });
  });
  sleep(0.5 + Math.random());

  group('catalogue', () => {
    const r = get(`${API}/api/public/store/${SUB}/catalog`, 'catalog');
    check(r, { 'catalog 200': (x) => x.status === 200 });
  });
  sleep(1 + Math.random() * 2);

  group('rental availability', () => {
    const a = get(`${API}/api/store/${STORE_ID}/rentals/availability`, 'availability');
    check(a, { 'availability 200': (x) => x.status === 200 });
    if (PRODUCT_ID) {
      const s = get(`${API}/api/store/${STORE_ID}/rentals/slots?productId=${PRODUCT_ID}&quantity=1&days=35`, 'slots');
      check(s, { 'slots 200': (x) => x.status === 200 });
    }
  });
  sleep(2 + Math.random() * 3);
}
