/**
 * Manajemen profil koneksi FTP milik user.
 * Tersimpan di store (localStorage / Firestore) dengan `ownerId`.
 * Admin dapat melihat semua profil; user biasa hanya profil miliknya sendiri.
 */
import * as store from './store';

const PROFILES = 'profiles';

function profileFingerprint(p) {
  return [
    String(p.ownerId || '').trim().toLowerCase(),
    String(p.protocol || 'ftp').trim().toLowerCase(),
    String(p.host || '').trim().toLowerCase(),
    Number(p.port) || (p.protocol === 'sftp' ? 22 : 21),
    String(p.username || '').trim().toLowerCase(),
    String(p.name || p.host || '').trim().toLowerCase(),
  ].join('|');
}

function dedupeProfiles(list) {
  const byId = new Map();
  const byFp = new Map();
  const removedIds = [];

  const pickNewer = (a, b) => {
    const ta = new Date(a.updatedAt || a.createdAt || 0).getTime() || 0;
    const tb = new Date(b.updatedAt || b.createdAt || 0).getTime() || 0;
    return tb >= ta ? b : a;
  };

  for (const p of list || []) {
    if (!p || !p.id) continue;
    if (byId.has(p.id)) {
      byId.set(p.id, pickNewer(byId.get(p.id), p));
      continue;
    }
    byId.set(p.id, p);
  }

  for (const p of byId.values()) {
    const fp = profileFingerprint(p);
    if (byFp.has(fp)) {
      const existing = byFp.get(fp);
      const winner = pickNewer(existing, p);
      const loser = winner === existing ? p : existing;
      if (loser.id !== winner.id) removedIds.push(loser.id);
      byFp.set(fp, winner);
    } else {
      byFp.set(fp, p);
    }
  }

  return { profiles: Array.from(byFp.values()), removedIds };
}

export async function listProfiles(user) {
  const all = await store.listCollection(PROFILES);
  const { profiles: deduped, removedIds } = dedupeProfiles(all);

  // Bersihkan duplikat yang sudah terlanjur tersimpan di database (background)
  if (removedIds.length > 0) {
    Promise.all(removedIds.map((id) => store.deleteDoc(PROFILES, id).catch(() => {}))).catch(() => {});
  }

  if (user?.role === 'admin') return deduped;
  return deduped.filter((p) => !p.ownerId || p.ownerId === user?.id);
}

export async function listProfilesOf(user) {
  const all = await store.listCollection(PROFILES);
  const { profiles: deduped } = dedupeProfiles(all);
  return deduped.filter((p) => p.ownerId === user?.id);
}

export async function saveProfile(user, profileData) {
  const port = Number(profileData.port) || (profileData.protocol === 'sftp' ? 22 : 21);
  const ownerId = profileData.ownerId || user?.id;
  let id = profileData.id;

  if (!id) {
    const existing = await store.listCollection(PROFILES);
    const targetFp = profileFingerprint({ ...profileData, ownerId, port });
    const match = existing.find((p) => profileFingerprint(p) === targetFp);
    id = match ? match.id : `prof-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  const doc = {
    ...profileData,
    id,
    ownerId,
    port,
    updatedAt: new Date().toISOString(),
    createdAt: profileData.createdAt || new Date().toISOString(),
  };
  await store.setDoc(PROFILES, id, doc);
  return doc;
}

export async function deleteProfile(id) {
  return store.deleteDoc(PROFILES, id);
}

// ---------------------------------------------------------------------------

// Profil FTP bawaan tidak lagi dikodekan di source (lihat CATATAN-SETUP.md).
export function shouldSeedDefaults(_user) { return false; }
export async function seedDefaultProfiles(_user) { return; }
export async function syncDefaultProfiles(_user) { return false; }
