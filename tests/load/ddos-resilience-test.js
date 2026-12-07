// ddos-resilience-test.js
// k6 load test for DDoS resilience validation
// Run: k6 run --env BASE_URL=https://staging.example.com ./tests/load/ddos-resilience-test.js

import http from 'k6/http';
import { check, sleep, group, fail } from 'k6';
import { Rate, Trend, Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

// ─── Config via environment variables ───
const BASE_URL = __ENV.BASE_URL || 'https://staging.example.com';
const STAGES_JSON = __ENV.STAGES || '[{"target":100,"duration":"2m"},{"target":500,"duration":"3m"},{"target":0,"duration":"2m"}]';
const THRESHOLDS_JSON = __ENV.THRESHOLDS || 'http_req_duration{type:api}:p(95)<800,http_req_duration{type:static}:p(95)<200,errors:rate<0.02,http_req_failed:rate<0.01';

const STAGES = JSON.parse(STAGES_JSON);
const THRESHOLDS = Object.fromEntries(
  THRESHOLDS_JSON.split(',').map(s => {
    const [k, v] = s.split(':');
    return [k.trim(), v.trim()];
  })
);

// ─── Custom Metrics ───
const errors = new Rate('errors');
const apiLatency = new Trend('api_latency');
const staticLatency = new Trend('static_latency');
const expensiveLatency = new Trend('expensive_latency');
const businessTxns = new Counter('business_transactions');

// ─── Test Data ───
// Use SharedArray for large datasets (loaded once per VU)
const searchTerms = new SharedArray('search terms', () => [
  'laptop', 'phone', 'headphones', 'monitor', 'keyboard', 'mouse',
  'tablet', 'watch', 'speaker', 'camera', 'drone', 'router'
]);

const userAgents = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
  'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36',
];

// ─── Helpers ───
function randomUA() {
  return userAgents[Math.floor(Math.random() * userAgents.length)];
}

function headers(extra = {}) {
  return {
    'Accept': 'application/json',
    'User-Agent': randomUA(),
    'X-Request-ID': `k6-${__VU}-${__ITER}-${Date.now()}`,
    ...extra,
  };
}

function record(res, checkName, metric, tags = {}) {
  const ok = check(res, { [checkName]: (r) => r.status >= 200 && r.status < 400 });
  if (!ok) errors.add(1, tags);
  if (metric) metric.add(res.timings.duration, tags);
  return ok;
}

// ─── Main Export ───
export const options = {
  stages: STAGES,
  thresholds: THRESHOLDS,
  // Discard response bodies to save memory (enable for high VU counts)
  // discardResponseBodies: true,
  // Tags for filtering in results
  tags: {
    test_type: 'load',
    environment: __ENV.ENVIRONMENT || 'staging',
  },
  // Summary options
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)', 'p(99.9)'],
};

export function setup() {
  // Verify target is reachable before starting
  const res = http.get(`${BASE_URL}/health`, { headers: headers(), timeout: '10s' });
  if (res.status !== 200) {
    fail(`Health check failed: ${res.status} ${res.status_text}`);
  }
  console.log(`Target ${BASE_URL} is healthy`);
  return { baseUrl: BASE_URL };
}

export default function (data) {
  const base = data.baseUrl;

  // ─── 1. Static Assets (CDN effectiveness) ───
  group('Static Assets', () => {
    const assets = ['/assets/app.js', '/assets/styles.css', '/favicon.ico', '/manifest.json'];
    const asset = assets[Math.floor(Math.random() * assets.length)];

    const res = http.get(`${base}${asset}`, {
      headers: headers({ 'Accept': '*/*' }),
      tags: { type: 'static', asset },
    });
    record(res, `static ${asset} 200`, staticLatency, { asset });
    sleep(0.2);
  });

  // ─── 2. API - Read Heavy (Product Catalog) ───
  group('API - Catalog', () => {
    const page = Math.floor(Math.random() * 10) + 1;
    const limit = [10, 20, 50][Math.floor(Math.random() * 3)];

    const res = http.get(`${base}/api/products?page=${page}&limit=${limit}&sort=popularity`, {
      headers: headers(),
      tags: { type: 'api', endpoint: 'products.list' },
    });
    const ok = record(res, 'products.list 200', apiLatency, { endpoint: 'products.list' });

    if (ok && Math.random() < 0.3) {
      // 30% drill into product detail
      try {
        const products = res.json();
        if (products.data?.length) {
          const product = products.data[Math.floor(Math.random() * products.data.length)];
          const detailRes = http.get(`${base}/api/products/${product.id}`, {
            headers: headers(),
            tags: { type: 'api', endpoint: 'products.detail' },
          });
          record(detailRes, 'products.detail 200', apiLatency, { endpoint: 'products.detail' });
        }
      } catch (e) {
        // Invalid JSON, skip
      }
    }
    sleep(0.8);
  });

  // ─── 3. API - Search (Expensive) ───
  group('API - Search', () => {
    if (Math.random() < 0.25) { // 25% of iterations
      const term = searchTerms[Math.floor(Math.random() * searchTerms.length)];
      const res = http.get(`${base}/api/search?q=${encodeURIComponent(term)}&facets=category,brand,price`, {
        headers: headers(),
        tags: { type: 'api', endpoint: 'search' },
      });
      record(res, 'search 200', expensiveLatency, { endpoint: 'search', term });
      sleep(1.5);
    }
  });

  // ─── 4. API - Write (Orders) - Rate Limited ───
  group('API - Orders', () => {
    if (Math.random() < 0.1) { // 10% writes
      const payload = JSON.stringify({
        items: [
          { product_id: Math.floor(Math.random() * 1000) + 1, quantity: Math.floor(Math.random() * 3) + 1 },
        ],
        shipping: { method: 'standard' },
        idempotency_key: `k6-${__VU}-${__ITER}-${Date.now()}`,
      });

      const res = http.post(`${base}/api/orders`, payload, {
        headers: headers({ 'Content-Type': 'application/json' }),
        tags: { type: 'api', endpoint: 'orders.create' },
      });
      const ok = record(res, 'orders.create 201', apiLatency, { endpoint: 'orders.create' });
      if (ok) businessTxns.add(1);
      sleep(2);
    }
  });

  // ─── 5. Expensive Export / Report ───
  group('API - Export', () => {
    if (Math.random() < 0.02) { // 2% - very expensive
      const res = http.get(`${base}/api/admin/export?format=csv&range=30d&include=orders,users,revenue`, {
        headers: headers({ 'Accept': 'text/csv' }),
        tags: { type: 'api', endpoint: 'export' },
        timeout: '60s',
      });
      record(res, 'export 200', expensiveLatency, { endpoint: 'export' });
      sleep(5);
    }
  });

  // ─── 6. Auth / Session (if applicable) ───
  group('Auth', () => {
    if (Math.random() < 0.05) { // 5% token refresh
      const res = http.post(`${base}/api/auth/refresh`, null, {
        headers: headers({ 'Content-Type': 'application/json' }),
        tags: { type: 'api', endpoint: 'auth.refresh' },
      });
      record(res, 'auth.refresh 200', apiLatency, { endpoint: 'auth.refresh' });
    }
  });

  // Think time between "user sessions"
  sleep(Math.random() * 2 + 0.5);
}

export function teardown(data) {
  console.log(`Test completed against ${data.baseUrl}`);
  // Optional: trigger post-test cleanup, notify monitoring
}