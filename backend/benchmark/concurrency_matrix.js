/**
 * Concurrency Matrix Benchmark Runner for HookForge.
 * Evaluates application throughput, latency distribution, and stability
 * across progressive concurrency tiers: 1, 5, 10, 25, and 50 workers.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import app from '../src/app.js';
import { testConnection } from '../src/config/database.js';
import { initRedis, closeRedis } from '../src/config/redis.js';
import { BenchmarkEngine } from './engine.js';
import { DEFAULT_DEV_API_KEY } from './scenarios.js';
import { formatJsonReport } from './reporter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RESULTS_DIR = path.join(__dirname, 'results');

const BENCHMARK_PORT = parseInt(process.env.BENCHMARK_PORT || '8081', 10);
const BENCHMARK_BASE_URL = process.env.BENCHMARK_BASE_URL || `http://127.0.0.1:${BENCHMARK_PORT}`;
const API_KEY = process.env.BENCHMARK_API_KEY || DEFAULT_DEV_API_KEY;

const CONCURRENCY_LEVELS = [
  { concurrency: 1, requests: 20 },
  { concurrency: 5, requests: 30 },
  { concurrency: 10, requests: 40 },
  { concurrency: 25, requests: 50 },
  { concurrency: 50, requests: 50 },
];

async function isServerRunning(url) {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
    return res.status === 200 || res.status === 503;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runConcurrencyMatrix(options = {}) {
  await fs.mkdir(RESULTS_DIR, { recursive: true });

  const baseUrl = options.baseUrl || BENCHMARK_BASE_URL;
  const apiKey = options.apiKey || API_KEY;
  const targetPath = options.path || '/endpoints';

  console.log('=============================================================================');
  console.log('             HookForge Concurrency Scaling Performance Benchmark            ');
  console.log('=============================================================================');
  console.log(`Target URL:       ${baseUrl}${targetPath}`);
  console.log(`Concurrency Grid: ${CONCURRENCY_LEVELS.map((c) => c.concurrency).join(', ')} workers`);
  console.log('-----------------------------------------------------------------------------');

  await testConnection();
  await initRedis();

  let server = null;
  const alreadyRunning = await isServerRunning(baseUrl);
  if (!alreadyRunning) {
    server = await new Promise((resolve, reject) => {
      const s = app.listen(BENCHMARK_PORT, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
  }

  const matrixResults = [];

  try {
    for (const tier of CONCURRENCY_LEVELS) {
      console.log(`>>> Benchmarking concurrency tier: ${tier.concurrency} concurrent workers (${tier.requests} reqs)...`);

      // Reset sliding window
      await sleep(1100);

      const engine = new BenchmarkEngine({
        baseUrl,
        path: targetPath,
        method: 'GET',
        headers: { 'X-API-Key': apiKey },
        requests: tier.requests,
        concurrency: tier.concurrency,
        timeoutMs: 5000,
      });

      const result = await engine.run();
      matrixResults.push({
        concurrency: tier.concurrency,
        requests: tier.requests,
        ...result,
      });

      console.log(
        `    Done. Throughput: ${result.stats.throughputRps} req/s | Avg Latency: ${result.stats.latencies.avgMs} ms | P95: ${result.stats.latencies.p95Ms} ms | Success: ${result.stats.successRatePct}%\n`
      );
    }

    const reportData = {
      title: 'HookForge Concurrency Scaling Benchmark Report',
      timestamp: new Date().toISOString(),
      target: {
        baseUrl,
        path: targetPath,
      },
      tiers: matrixResults.map((r) => ({
        concurrency: r.concurrency,
        requests: r.stats.totalRequests,
        successfulRequests: r.stats.successfulRequests,
        failedRequests: r.stats.failedRequests,
        successRatePct: r.stats.successRatePct,
        throughputRps: r.stats.throughputRps,
        avgLatencyMs: r.stats.latencies.avgMs,
        p50Ms: r.stats.latencies.p50Ms,
        p90Ms: r.stats.latencies.p90Ms,
        p95Ms: r.stats.latencies.p95Ms,
        p99Ms: r.stats.latencies.p99Ms,
        minMs: r.stats.latencies.minMs,
        maxMs: r.stats.latencies.maxMs,
        statusDistribution: r.stats.statusDistribution,
      })),
    };

    const outPath = path.join(RESULTS_DIR, 'concurrency_matrix_report.json');
    await fs.writeFile(outPath, formatJsonReport(reportData), 'utf-8');
    console.log(`Saved Concurrency Matrix Report: ${outPath}\n`);

    // Output formatted ASCII table
    console.log('========================================================================================================');
    console.log('                               HOOKFORGE CONCURRENCY SCALING SUMMARY                                    ');
    console.log('========================================================================================================');
    console.log(
      'Concurrency'.padEnd(14) +
      'Requests'.padStart(10) +
      'Success%'.padStart(10) +
      'RPS'.padStart(12) +
      'Avg(ms)'.padStart(12) +
      'P50(ms)'.padStart(10) +
      'P95(ms)'.padStart(10) +
      'P99(ms)'.padStart(10)
    );
    console.log('--------------------------------------------------------------------------------------------------------');
    for (const t of reportData.tiers) {
      console.log(
        `${String(t.concurrency).padEnd(14)}${String(t.requests).padStart(10)}${`${t.successRatePct.toFixed(1)}%`.padStart(10)}${t.throughputRps.toFixed(1).padStart(12)}${t.avgLatencyMs.toFixed(2).padStart(12)}${t.p50Ms.toFixed(2).padStart(10)}${t.p95Ms.toFixed(2).padStart(10)}${t.p99Ms.toFixed(2).padStart(10)}`
      );
    }
    console.log('========================================================================================================\n');

    return reportData;
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeRedis().catch(() => {});
  }
}

if (process.argv[1] && process.argv[1].endsWith('concurrency_matrix.js')) {
  runConcurrencyMatrix().catch((err) => {
    console.error('Concurrency matrix benchmark failed:', err);
    process.exit(1);
  });
}

export default runConcurrencyMatrix;
