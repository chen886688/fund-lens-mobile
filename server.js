const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);

const json = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
};
async function upstreamResponse(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const r = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', 'Referer': 'https://fund.eastmoney.com/', 'Accept': 'application/json,text/plain,*/*' }
    });
    if (!r.ok) throw new Error(`上游服务返回 ${r.status}`);
    return r;
  } finally { clearTimeout(timer); }
}
async function upstream(url) { return (await upstreamResponse(url)).json(); }
async function upstreamText(url, encoding = 'utf-8') { return new TextDecoder(encoding).decode(await (await upstreamResponse(url)).arrayBuffer()); }

const officialHistoryCache = new Map();
async function getOfficialHistory(code, expectedDate) {
  const cached = officialHistoryCache.get(code);
  if (cached && cached.date === expectedDate && Date.now() - cached.time < 5 * 60 * 1000) return cached.value;
  const api = new URL('https://api.fund.eastmoney.com/f10/lsjz');
  api.search = new URLSearchParams({ fundCode: code, pageIndex: '1', pageSize: '2', startDate: '', endDate: '' }).toString();
  const body = await upstream(api);
  const rows = (body?.Data?.LSJZList || []).map(row => ({ date: row.FSRQ, nav: row.DWJZ == null ? NaN : Number(row.DWJZ) })).filter(row => row.date && Number.isFinite(row.nav));
  if (!rows.length || rows[0].date !== expectedDate) return null;
  const value = {
    code, actualNav: rows[0].nav, actualDate: rows[0].date,
    previousNav: rows[1]?.nav ?? null, previousDate: rows[1]?.date ?? null,
    actualPnlPerUnit: rows[1] ? rows[0].nav - rows[1].nav : null,
    actualAvailable: Boolean(rows[1])
  };
  if (value.actualAvailable) officialHistoryCache.set(code, { date: expectedDate, time: Date.now(), value });
  return value;
}
async function mapLimit(values, limit, fn) {
  const out = new Array(values.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (true) { const i = next++; if (i >= values.length) break; out[i] = await fn(values[i]); }
  }));
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }); return res.end(); }
  if (url.pathname === '/api/health') return json(res, 200, { ok: true, service: 'fund-lens', time: new Date().toISOString() });

  if (url.pathname === '/api/market-indices') {
    try {
      let items = [];
      try {
        const raw = await upstreamText('https://qt.gtimg.cn/q=sh000001,sz399001,sz399006', 'gb18030');
        items = raw.split(';').map(line => {
          const match = line.trim().match(/^v_[^=]+="(.*)"$/); if (!match) return null;
          const f = match[1].split('~');
          return { code: String(f[2] || ''), name: String(f[1] || ''), value: Number(f[3]), change: Number(f[31]), changePct: Number(f[32]) };
        }).filter(x => x && x.code && Number.isFinite(x.value) && Number.isFinite(x.changePct));
      } catch (_) {}
      if (items.length < 3) {
        const api = new URL('https://push2.eastmoney.com/api/qt/ulist.np/get');
        api.search = new URLSearchParams({ fltt: '2', fields: 'f2,f3,f4,f12,f14', secids: '1.000001,0.399001,0.399006' }).toString();
        let body;
        try { body = await upstream(api); }
        catch (_) { const fallback = new URL('https://push2his.eastmoney.com/api/qt/ulist.np/get'); fallback.search = api.search; body = await upstream(fallback); }
        items = (body?.data?.diff || []).map(x => ({ code: String(x.f12 || ''), name: String(x.f14 || ''), value: x.f2 == null ? null : Number(x.f2), changePct: x.f3 == null ? null : Number(x.f3), change: x.f4 == null ? null : Number(x.f4) })).filter(x => x.code && Number.isFinite(x.value) && Number.isFinite(x.changePct));
      }
      if (items.length < 3) throw new Error('指数数据不完整');
      return json(res, 200, { items, updatedAt: new Date().toISOString(), source: '腾讯 / 东方财富公开行情' });
    } catch (e) { return json(res, 502, { error: '指数行情暂不可用' }); }
  }

  if (url.pathname === '/api/estimate') {
    const codes = [...new Set((url.searchParams.get('codes') || '').split(',').map(s => s.trim()).filter(c => /^\d{6}$/.test(c)))].slice(0, 50);
    if (!codes.length) return json(res, 400, { error: '请输入有效的 6 位基金代码' });
    try {
      const fields = 'FCODE,SHORTNAME,GSZZL,GZTIME,GSZ,NAV,PDATE';
      const q = new URLSearchParams({ FCODES: codes.join(','), FIELDS: fields });
      let body;
      try { body = await upstream(`https://fundcomapi.tiantianfunds.com/mm/newCore/FundValuationLast?${q}`); }
      catch (_) { body = await upstream(`https://fundcomapi.eastmoney.com/mm/newCore/FundValuationLast?${q}`); }
      if (!body || !Array.isArray(body.data)) throw new Error('数据格式异常');
      const items = body.data.map(x => ({
        code: String(x.FCODE || ''), name: x.SHORTNAME || '', nav: x.NAV == null ? null : Number(x.NAV),
        estimate: x.GSZ == null ? null : Number(x.GSZ), changePct: x.GSZZL == null ? null : Number(x.GSZZL),
        estimateTime: x.GZTIME || null, navDate: x.PDATE || null,
        estimated: x.GSZ != null && x.GSZZL != null && Boolean(x.GZTIME),
        source: '天天基金 / 东方财富公开数据'
      }));
      return json(res, 200, { items, updatedAt: new Date().toISOString() });
    } catch (e) { return json(res, 502, { error: '行情源暂时不可用，请稍后重试。', detail: e.name === 'AbortError' ? '请求超时' : e.message }); }
  }

  if (url.pathname === '/api/nav-history') {
    const codes = [...new Set((url.searchParams.get('codes') || '').split(',').map(s => s.trim()).filter(c => /^\d{6}$/.test(c)))].slice(0, 50);
    const expectedDate = url.searchParams.get('date') || '';
    if (!codes.length) return json(res, 200, { items: [] });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedDate)) return json(res, 400, { error: '净值日期格式无效' });
    const results = await mapLimit(codes, 8, async code => {
      try { const item = await getOfficialHistory(code, expectedDate); return item ? { ...item, historyAvailable: true } : { code, historyAvailable: false }; }
      catch (_) { return { code, historyAvailable: false }; }
    });
    return json(res, 200, { items: results, date: expectedDate });
  }

  if (url.pathname === '/api/search') {
    const key = (url.searchParams.get('q') || '').trim().slice(0, 40);
    if (!key) return json(res, 200, { items: [] });
    try {
      const api = new URL('https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx');
      api.searchParams.set('m', '1'); api.searchParams.set('key', key);
      const body = await upstream(api);
      const items = (body.Datas || []).filter(x => x.CATEGORYDESC === '基金' || String(x.CATEGORY) === '700').slice(0, 12).map(x => ({
        code: String(x.FCODE || x.CODE || x._id || ''), name: x.NAME || '', pinyin: x.JP || ''
      })).filter(x => /^\d{6}$/.test(x.code));
      return json(res, 200, { items });
    } catch (e) { return json(res, 502, { error: '暂时无法搜索，请直接输入 6 位基金代码。' }); }
  }

  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
  const requested = path.resolve(ROOT, '.' + decodeURIComponent(url.pathname));
  if (!requested.startsWith(ROOT)) return json(res, 403, { error: 'Forbidden' });
  let file = requested === ROOT ? path.join(ROOT, 'index.html') : requested;
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) file = path.join(ROOT, 'index.html');
    const ext = path.extname(file);
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
});
server.listen(PORT, '0.0.0.0', () => console.log(`Fund Lens running at http://0.0.0.0:${PORT}`));
