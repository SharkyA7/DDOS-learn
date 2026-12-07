# Load Testing with k6 + GitHub Actions

## Quick Start

### 1. Prerequisites
- **Self-hosted runner** tagged `load-test` (recommended for network access to staging)
- **Repository secrets** (Settings → Secrets → Actions):
  - `K6_CLOUD_TOKEN` — Optional, for Grafana k6 Cloud results
  - `SLACK_WEBHOOK_URL` — Optional, for failure notifications

### 2. Configure Environments
Settings → Environments → Create `staging` and `preview`:
- `staging`: Protection rules (required reviewers), URL: `https://staging.yourapp.com`
- `preview`: No protection, URL pattern for PR previews

### 3. Run Manually
```bash
# From Actions tab → "Load Test" → "Run workflow"
# Or via CLI:
gh workflow run load-test.yml \
  -f environment=staging \
  -f scenario=stress
```

### 4. Local Development
```bash
# Install k6
brew install k6  # or: go install github.com/grafana/k6@latest

# Run locally against staging
BASE_URL=https://staging.yourapp.com \
k6 run ./tests/load/ddos-resilience-test.js

# Quick baseline (100 VU, 2 min)
k6 run --vus 100 --duration 2m \
  --env BASE_URL=https://staging.yourapp.com \
  ./tests/load/ddos-resilience-test.js
```

## Scenarios

| Scenario | Purpose | Duration | Max VUs |
|----------|---------|----------|---------|
| `baseline` | CI gate, regression detection | ~7 min | 500 |
| `stress` | Find breaking point | ~13 min | 3,000 |
| `soak` | Memory leaks, stability | ~42 min | 500 |
| `spike` | Auto-scale response | ~4 min | 3,000 |
| `breaking-point` | Capacity planning | ~22 min | 8,000 |

## Interpreting Results

### GitHub Step Summary
Each run posts a summary with:
- Request count, error rate, latency percentiles
- Threshold pass/fail (🟢/🔴)
- Comparison vs. baseline (on PRs)

### Artifacts
- `k6-summary-*.json` — Aggregated metrics (30-day retention)
- `k6-results-*.json` — Raw per-request data (7-day retention)

### k6 Cloud (if token configured)
- Real-time dashboard during test
- Historical trends, comparisons
- Shareable links for stakeholders

## Customizing the Test

### Add New Endpoints
Edit `ddos-resilience-test.js`:
```javascript
group('API - New Feature', () => {
  const res = http.get(`${base}/api/new-endpoint`, {
    headers: headers(),
    tags: { type: 'api', endpoint: 'new-feature' },
  });
  record(res, 'new-endpoint 200', apiLatency, { endpoint: 'new-feature' });
});
```

### Adjust Thresholds
In workflow dispatch or `options.thresholds`:
```js
thresholds: {
  'http_req_duration{type:api}': ['p(95)<500'],  // Stricter
  'http_req_failed': ['rate<0.005'],              // <0.5% errors
  'errors': ['rate<0.01'],
}
```

### Environment-Specific Config
Use GitHub Environments to set:
- `STAGING_BASE_URL` → `https://staging.yourapp.com`
- `PREVIEW_BASE_URL` → `https://preview-${{ github.event.number }}.yourapp.com`

## CI Integration

### PR Gate (Baseline)
Runs automatically on PR open/sync. Fails merge if thresholds violated.

### Scheduled (Weekly)
Runs every Sunday 03:00 UTC on `main` against staging.

### Pre-Release
```bash
gh workflow run load-test.yml -f environment=staging -f scenario=soak
```

## Troubleshooting

| Issue | Fix |
|-------|-----|
| `ECONNREFUSED` | Runner can't reach target → check VPC/security groups |
| `thresholds failed` | Expected — indicates regression or capacity issue |
| `OOM on runner` | Add `discardResponseBodies: true` to options |
| `rate limited` | Staging WAF blocking → add runner IPs to allowlist |
| `flaky results` | Increase warm-up stage, ensure stable baseline |

## Architecture

```
┌─────────────┐     ┌──────────────┐     ┌─────────────────┐
│ GitHub      │────▶│ Self-hosted  │────▶│ Staging /       │
│ Actions     │     │ Runner       │     │ Preview Env     │
│ (orchestr.) │     │ (k6 engine)  │     │ (target)        │
└─────────────┘     └──────────────┘     └─────────────────┘
                           │
                    ┌──────┴──────┐
                    ▼             ▼
             ┌──────────┐  ┌─────────────┐
             │ Artifacts│  │ k6 Cloud    │
             │ (JSON)   │  │ (optional)  │
             └──────────┘  └─────────────┘
```

## Security Notes

- **Never run against production** without formal approval
- Runner should be in same VPC as staging (no public internet egress needed)
- Secrets only accessible to `load-test` job (environment protection)
- Results contain no PII — only timing/status metrics
