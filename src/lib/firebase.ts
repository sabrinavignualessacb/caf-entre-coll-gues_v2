import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  doc,
  getDocFromServer,
  Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';

export const MEMORY_FALLBACK_FLAG = 'firestore_memory_fallback';

function isIndexedDbSupported(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    if (!('indexedDB' in window) || window.indexedDB === null) return false;
    // Respect explicit safe-mode fallback if a previous session had IndexedDB lock/hang issues
    if (window.sessionStorage?.getItem(MEMORY_FALLBACK_FLAG) === '1') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

let firestoreDb: Firestore;
let persistentCacheActive = false;

try {
  if (isIndexedDbSupported()) {
    firestoreDb = initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      databaseId
    );
    persistentCacheActive = true;
  } else {
    firestoreDb = initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: memoryLocalCache(),
      },
      databaseId
    );
    persistentCacheActive = false;
  }
} catch (error) {
  console.warn(
    '[Firestore] Échec de l’initialisation du cache persistant multi-onglets (IndexedDB). Bascule de sécurité vers memoryLocalCache / getFirestore :',
    error
  );
  try {
    firestoreDb = initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: memoryLocalCache(),
      },
      databaseId
    );
  } catch {
    firestoreDb = getFirestore(app, databaseId);
  }
  persistentCacheActive = false;
}

export const db = firestoreDb;

/**
 * Expose un indicateur fiable et vérifié de l'initialisation du cache persistant IndexedDB
 */
export const isPersistentCacheConfigured: boolean = persistentCacheActive;

/**
 * Vérifie la connectivité initiale avec Firestore (exigence SDK).
 */
export async function testConnection(): Promise<boolean> {
  try {
    await Promise.race([
      getDocFromServer(doc(db, 'test', 'connection')),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration (client is offline).');
    }
    return false;
  }
}
