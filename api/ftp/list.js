const { guardRequest } = require('../_lib/security');
const { withConnection, normalizeConfig, normalizePath, mapItem, parentOf, sendError, setCors, computeRemoteDirSize } = require('../_lib/ftp');

module.exports = async function handler(req, res) {
  if (setCors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const user = await guardRequest(req, res, body);
    if (!user) return;
    const cfg = normalizeConfig(body.config);

    // Hitung ukuran satu atau beberapa folder dalam 1 koneksi
    if (body.action === 'dirSize') {
      const targetPaths = Array.isArray(body.paths) && body.paths.length > 0
        ? body.paths.slice(0, 30).map(normalizePath)
        : [normalizePath(body.path || '/')];
      const perBudget = Math.max(4000, Math.floor(25000 / targetPaths.length));
      const results = await withConnection(cfg, async (conn) => {
        const out = [];
        for (const p of targetPaths) {
          out.push(await computeRemoteDirSize(conn, p, { maxMs: perBudget }));
        }
        return out;
      });
      return res.status(200).json({ results });
    }

    const remotePath = normalizePath(body.path || cfg.homeFolder || '/');

    const data = await withConnection(cfg, async (conn) => {
      const list = await conn.client.list(remotePath);
      let items = list.map((info) => mapItem(info.name, info, remotePath));
      // Buang entri . dan ..
      items = items.filter((i) => i.name !== '.' && i.name !== '..');
      return {
        currentPath: remotePath,
        parentPath: parentOf(remotePath),
        items,
        totalItems: items.length,
      };
    });

    res.status(200).json(data);
  } catch (err) {
    sendError(res, err, 500);
  }
};
