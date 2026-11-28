/**
 * Automated Suite Runner for HookForge Performance Benchmarks.
 * Ensures PostgreSQL and Redis are initialized,
 * starts or reuses the HookForge application server,
 * executes the complete benchmark scenarios across cache and rate limit boundaries,
 * saves structured JSON reports in backend/benchmark/results/,
 * generates a consolidated comparison report, displays terminal summaries,
 * and gracefully shuts down test resources.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import app from '../src/app.js';
import { testConnection } from '../src/config/database.js';
import { initRedis, closeRedis } from '../src/config/redis.js';
import { cacheService } from '../src/services/cache/cacheService.js';
import { runScenario, SCENARIO_NAMES, DEFAULT_DEV_API_KEY } from './scenarios.js';
import {
  formatJsonReport,
  formatCliSummary,
  formatConsolidatedReport,
  formatConsolidatedCliTable,
} from './reporter.js';
import { runConcurrencyMatrix } from './concurrency_matrix.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RESULTS_DIR = path.join(__dirname, 'results');

const BENCHMARK_PORT = parseInt(process.env.BENCHMARK_PORT || '8081', 10);
const BENCHMARK_BASE_URL = process.env.BENCHMARK_BASE_URL || `http://127.0.0.1:${BENCHMARK_PORT}`;
const API_KEY = process.env.BENCHMARK_API_KEY || DEFAULT_DEV_API_KEY;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Check if target server is already responsive.
 */
async function isServerRunning(url) {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
    return res.status === 200 || res.status === 503;
  } catch {
    return false;
  }
}

async function main() {
  await fs.mkdir(RESULTS_DIR, { recursive: true });

  console.log('=============================================================================');
  console.log('             HookForge Automated Performance Benchmark Suite                ');
  console.log('=============================================================================');
  console.log(`Target Base URL:  ${BENCHMARK_BASE_URL}`);
  console.log(`API Key Config:   ${API_KEY ? `${API_KEY.slice(0, 10)}...[CONFIGURED]` : 'NONE'}`);
  console.log('-----------------------------------------------------------------------------');

  // Verify PostgreSQL and Redis connectivity
  try {
    console.log('Checking database connectivity...');
    await testConnection();
    console.log('Database connection verified (PostgreSQL).');
  } catch (err) {
    console.error('Database connection failed:', err.message);
    process.exit(1);
  }

  try {
    console.log('Initializing Redis connection...');
    const redisOk = await initRedis();
    console.log(`Redis connection ${redisOk ? 'verified (READY)' : 'disabled/fallback'}.`);
  } catch (err) {
    console.warn('Redis init notice:', err.message);
  }

  let server = null;
  const alreadyRunning = await isServerRunning(BENCHMARK_BASE_URL);

  if (alreadyRunning) {
    console.log(`Existing HookForge server detected at ${BENCHMARK_BASE_URL}. Reusing active server.`);
  } else {
    console.log(`Starting HookForge test application on 127.0.0.1:${BENCHMARK_PORT}...`);
    server = await new Promise((resolve, reject) => {
      const s = app.listen(BENCHMARK_PORT, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
    console.log(`HookForge test server started and listening at ${BENCHMARK_BASE_URL}.\n`);
  }

  const results = {};

  try {
    // Scenario 1: Health probe (25 requests within 30/min health limit, concurrency 5)
    console.log('>>> [1/5] Executing Scenario: health (25 requests, concurrency 5)...');
    const healthResult = await runScenario(SCENARIO_NAMES.HEALTH, {
      baseUrl: BENCHMARK_BASE_URL,
      requests: 25,
      concurrency: 5,
    });
    const healthPath = path.join(RESULTS_DIR, 'health_report.json');
    await fs.writeFile(healthPath, formatJsonReport(healthResult), 'utf-8');
    console.log(formatCliSummary(healthResult));
    console.log(`Saved: ${healthPath}\n`);
    results.health = healthResult;

    // Wait for tenant window
    await sleep(1100);

    // Scenario 2: Cached endpoints list (50 requests, concurrency 5, dev auth)
    console.log('>>> [2/5] Executing Scenario: endpoints_list (50 requests, concurrency 5)...');
    const endpointsResult = await runScenario(SCENARIO_NAMES.ENDPOINTS_LIST, {
      baseUrl: BENCHMARK_BASE_URL,
      path: '/endpoints',
      requests: 50,
      concurrency: 5,
      apiKey: API_KEY,
    });
    const endpointsPath = path.join(RESULTS_DIR, 'endpoints_list_report.json');
    await fs.writeFile(endpointsPath, formatJsonReport(endpointsResult), 'utf-8');
    console.log(formatCliSummary(endpointsResult));
    console.log(`Saved: ${endpointsPath}\n`);
    results.endpoints_list = endpointsResult;

    // Wait for tenant window
    await sleep(1100);

    // Scenario 3: Analytics overview (50 requests, concurrency 5, dev auth)
    console.log('>>> [3/5] Executing Scenario: analytics_overview (50 requests, concurrency 5)...');
    const analyticsResult = await runScenario(SCENARIO_NAMES.ANALYTICS_OVERVIEW, {
      baseUrl: BENCHMARK_BASE_URL,
      path: '/metrics/overview',
      requests: 50,
      concurrency: 5,
      apiKey: API_KEY,
    });
    const analyticsPath = path.join(RESULTS_DIR, 'analytics_overview_report.json');
    await fs.writeFile(analyticsPath, formatJsonReport(analyticsResult), 'utf-8');
    console.log(formatCliSummary(analyticsResult));
    console.log(`Saved: ${analyticsPath}\n`);
    results.analytics_overview = analyticsResult;

    // Wait for tenant window
    await sleep(1100);

    // Scenario 4: Cold vs warm cache comparison on /endpoints
    console.log('>>> [4/5] Executing Scenario: cold_vs_warm_cache (1 cold, 30 warm, concurrency 5)...');
    // Invalidate Redis cache first to guarantee a genuine cold miss
    try {
      await cacheService.delPattern('tenant:*:endpoints*');
      await cacheService.delPattern('tenant:*:metrics*');
    } catch {
      // In-memory fallback
    }

    const coldWarmResult = await runScenario(SCENARIO_NAMES.COLD_VS_WARM, {
      baseUrl: BENCHMARK_BASE_URL,
      path: '/endpoints',
      requests: 30,
      concurrency: 5,
      apiKey: API_KEY,
    });
    const coldWarmPath = path.join(RESULTS_DIR, 'cold_vs_warm_cache_report.json');
    await fs.writeFile(coldWarmPath, formatJsonReport(coldWarmResult), 'utf-8');
    console.log(formatCliSummary(coldWarmResult));
    console.log(`Saved: ${coldWarmPath}\n`);
    results.cold_vs_warm = coldWarmResult;

    // Wait for rate limit window
    await sleep(1100);

    // Scenario 5: Rate limit evaluation (45 requests, concurrency 10 against health limiter)
    console.log('>>> [5/5] Executing Scenario: rate_limit_probe (45 requests, concurrency 10)...');
    const rateLimitResult = await runScenario(SCENARIO_NAMES.RATE_LIMIT_PROBE, {
      baseUrl: BENCHMARK_BASE_URL,
      path: '/health',
      requests: 45,
      concurrency: 10,
    });
    const rateLimitPath = path.join(RESULTS_DIR, 'rate_limit_probe_report.json');
    await fs.writeFile(rateLimitPath, formatJsonReport(rateLimitResult), 'utf-8');
    console.log(formatCliSummary(rateLimitResult));
    console.log(`Saved: ${rateLimitPath}\n`);
    results.rate_limit_probe = rateLimitResult;

    // Consolidated Comparison Report
    console.log('>>> Generating Consolidated Benchmark Comparison Report...');
    const consolidatedPath = path.join(RESULTS_DIR, 'consolidated_report.json');
    await fs.writeFile(consolidatedPath, formatConsolidatedReport(results), 'utf-8');
    console.log(`Saved Consolidated Report: ${consolidatedPath}\n`);

    console.log(formatConsolidatedCliTable(results));
    console.log('\nAll 5 benchmark scenarios successfully executed and validated.');

    // Concurrency Scaling Matrix
    console.log('\n>>> Executing Multi-Tier Concurrency Scaling Matrix (1, 5, 10, 25, 50 workers)...');
    await runConcurrencyMatrix({
      baseUrl: BENCHMARK_BASE_URL,
      apiKey: API_KEY,
      path: '/endpoints',
    });

  } catch (err) {
    console.error('Benchmark suite execution failed:', err);
    process.exitCode = 1;
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      console.log('HookForge test application server closed cleanly.');
    }
    await closeRedis().catch(() => {});
  }
}

main();
