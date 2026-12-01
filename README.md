# Cambridgeshire Cloud Worker Runners

Distributed 4-shard GitHub Actions runner for the Cambridgeshire local business collector, email enrichment, GoHighLevel batch sync, and Monday reporting pipeline.

## Architecture
- **Compute (`cambs-cloud-workers`)**: Public GitHub Actions runners execute 4 parallel scrape & email enrichment shards every ~2 hours, plus shard preparation and GoHighLevel batch sync (`100` full leads per batch).
- **Private State (`cambs-cloud-scraper`, `gh-state` branch)**: Stores `jobs-queue.json`, `exclusions.json`, `pending-full-leads.json`, `ghl-pushed-state.json`, `weekly-report-state.json`, `config.json`, and `stats.json` privately outside the public repository.

## Required GitHub Repository Secrets
Configure these secrets in **Settings -> Secrets and variables -> Actions**:
- `PRIVATE_STATE_TOKEN` — GitHub token with write access to `dragdigitalofficial/cambs-cloud-scraper` (`gh-state` branch)
- `GHL_TOKEN` — GoHighLevel Private Integration Token for contact upsert, notes, workflow enrollment, and weekly summary email
