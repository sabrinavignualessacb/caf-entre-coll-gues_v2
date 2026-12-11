import {
  collection,
  doc,
  onSnapshot,
  updateDoc,
  deleteDoc,
  setDoc,
  query,
  orderBy,
  getDocs,
  getDocsFromServer,
  getDocFromServer,
  deleteField,
  limit,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { Colleague, CoffeeRound, GroupSettings, ColleagueBalance } from '../types';

const COLLEAGUES_COLLECTION = 'colleagues';
const ROUNDS_COLLECTION = 'coffee_rounds';
const SETTINGS_COLLECTION = 'group_settings';
const DEFAULT_SETTINGS_DOC = 'main';

const WRITE_TIMEOUT_MS = 7000;
const OFFLINE_WRITE_TIMEOUT_MS = 800;
const READ_TIMEOUT_MS = 8000;

function getEffectiveWriteTimeoutMs(): number {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return OFFLINE_WRITE_TIMEOUT_MS;
  }
  return WRITE_TIMEOUT_MS;
}

// ============================================================================
// 0. STRUCTURED FIRESTORE ERROR HANDLER
// ============================================================================
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function isPermissionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes('permission-denied') ||
    msg.includes('Missing or insufficient permissions') ||
    msg.includes('PERMISSION_DENIED')
  );
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: null,
      email: null,
      emailVerified: null,
      isAnonymous: null,
      tenantId: null,
      providerInfo: [],
    },
    operationType,
    path,
  };
  const serialized = JSON.stringify(errInfo);
  console.error('Firestore Error: ', serialized);
  throw new Error(serialized);
}

class WriteTimeoutError extends Error {
  constructor() {
    super('FIRESTORE_WRITE_TIMEOUT');
    this.name = 'WriteTimeoutError';
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WriteTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer!);
  }
}

// Default Group Settings
export const DEFAULT_SETTINGS: GroupSettings = {
  pricePerCup: 1.20,
  currency: '€',
  groupName: 'Pause Café Équipe',
  theme: 'epure_slate',
};

// Default seed colleagues requested by user
export const USER_PRESET_DATA = [
  { name: 'Vincent', avatar: '👨‍💼', cupsPaid: 5, cupsConsumed: 0 },
  { name: 'Samir', avatar: '👨‍💻', cupsPaid: 1, cupsConsumed: 0 },
  { name: 'Fred', avatar: '🙋‍♂️', cupsPaid: 4, cupsConsumed: 0 },
  { name: 'Sabrina', avatar: '👩‍💼', cupsPaid: 5, cupsConsumed: 0 },
  { name: 'Invité', avatar: '☕', cupsPaid: 0, cupsConsumed: 15 },
];

// Offline & Quota Persistence Keys
const PENDING_ROUNDS_KEY = 'coffeeround_pending_rounds';
const PENDING_DELETIONS_KEY = 'coffeeround_pending_deletions';
const PENDING_UPDATES_KEY = 'coffeeround_pending_updates';
const QUOTA_EXCEEDED_KEY = 'coffeeround_quota_exceeded';
const QUOTA_TIMESTAMP_KEY = 'coffeeround_quota_timestamp';
const QUOTA_DATE_KEY = 'coffeeround_quota_date';

function getCurrentPacificDateKey(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

// ============================================================================
// 1. IN-MEMORY & CROSS-TAB DIAGNOSTIC INSTRUMENTATION
// ============================================================================
export interface FirebaseMetrics {
  cachedDocsRendered: number;
  liveUpdatesReceived: number;
  writesSent: number;
  deletesSent: number;
  activeListenersCount: number;
  listenerCreations: number;
  listenerCleanups: number;
  lastOperation: string;
  sessionStartTime: number;
}

const metrics: FirebaseMetrics = {
  cachedDocsRendered: 0,
  liveUpdatesReceived: 0,
  writesSent: 0,
  deletesSent: 0,
  activeListenersCount: 0,
  listenerCreations: 0,
  listenerCleanups: 0,
  lastOperation: 'Initialisation',
  sessionStartTime: Date.now(),
};

const metricsSubscribers = new Set<(m: FirebaseMetrics) => void>();

let metricsChannel: BroadcastChannel | null = null;
try {
  if (typeof BroadcastChannel !== 'undefined') {
    metricsChannel = new BroadcastChannel('coffeeround_metrics_channel');
    metricsChannel.onmessage = (event) => {
      if (event.data && event.data.type === 'SYNC_METRICS') {
        const remote = event.data.metrics as FirebaseMetrics;
        metrics.cachedDocsRendered = Math.max(metrics.cachedDocsRendered, remote.cachedDocsRendered);
        metrics.liveUpdatesReceived = Math.max(metrics.liveUpdatesReceived, remote.liveUpdatesReceived);
        metrics.writesSent = Math.max(metrics.writesSent, remote.writesSent);
        metrics.deletesSent = Math.max(metrics.deletesSent, remote.deletesSent);
        metrics.lastOperation = remote.lastOperation;
        metricsSubscribers.forEach((cb) => {
          try {
            cb({ ...metrics });
          } catch {}
        });
      }
    };
  }
} catch {}

function notifyMetrics(operation: string) {
  metrics.lastOperation = `${operation} (${new Date().toLocaleTimeString('fr-FR')})`;
  metricsSubscribers.forEach((cb) => {
    try {
      cb({ ...metrics });
    } catch {}
  });

  if (metricsChannel) {
    try {
      metricsChannel.postMessage({ type: 'SYNC_METRICS', metrics: { ...metrics } });
    } catch {}
  }
}

export function getFirebaseMetrics(): FirebaseMetrics {
  return { ...metrics };
}

export function subscribeFirebaseMetrics(callback: (m: FirebaseMetrics) => void): () => void {
  metricsSubscribers.add(callback);
  callback({ ...metrics });
  return () => {
    metricsSubscribers.delete(callback);
  };
}

export function resetFirebaseMetrics() {
  metrics.cachedDocsRendered = 0;
  metrics.liveUpdatesReceived = 0;
  metrics.writesSent = 0;
  metrics.deletesSent = 0;
  metrics.lastOperation = 'Réinitialisation métriques';
  notifyMetrics('Compteurs remis à zéro');
}

// ============================================================================
// 2. QUOTA DETECTION & STATE MANAGEMENT
// ============================================================================
export function isQuotaError(err: unknown): boolean {
  if (!err) return false;
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const str = err instanceof Error ? `${err.name}: ${err.message}` : String(err);

  // Ignore browser localStorage / IndexedDB storage quota exceptions
  if (
    (str.includes('QuotaExceededError') || str.includes('exceeded the quota')) &&
    !code.includes('resource-exhausted') &&
    !str.includes('Firestore')
  ) {
    return false;
  }

  return (
    code === 'resource-exhausted' ||
    str.includes('resource-exhausted') ||
    str.includes('RESOURCE_EXHAUSTED') ||
    str.includes('Quota limit exceeded') ||
    str.includes('Quota exceeded') ||
    str.includes('Free daily write units') ||
    str.includes('Free daily read units') ||
    str.includes('Free daily real-time') ||
    str.includes('free tier database')
  );
}

let quotaExceededState = false;
try {
  const savedFlag = localStorage.getItem(QUOTA_EXCEEDED_KEY) === 'true';
  const savedDate = localStorage.getItem(QUOTA_DATE_KEY);
  const todayPacific = getCurrentPacificDateKey();
  if (savedFlag && savedDate === todayPacific) {
    quotaExceededState = true;
  } else if (savedFlag) {
    // Auto-expire previous Pacific day's quota flag after midnight Pacific reset
    localStorage.removeItem(QUOTA_EXCEEDED_KEY);
    localStorage.removeItem(QUOTA_TIMESTAMP_KEY);
    localStorage.removeItem(QUOTA_DATE_KEY);
  }
} catch {}

const quotaListeners = new Set<(exceeded: boolean) => void>();

export function isGlobalQuotaExceeded(): boolean {
  return quotaExceededState;
}

export function setGlobalQuotaExceeded(exceeded: boolean) {
  const changed = quotaExceededState !== exceeded;
  quotaExceededState = exceeded;
  try {
    if (exceeded) {
      localStorage.setItem(QUOTA_EXCEEDED_KEY, 'true');
      localStorage.setItem(QUOTA_TIMESTAMP_KEY, String(Date.now()));
      localStorage.setItem(QUOTA_DATE_KEY, getCurrentPacificDateKey());
    } else {
      localStorage.removeItem(QUOTA_EXCEEDED_KEY);
      localStorage.removeItem(QUOTA_TIMESTAMP_KEY);
      localStorage.removeItem(QUOTA_DATE_KEY);
    }
  } catch {}
  if (changed) {
    quotaListeners.forEach((fn) => fn(exceeded));
  }
}

export function subscribeQuotaState(callback: (exceeded: boolean) => void) {
  quotaListeners.add(callback);
  callback(quotaExceededState);
  return () => {
    quotaListeners.delete(callback);
  };
}

// ============================================================================
// 3. OFFLINE & LOCAL PENDING QUEUES (Deduplicated)
// ============================================================================
const pendingListeners = new Set<(count: number) => void>();

export function getPendingRounds(): CoffeeRound[] {
  try {
    const raw = localStorage.getItem(PENDING_ROUNDS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function savePendingRounds(rounds: CoffeeRound[]) {
  try {
    localStorage.setItem(PENDING_ROUNDS_KEY, JSON.stringify(rounds));
  } catch {}
  pendingListeners.forEach((fn) => fn(rounds.length));
}

export function getPendingDeletions(): string[] {
  try {
    const raw = localStorage.getItem(PENDING_DELETIONS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function savePendingDeletions(ids: string[]) {
  try {
    localStorage.setItem(PENDING_DELETIONS_KEY, JSON.stringify(ids));
  } catch {}
}

export function getPendingUpdates(): Record<string, Partial<CoffeeRound>> {
  try {
    const raw = localStorage.getItem(PENDING_UPDATES_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function savePendingUpdates(updates: Record<string, Partial<CoffeeRound>>) {
  try {
    localStorage.setItem(PENDING_UPDATES_KEY, JSON.stringify(updates));
  } catch {}
}

export function subscribePendingState(callback: (count: number) => void) {
  pendingListeners.add(callback);
  callback(getPendingRounds().length);
  return () => {
    pendingListeners.delete(callback);
  };
}

// Combined cache and subscribers
let latestFirestoreRounds: CoffeeRound[] = [];
try {
  const saved = localStorage.getItem('coffeeround_rounds_backup');
  if (saved) latestFirestoreRounds = JSON.parse(saved);
} catch {}

export interface SnapshotStatus {
  fromCache: boolean;
  hasPendingWrites: boolean;
}

type RoundCallback = (rounds: CoffeeRound[], meta?: SnapshotStatus) => void;
const roundSubscribers = new Set<RoundCallback>();

export function getCombinedRounds(): CoffeeRound[] {
  const pending = getPendingRounds();
  const deletions = new Set(getPendingDeletions());
  const updates = getPendingUpdates();

  // 1. Filter out deleted rounds and apply local updates
  const validFirestore = latestFirestoreRounds
    .filter((r) => !deletions.has(r.id))
    .map((r) => {
      if (updates[r.id]) {
        return { ...r, ...updates[r.id] };
      }
      return r;
    });

  // 2. Combine with pending local rounds (pending take precedence)
  const combinedMap = new Map<string, CoffeeRound>();
  pending.forEach((r) => combinedMap.set(r.id, r));
  validFirestore.forEach((r) => {
    if (!combinedMap.has(r.id)) {
      combinedMap.set(r.id, r);
    }
  });

  const list = Array.from(combinedMap.values());
  list.sort((a, b) => {
    const timeA = new Date(a.date).getTime() || 0;
    const timeB = new Date(b.date).getTime() || 0;
    return timeB - timeA;
  });

  return list;
}

export function notifyRoundSubscribers(meta?: SnapshotStatus) {
  const combined = getCombinedRounds();
  try {
    if (combined.length > 0 || (meta && !meta.fromCache)) {
      localStorage.setItem('coffeeround_rounds_backup', JSON.stringify(combined));
    }
  } catch {}
  roundSubscribers.forEach((cb) => cb(combined, meta));
}

// ============================================================================
// 4. SINGLETON LISTENER MANAGERS (StrictMode-safe with 150ms teardown grace)
// ============================================================================

// --- Colleagues Singleton Listener ---
let colleaguesUnsub: (() => void) | null = null;
let colleaguesCleanupTimer: ReturnType<typeof setTimeout> | null = null;
type ColleaguesCallback = (colleagues: Colleague[], meta?: SnapshotStatus) => void;
const colleaguesSubscribers = new Set<ColleaguesCallback>();
let cachedColleagues: Colleague[] = [];
try {
  const saved = localStorage.getItem('coffeeround_colleagues_backup');
  if (saved) cachedColleagues = JSON.parse(saved);
} catch {}

function notifyColleaguesSubscribers(meta?: SnapshotStatus) {
  try {
    if (cachedColleagues.length > 0 || (meta && !meta.fromCache)) {
      localStorage.setItem('coffeeround_colleagues_backup', JSON.stringify(cachedColleagues));
    }
  } catch {}
  colleaguesSubscribers.forEach((cb) => cb(cachedColleagues, meta));
}

export function subscribeColleagues(
  callback: ColleaguesCallback,
  onError?: (error: unknown) => void
): () => void {
  if (colleaguesCleanupTimer) {
    clearTimeout(colleaguesCleanupTimer);
    colleaguesCleanupTimer = null;
  }

  colleaguesSubscribers.add(callback);

  // Deliver cached data synchronously
  if (cachedColleagues.length > 0) {
    callback(cachedColleagues, { fromCache: true, hasPendingWrites: false });
  }

  if (!colleaguesUnsub) {
    metrics.listenerCreations++;
    metrics.activeListenersCount++;
    notifyMetrics('Écouteur Collègues connecté');

    let initialCacheRead = true;
    const q = query(collection(db, COLLEAGUES_COLLECTION));
    colleaguesUnsub = onSnapshot(
      q,
      { includeMetadataChanges: true },
      (snapshot) => {
        const isFromCache = snapshot.metadata.fromCache;
        const hasPendingWrites = snapshot.metadata.hasPendingWrites;
        if (isFromCache) {
          if (initialCacheRead) {
            initialCacheRead = false;
            metrics.cachedDocsRendered += snapshot.size;
            notifyMetrics(`Cache local Collègues (${snapshot.size} docs)`);
          }
        } else {
          setGlobalQuotaExceeded(false);
          const deltaCount = snapshot.docChanges().length;
          if (deltaCount > 0) {
            metrics.liveUpdatesReceived += deltaCount;
            notifyMetrics(`Direct Collègues (+${deltaCount} màj)`);
          } else {
            notifyMetrics('Flux Collègues synchronisé');
          }
        }

        const fetched = snapshot.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<Colleague, 'id'>),
        }));

        // Avoid wiping out an existing non-empty cache if an initial empty cache frame arrives before server sync
        if (!(isFromCache && fetched.length === 0 && cachedColleagues.length > 0)) {
          cachedColleagues = fetched;
        }
        notifyColleaguesSubscribers({ fromCache: isFromCache, hasPendingWrites });
      },
      (error) => {
        console.error('Error listening to colleagues:', error);
        if (isQuotaError(error)) {
          setGlobalQuotaExceeded(true);
        }
        if (isPermissionError(error)) {
          try {
            handleFirestoreError(error, OperationType.GET, COLLEAGUES_COLLECTION);
          } catch (structuredErr) {
            if (onError) onError(structuredErr);
            return;
          }
        }
        if (onError) onError(error);
      }
    );
  }

  return () => {
    colleaguesSubscribers.delete(callback);
    if (colleaguesSubscribers.size === 0 && colleaguesUnsub) {
      colleaguesCleanupTimer = setTimeout(() => {
        if (colleaguesSubscribers.size === 0 && colleaguesUnsub) {
          colleaguesUnsub();
          colleaguesUnsub = null;
          metrics.activeListenersCount = Math.max(0, metrics.activeListenersCount - 1);
          metrics.listenerCleanups++;
          notifyMetrics('Écouteur Collègues fermé');
        }
      }, 150);
    }
  };
}

// --- Coffee Rounds Singleton Listener ---
let roundsUnsub: (() => void) | null = null;
let roundsCleanupTimer: ReturnType<typeof setTimeout> | null = null;

export function subscribeCoffeeRounds(
  callback: RoundCallback,
  onError?: (error: unknown) => void,
  maxRounds: number = 250
): () => void {
  if (roundsCleanupTimer) {
    clearTimeout(roundsCleanupTimer);
    roundsCleanupTimer = null;
  }

  roundSubscribers.add(callback);

  const initial = getCombinedRounds();
  if (initial.length > 0) {
    callback(initial, { fromCache: true, hasPendingWrites: false });
  }

  if (!roundsUnsub) {
    metrics.listenerCreations++;
    metrics.activeListenersCount++;
    notifyMetrics('Écouteur Tournées connecté');

    let initialCacheRead = true;
    const q = query(
      collection(db, ROUNDS_COLLECTION),
      orderBy('date', 'desc'),
      limit(maxRounds)
    );

    roundsUnsub = onSnapshot(
      q,
      { includeMetadataChanges: true },
      (snapshot) => {
        const isFromCache = snapshot.metadata.fromCache;
        const hasPendingWrites = snapshot.metadata.hasPendingWrites;
        if (isFromCache) {
          if (initialCacheRead) {
            initialCacheRead = false;
            metrics.cachedDocsRendered += snapshot.size;
            notifyMetrics(`Cache local Tournées (${snapshot.size} docs)`);
          }
        } else {
          if (quotaExceededState) {
            setGlobalQuotaExceeded(false);
          }
          const deltaCount = snapshot.docChanges().length;
          if (deltaCount > 0) {
            metrics.liveUpdatesReceived += deltaCount;
            notifyMetrics(`Direct Tournées (+${deltaCount} màj)`);
          } else {
            notifyMetrics('Flux Tournées synchronisé');
          }
        }

        const fetched = snapshot.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<CoffeeRound, 'id'>),
        }));

        if (!isFromCache && fetched.length > 0) {
          const serverIds = new Set(fetched.map((r) => r.id));
          const currentPending = getPendingRounds();
          const remainingPending = currentPending.filter((p) => !serverIds.has(p.id));
          if (remainingPending.length !== currentPending.length) {
            savePendingRounds(remainingPending);
          }
        }

        if (!(isFromCache && fetched.length === 0 && latestFirestoreRounds.length > 0)) {
          latestFirestoreRounds = fetched;
        }
        notifyRoundSubscribers({ fromCache: isFromCache, hasPendingWrites });
      },
      (error) => {
        console.error('Error listening to coffee rounds:', error);
        if (isQuotaError(error)) {
          setGlobalQuotaExceeded(true);
        }
        if (onError) onError(error);
        notifyRoundSubscribers();
      }
    );
  }

  return () => {
    roundSubscribers.delete(callback);
    if (roundSubscribers.size === 0 && roundsUnsub) {
      roundsCleanupTimer = setTimeout(() => {
        if (roundSubscribers.size === 0 && roundsUnsub) {
          roundsUnsub();
          roundsUnsub = null;
          metrics.activeListenersCount = Math.max(0, metrics.activeListenersCount - 1);
          metrics.listenerCleanups++;
          notifyMetrics('Écouteur Tournées fermé');
        }
      }, 150);
    }
  };
}

// --- Settings Singleton Listener ---
let settingsUnsub: (() => void) | null = null;
let settingsCleanupTimer: ReturnType<typeof setTimeout> | null = null;
type SettingsCallback = (settings: GroupSettings, meta?: SnapshotStatus) => void;
const settingsSubscribers = new Set<SettingsCallback>();
let cachedSettings: GroupSettings = DEFAULT_SETTINGS;
try {
  const saved = localStorage.getItem('coffeeround_settings_backup');
  if (saved) cachedSettings = JSON.parse(saved);
} catch {}

export function subscribeSettings(
  callback: SettingsCallback,
  onError?: (error: unknown) => void
): () => void {
  if (settingsCleanupTimer) {
    clearTimeout(settingsCleanupTimer);
    settingsCleanupTimer = null;
  }

  settingsSubscribers.add(callback);
  callback(cachedSettings, { fromCache: true, hasPendingWrites: false });

  if (!settingsUnsub) {
    metrics.listenerCreations++;
    metrics.activeListenersCount++;
    notifyMetrics('Écouteur Paramètres connecté');

    let initialCacheRead = true;
    const settingsRef = doc(db, SETTINGS_COLLECTION, DEFAULT_SETTINGS_DOC);
    settingsUnsub = onSnapshot(
      settingsRef,
      { includeMetadataChanges: true },
      (snapshot) => {
        const isFromCache = snapshot.metadata.fromCache;
        const hasPendingWrites = snapshot.metadata.hasPendingWrites;
        if (isFromCache) {
          if (initialCacheRead) {
            initialCacheRead = false;
            const count = snapshot.exists() ? 1 : 0;
            metrics.cachedDocsRendered += count;
            notifyMetrics(`Cache Paramètres (${count} doc)`);
          }
        } else {
          if (quotaExceededState) {
            setGlobalQuotaExceeded(false);
          }
          metrics.liveUpdatesReceived += 1;
          notifyMetrics('Direct Paramètres actualisé');
        }

        if (snapshot.exists()) {
          cachedSettings = snapshot.data() as GroupSettings;
        } else if (!isFromCache) {
          cachedSettings = DEFAULT_SETTINGS;
        }
        try {
          localStorage.setItem('coffeeround_settings_backup', JSON.stringify(cachedSettings));
        } catch {}
        settingsSubscribers.forEach((cb) =>
          cb(cachedSettings, { fromCache: isFromCache, hasPendingWrites })
        );
      },
      (error) => {
        console.error('Error listening to settings:', error);
        if (isQuotaError(error)) {
          setGlobalQuotaExceeded(true);
        }
        if (onError) onError(error);
      }
    );
  }

  return () => {
    settingsSubscribers.delete(callback);
    if (settingsSubscribers.size === 0 && settingsUnsub) {
      settingsCleanupTimer = setTimeout(() => {
        if (settingsSubscribers.size === 0 && settingsUnsub) {
          settingsUnsub();
          settingsUnsub = null;
          metrics.activeListenersCount = Math.max(0, metrics.activeListenersCount - 1);
          metrics.listenerCleanups++;
          notifyMetrics('Écouteur Paramètres fermé');
        }
      }, 150);
    }
  };
}

/**
 * One-shot recovery fetch when a fresh client hasn't received any server snapshot
 * (e.g. blocked WebChannel or stalled IndexedDB lease). Zero extra reads in normal flow.
 */
export async function forceFetchFromServer(): Promise<{
  ok: boolean;
  colleaguesCount: number;
  error?: string;
}> {
  try {
    const [colSnap, roundsSnap, settingsSnap] = await withTimeout(
      Promise.all([
        getDocsFromServer(query(collection(db, COLLEAGUES_COLLECTION))),
        getDocsFromServer(query(collection(db, ROUNDS_COLLECTION), orderBy('date', 'desc'), limit(250))),
        getDocFromServer(doc(db, SETTINGS_COLLECTION, DEFAULT_SETTINGS_DOC)),
      ]),
      READ_TIMEOUT_MS
    );

    setGlobalQuotaExceeded(false);

    cachedColleagues = colSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<Colleague, 'id'>),
    }));
    notifyColleaguesSubscribers({ fromCache: false, hasPendingWrites: false });

    latestFirestoreRounds = roundsSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<CoffeeRound, 'id'>),
    }));
    notifyRoundSubscribers({ fromCache: false, hasPendingWrites: false });

    if (settingsSnap.exists()) {
      cachedSettings = settingsSnap.data() as GroupSettings;
      try {
        localStorage.setItem('coffeeround_settings_backup', JSON.stringify(cachedSettings));
      } catch {}
      settingsSubscribers.forEach((cb) =>
        cb(cachedSettings, { fromCache: false, hasPendingWrites: false })
      );
    }

    notifyMetrics(`Récupération serveur directe (${cachedColleagues.length} col.)`);
    return { ok: true, colleaguesCount: cachedColleagues.length };
  } catch (err) {
    console.warn('forceFetchFromServer failed:', err);
    if (isQuotaError(err)) {
      setGlobalQuotaExceeded(true);
      return {
        ok: false,
        colleaguesCount: cachedColleagues.length,
        error: 'Quota Firebase dépassé pour aujourd’hui.',
      };
    }
    if (isPermissionError(err)) {
      return {
        ok: false,
        colleaguesCount: cachedColleagues.length,
        error: 'Accès refusé par les règles Firestore.',
      };
    }
    return {
      ok: false,
      colleaguesCount: cachedColleagues.length,
      error:
        err instanceof WriteTimeoutError
          ? 'Le serveur Firestore met trop de temps à répondre (réseau bloqué ou lent).'
          : 'Impossible de joindre le serveur Firebase pour le moment.',
    };
  }
}

// ============================================================================
// 5. SEEDING & BASE IMPORT (Protected against unwanted execution)
// ============================================================================
export async function seedInitialDataIfEmpty() {
  try {
    if (cachedColleagues.length > 0) {
      return;
    }

    const colleaguesSnap = await withTimeout(
      getDocs(query(collection(db, COLLEAGUES_COLLECTION), limit(1))),
      READ_TIMEOUT_MS
    );
    notifyMetrics(`Vérification collègues pour seed (${colleaguesSnap.size} doc)`);

    if (!colleaguesSnap.empty) {
      return;
    }

    const roundsSnap = await withTimeout(
      getDocs(query(collection(db, ROUNDS_COLLECTION), limit(1))),
      READ_TIMEOUT_MS
    );
    notifyMetrics(`Vérification tournées pour seed (${roundsSnap.size} doc)`);

    if (colleaguesSnap.empty && roundsSnap.empty) {
      console.log('Seeding initial baseline data...');
      await importBaseData(USER_PRESET_DATA, DEFAULT_SETTINGS.pricePerCup);
      await withTimeout(
        setDoc(doc(db, SETTINGS_COLLECTION, DEFAULT_SETTINGS_DOC), DEFAULT_SETTINGS, { merge: true }),
        WRITE_TIMEOUT_MS
      );
      metrics.writesSent += 1;
    }
  } catch (err) {
    console.warn('Could not check seed status (quota or network limitation):', err);
  }
}

// ============================================================================
// 6. COLLEAGUE CRUD OPERATIONS (Non-blocking with timeout + optimistic cache)
// ============================================================================
export async function addColleague(name: string, avatar: string = '☕', color: string = 'bg-indigo-500') {
  const newId = `col_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const newColleague: Colleague = {
    id: newId,
    name: name.trim(),
    avatar,
    status: 'active',
    color,
    createdAt: new Date().toISOString(),
  };

  // Optimistic update so UI reflects immediately even if offline/slow
  cachedColleagues = [...cachedColleagues, newColleague];
  notifyColleaguesSubscribers({ fromCache: true, hasPendingWrites: true });

  const writePromise = setDoc(doc(db, COLLEAGUES_COLLECTION, newId), newColleague);
  try {
    await withTimeout(writePromise, getEffectiveWriteTimeoutMs());
    metrics.writesSent += 1;
    if (quotaExceededState) setGlobalQuotaExceeded(false);
    notifyMetrics(`Ajout collègue (${name})`);
  } catch (err) {
    if (err instanceof WriteTimeoutError) {
      notifyMetrics(`Ajout collègue en file d'attente (${name})`);
      writePromise
        .then(() => {
          metrics.writesSent += 1;
          if (quotaExceededState) setGlobalQuotaExceeded(false);
          notifyMetrics(`Ajout collègue synchronisé (${name})`);
        })
        .catch((bgErr) => {
          if (isQuotaError(bgErr)) setGlobalQuotaExceeded(true);
        });
      return newId;
    }
    if (isQuotaError(err)) setGlobalQuotaExceeded(true);
    throw err;
  }
  return newId;
}

export async function updateColleague(id: string, updates: Partial<Colleague>) {
  // Optimistic local update
  cachedColleagues = cachedColleagues.map((c) => (c.id === id ? { ...c, ...updates } : c));
  notifyColleaguesSubscribers({ fromCache: true, hasPendingWrites: true });

  const ref = doc(db, COLLEAGUES_COLLECTION, id);
  const writePromise = updateDoc(ref, updates);
  try {
    await withTimeout(writePromise, getEffectiveWriteTimeoutMs());
    metrics.writesSent += 1;
    if (quotaExceededState) setGlobalQuotaExceeded(false);
    notifyMetrics(`Mise à jour collègue (${id})`);
  } catch (err) {
    if (err instanceof WriteTimeoutError) {
      notifyMetrics(`Mise à jour collègue en file d'attente (${id})`);
      writePromise
        .then(() => {
          metrics.writesSent += 1;
          if (quotaExceededState) setGlobalQuotaExceeded(false);
          notifyMetrics(`Mise à jour collègue synchronisée (${id})`);
        })
        .catch((bgErr) => {
          if (isQuotaError(bgErr)) setGlobalQuotaExceeded(true);
        });
      return;
    }
    if (isQuotaError(err)) {
      setGlobalQuotaExceeded(true);
      return;
    }
    throw err;
  }
}

export async function deleteColleague(id: string) {
  cachedColleagues = cachedColleagues.filter((c) => c.id !== id);
  notifyColleaguesSubscribers({ fromCache: true, hasPendingWrites: true });

  const ref = doc(db, COLLEAGUES_COLLECTION, id);
  const writePromise = deleteDoc(ref);
  try {
    await withTimeout(writePromise, getEffectiveWriteTimeoutMs());
    metrics.deletesSent += 1;
    if (quotaExceededState) setGlobalQuotaExceeded(false);
    notifyMetrics(`Suppression collègue (${id})`);
  } catch (err) {
    if (err instanceof WriteTimeoutError) {
      writePromise
        .then(() => {
          metrics.deletesSent += 1;
          if (quotaExceededState) setGlobalQuotaExceeded(false);
          notifyMetrics(`Suppression collègue synchronisée (${id})`);
        })
        .catch((bgErr) => {
          if (isQuotaError(bgErr)) setGlobalQuotaExceeded(true);
        });
      return;
    }
    if (isQuotaError(err)) {
      setGlobalQuotaExceeded(true);
      return;
    }
    throw err;
  }
}

// ============================================================================
// 7. SMART THROTTLED SYNC (Prevents retry loops when quota is exceeded)
// ============================================================================
let isSyncInProgress = false;

export async function syncPendingRounds(
  isManual: boolean = false
): Promise<{ synced: number; remaining: number; quotaActive?: boolean; error?: string }> {
  if (isSyncInProgress) {
    return { synced: 0, remaining: getPendingRounds().length, quotaActive: quotaExceededState };
  }

  if (quotaExceededState) {
    const savedDate = localStorage.getItem(QUOTA_DATE_KEY);
    if (savedDate && savedDate !== getCurrentPacificDateKey()) {
      setGlobalQuotaExceeded(false);
    } else if (!isManual) {
      return {
        synced: 0,
        remaining: getPendingRounds().length,
        quotaActive: true,
        error: 'Attente réinitialisation quota',
      };
    }
  }

  const pending = getPendingRounds();
  const deletions = getPendingDeletions();
  const updates = getPendingUpdates();

  if (pending.length === 0 && deletions.length === 0 && Object.keys(updates).length === 0) {
    return { synced: 0, remaining: 0, quotaActive: false };
  }

  isSyncInProgress = true;
  let syncedCount = 0;

  try {
    // 1. Process deletions
    const remainingDeletions: string[] = [];
    for (let dIdx = 0; dIdx < deletions.length; dIdx++) {
      const delId = deletions[dIdx];
      try {
        await withTimeout(deleteDoc(doc(db, ROUNDS_COLLECTION, delId)), getEffectiveWriteTimeoutMs());
        metrics.deletesSent += 1;
        notifyMetrics(`Suppression tournée distante (${delId})`);
        syncedCount++;
      } catch (e) {
        if (isQuotaError(e)) {
          setGlobalQuotaExceeded(true);
          savePendingDeletions([...remainingDeletions, ...deletions.slice(dIdx)]);
          notifyRoundSubscribers();
          return {
            synced: syncedCount,
            remaining: pending.length + remainingDeletions.length + (deletions.length - dIdx),
            quotaActive: true,
            error: 'Quota toujours actif',
          };
        }
        remainingDeletions.push(delId);
      }
    }
    savePendingDeletions(remainingDeletions);

    // 2. Process updates
    const remainingUpdates: Record<string, Partial<CoffeeRound>> = { ...updates };
    for (const [upId, upData] of Object.entries(updates)) {
      try {
        const payload: Record<string, any> = { ...upData, updatedAt: new Date().toISOString() };
        if (!payload.note) payload.note = deleteField();
        await withTimeout(updateDoc(doc(db, ROUNDS_COLLECTION, upId), payload), getEffectiveWriteTimeoutMs());
        metrics.writesSent += 1;
        notifyMetrics(`Mise à jour tournée distante (${upId})`);
        delete remainingUpdates[upId];
        syncedCount++;
      } catch (e) {
        if (isQuotaError(e)) {
          setGlobalQuotaExceeded(true);
          savePendingUpdates(remainingUpdates);
          notifyRoundSubscribers();
          return {
            synced: syncedCount,
            remaining: pending.length + Object.keys(remainingUpdates).length,
            quotaActive: true,
            error: 'Quota toujours actif',
          };
        }
      }
    }
    savePendingUpdates(remainingUpdates);

    // 3. Process new pending rounds
    const remainingRounds: CoffeeRound[] = [];
    for (let i = 0; i < pending.length; i++) {
      const r = pending[i];

      const alreadyInFirestore = latestFirestoreRounds.some(
        (f) => f.id === r.id && !f.isLocalPending
      );
      if (alreadyInFirestore) {
        syncedCount++;
        continue;
      }

      try {
        const firestorePayload: Record<string, any> = {
          payerId: r.payerId,
          payerName: r.payerName,
          cupsPaid: r.cupsPaid,
          totalAmount: r.totalAmount,
          beneficiaryIds: r.beneficiaryIds,
          beneficiaryNames: r.beneficiaryNames,
          date: r.date,
          createdAt: r.createdAt || new Date().toISOString(),
        };
        if (r.note && r.note.trim()) {
          firestorePayload.note = r.note.trim();
        }

        await withTimeout(
          setDoc(doc(db, ROUNDS_COLLECTION, r.id), firestorePayload, { merge: true }),
          getEffectiveWriteTimeoutMs()
        );
        metrics.writesSent += 1;
        notifyMetrics(`Synchronisation tournée (${r.id})`);
        syncedCount++;
      } catch (e) {
        if (isQuotaError(e)) {
          setGlobalQuotaExceeded(true);
          const allRemaining = [...remainingRounds, ...pending.slice(i)];
          savePendingRounds(allRemaining);
          notifyRoundSubscribers();
          return {
            synced: syncedCount,
            remaining: allRemaining.length,
            quotaActive: true,
            error: 'Quota Firestore encore actif',
          };
        }
        remainingRounds.push(r);
      }
    }

    savePendingRounds(remainingRounds);
    if (
      remainingRounds.length === 0 &&
      remainingDeletions.length === 0 &&
      Object.keys(remainingUpdates).length === 0
    ) {
      setGlobalQuotaExceeded(false);
    }
    notifyRoundSubscribers();

    return {
      synced: syncedCount,
      remaining: remainingRounds.length,
      quotaActive: quotaExceededState,
      error: remainingRounds.length > 0 ? 'Réseau lent ou hors-ligne' : undefined,
    };
  } finally {
    isSyncInProgress = false;
  }
}

// ============================================================================
// 8. IDEMPOTENT & NON-BLOCKING RECORD COFFEE ROUND
// ============================================================================
export async function recordCoffeeRound(roundData: {
  id?: string;
  payerId: string;
  payerName: string;
  cupsPaid: number;
  totalAmount: number;
  beneficiaryIds: string[];
  beneficiaryNames: string[];
  date: string;
  note?: string;
}): Promise<CoffeeRound> {
  const safeDate = roundData.date || new Date().toISOString();
  const createdAt = new Date().toISOString();
  const targetId =
    roundData.id || `round_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  const firestorePayload: Record<string, any> = {
    payerId: roundData.payerId,
    payerName: roundData.payerName,
    cupsPaid: roundData.cupsPaid,
    totalAmount: roundData.totalAmount,
    beneficiaryIds: roundData.beneficiaryIds,
    beneficiaryNames: roundData.beneficiaryNames,
    date: safeDate,
    createdAt,
  };

  if (roundData.note && roundData.note.trim()) {
    firestorePayload.note = roundData.note.trim();
  }

  const created: CoffeeRound = {
    id: targetId,
    payerId: roundData.payerId,
    payerName: roundData.payerName,
    cupsPaid: roundData.cupsPaid,
    totalAmount: roundData.totalAmount,
    beneficiaryIds: roundData.beneficiaryIds,
    beneficiaryNames: roundData.beneficiaryNames,
    date: safeDate,
    note: roundData.note?.trim(),
    createdAt,
    isLocalPending: false,
  };

  const writePromise = setDoc(doc(db, ROUNDS_COLLECTION, targetId), firestorePayload, {
    merge: true,
  });

  try {
    await withTimeout(writePromise, getEffectiveWriteTimeoutMs());
    metrics.writesSent += 1;
    notifyMetrics(`Enregistrement tournée (${targetId})`);

    setGlobalQuotaExceeded(false);

    const existingIdx = latestFirestoreRounds.findIndex((r) => r.id === targetId);
    if (existingIdx !== -1) {
      latestFirestoreRounds[existingIdx] = created;
    } else {
      latestFirestoreRounds.unshift(created);
    }
    notifyRoundSubscribers();

    return created;
  } catch (err) {
    const isTimeout = err instanceof WriteTimeoutError;
    console.warn(
      isTimeout
        ? 'Enregistrement Firestore lent : validation locale immédiate et finalisation en arrière-plan.'
        : 'Enregistrement Firestore différé (quota ou hors-ligne), sauvegarde locale sécurisée:',
      err
    );

    if (isQuotaError(err)) {
      setGlobalQuotaExceeded(true);
    }

    const localRound: CoffeeRound = {
      ...created,
      isLocalPending: true,
    };

    const pending = getPendingRounds();
    const existingIndex = pending.findIndex((r) => r.id === targetId);
    if (existingIndex !== -1) {
      pending[existingIndex] = localRound;
    } else {
      pending.unshift(localRound);
    }
    savePendingRounds(pending);
    notifyRoundSubscribers();

    // If it was just a slow server ACK (WriteTimeoutError), Firestore SDK still has the write queued:
    // clean up pending status automatically once the server ACK finishes, without re-sending!
    if (isTimeout) {
      writePromise
        .then(() => {
          metrics.writesSent += 1;
          notifyMetrics(`Tournée confirmée par serveur (${targetId})`);
          setGlobalQuotaExceeded(false);

          const remainingPending = getPendingRounds().filter((r) => r.id !== targetId);
          savePendingRounds(remainingPending);

          const idx = latestFirestoreRounds.findIndex((r) => r.id === targetId);
          if (idx !== -1) {
            latestFirestoreRounds[idx] = { ...created, isLocalPending: false };
          } else {
            latestFirestoreRounds.unshift({ ...created, isLocalPending: false });
          }
          notifyRoundSubscribers();
        })
        .catch((bgErr) => {
          if (isQuotaError(bgErr)) {
            setGlobalQuotaExceeded(true);
          }
        });
    }

    return localRound;
  }
}

// ============================================================================
// 9. UPDATE & DELETE COFFEE ROUND (Non-blocking with timeout)
// ============================================================================
export async function updateCoffeeRound(
  id: string,
  roundData: {
    payerId: string;
    payerName: string;
    cupsPaid: number;
    totalAmount: number;
    beneficiaryIds: string[];
    beneficiaryNames: string[];
    date: string;
    note?: string;
  }
) {
  const pending = getPendingRounds();
  const idx = pending.findIndex((r) => r.id === id);
  if (idx !== -1) {
    pending[idx] = {
      ...pending[idx],
      payerId: roundData.payerId,
      payerName: roundData.payerName,
      cupsPaid: roundData.cupsPaid,
      totalAmount: roundData.totalAmount,
      beneficiaryIds: roundData.beneficiaryIds,
      beneficiaryNames: roundData.beneficiaryNames,
      date: roundData.date || pending[idx].date,
      note: roundData.note?.trim() || undefined,
    };
    savePendingRounds(pending);
    notifyRoundSubscribers();
    return;
  }

  const ref = doc(db, ROUNDS_COLLECTION, id);
  const updatePayload: Record<string, any> = {
    payerId: roundData.payerId,
    payerName: roundData.payerName,
    cupsPaid: roundData.cupsPaid,
    totalAmount: roundData.totalAmount,
    beneficiaryIds: roundData.beneficiaryIds,
    beneficiaryNames: roundData.beneficiaryNames,
    date: roundData.date || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  if (roundData.note && roundData.note.trim()) {
    updatePayload.note = roundData.note.trim();
  } else {
    updatePayload.note = deleteField();
  }

  // Optimistic local update
  latestFirestoreRounds = latestFirestoreRounds.map((r) =>
    r.id === id
      ? {
          ...r,
          payerId: roundData.payerId,
          payerName: roundData.payerName,
          cupsPaid: roundData.cupsPaid,
          totalAmount: roundData.totalAmount,
          beneficiaryIds: roundData.beneficiaryIds,
          beneficiaryNames: roundData.beneficiaryNames,
          date: roundData.date || r.date,
          note: roundData.note?.trim(),
        }
      : r
  );
  notifyRoundSubscribers();

  const writePromise = updateDoc(ref, updatePayload);
  try {
    await withTimeout(writePromise, getEffectiveWriteTimeoutMs());
    metrics.writesSent += 1;
    if (quotaExceededState) setGlobalQuotaExceeded(false);
    notifyMetrics(`Modification tournée (${id})`);
  } catch (err) {
    const isTimeout = err instanceof WriteTimeoutError;
    if (isQuotaError(err)) {
      setGlobalQuotaExceeded(true);
    }
    if (isTimeout || isQuotaError(err)) {
      const updates = getPendingUpdates();
      updates[id] = {
        payerId: roundData.payerId,
        payerName: roundData.payerName,
        cupsPaid: roundData.cupsPaid,
        totalAmount: roundData.totalAmount,
        beneficiaryIds: roundData.beneficiaryIds,
        beneficiaryNames: roundData.beneficiaryNames,
        date: roundData.date,
        note: roundData.note?.trim(),
      };
      savePendingUpdates(updates);
      notifyRoundSubscribers();

      if (isTimeout) {
        writePromise
          .then(() => {
            metrics.writesSent += 1;
            if (quotaExceededState) setGlobalQuotaExceeded(false);
            const currentUpdates = getPendingUpdates();
            delete currentUpdates[id];
            savePendingUpdates(currentUpdates);
            notifyRoundSubscribers();
          })
          .catch((bgErr) => {
            if (isQuotaError(bgErr)) setGlobalQuotaExceeded(true);
          });
      }
      return;
    }
    throw err;
  }
}

export async function deleteCoffeeRound(id: string) {
  const pending = getPendingRounds();
  const filtered = pending.filter((r) => r.id !== id);
  if (filtered.length !== pending.length) {
    savePendingRounds(filtered);
    notifyRoundSubscribers();
    return;
  }

  // Optimistically remove from local list
  latestFirestoreRounds = latestFirestoreRounds.filter((r) => r.id !== id);
  notifyRoundSubscribers();

  const ref = doc(db, ROUNDS_COLLECTION, id);
  const writePromise = deleteDoc(ref);
  try {
    await withTimeout(writePromise, getEffectiveWriteTimeoutMs());
    metrics.deletesSent += 1;
    if (quotaExceededState) setGlobalQuotaExceeded(false);
    notifyMetrics(`Suppression tournée (${id})`);
  } catch (err) {
    const isTimeout = err instanceof WriteTimeoutError;
    if (isQuotaError(err)) {
      setGlobalQuotaExceeded(true);
    }
    if (isTimeout || isQuotaError(err)) {
      const deletions = getPendingDeletions();
      if (!deletions.includes(id)) {
        deletions.push(id);
        savePendingDeletions(deletions);
      }
      notifyRoundSubscribers();

      if (isTimeout) {
        writePromise
          .then(() => {
            metrics.deletesSent += 1;
            if (quotaExceededState) setGlobalQuotaExceeded(false);
            const currentDels = getPendingDeletions().filter((d) => d !== id);
            savePendingDeletions(currentDels);
          })
          .catch((bgErr) => {
            if (isQuotaError(bgErr)) setGlobalQuotaExceeded(true);
          });
      }
      return;
    }
    throw err;
  }
}

// ============================================================================
// 10. SETTINGS, COUNTER RESET & IMPORT
// ============================================================================
export async function saveGroupSettings(settings: GroupSettings) {
  cachedSettings = settings;
  try {
    localStorage.setItem('coffeeround_settings_backup', JSON.stringify(settings));
  } catch {}
  settingsSubscribers.forEach((cb) => cb(settings, { fromCache: true, hasPendingWrites: true }));

  const settingsRef = doc(db, SETTINGS_COLLECTION, DEFAULT_SETTINGS_DOC);
  const writePromise = setDoc(settingsRef, settings, { merge: true });
  try {
    await withTimeout(writePromise, getEffectiveWriteTimeoutMs());
    metrics.writesSent += 1;
    if (quotaExceededState) setGlobalQuotaExceeded(false);
    notifyMetrics('Enregistrement réglages');
  } catch (err) {
    if (err instanceof WriteTimeoutError) {
      writePromise
        .then(() => {
          metrics.writesSent += 1;
          if (quotaExceededState) setGlobalQuotaExceeded(false);
          notifyMetrics('Réglages synchronisés');
        })
        .catch((bgErr) => {
          if (isQuotaError(bgErr)) setGlobalQuotaExceeded(true);
        });
      return;
    }
    if (isQuotaError(err)) {
      setGlobalQuotaExceeded(true);
      return;
    }
    throw err;
  }
}

export async function resetAllRounds() {
  const snapshot = await withTimeout(getDocs(collection(db, ROUNDS_COLLECTION)), READ_TIMEOUT_MS);
  notifyMetrics(`Lecture pour purge (${snapshot.size} docs)`);
  if (snapshot.empty) return;

  const docs = snapshot.docs;
  const chunkSize = 400;
  for (let i = 0; i < docs.length; i += chunkSize) {
    const chunk = docs.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    chunk.forEach((d) => batch.delete(d.ref));
    await withTimeout(batch.commit(), WRITE_TIMEOUT_MS * 2);
    metrics.deletesSent += chunk.length;
  }
  notifyMetrics(`Remise à zéro de l'historique (${docs.length} supprimés)`);
}

export async function resetColleagueCounter(
  colleagueId: string,
  colleagueName: string,
  netCupsBalance: number,
  pricePerCup: number = 1.20
) {
  if (Math.abs(netCupsBalance) < 0.05) return;

  if (netCupsBalance < 0) {
    const cupsToPay = Math.abs(netCupsBalance);
    await recordCoffeeRound({
      payerId: colleagueId,
      payerName: colleagueName,
      cupsPaid: cupsToPay,
      totalAmount: cupsToPay * pricePerCup,
      beneficiaryIds: [colleagueId],
      beneficiaryNames: [colleagueName],
      date: new Date().toISOString(),
      note: 'Remise à zéro du solde (Ajustement)',
    });
  } else if (netCupsBalance > 0) {
    const excessCups = Math.abs(netCupsBalance);
    const count = Math.max(1, Math.round(excessCups));
    const beneIds = Array(count).fill(colleagueId);
    const beneNames = Array(count).fill(colleagueName);

    await recordCoffeeRound({
      payerId: colleagueId,
      payerName: colleagueName,
      cupsPaid: 0,
      totalAmount: 0,
      beneficiaryIds: beneIds,
      beneficiaryNames: beneNames,
      date: new Date().toISOString(),
      note: 'Remise à zéro du solde (Ajustement)',
    });
  }
}

export async function importBaseData(
  colleaguesData: { name: string; avatar?: string; cupsPaid: number; cupsConsumed: number }[],
  pricePerCup: number = 1.20
) {
  const existingColleaguesSnap = await withTimeout(
    getDocs(collection(db, COLLEAGUES_COLLECTION)),
    READ_TIMEOUT_MS
  );
  notifyMetrics(`Lecture collègues pour import (${existingColleaguesSnap.size} docs)`);

  const existingColleagues = existingColleaguesSnap.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<Colleague, 'id'>),
  }));

  await resetAllRounds();

  const colleagueMap: Record<string, { id: string; name: string; avatar: string }> = {};

  for (const item of colleaguesData) {
    if (!item.name.trim()) continue;

    const colleague = existingColleagues.find(
      (c) => c.name.toLowerCase() === item.name.trim().toLowerCase()
    );
    let colleagueId = colleague?.id;

    if (!colleagueId) {
      const generatedId = `col_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      await withTimeout(
        setDoc(doc(db, COLLEAGUES_COLLECTION, generatedId), {
          name: item.name.trim(),
          avatar: item.avatar || '☕',
          status: 'active',
          createdAt: new Date().toISOString(),
        }),
        WRITE_TIMEOUT_MS
      );
      metrics.writesSent += 1;
      colleagueId = generatedId;
    } else {
      if (item.avatar) {
        await withTimeout(
          updateDoc(doc(db, COLLEAGUES_COLLECTION, colleagueId), { avatar: item.avatar }),
          WRITE_TIMEOUT_MS
        );
        metrics.writesSent += 1;
      }
    }

    colleagueMap[item.name.trim().toLowerCase()] = {
      id: colleagueId,
      name: item.name.trim(),
      avatar: item.avatar || '☕',
    };
  }

  const validNames = colleaguesData.map((c) => c.name.trim().toLowerCase());
  for (const ex of existingColleagues) {
    if (!validNames.includes(ex.name.toLowerCase())) {
      await withTimeout(deleteDoc(doc(db, COLLEAGUES_COLLECTION, ex.id)), WRITE_TIMEOUT_MS);
      metrics.deletesSent += 1;
    }
  }

  const consumerPool: { id: string; name: string }[] = [];
  colleaguesData.forEach((c) => {
    const colInfo = colleagueMap[c.name.trim().toLowerCase()];
    if (colInfo && c.cupsConsumed > 0) {
      for (let i = 0; i < c.cupsConsumed; i++) {
        consumerPool.push({ id: colInfo.id, name: colInfo.name });
      }
    }
  });

  for (const item of colleaguesData) {
    const colInfo = colleagueMap[item.name.trim().toLowerCase()];
    if (!colInfo || item.cupsPaid <= 0) continue;

    const paidCount = item.cupsPaid;
    const pulledBeneficiaries = consumerPool.splice(0, paidCount);

    while (pulledBeneficiaries.length < paidCount) {
      pulledBeneficiaries.push({ id: colInfo.id, name: colInfo.name });
    }

    const beneIds = pulledBeneficiaries.map((b) => b.id);
    const beneNames = pulledBeneficiaries.map((b) => b.name);
    const roundId = `init_${colInfo.id}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

    await withTimeout(
      setDoc(doc(db, ROUNDS_COLLECTION, roundId), {
        payerId: colInfo.id,
        payerName: colInfo.name,
        cupsPaid: paidCount,
        totalAmount: paidCount * pricePerCup,
        beneficiaryIds: beneIds,
        beneficiaryNames: beneNames,
        date: new Date().toISOString(),
        note: 'Saisie initiale (Solde de départ)',
        createdAt: new Date().toISOString(),
      }),
      WRITE_TIMEOUT_MS
    );
    metrics.writesSent += 1;
  }

  if (consumerPool.length > 0) {
    const beneIds = consumerPool.map((b) => b.id);
    const beneNames = consumerPool.map((b) => b.name);
    const firstBene = consumerPool[0];
    const roundId = `init_cons_${firstBene.id}_${Date.now()}`;

    await withTimeout(
      setDoc(doc(db, ROUNDS_COLLECTION, roundId), {
        payerId: firstBene.id,
        payerName: firstBene.name,
        cupsPaid: 0,
        totalAmount: 0,
        beneficiaryIds: beneIds,
        beneficiaryNames: beneNames,
        date: new Date().toISOString(),
        note: 'Saisie initiale (Consommations)',
        createdAt: new Date().toISOString(),
      }),
      WRITE_TIMEOUT_MS
    );
    metrics.writesSent += 1;
  }

  notifyMetrics('Importation base initiale terminée');
}

// ============================================================================
// 11. BALANCE CALCULATION ENGINE (Pure memory computation, zero database calls)
// ============================================================================
export function calculateBalances(
  colleagues: Colleague[],
  rounds: CoffeeRound[],
  pricePerCup: number = 1.20
): ColleagueBalance[] {
  const map: Record<string, ColleagueBalance> = {};

  colleagues.forEach((col) => {
    map[col.id] = {
      colleague: col,
      cupsPaid: 0,
      cupsConsumed: 0,
      netCupsBalance: 0,
      eurosPaid: 0,
      eurosConsumed: 0,
      netEurosBalance: 0,
      roundsPaidCount: 0,
      roundsBenefitedCount: 0,
      lastPaidDate: undefined,
    };
  });

  rounds.forEach((round) => {
    if (map[round.payerId]) {
      map[round.payerId].cupsPaid += round.cupsPaid;
      map[round.payerId].eurosPaid += round.totalAmount || round.cupsPaid * pricePerCup;
      map[round.payerId].roundsPaidCount += 1;

      const rDate = new Date(round.date).getTime();
      const currentLast = map[round.payerId].lastPaidDate
        ? new Date(map[round.payerId].lastPaidDate!).getTime()
        : 0;
      if (rDate > currentLast) {
        map[round.payerId].lastPaidDate = round.date;
      }
    }

    const beneCount = round.beneficiaryIds.length;
    if (beneCount > 0) {
      const cupsPerBeneficiary = round.cupsPaid / beneCount;
      const eurosPerBeneficiary = (round.totalAmount || round.cupsPaid * pricePerCup) / beneCount;

      round.beneficiaryIds.forEach((beneId) => {
        if (map[beneId]) {
          map[beneId].cupsConsumed += cupsPerBeneficiary;
          map[beneId].eurosConsumed += eurosPerBeneficiary;
          map[beneId].roundsBenefitedCount += 1;
        }
      });
    }
  });

  return Object.values(map).map((b) => {
    const netCups = b.cupsPaid - b.cupsConsumed;
    const netEuros = b.eurosPaid - b.eurosConsumed;
    return {
      ...b,
      netCupsBalance: Math.round(netCups * 10) / 10,
      netEurosBalance: Math.round(netEuros * 100) / 100,
      eurosPaid: Math.round(b.eurosPaid * 100) / 100,
      eurosConsumed: Math.round(b.eurosConsumed * 100) / 100,
    };
  });
}
