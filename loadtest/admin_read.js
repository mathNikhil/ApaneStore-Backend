// STORE ADMIN, read-only. Changes nothing.
// What an owner does all day: dashboard, orders list, rentals list, calendar, stock.
// Needs an admin session token in the environment (never type it into a chat):
//   export ADMIN_TOKEN='...'        (read it from your own browser, use a TEST store)
// Run: k6 run -e API=https://api.aapnaestore.com -e STORE_ID=107 admin_read.js
import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { stages, note429, fakeIp } from './common.js';

const API = (__ENV.API || 'https://api.aapnaestore.com').replace(/\/$/, '');
const STORE_ID = __ENV.STORE_ID || '107';
const TOKEN = __ENV.ADMIN_TOKEN;
const SPOOF = __ENV.SPOOF_IP === '1';

export const options = {
  scenarios: { owners: { executor: 'ramping-vus', startVUs: 0, stages: stages(__ENV.PROFILE, __ENV.VUS || 5), gracefulRampDown: '15s' } },
  thresholds: {
    'http_req_failed{kind:ok}': ['rate<0.01'],
    'http_req_duration{name:orders}': ['p(95)<1000'],
    'http_req_duration{name:rentals}': ['p(95)<1000'],
    'http_req_duration{name:calendar}': ['p(95)<1500'],
    'http_req_duration{name:stock}': ['p(95)<1500'],
    'http_req_duration{name:analytics}': ['p(95)<2500'],
    'rate_limited_429': ['count==0'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  if (!TOKEN) throw new Error('ADMIN_TOKEN is not set. Run: export ADMIN_TOKEN=...  in the same terminal, then start k6 again.');
  const r = http.get(`${API}/api/store/${STORE_ID}/admin/orders/stats`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (r.status === 401 || r.status === 403) throw new Error(`Token rejected (HTTP ${r.status}). It expired or belongs to another store. Log in again and re-export it.`);
}

function get(path, name) {
  const headers = { Accept: 'application/json', 'Accept-Encoding': 'gzip, br', Authorization: `Bearer ${TOKEN}` };
  if (SPOOF) headers['X-Forwarded-For'] = fakeIp();
  const res = http.get(`${API}/api/store/${STORE_ID}/admin/${path}`, { headers, tags: { name, kind: 'ok' } });
  note429(res);
  check(res, { [`${name} 200`]: (x) => x.status === 200 });
  return res;
}

export default function () {
  group('dashboard', () => { get('orders/stats', 'stats'); get('analytics', 'analytics'); });
  sleep(1 + Math.random() * 2);
  group('orders', () => { get('orders?page=1&limit=20', 'orders'); });
  sleep(2 + Math.random() * 3);
  group('rentals', () => {
    get('rentals?limit=50', 'rentals');
    get('rentals/calendar?pageSize=20', 'calendar');
    get('rentals/stock', 'stock');
  });
  sleep(3 + Math.random() * 4);
}
