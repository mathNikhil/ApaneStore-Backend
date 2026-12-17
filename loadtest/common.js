// Shared bits for the k6 tests.
import { Counter } from 'k6/metrics';

export const rateLimited = new Counter('rate_limited_429');

// Test profiles. Pick one with  -e PROFILE=smoke|load|stress|soak
export function stages(profile, target) {
  const t = Number(target || 20);
  switch (profile) {
    case 'load':   return [{ duration: '1m', target: t }, { duration: '4m', target: t }, { duration: '30s', target: 0 }];
    case 'stress': return [{ duration: '1m', target: t }, { duration: '1m', target: t * 2 }, { duration: '1m', target: t * 4 }, { duration: '1m', target: t * 6 }, { duration: '30s', target: 0 }];
    case 'soak':   return [{ duration: '2m', target: t }, { duration: '30m', target: t }, { duration: '1m', target: 0 }];
    default:       return [{ duration: '30s', target: 2 }];            // smoke
  }
}

// Counts 429s separately so "too many requests" is never mistaken for a slow server.
export function note429(res) { if (res.status === 429) rateLimited.add(1); }

// Only works when you hit the backend directly (dev port); behind Cloudflare the real IP wins.
export function fakeIp() {
  const r = () => 1 + Math.floor(Math.random() * 253);
  return `10.${r()}.${r()}.${r()}`;
}
