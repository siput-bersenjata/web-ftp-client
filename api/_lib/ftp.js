/**
 * Helper FTP/SFTP stateless untuk Vercel Serverless Functions.
 *
 * Kredensial koneksi TIDAK pernah disimpan di server — dikirim dari klien
 * pada setiap request (HTTPS), dipakai untuk membuka koneksi sekali,
 * menjalankan operasi, lalu koneksi ditutup.
 *
 * Format config:
 * {
 *   host, port, protocol: 'ftp' | 'sftp',
 *   username, password,
 *   secure?: boolean (ftps / implicit TLS untuk ftp),
 *   secureVerbose?: boolean,
 * }
 */

const ftp = require('basic-ftp');
const SftpClient = require('ssh2-sftp-client');
const { setCors, isPrivateHost } = require('./security');

function normalizeConfig(config) {
  if (!config || typeof config !== 'object') {
    throw new Error('Konfigurasi koneksi FTP tidak valid.');
  }
  const protocol = (config.protocol || 'ftp').toLowerCase();
  if (!['ftp', 'sftp', 'ftps'].includes(protocol)) {
    throw new Error(`Protokol tidak didukung: ${protocol}`);
  }
  const host = String(config.host || '').trim();
  if (!host) {
    throw new Error('Host FTP tidak boleh kosong.');
  }
  // SSRF guard: tolak host privat / loopback / link-local / reserved
  if (isPrivateHost(host)) {
    throw new Error('Host privat tidak diizinkan dari server ini.');
  }
  return {
    host,
    port: Number(config.port) || (protocol === 'sftp' ? 22 : 21),
    protocol: protocol === 'ftps' ? 'ftp' : protocol,
    secure: protocol === 'ftps' || !!config.secure,
    username: config.username || 'anonymous',
    password: config.password || '',
    homeFolder: config.homeFolder || '/',
  };
}

async function openFtp(cfg, log = () => {}) {
  const client = new ftp.Client(30000);
  client.ftp.verbose = false;
  const conn = {
    type: 'ftp',
    client,
    async close() {
      try { client.close(); } catch {}
    },
  };
  await client.access({
    host: cfg.host,
    port: cfg.port,
    user: cfg.username,
    password: cfg.password,
    secure: cfg.secure,
    secureOptions: { rejectUnauthorized: false },
    passive: true,
  });
  log(`Terhubung ke ${cfg.host}:${cfg.port}`);
  return conn;
}

async function openSftp(cfg, log = () => {}) {
  const client = new SftpClient();
  const conn = {
    type: 'sftp',
    client,
    async close() {
      try { await client.end(); } catch {}
    },
  };
  await client.connect({
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    password: cfg.password,
    readyTimeout: 30000,
    tryKeyboard: false,
  });
  log(`Terhubung (SFTP) ke ${cfg.host}:${cfg.port}`);
  return conn;
}

/** Buka koneksi sekali, jalankan fn(conn), lalu tutup. */
async function withConnection(config, fn, log = () => {}) {
  const cfg = normalizeConfig(config);
  let conn;
  try {
    conn = cfg.protocol === 'sftp' ? await openSftp(cfg, log) : await openFtp(cfg, log);
    return await fn(conn, cfg);
  } finally {
    if (conn) {
      try { await conn.close(); } catch {}
    }
  }
}

function normalizePath(p) {
  const path = (p || '/').trim();
  if (!path.startsWith('/')) return '/' + path;
  return path;
}

function formatPermissions(perms, isDir) {
  if (!perms) return isDir ? 'drwxr-xr-x' : '-rw-r--r--';
  if (typeof perms === 'string') return perms;
  if (typeof perms === 'object') {
    const numToRwx = (n) => {
      if (typeof n === 'string' && /^[rwx-]+$/i.test(n)) return n;
      const num = typeof n === 'number' ? n : parseInt(n, 10) || 0;
      const r = (num & 4) ? 'r' : '-';
      const w = (num & 2) ? 'w' : '-';
      const x = (num & 1) ? 'x' : '-';
      return `${r}${w}${x}`;
    };
    const prefix = isDir ? 'd' : '-';
    const u = numToRwx(perms.user ?? (isDir ? 7 : 6));
    const g = numToRwx(perms.group ?? (isDir ? 5 : 4));
    const o = numToRwx(perms.world ?? perms.other ?? (isDir ? 5 : 4));
    return `${prefix}${u}${g}${o}`;
  }
  return isDir ? 'drwxr-xr-x' : '-rw-r--r--';
}

function parseFtpDate(info) {
  if (!info) return '';

  // 1. SFTP modifyTime (epoch ms)
  if (typeof info.modifyTime === 'number' && info.modifyTime > 0) {
    const d = new Date(info.modifyTime);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  // 2. basic-ftp MLSD/MDTM Date object (non-2001 fallback)
  if (info.modifiedAt instanceof Date && !isNaN(info.modifiedAt.getTime())) {
    if (info.modifiedAt.getFullYear() !== 2001) {
      return info.modifiedAt.toISOString();
    }
  }

  // 3. stats.mtime
  if (info.stats && info.stats.mtime) {
    const d = new Date(info.stats.mtime);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  // 4. Raw string from LIST (rawModifiedAt or date)
  const raw = info.rawModifiedAt || info.date;
  if (!raw || typeof raw !== 'string') return '';

  const trimmed = raw.trim().replace(/\s+/g, ' ');
  const months = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
  };

  // Case A: "May 13 12:42" or "13 May 12:42"
  let timeMatch = trimmed.match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})$/);
  let monStr, day, hour, min;
  if (timeMatch) {
    monStr = timeMatch[1].toLowerCase();
    day = parseInt(timeMatch[2], 10);
    hour = parseInt(timeMatch[3], 10);
    min = parseInt(timeMatch[4], 10);
  } else {
    timeMatch = trimmed.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{1,2}):(\d{2})$/);
    if (timeMatch) {
      day = parseInt(timeMatch[1], 10);
      monStr = timeMatch[2].toLowerCase();
      hour = parseInt(timeMatch[3], 10);
      min = parseInt(timeMatch[4], 10);
    }
  }
  if (timeMatch && months[monStr] !== undefined) {
    const now = new Date();
    const currentYear = now.getFullYear();
    let candidate = new Date(currentYear, months[monStr], day, hour, min, 0);
    const twoDaysFromNow = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    if (candidate > twoDaysFromNow) {
      candidate = new Date(currentYear - 1, months[monStr], day, hour, min, 0);
    }
    return candidate.toISOString();
  }

  // Case B: "Sep 18 2024" or "18 Sep 2024"
  let yearMatch = trimmed.match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})$/);
  let year;
  if (yearMatch) {
    monStr = yearMatch[1].toLowerCase();
    day = parseInt(yearMatch[2], 10);
    year = parseInt(yearMatch[3], 10);
  } else {
    yearMatch = trimmed.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
    if (yearMatch) {
      day = parseInt(yearMatch[1], 10);
      monStr = yearMatch[2].toLowerCase();
      year = parseInt(yearMatch[3], 10);
    }
  }
  if (yearMatch && months[monStr] !== undefined) {
    return new Date(year, months[monStr], day, 0, 0, 0).toISOString();
  }

  // Case C: "yyyy-mm-dd HH:MM" or DOS "05-13-26 12:42PM" or ISO
  try {
    const d = new Date(trimmed);
    if (!isNaN(d.getTime())) {
      if (d.getFullYear() === 2001 && !trimmed.includes('2001')) {
        d.setFullYear(new Date().getFullYear());
      }
      return d.toISOString();
    }
  } catch {}

  return '';
}

/** Map item remote ke format standar yang dipakai FilePane. */
function mapItem(name, info, currentPath) {
  const isDir = !!(
    info.isDirectory ||
    info.type === 'd' ||
    (info.stats && info.stats.isDirectory && info.stats.isDirectory())
  );
  const fullPath = currentPath === '/' ? `/${name}` : `${currentPath.replace(/\/+$/, '')}/${name}`;
  const size = isDir ? null : Number(info.size ?? (info.stats && info.stats.size) ?? 0);
  const modifiedDate = parseFtpDate(info);
  const attribute = info.rights
    ? formatPermissions(info.rights, isDir)
    : formatPermissions(info.permissions, isDir);
  return {
    name,
    path: fullPath,
    size,
    isDirectory: isDir,
    type: isDir ? 'Folder' : 'File',
    modifiedDate,
    attribute,
  };
}

function parentOf(p) {
  const path = normalizePath(p);
  if (path === '/') return null;
  const parts = path.split('/').filter(Boolean);
  parts.pop();
  return '/' + parts.join('/');
}

function sendError(res, err, status = 500) {
  const message = (err && err.message) || 'Operasi FTP gagal.';
  console.error('[ftp-api]', message);
  res.status(status).json({ error: message });
}

/** Hitung ukuran folder remote secara rekursif dengan batas waktu agar aman untuk serverless. */
async function computeRemoteDirSize(conn, rootPath, { maxMs = 22000, maxDepth = 8 } = {}) {
  const deadline = Date.now() + maxMs;
  let size = 0;
  let fileCount = 0;
  let folderCount = 0;
  let partial = false;

  async function walk(dirPath, depth) {
    if (Date.now() > deadline || depth > maxDepth) {
      partial = true;
      return;
    }
    let entries;
    try {
      entries = await conn.client.list(dirPath);
    } catch {
      partial = true;
      return;
    }
    for (const entry of entries) {
      if (Date.now() > deadline) {
        partial = true;
        return;
      }
      if (!entry || entry.name === '.' || entry.name === '..') continue;
      const isDir = !!(
        entry.isDirectory ||
        entry.type === 'd' ||
        (entry.stats && entry.stats.isDirectory && entry.stats.isDirectory())
      );
      if (isDir) {
        folderCount += 1;
        const subPath = dirPath === '/' ? `/${entry.name}` : `${dirPath.replace(/\/+$/, '')}/${entry.name}`;
        await walk(subPath, depth + 1);
      } else {
        fileCount += 1;
        size += Number(entry.size ?? (entry.stats && entry.stats.size) ?? 0);
      }
    }
  }

  await walk(normalizePath(rootPath), 0);
  return { path: normalizePath(rootPath), size, fileCount, folderCount, partial };
}

// setCors sekarang di-supply dari ./security (allow-list origin)
module.exports = { withConnection, normalizeConfig, normalizePath, mapItem, parentOf, sendError, setCors, computeRemoteDirSize };
