/* IndexedDB 是本机唯一的数据仓库：作品、照片原图（压缩后的制作副本）和缩略图都放在这里。 */
const DB_NAME = 'rixu-mobile-v2';
const DB_VERSION = 1;
let dbPromise = null;

function requestAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('本机数据库操作失败'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('本机数据库写入失败'));
    tx.onabort = () => reject(tx.error || new Error('本机数据库写入已取消'));
  });
}

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('这个浏览器不支持本机保存（IndexedDB），请换用较新的 Safari、Chrome 或 Edge'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('photos')) {
        const store = db.createObjectStore('photos', { keyPath: 'id' });
        store.createIndex('projectId', 'projectId', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('无法打开本机数据库'));
    req.onblocked = () => reject(new Error('本机数据库正被另一个日序页面占用，请关闭其他日序页面后重试'));
  });
  return dbPromise;
}

export async function dbListProjects() {
  const db = await openDB();
  const tx = db.transaction('projects', 'readonly');
  return requestAsPromise(tx.objectStore('projects').getAll());
}

export async function dbGetProject(id) {
  const db = await openDB();
  const tx = db.transaction('projects', 'readonly');
  return requestAsPromise(tx.objectStore('projects').get(id));
}

export async function dbPutProject(project) {
  const db = await openDB();
  const tx = db.transaction('projects', 'readwrite');
  tx.objectStore('projects').put(project);
  await transactionDone(tx);
}

export async function dbGetPhotos(projectId) {
  const db = await openDB();
  const tx = db.transaction('photos', 'readonly');
  return requestAsPromise(tx.objectStore('photos').index('projectId').getAll(projectId));
}

export async function dbPutPhoto(photo) {
  const db = await openDB();
  const tx = db.transaction('photos', 'readwrite');
  tx.objectStore('photos').put(photo);
  await transactionDone(tx);
}

export async function dbPutPhotos(photos) {
  if (!photos.length) return;
  const db = await openDB();
  const tx = db.transaction('photos', 'readwrite');
  const store = tx.objectStore('photos');
  for (const photo of photos) store.put(photo);
  await transactionDone(tx);
}

export async function dbDeletePhoto(id) {
  const db = await openDB();
  const tx = db.transaction('photos', 'readwrite');
  tx.objectStore('photos').delete(id);
  await transactionDone(tx);
}

export async function dbDeleteProject(id) {
  const db = await openDB();
  const photos = await dbGetPhotos(id);
  const tx = db.transaction(['projects', 'photos'], 'readwrite');
  tx.objectStore('projects').delete(id);
  const store = tx.objectStore('photos');
  for (const p of photos) store.delete(p.id);
  await transactionDone(tx);
}

/* 让浏览器在有条件时把本应用的数据标记为持久保存，降低被自动清理的概率。 */
export async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      if (navigator.storage.persisted) {
        const already = await navigator.storage.persisted();
        if (already) return true;
      }
      return await navigator.storage.persist();
    }
  } catch (_) { /* 不支持时忽略；数据仍然会正常保存 */ }
  return false;
}

export async function storageEstimate() {
  try {
    if (navigator.storage && navigator.storage.estimate) return await navigator.storage.estimate();
  } catch (_) { /* ignore */ }
  return null;
}
