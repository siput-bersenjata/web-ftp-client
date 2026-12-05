const fs = require('fs-extra');
const path = require('path');
const os = require('os');

const DATA_DIR = path.join(__dirname, '../data');
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json');

// Default home folder on user's PC
const defaultPcFolder = path.join(os.homedir(), 'Documents');

// NOTE: Jangan pernah menaruh kredensial FTP asli di sini (repo ini publik).
// Contoh profil hanya placeholder — kredensial nyata disimpan via aplikasi
// (data/profiles.json yang di-gitignore atau cloud store seperti Firebase).
const defaultProfiles = [];

async function ensureDataFile() {
  await fs.ensureDir(DATA_DIR);
  if (!(await fs.pathExists(PROFILES_FILE))) {
    await fs.writeJson(PROFILES_FILE, defaultProfiles, { spaces: 2 });
  }
}

function profileFp(p) {
  return [
    String(p.protocol || 'ftp').trim().toLowerCase(),
    String(p.host || '').trim().toLowerCase(),
    Number(p.port) || (p.protocol === 'sftp' ? 22 : 21),
    String(p.username || '').trim().toLowerCase(),
    String(p.name || p.host || '').trim().toLowerCase()
  ].join('|');
}

function dedupeProfiles(list) {
  const map = new Map();
  for (const p of list || []) {
    if (!p || !p.id) continue;
    const fp = profileFp(p);
    if (!map.has(fp)) map.set(fp, p);
  }
  return Array.from(map.values());
}

async function getProfiles() {
  await ensureDataFile();
  try {
    const raw = await fs.readJson(PROFILES_FILE);
    return dedupeProfiles(raw);
  } catch (err) {
    console.error('Error reading profiles:', err);
    return defaultProfiles;
  }
}

async function saveProfile(profileData) {
  await ensureDataFile();
  const profiles = await getProfiles();
  const port = Number(profileData.port) || (profileData.protocol === 'sftp' ? 22 : 21);
  const fp = profileFp({ ...profileData, port });
  const existingById = profileData.id ? profiles.findIndex(p => p.id === profileData.id) : -1;
  const existingByFp = existingById >= 0 ? existingById : profiles.findIndex(p => profileFp(p) === fp);
  const id = profileData.id || (existingByFp >= 0 ? profiles[existingByFp].id : `prof-${Date.now()}`);

  const newProfile = {
    ...profileData,
    id,
    pcFolder: profileData.pcFolder || defaultPcFolder,
    port,
    updatedAt: new Date().toISOString()
  };

  if (existingByFp >= 0) {
    profiles[existingByFp] = { ...profiles[existingByFp], ...newProfile };
  } else {
    profiles.push(newProfile);
  }

  await fs.writeJson(PROFILES_FILE, profiles, { spaces: 2 });
  return newProfile;
}

async function deleteProfile(id) {
  await ensureDataFile();
  let profiles = await getProfiles();
  profiles = profiles.filter(p => p.id !== id);
  await fs.writeJson(PROFILES_FILE, profiles, { spaces: 2 });
  return { success: true };
}

module.exports = {
  getProfiles,
  saveProfile,
  deleteProfile,
  defaultPcFolder
};
