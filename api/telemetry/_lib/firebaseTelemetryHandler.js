import {
  getFirebaseAdmin,
  handleCors,
  isAuthorizedDoctorEmail,
  sendError,
  verifyFirebaseBearerToken
} from '../../_lib/passkeyServer.js';

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_VERSION_PAGES = 5;
const VERSION_PAGE_SIZE = 100;
const MAX_METRIC_PAGES = 5;
const HOUR_SECONDS = 3600;
const DAY_SECONDS = 86400;
const QUOTA_TIME_ZONE = 'America/Los_Angeles';
const DEFAULT_PROJECT_ID = 'barman-homoeo-hall';

const SPARK_LIMITS = {
  readsPerDay: 50000,
  writesPerDay: 20000,
  deletesPerDay: 20000,
  firestoreStorageBytes: 1024 * 1024 * 1024, // 1 GiB
  hostingStorageBytes: 10 * 1024 * 1024 * 1024, // 10 GB
  hostingBandwidthPerDayBytes: 360 * 1024 * 1024, // 360 MB/day
  cloudStorageBytes: 5 * 1024 * 1024 * 1024, // 5 GB (US regions only)
  cloudStorageEgressPerMonthBytes: 100 * 1024 * 1024 * 1024 // 100 GB/mo (US regions only)
};

const CLOUD_STORAGE_FREE_REGIONS = new Set(['us-central1', 'us-west1', 'us-east1']);

export function isFreeTierStorageRegion(location = '') {
  return CLOUD_STORAGE_FREE_REGIONS.has(String(location || '').trim().toLowerCase());
}

function resolveStorageBucketName(projectId) {
  const configured = String(
    process.env.FIREBASE_STORAGE_BUCKET || process.env.VITE_FIREBASE_STORAGE_BUCKET || ''
  ).trim();
  if (configured) return configured.replace(/^gs:\/\//, '').replace(/\/+$/, '');
  return `${projectId}.firebasestorage.app`;
}

async function fetchStorageBucketMeta(bucketName, accessToken) {
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}?fields=name,location,locationType,storageClass`;
  return fetchGcpJson(url, accessToken);
}

const responseCache = new Map();
const inFlightRequests = new Map();

function resolveProjectId() {
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.project_id) return String(parsed.project_id).trim();
    }
  } catch {
    // Fallback below
  }
  return process.env.VITE_FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID;
}

async function getGcpAccessToken() {
  const app = getFirebaseAdmin();
  const credential = app.options?.credential;
  if (!credential || typeof credential.getAccessToken !== 'function') {
    throw new Error('Firebase Admin credential cannot mint OAuth access tokens.');
  }
  const tokenInfo = await credential.getAccessToken();
  if (!tokenInfo?.access_token) {
    throw new Error('Could not obtain Google Cloud access token.');
  }
  return tokenInfo.access_token;
}

async function fetchGcpJson(url, accessToken) {
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = payload?.error?.message || `Google API request failed (${res.status}).`;
    const err = new Error(msg);
    err.statusCode = res.status;
    throw err;
  }
  return payload;
}

function getNumericPointValue(point) {
  const val = point?.value || {};
  if (val.int64Value !== undefined) return Number(val.int64Value) || 0;
  if (val.doubleValue !== undefined) return Number(val.doubleValue) || 0;
  return 0;
}

export function toQuotaDateKey(isoTime) {
  if (!isoTime) return '';
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return '';
  // Format YYYY-MM-DD in America/Los_Angeles to match Firebase daily quota reset (midnight PT)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: QUOTA_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}

function getTimeZoneOffsetMs(date, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  return asUtc - date.getTime();
}

export function getQuotaDayStartUtc(dateKey) {
  const [year, month, day] = String(dateKey).split('-').map(Number);
  const approxNoonUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const offsetAtNoon = getTimeZoneOffsetMs(approxNoonUtc, QUOTA_TIME_ZONE);
  const midnightGuess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - offsetAtNoon);
  // Second pass ensures exact midnight PT on DST transition dates
  const offsetAtMidnight = getTimeZoneOffsetMs(midnightGuess, QUOTA_TIME_ZONE);
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - offsetAtMidnight);
}

function shiftDateKey(dateKey, deltaDays) {
  const [year, month, day] = String(dateKey).split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidQuotaDateKey(dateKey) {
  if (!DATE_KEY_RE.test(String(dateKey || ''))) return false;
  const [year, month, day] = String(dateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function buildSingleQuotaDayRange(dateKey, now = new Date()) {
  if (!isValidQuotaDateKey(dateKey)) {
    const err = new Error('Invalid date format. Use YYYY-MM-DD.');
    err.statusCode = 400;
    throw err;
  }
  const todayKey = toQuotaDateKey(now.toISOString());
  if (dateKey > todayKey) {
    const err = new Error('Cannot load telemetry for a future date.');
    err.statusCode = 400;
    throw err;
  }
  const startUtc = getQuotaDayStartUtc(dateKey);
  const nextDayUtc = getQuotaDayStartUtc(shiftDateKey(dateKey, 1));
  const endUtc = nextDayUtc.getTime() < now.getTime() ? nextDayUtc : now;
  return {
    startTime: startUtc.toISOString(),
    endTime: endUtc.toISOString(),
    startKey: dateKey,
    todayKey: dateKey
  };
}

export function buildQuotaDateRange(days, now = new Date()) {
  const safeDays = Math.max(1, Math.floor(Number(days) || 1));
  const todayKey = toQuotaDateKey(now.toISOString());
  const startKey = shiftDateKey(todayKey, -(safeDays - 1));
  const startTime = getQuotaDayStartUtc(startKey).toISOString();
  return { startTime, endTime: now.toISOString(), startKey, todayKey };
}

async function fetchMonitoringMetric({
  projectId,
  accessToken,
  metricType,
  startTime,
  endTime,
  aligner = 'ALIGN_SUM',
  alignmentPeriod = DAY_SECONDS
}) {
  const allSeries = [];
  let pageToken = '';

  for (let page = 0; page < MAX_METRIC_PAGES; page++) {
    const qs = new URLSearchParams({
      filter: `metric.type="${metricType}"`,
      'interval.startTime': startTime,
      'interval.endTime': endTime,
      'aggregation.alignmentPeriod': `${alignmentPeriod}s`,
      'aggregation.perSeriesAligner': aligner,
      pageSize: '1000'
    });
    if (pageToken) qs.set('pageToken', pageToken);
    const url = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(projectId)}/timeSeries?${qs.toString()}`;
    const data = await fetchGcpJson(url, accessToken);
    if (Array.isArray(data?.timeSeries)) {
      allSeries.push(...data.timeSeries);
    }
    if (data?.nextPageToken) {
      pageToken = data.nextPageToken;
    } else {
      break;
    }
  }

  return allSeries;
}

export function sumTimeSeriesByDay(seriesList) {
  const byDay = new Map();
  let total = 0;

  for (const series of seriesList) {
    for (const point of series?.points || []) {
      const value = getNumericPointValue(point);
      // Use startTime so the 23:00-00:00 PT hourly bucket stays on its own quota day
      const dayKey = toQuotaDateKey(point?.interval?.startTime || point?.interval?.endTime);
      if (!dayKey) continue;
      byDay.set(dayKey, (byDay.get(dayKey) || 0) + value);
      total += value;
    }
  }

  return { byDay, total };
}

function latestGaugeByDay(seriesList) {
  const byDay = new Map();
  let latestValue = 0;
  let latestTs = 0;

  for (const series of seriesList) {
    for (const point of series?.points || []) {
      const value = getNumericPointValue(point);
      const tsStr = point?.interval?.endTime || point?.interval?.startTime;
      const tsMs = tsStr ? Date.parse(tsStr) : 0;
      const dayKey = toQuotaDateKey(tsStr);
      if (!dayKey) continue;
      const prev = byDay.get(dayKey);
      if (prev === undefined || value > prev) {
        byDay.set(dayKey, value);
      }
      if (tsMs >= latestTs) {
        latestTs = tsMs;
        latestValue = value;
      }
    }
  }

  return { byDay, latestValue };
}

function sumHostingStorageBySiteDay(seriesList) {
  const siteDayMax = new Map(); // siteKey -> Map(dayKey -> maxBytes)
  for (const series of seriesList) {
    const domain =
      series?.resource?.labels?.domain_name ||
      series?.resource?.labels?.site_name ||
      'unknown';
    if (!siteDayMax.has(domain)) siteDayMax.set(domain, new Map());
    const dayMap = siteDayMax.get(domain);

    for (const point of series?.points || []) {
      const value = getNumericPointValue(point);
      const dayKey = toQuotaDateKey(point?.interval?.endTime || point?.interval?.startTime);
      if (!dayKey) continue;
      const prev = dayMap.get(dayKey);
      if (prev === undefined || value > prev) {
        dayMap.set(dayKey, value);
      }
    }
  }

  const byDay = new Map();
  const bySiteLatest = {};
  for (const [domain, dayMap] of siteDayMax.entries()) {
    const sortedDays = Array.from(dayMap.keys()).sort();
    if (sortedDays.length > 0) {
      bySiteLatest[domain] = dayMap.get(sortedDays[sortedDays.length - 1]);
    }
    for (const [dayKey, bytes] of dayMap.entries()) {
      byDay.set(dayKey, (byDay.get(dayKey) || 0) + bytes);
    }
  }

  return { byDay, bySiteLatest };
}

export function buildSortedDays(daysCount, now = new Date(), ...maps) {
  const daySet = new Set();
  for (const m of maps) {
    if (m instanceof Map) {
      for (const k of m.keys()) daySet.add(k);
    }
  }
  const todayKey = toQuotaDateKey(now.toISOString());
  for (let i = daysCount - 1; i >= 0; i--) {
    daySet.add(shiftDateKey(todayKey, -i));
  }
  return Array.from(daySet).sort().slice(-daysCount);
}

export function summarizeHostingVersions(versions = []) {
  let totalBytes = 0;
  let finalizedCount = 0;
  let latestDeployAt = null;
  const statusCounts = {};

  for (const v of versions) {
    const status = String(v?.status || 'UNKNOWN');
    statusCounts[status] = (statusCounts[status] || 0) + 1;
    if (status === 'FINALIZED') {
      finalizedCount += 1;
      totalBytes += Number(v?.versionBytes || 0);
    } else if (status === 'CREATED') {
      totalBytes += Number(v?.versionBytes || 0);
    }
    const created = v?.createTime || v?.finalizeTime || null;
    if (created && (!latestDeployAt || Date.parse(created) > Date.parse(latestDeployAt))) {
      latestDeployAt = created;
    }
  }

  return {
    totalBytes,
    finalizedCount,
    retainedVersions: finalizedCount,
    latestDeployAt,
    statusCounts
  };
}

async function fetchHostingSiteDetails(site, accessToken) {
  const siteId = String(site?.name || '').split('/').pop() || '';
  if (!siteId) return null;

  const versions = [];
  let pageToken = '';
  let truncated = false;

  for (let page = 0; page < MAX_VERSION_PAGES; page++) {
    const qs = new URLSearchParams({ pageSize: String(VERSION_PAGE_SIZE) });
    if (pageToken) qs.set('pageToken', pageToken);
    const url = `https://firebasehosting.googleapis.com/v1beta1/sites/${encodeURIComponent(siteId)}/versions?${qs.toString()}`;
    const data = await fetchGcpJson(url, accessToken);
    if (Array.isArray(data?.versions)) {
      versions.push(...data.versions);
    }
    if (data?.nextPageToken) {
      pageToken = data.nextPageToken;
      if (page === MAX_VERSION_PAGES - 1) truncated = true;
    } else {
      break;
    }
  }

  const {
    totalBytes,
    finalizedCount,
    retainedVersions,
    latestDeployAt,
    statusCounts
  } = summarizeHostingVersions(versions);

  const recentVersions = versions
    .slice()
    .sort((a, b) => Date.parse(b?.createTime || 0) - Date.parse(a?.createTime || 0))
    .slice(0, 5)
    .map((v) => ({
      id: String(v?.name || '').split('/').pop() || '',
      status: String(v?.status || 'UNKNOWN'),
      createTime: v?.createTime || null,
      fileCount: Number(v?.fileCount || 0),
      bytes: Number(v?.versionBytes || 0)
    }));

  let channels = [];
  try {
    const chUrl = `https://firebasehosting.googleapis.com/v1beta1/sites/${encodeURIComponent(siteId)}/channels?pageSize=20`;
    const chData = await fetchGcpJson(chUrl, accessToken);
    channels = (chData?.channels || []).map((ch) => ({
      id: String(ch?.name || '').split('/').pop() || '',
      url: ch?.url || '',
      expireTime: ch?.expireTime || null,
      releaseTime: ch?.release?.releaseTime || null
    }));
  } catch {
    channels = [];
  }

  return {
    siteId,
    defaultUrl: site?.defaultUrl || `https://${siteId}.web.app`,
    type: site?.type || 'USER_SITE',
    retainedVersions,
    finalizedCount,
    totalScannedVersions: versions.length,
    truncated,
    totalBytes,
    statusCounts,
    latestDeployAt,
    recentVersions,
    channels
  };
}

async function fetchAllHostingSites(projectId, accessToken) {
  const url = `https://firebasehosting.googleapis.com/v1beta1/projects/${encodeURIComponent(projectId)}/sites?pageSize=50`;
  const data = await fetchGcpJson(url, accessToken);
  const rawSites = Array.isArray(data?.sites) ? data.sites : [];

  const settled = await Promise.allSettled(
    rawSites.map((site) => fetchHostingSiteDetails(site, accessToken))
  );
  return settled
    .filter((r) => r.status === 'fulfilled' && r.value)
    .map((r) => r.value)
    .sort((a, b) => b.totalBytes - a.totalBytes);
}

function resolveServiceAccountEmail() {
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.client_email) return String(parsed.client_email).trim();
    }
  } catch {
    // Ignore parse error here
  }
  return '';
}

function formatApiWarning(section, err) {
  const raw = String(err?.message || 'Unavailable').trim();
  const status = err?.statusCode;
  if (status === 403) {
    const saEmail = resolveServiceAccountEmail();
    const who = saEmail ? ` [SA: ${saEmail}]` : '';
    return `${section} (403): ${raw}${who}`;
  }
  return `${section}: ${raw}`;
}

async function collectTelemetryPayload(projectId, days, targetDate = '') {
  const accessToken = await getGcpAccessToken();
  const now = new Date();
  const { startTime, endTime } = targetDate
    ? buildSingleQuotaDayRange(targetDate, now)
    : buildQuotaDateRange(days, now);
  const warnings = [];

  const bucketName = resolveStorageBucketName(projectId);

  const [
    readsRes,
    writesRes,
    deletesRes,
    fsStorageRes,
    hostingSentRes,
    hostingStorageRes,
    hostingLimitRes,
    hostingSitesRes,
    csBucketRes,
    csBytesRes,
    csObjectsRes,
    csEgressRes
  ] = await Promise.allSettled([
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'firestore.googleapis.com/document/read_count',
      startTime,
      endTime,
      aligner: 'ALIGN_SUM',
      alignmentPeriod: HOUR_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'firestore.googleapis.com/document/write_count',
      startTime,
      endTime,
      aligner: 'ALIGN_SUM',
      alignmentPeriod: HOUR_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'firestore.googleapis.com/document/delete_count',
      startTime,
      endTime,
      aligner: 'ALIGN_SUM',
      alignmentPeriod: HOUR_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'firestore.googleapis.com/storage/data_and_index_storage_bytes',
      startTime,
      endTime,
      aligner: 'ALIGN_MAX',
      alignmentPeriod: DAY_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'firebasehosting.googleapis.com/network/sent_bytes_count',
      startTime,
      endTime,
      aligner: 'ALIGN_SUM',
      alignmentPeriod: HOUR_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'firebasehosting.googleapis.com/storage/total_bytes',
      startTime,
      endTime,
      aligner: 'ALIGN_MAX',
      alignmentPeriod: DAY_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'firebasehosting.googleapis.com/storage/limit',
      startTime,
      endTime,
      aligner: 'ALIGN_MAX',
      alignmentPeriod: DAY_SECONDS
    }),
    fetchAllHostingSites(projectId, accessToken),
    fetchStorageBucketMeta(bucketName, accessToken),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'storage.googleapis.com/storage/total_bytes',
      startTime,
      endTime,
      aligner: 'ALIGN_MAX',
      alignmentPeriod: DAY_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'storage.googleapis.com/storage/object_count',
      startTime,
      endTime,
      aligner: 'ALIGN_MAX',
      alignmentPeriod: DAY_SECONDS
    }),
    fetchMonitoringMetric({
      projectId,
      accessToken,
      metricType: 'storage.googleapis.com/network/sent_bytes_count',
      startTime,
      endTime,
      aligner: 'ALIGN_SUM',
      alignmentPeriod: HOUR_SECONDS
    })
  ]);

  if (readsRes.status === 'rejected') warnings.push(formatApiWarning('Firestore reads', readsRes.reason));
  if (writesRes.status === 'rejected') warnings.push(formatApiWarning('Firestore writes', writesRes.reason));
  if (deletesRes.status === 'rejected') warnings.push(formatApiWarning('Firestore deletes', deletesRes.reason));
  if (fsStorageRes.status === 'rejected') warnings.push(formatApiWarning('Firestore storage', fsStorageRes.reason));
  if (hostingSentRes.status === 'rejected') warnings.push(formatApiWarning('Hosting bandwidth', hostingSentRes.reason));
  if (hostingStorageRes.status === 'rejected') warnings.push(formatApiWarning('Hosting storage trend', hostingStorageRes.reason));
  if (hostingSitesRes.status === 'rejected') warnings.push(formatApiWarning('Hosting sites', hostingSitesRes.reason));
  if (csBytesRes.status === 'rejected') warnings.push(formatApiWarning('Cloud Storage bytes', csBytesRes.reason));
  if (csBucketRes.status === 'rejected') warnings.push(formatApiWarning('Cloud Storage bucket metadata', csBucketRes.reason));

  const readsAgg = sumTimeSeriesByDay(readsRes.status === 'fulfilled' ? readsRes.value : []);
  const writesAgg = sumTimeSeriesByDay(writesRes.status === 'fulfilled' ? writesRes.value : []);
  const deletesAgg = sumTimeSeriesByDay(deletesRes.status === 'fulfilled' ? deletesRes.value : []);
  const fsStorageAgg = latestGaugeByDay(fsStorageRes.status === 'fulfilled' ? fsStorageRes.value : []);

  const hostingSentAgg = sumTimeSeriesByDay(hostingSentRes.status === 'fulfilled' ? hostingSentRes.value : []);
  const hostingStorageAgg = sumHostingStorageBySiteDay(
    hostingStorageRes.status === 'fulfilled' ? hostingStorageRes.value : []
  );
  const hostingLimitAgg = latestGaugeByDay(hostingLimitRes.status === 'fulfilled' ? hostingLimitRes.value : []);

  const csBucketMeta = csBucketRes.status === 'fulfilled' ? csBucketRes.value : null;
  const csBytesAgg = latestGaugeByDay(csBytesRes.status === 'fulfilled' ? csBytesRes.value : []);
  const csObjectsAgg = latestGaugeByDay(csObjectsRes.status === 'fulfilled' ? csObjectsRes.value : []);
  const csEgressAgg = sumTimeSeriesByDay(csEgressRes.status === 'fulfilled' ? csEgressRes.value : []);
  const csLocation = String(csBucketMeta?.location || '').trim();
  const csFreeTierEligible = csLocation ? isFreeTierStorageRegion(csLocation) : null;

  const sites = hostingSitesRes.status === 'fulfilled' ? hostingSitesRes.value : [];
  const sortedDays = targetDate
    ? [targetDate]
    : buildSortedDays(
        days,
        now,
        readsAgg.byDay,
        writesAgg.byDay,
        deletesAgg.byDay,
        hostingSentAgg.byDay,
        hostingStorageAgg.byDay,
        csBytesAgg.byDay
      );

  const firestoreDaily = sortedDays.map((date) => ({
    date,
    reads: Math.round(readsAgg.byDay.get(date) || 0),
    writes: Math.round(writesAgg.byDay.get(date) || 0),
    deletes: Math.round(deletesAgg.byDay.get(date) || 0),
    storageBytes: Math.round(fsStorageAgg.byDay.get(date) || 0)
  }));

  const hostingDaily = sortedDays.map((date) => ({
    date,
    bandwidthBytes: Math.round(hostingSentAgg.byDay.get(date) || 0),
    storageBytes: Math.round(hostingStorageAgg.byDay.get(date) || 0)
  }));

  const cloudStorageDaily = sortedDays.map((date) => ({
    date,
    storageBytes: Math.round(csBytesAgg.byDay.get(date) || 0),
    objectCount: Math.round(csObjectsAgg.byDay.get(date) || 0),
    egressBytes: Math.round(csEgressAgg.byDay.get(date) || 0)
  }));

  const latestDay = sortedDays[sortedDays.length - 1] || '';
  const todayFirestore = firestoreDaily.find((d) => d.date === latestDay) || {
    reads: 0,
    writes: 0,
    deletes: 0
  };
  const todayHosting = hostingDaily.find((d) => d.date === latestDay) || {
    bandwidthBytes: 0,
    storageBytes: 0
  };
  const todayCloudStorage = cloudStorageDaily.find((d) => d.date === latestDay) || {
    egressBytes: 0
  };

  const versionStorageTotalBytes = sites.reduce((sum, s) => sum + (s.totalBytes || 0), 0);
  const monitoredStorageTotalBytes = Object.values(hostingStorageAgg.bySiteLatest).reduce(
    (sum, bytes) => sum + (Number(bytes) || 0),
    0
  );

  const allFailed =
    readsRes.status === 'rejected' &&
    writesRes.status === 'rejected' &&
    hostingSitesRes.status === 'rejected';

  return {
    ok: true,
    projectId,
    quotaTimeZone: QUOTA_TIME_ZONE,
    days: targetDate ? 1 : days,
    selectedDate: targetDate || null,
    fetchedAt: now.toISOString(),
    cached: false,
    setupRequired: allFailed,
    sparkLimits: {
      ...SPARK_LIMITS,
      hostingStorageBytes:
        hostingLimitAgg.latestValue > 0 ? hostingLimitAgg.latestValue : SPARK_LIMITS.hostingStorageBytes
    },
    firestore: {
      available: readsRes.status === 'fulfilled' || writesRes.status === 'fulfilled',
      today: {
        date: latestDay,
        reads: todayFirestore.reads,
        writes: todayFirestore.writes,
        deletes: todayFirestore.deletes
      },
      totals: {
        reads: Math.round(readsAgg.total),
        writes: Math.round(writesAgg.total),
        deletes: Math.round(deletesAgg.total)
      },
      storageBytes: Math.round(fsStorageAgg.latestValue || 0),
      daily: firestoreDaily
    },
    hosting: {
      available: hostingSitesRes.status === 'fulfilled' || hostingStorageRes.status === 'fulfilled',
      totalStorageBytes: Math.round(
        monitoredStorageTotalBytes > 0 ? monitoredStorageTotalBytes : versionStorageTotalBytes
      ),
      versionStorageBytes: Math.round(versionStorageTotalBytes),
      storageByDomain: hostingStorageAgg.bySiteLatest,
      todayBandwidthBytes: todayHosting.bandwidthBytes,
      totalBandwidthBytes: Math.round(hostingSentAgg.total),
      sites,
      daily: hostingDaily
    },
    cloudStorage: {
      available: csBytesRes.status === 'fulfilled' || csBucketRes.status === 'fulfilled',
      bucketName: csBucketMeta?.name || bucketName,
      location: csLocation || null,
      storageClass: csBucketMeta?.storageClass || null,
      freeTierEligible: csFreeTierEligible,
      storageBytes: Math.round(csBytesAgg.latestValue || 0),
      objectCount: Math.round(csObjectsAgg.latestValue || 0),
      todayEgressBytes: todayCloudStorage.egressBytes,
      totalEgressBytes: Math.round(csEgressAgg.total || 0),
      daily: cloudStorageDaily
    },
    warnings
  };
}

/**
 * Doctor-authenticated Firebase & GCP telemetry endpoint.
 * GET /api/telemetry/firebase?days=1|7|30&force=1
 * GET /api/telemetry/firebase?date=YYYY-MM-DD&force=1
 */
export async function handleFirebaseTelemetry(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  try {
    const decoded = await verifyFirebaseBearerToken(req);
    if (!isAuthorizedDoctorEmail(decoded.email)) {
      const err = new Error('Doctor access is required to view Firebase telemetry.');
      err.statusCode = 403;
      throw err;
    }

    const rawDate = String(req.query?.date || '').trim();
    if (rawDate && !isValidQuotaDateKey(rawDate)) {
      const err = new Error('Invalid date format. Use YYYY-MM-DD.');
      err.statusCode = 400;
      throw err;
    }
    const rawDays = Number(req.query?.days || 7);
    const days = rawDate ? 1 : (rawDays === 1 ? 1 : rawDays === 30 ? 30 : 7);
    const force = req.query?.force === '1' || req.query?.force === 'true';
    const projectId = resolveProjectId();
    const cacheKey = rawDate ? `${projectId}:date:${rawDate}` : `${projectId}:${days}`;

    const cached = responseCache.get(cacheKey);
    if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return res.status(200).json({ ...cached.payload, cached: true });
    }

    if (!force && inFlightRequests.has(cacheKey)) {
      const pending = await inFlightRequests.get(cacheKey);
      return res.status(200).json({ ...pending, cached: true });
    }

    const work = collectTelemetryPayload(projectId, days, rawDate);
    inFlightRequests.set(cacheKey, work);
    try {
      const payload = await work;
      responseCache.set(cacheKey, { payload, fetchedAt: Date.now() });
      return res.status(200).json(payload);
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  } catch (err) {
    return sendError(res, err, 'Could not load Firebase telemetry.');
  }
}
