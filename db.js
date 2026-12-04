/**
 * SynapNote Mobile - IndexedDB Offline Store
 * - config: GAS URL, secret token, default DB/tags, Gemini API key
 * - cache: 公開DBキャッシュ（databases, masterTags, tagColors, notes, remoteInbox, syncedAt）
 * - outbox: オフライン未送信キュー（テキスト・実験OD表・圧縮済み写真Blob・手書きPNG）
 */

const IDB_NAME = "synapnote_mobile_db_v1";
const IDB_VERSION = 1;

function openStoreDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains("kv")) {
        db.createObjectStore("kv", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("outbox")) {
        db.createObjectStore("outbox", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kvGet(key, fallback = null) {
  try {
    const db = await openStoreDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("kv", "readonly");
      const req = tx.objectStore("kv").get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : fallback);
      req.onerror = () => reject(req.error);
    });
  } catch (_e) {
    return fallback;
  }
}

async function kvSet(key, value) {
  const db = await openStoreDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put({ key, value, updatedAt: Date.now() });
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function outboxGetAll() {
  try {
    const db = await openStoreDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("outbox", "readonly");
      const req = tx.objectStore("outbox").getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        list.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  } catch (_e) {
    return [];
  }
}

async function outboxPut(item) {
  const db = await openStoreDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").put(item);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function outboxDelete(id) {
  const db = await openStoreDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

window.SynapMobileDB = {
  kvGet,
  kvSet,
  outboxGetAll,
  outboxPut,
  outboxDelete,
};
