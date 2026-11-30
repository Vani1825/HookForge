/**
 * JdbcMetricsRepository - Database queries for operational metrics and telemetry.
 * Supports tenant-scoped queries as well as system-wide aggregation when tenantId
 * is omitted, and provides dynamic date filtering across overview, time-series,
 * and status distribution metrics.
 */

import { query } from '../../config/database.js';
import logger from '../../utils/logger.js';

/**
 * Get aggregated overview metrics with optional date filtering and tenant scoping.
 *
 * @param {string|null} [tenantId] - Optional Tenant UUID
 * @param {Object} [filters={}] - Date filters
 * @param {string} [filters.created_after] - Start ISO date
 * @param {string} [filters.created_before] - End ISO date
 * @returns {Promise<Object>} Aggregated overview metrics
 */
export async function getOverview(tenantId, filters = {}) {
  try {
    // 1. Events count
    const eventConditions = [];
    const eventParams = [];
    let eIdx = 1;

    if (tenantId) {
      eventConditions.push(`tenant_id = $${eIdx++}`);
      eventParams.push(tenantId);
    }
    if (filters.created_after) {
      eventConditions.push(`created_at >= $${eIdx++}`);
      eventParams.push(filters.created_after);
    }
    if (filters.created_before) {
      eventConditions.push(`created_at <= $${eIdx++}`);
      eventParams.push(filters.created_before);
    }

    const eventWhere = eventConditions.length ? `WHERE ${eventConditions.join(' AND ')}` : '';
    const eventsResult = await query(
      `SELECT count(*)::int AS count FROM events ${eventWhere}`,
      eventParams
    );
    const totalEvents = eventsResult.rows[0]?.count || 0;

    // 2. Deliveries count and states
    const delConditions = [];
    const delParams = [];
    let dIdx = 1;

    if (tenantId) {
      delConditions.push(`ep.tenant_id = $${dIdx++}`);
      delParams.push(tenantId);
    }
    if (filters.created_after) {
      delConditions.push(`d.created_at >= $${dIdx++}`);
      delParams.push(filters.created_after);
    }
    if (filters.created_before) {
      delConditions.push(`d.created_at <= $${dIdx++}`);
      delParams.push(filters.created_before);
    }

    const delWhere = delConditions.length ? `WHERE ${delConditions.join(' AND ')}` : '';
    const deliveriesResult = await query(
      `SELECT
         count(*)::int AS total,
         count(CASE WHEN d.state = 'SUCCEEDED' THEN 1 END)::int AS succeeded,
         count(CASE WHEN d.state = 'DEAD' THEN 1 END)::int AS failed,
         count(CASE WHEN d.state IN ('PENDING', 'IN_FLIGHT', 'RETRYING') THEN 1 END)::int AS pending,
         count(CASE WHEN d.state = 'PENDING' THEN 1 END)::int AS pending_only,
         count(CASE WHEN d.state = 'IN_FLIGHT' THEN 1 END)::int AS in_flight,
         count(CASE WHEN d.state = 'RETRYING' THEN 1 END)::int AS retrying
       FROM deliveries d
       JOIN endpoints ep ON d.endpoint_id = ep.id
       ${delWhere}`,
      delParams
    );
    const delRow = deliveriesResult.rows[0] || {};
    const totalDeliveries = delRow.total || 0;
    const succeededDeliveries = delRow.succeeded || 0;
    const failedDeliveries = delRow.failed || 0;
    const pendingDeliveries = delRow.pending || 0;
    const pendingCount = delRow.pending_only !== undefined ? delRow.pending_only : pendingDeliveries;
    const inFlightCount = delRow.in_flight !== undefined ? delRow.in_flight : 0;
    const retryingCount = delRow.retrying !== undefined ? delRow.retrying : 0;
    const queueBacklog = pendingCount + retryingCount;
    const currentlyProcessing = inFlightCount;
    const successRate = totalDeliveries > 0
      ? Math.round((succeededDeliveries / totalDeliveries) * 1000) / 10
      : 100;

    // 3. Average latency
    const latConditions = [];
    const latParams = [];
    let lIdx = 1;

    if (tenantId) {
      latConditions.push(`ep.tenant_id = $${lIdx++}`);
      latParams.push(tenantId);
    }
    if (filters.created_after) {
      latConditions.push(`d.created_at >= $${lIdx++}`);
      latParams.push(filters.created_after);
    }
    if (filters.created_before) {
      latConditions.push(`d.created_at <= $${lIdx++}`);
      latParams.push(filters.created_before);
    }

    const latWhere = latConditions.length ? `WHERE ${latConditions.join(' AND ')}` : '';
    const latencyResult = await query(
      `SELECT COALESCE(ROUND(AVG(da.latency_ms)), 0)::int AS avg_latency
       FROM delivery_attempts da
       JOIN deliveries d ON da.delivery_id = d.id
       JOIN endpoints ep ON d.endpoint_id = ep.id
       ${latWhere}`,
      latParams
    );
    const averageLatencyMs = latencyResult.rows[0]?.avg_latency || 0;

    // 4. Endpoints summary
    const epConditions = [];
    const epParams = [];
    if (tenantId) {
      epConditions.push('tenant_id = $1');
      epParams.push(tenantId);
    }
    const epWhere = epConditions.length ? `WHERE ${epConditions.join(' AND ')}` : '';
    const endpointsResult = await query(
      `SELECT
         count(*)::int AS total,
         count(CASE WHEN active = true THEN 1 END)::int AS active,
         count(CASE WHEN circuit_state = 'OPEN' THEN 1 END)::int AS open_circuits
       FROM endpoints
       ${epWhere}`,
      epParams
    );
    const epRow = endpointsResult.rows[0] || {};
    const totalEndpoints = epRow.total || 0;
    const activeEndpoints = epRow.active || 0;
    const openCircuits = epRow.open_circuits || 0;

    return {
      totalEvents,
      totalDeliveries,
      succeededDeliveries,
      failedDeliveries,
      pendingDeliveries,
      pendingCount,
      inFlightCount,
      retryingCount,
      queueBacklog,
      currentlyProcessing,
      deadLetterCount: failedDeliveries,
      successRate,
      averageLatencyMs,
      activeEndpoints,
      totalEndpoints,
      openCircuits,
    };
  } catch (error) {
    logger.error('Failed to get overview metrics', { tenantId, error: error.message });
    throw error;
  }
}

/**
 * Get time-series throughput with consistent date boundaries and gap-filling
 * for empty periods.
 *
 * @param {string|null} [tenantId] - Optional Tenant UUID
 * @param {Object} [filters={}] - Date filters
 * @param {string} [filters.created_after] - Start ISO date
 * @param {string} [filters.created_before] - End ISO date
 * @param {string} [filters.range] - Preset range (24h, 7d, 30d)
 * @returns {Promise<Array>} Time-series data points
 */
export async function getTimeSeries(tenantId, filters = {}) {
  try {
    const conditions = [];
    const params = [];
    let idx = 1;

    if (tenantId) {
      conditions.push(`ep.tenant_id = $${idx++}`);
      params.push(tenantId);
    }

    let startDate;
    let endDate;

    if (filters.created_after) {
      startDate = new Date(filters.created_after);
      conditions.push(`d.created_at >= $${idx++}`);
      params.push(filters.created_after);
    } else if (filters.range === '7d') {
      startDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      conditions.push(`d.created_at >= $${idx++}`);
      params.push(startDate.toISOString());
    } else if (filters.range === '30d') {
      startDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      conditions.push(`d.created_at >= $${idx++}`);
      params.push(startDate.toISOString());
    } else {
      // Default: last 24 hours
      startDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
      conditions.push(`d.created_at >= $${idx++}`);
      params.push(startDate.toISOString());
    }

    if (filters.created_before) {
      endDate = new Date(filters.created_before);
      conditions.push(`d.created_at <= $${idx++}`);
      params.push(filters.created_before);
    } else {
      endDate = new Date();
    }

    const spanMs = endDate.getTime() - startDate.getTime();
    const isDaily = spanMs > 25 * 60 * 60 * 1000;
    const truncUnit = isDaily ? 'day' : 'hour';

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT
         date_trunc('${truncUnit}', d.created_at) AS bucket_time,
         count(*)::int AS total,
         count(CASE WHEN d.state = 'SUCCEEDED' THEN 1 END)::int AS succeeded,
         count(CASE WHEN d.state = 'DEAD' THEN 1 END)::int AS failed,
         count(CASE WHEN d.state IN ('PENDING', 'IN_FLIGHT', 'RETRYING') THEN 1 END)::int AS pending
       FROM deliveries d
       JOIN endpoints ep ON d.endpoint_id = ep.id
       ${whereClause}
       GROUP BY date_trunc('${truncUnit}', d.created_at)
       ORDER BY date_trunc('${truncUnit}', d.created_at) ASC`;

    const result = await query(sql, params);

    // Map queried rows by time key
    const rowMap = new Map();
    for (const row of result.rows) {
      const bDate = new Date(row.bucket_time);
      if (!isNaN(bDate.getTime())) {
        const key = isDaily
          ? bDate.toISOString().slice(0, 10)
          : bDate.toISOString().slice(0, 13);
        rowMap.set(key, {
          total: Number(row.total) || 0,
          succeeded: Number(row.succeeded) || 0,
          failed: Number(row.failed) || 0,
          pending: Number(row.pending) || 0,
        });
      }
    }

    // Generate unbroken sequence of buckets so empty periods display accurately
    const buckets = [];
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    if (isDaily) {
      const numDays = Math.max(1, Math.ceil(spanMs / (24 * 60 * 60 * 1000)));
      for (let i = numDays - 1; i >= 0; i--) {
        const d = new Date(endDate.getTime() - i * 24 * 60 * 60 * 1000);
        const key = d.toISOString().slice(0, 10);
        const label = `${monthNames[d.getUTCMonth()]} ${d.getUTCDate()}`;
        const data = rowMap.get(key) || { total: 0, succeeded: 0, failed: 0, pending: 0 };
        buckets.push({
          timestamp: key,
          label,
          total: data.total,
          succeeded: data.succeeded,
          failed: data.failed,
          pending: data.pending,
        });
      }
    } else {
      const numHours = 24;
      for (let i = numHours - 1; i >= 0; i--) {
        const d = new Date(endDate.getTime() - i * 60 * 60 * 1000);
        const key = d.toISOString().slice(0, 13);
        let h = d.getUTCHours();
        const ampm = h >= 12 ? 'PM' : 'AM';
        h = h % 12;
        h = h ? h : 12;
        const label = `${h} ${ampm}`;
        const timestamp = `${String(d.getUTCHours()).padStart(2, '0')}:00`;
        const data = rowMap.get(key) || { total: 0, succeeded: 0, failed: 0, pending: 0 };
        buckets.push({
          timestamp,
          label,
          total: data.total,
          succeeded: data.succeeded,
          failed: data.failed,
          pending: data.pending,
        });
      }
    }

    return buckets;
  } catch (error) {
    logger.error('Failed to get time series metrics', { tenantId, error: error.message });
    throw error;
  }
}

/**
 * Get delivery status distribution with optional date filtering and tenant scoping.
 *
 * @param {string|null} [tenantId] - Optional Tenant UUID
 * @param {Object} [filters={}] - Date filters
 * @param {string} [filters.created_after] - Start ISO date
 * @param {string} [filters.created_before] - End ISO date
 * @returns {Promise<Array>} Status distribution array
 */
export async function getStatusDistribution(tenantId, filters = {}) {
  try {
    const conditions = [];
    const params = [];
    let idx = 1;

    if (tenantId) {
      conditions.push(`ep.tenant_id = $${idx++}`);
      params.push(tenantId);
    }
    if (filters.created_after) {
      conditions.push(`d.created_at >= $${idx++}`);
      params.push(filters.created_after);
    }
    if (filters.created_before) {
      conditions.push(`d.created_at <= $${idx++}`);
      params.push(filters.created_before);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await query(
      `SELECT
         d.state,
         count(*)::int AS count
       FROM deliveries d
       JOIN endpoints ep ON d.endpoint_id = ep.id
       ${whereClause}
       GROUP BY d.state`,
      params
    );

    const counts = {
      SUCCEEDED: 0,
      RETRYING: 0,
      DEAD: 0,
      IN_FLIGHT: 0,
      PENDING: 0,
    };

    for (const row of result.rows) {
      if (counts[row.state] !== undefined) {
        counts[row.state] = Number(row.count) || 0;
      }
    }

    return [
      { name: 'Succeeded', value: counts.SUCCEEDED, color: '#10b981' },
      { name: 'Retrying', value: counts.RETRYING, color: '#f59e0b' },
      { name: 'Dead Letter', value: counts.DEAD, color: '#ef4444' },
      { name: 'In Flight', value: counts.IN_FLIGHT, color: '#6366f1' },
      { name: 'Pending', value: counts.PENDING, color: '#3b82f6' },
    ];
  } catch (error) {
    logger.error('Failed to get status distribution', { tenantId, error: error.message });
    throw error;
  }
}

/**
 * Get real-time delivery queue telemetry and performance metrics.
 * Provides tenant-isolated counts for all lifecycle states, queue backlog,
 * processing throughput rate, waiting time, and oldest pending delivery age.
 *
 * @param {string|null} [tenantId] - Optional tenant UUID for tenant scoping
 * @returns {Promise<Object>} Comprehensive queue metrics
 */
export async function getQueueMetrics(tenantId = null) {
  try {
    const conditions = [];
    const params = [];
    let idx = 1;

    if (tenantId) {
      conditions.push(`ep.tenant_id = $${idx++}`);
      params.push(tenantId);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    // Primary queue snapshot query
    const mainQuery = `
      SELECT
        count(*)::int AS total_deliveries,
        count(CASE WHEN d.state = 'PENDING' THEN 1 END)::int AS pending_count,
        count(CASE WHEN d.state = 'IN_FLIGHT' THEN 1 END)::int AS in_flight_count,
        count(CASE WHEN d.state = 'SCHEDULED' THEN 1 END)::int AS scheduled_count,
        count(CASE WHEN d.state = 'RETRYING' THEN 1 END)::int AS retrying_count,
        count(CASE WHEN d.state = 'DEAD' THEN 1 END)::int AS dead_letter_count,
        count(CASE WHEN d.state = 'SUCCEEDED' THEN 1 END)::int AS succeeded_count,
        COALESCE(
          EXTRACT(EPOCH FROM (NOW() - MIN(CASE WHEN d.state IN ('PENDING', 'RETRYING') THEN d.created_at END)))::int,
          0
        ) AS oldest_pending_age_seconds,
        COALESCE(
          ROUND(AVG(
            CASE
              WHEN d.state IN ('PENDING', 'RETRYING') THEN EXTRACT(EPOCH FROM (NOW() - d.created_at)) * 1000
              WHEN d.last_attempt_at IS NOT NULL THEN EXTRACT(EPOCH FROM (d.last_attempt_at - d.created_at)) * 1000
              ELSE NULL
            END
          ))::int,
          0
        ) AS average_waiting_time_ms
      FROM deliveries d
      JOIN endpoints ep ON d.endpoint_id = ep.id
      ${whereClause}
    `;

    // Recent throughput rate query (attempts over past 5 minutes)
    const rateConditions = [...conditions];
    const rateParams = [...params];
    rateConditions.push(`da.created_at >= NOW() - INTERVAL '5 minutes'`);
    const rateWhere = `WHERE ${rateConditions.join(' AND ')}`;

    const rateQuery = `
      SELECT count(*)::int AS recent_attempts
      FROM delivery_attempts da
      JOIN deliveries d ON da.delivery_id = d.id
      JOIN endpoints ep ON d.endpoint_id = ep.id
      ${rateWhere}
    `;

    const [mainResult, rateResult] = await Promise.all([
      query(mainQuery, params),
      Promise.resolve(query(rateQuery, rateParams)).catch((err) => {
        logger.warn('Failed to query delivery attempts for processing rate', { error: err.message });
        return { rows: [{ recent_attempts: 0 }] };
      }),
    ]);

    const row = mainResult.rows[0] || {};
    const totalDeliveries = row.total_deliveries || 0;
    const pendingCount = row.pending_count || 0;
    const inFlightCount = row.in_flight_count || 0;
    const scheduledCount = row.scheduled_count || 0;
    const retryingCount = row.retrying_count || 0;
    const deadLetterCount = row.dead_letter_count || 0;
    const succeededCount = row.succeeded_count || 0;
    const failedCount = deadLetterCount;
    const queueBacklog = pendingCount + retryingCount;
    const activeQueueLoad = queueBacklog + inFlightCount;
    const oldestPendingAgeSeconds = row.oldest_pending_age_seconds || 0;
    const averageWaitingTimeMs = row.average_waiting_time_ms || 0;

    const recentAttempts = rateResult.rows[0]?.recent_attempts || 0;
    // 5 minutes = 300 seconds; rate in deliveries per second
    const queueProcessingRate = Math.round((recentAttempts / 300) * 100) / 100;

    return {
      totalQueued: totalDeliveries,
      totalDeliveries,
      pendingCount,
      pendingDeliveries: pendingCount,
      inFlightCount,
      currentlyProcessing: inFlightCount,
      scheduledCount,
      scheduledDeliveries: scheduledCount,
      retryingCount,
      deadLetterCount,
      failedDeliveries: deadLetterCount,
      succeededCount,
      succeededDeliveries: succeededCount,
      failedCount,
      queueBacklog,
      activeQueueLoad,
      queueProcessingRate,
      averageWaitingTimeMs,
      oldestPendingAgeSeconds,
      timestamp: new Date().toISOString(),
    };
  } catch (error) {
    logger.error('Failed to get queue metrics', { tenantId, error: error.message });
    throw error;
  }
}

export default {
  getOverview,
  getTimeSeries,
  getStatusDistribution,
  getQueueMetrics,
};
