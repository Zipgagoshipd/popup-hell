// 팝업 지옥 온라인 랭킹 (Vercel 서버리스 함수, 외부 패키지 없음)
//
// 저장소: Upstash Redis의 REST API. Vercel 프로젝트에 Redis(Upstash)를 연결하면 들어오는
// 환경 변수를 그대로 쓴다. 이름은 둘 중 아무거나:
//   KV_REST_API_URL / KV_REST_API_TOKEN   또는   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
// 환경 변수가 없으면 503 {ok:false, error:'not_configured'} 를 돌려주고, 게임은 온라인 순위를 숨긴다.
//
// GET  /api/rank?board=daily&date=YYYY-MM-DD&limit=50&cid=…   오늘의 최악의 사이트 순위표
// GET  /api/rank?board=all&limit=50&cid=…                      전체 순위표 (상위 500개만 보관)
// POST /api/rank  {board, date, name, cid, stage, gauge, pat, time, miss, closed, combo, retry}
//
// 점수는 보낸 값을 믿지 않고 게임(popup-hell.html의 Rank.score)과 같은 식으로 여기서 다시 계산한다.
// 사이트(스테이지) 수가 바뀌면 STAGES도 같이 바꾼다.
'use strict';
const crypto = require('crypto');

const STAGES = 5;
const KEEP_ALL = 500;            // 전체 순위표에 남길 개수
const DAILY_TTL = 40 * 86400;    // 날짜별 순위표 보관 기간(초)
const NAME_RE = /^[0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ _.\-]{1,10}$/;
const BAD_NAME = /(씨발|시발|ㅅㅂ|ㅆㅂ|병신|ㅂㅅ|좆|존나|개새|새끼|느금|fuck|shit|bitch|nigg)/i;

function score(e) {
  const done = e.stage >= STAGES;
  let s = Math.round((done ? STAGES : e.stage + Math.min(99, Math.floor(e.gauge)) / 100) * 1000);
  if (done) s += e.pat * 10 + Math.max(0, 900 - e.time);
  return Math.max(0, s - e.retry * 300);
}
const int = (v, lo, hi) => { v = Number(v); return Number.isInteger(v) && v >= lo && v <= hi ? v : null; };
const kst = days => new Date(Date.now() + 9 * 3600e3 + (days || 0) * 86400e3).toISOString().slice(0, 10);
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

async function redis(cmds) {
  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  const r = await fetch(url + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('redis http ' + r.status);
  const out = await r.json();
  return out.map(x => { if (x && x.error) throw new Error('redis ' + x.error); return x ? x.result : null; });
}
const configured = () => !!((process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL) && (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN));

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  let raw = '';
  for await (const ch of req) { raw += ch; if (raw.length > 4096) throw new Error('too big'); }
  return raw ? JSON.parse(raw) : {};
}
function boardKey(board, date) {
  if (board === 'all') return 'rk:all';
  if (board === 'daily' && /^\d{4}-\d{2}-\d{2}$/.test(date || '')) return 'rk:d:' + date;
  return null;
}

module.exports = async (req, res) => {
  try {
    if (!configured()) return send(res, 503, { ok: false, error: 'not_configured' });
    const q = req.query || Object.fromEntries(new URL(req.url, 'http://x').searchParams);

    if (req.method === 'GET') {
      const key = boardKey(q.board, q.date);
      if (!key) return send(res, 400, { ok: false, error: 'bad' });
      const limit = int(q.limit, 1, 100) || 50;
      const me = q.cid ? sha(q.cid).slice(0, 12) : '';
      const [flat, total] = await redis([['ZREVRANGE', key, 0, limit - 1, 'WITHSCORES'], ['ZCARD', key]]);
      const list = [];
      for (let i = 0; i < (flat || []).length; i += 2) {
        let e; try { e = JSON.parse(flat[i]); } catch (err) { continue; }
        list.push({ name: e.name, score: Number(flat[i + 1]), stage: e.stage, gauge: e.gauge, pat: e.pat, time: e.time, miss: e.miss, combo: e.combo, retry: e.retry, at: e.at, mine: !!me && e.c === me });
      }
      return send(res, 200, { ok: true, list, total: total || 0 });
    }

    if (req.method === 'POST') {
      let b;
      try { b = await readBody(req); } catch (err) { return send(res, 400, { ok: false, error: 'bad' }); }
      const board = b.board === 'daily' ? 'daily' : b.board === 'all' ? 'all' : null;
      if (!board) return send(res, 400, { ok: false, error: 'bad' });
      if (board === 'daily' && b.date !== kst(0) && b.date !== kst(-1)) return send(res, 400, { ok: false, error: 'date' });
      const name = String(b.name || '').trim().replace(/\s+/g, ' ');
      if (!NAME_RE.test(name) || BAD_NAME.test(name.replace(/[\s_.\-]/g, ''))) return send(res, 400, { ok: false, error: 'name' });
      const cid = String(b.cid || '');
      if (!/^[a-z0-9]{8,32}$/.test(cid)) return send(res, 400, { ok: false, error: 'bad' });
      const e = {
        stage: int(b.stage, 0, STAGES), gauge: int(b.gauge, 0, 100), pat: int(b.pat, 0, 100), time: int(b.time, 1, 7200),
        miss: int(b.miss, 0, 5000), closed: int(b.closed, 0, 5000), combo: int(b.combo, 0, 1000), retry: int(b.retry, 0, 50)
      };
      if (Object.values(e).some(v => v === null)) return send(res, 400, { ok: false, error: 'bad' });
      // 말이 안 되는 기록: 사이트 하나를 8초보다 빨리 읽을 수는 없다
      if (e.time < e.stage * 8) return send(res, 400, { ok: false, error: 'bad' });
      const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
      const date = board === 'daily' ? b.date : kst(0);
      // 같은 곳에서 15초 안에 다시 등록하면 거절
      const [rl] = await redis([['SET', 'rl:' + sha(ip + ':' + kst(0)).slice(0, 16), '1', 'NX', 'EX', 15]]);
      if (rl === null) return send(res, 429, { ok: false, error: 'slow' });
      // 오늘의 사이트는 브라우저(cid)마다 하루 한 번 (저장에 실패하면 표시를 지워 다시 낼 수 있게)
      let ddKey = null;
      if (board === 'daily') {
        ddKey = 'dd:' + date + ':' + sha(cid).slice(0, 16);
        const [dd] = await redis([['SET', ddKey, '1', 'NX', 'EX', 2 * 86400]]);
        if (dd === null) return send(res, 409, { ok: false, error: 'already' });
      }

      const entry = Object.assign({ id: crypto.randomBytes(6).toString('hex'), name, c: sha(cid).slice(0, 12), at: Date.now() }, e);
      entry.score = score(e);
      const key = boardKey(board, date), member = JSON.stringify(entry);
      const cmds = [['ZADD', key, entry.score, member]];
      if (board === 'all') cmds.push(['ZREMRANGEBYRANK', key, 0, -(KEEP_ALL + 1)]);
      else cmds.push(['EXPIRE', key, DAILY_TTL]);
      cmds.push(['ZREVRANK', key, member], ['ZCARD', key]);
      let out;
      try { out = await redis(cmds); } catch (err) { if (ddKey) await redis([['DEL', ddKey]]).catch(() => { }); throw err; }
      const rank = out[out.length - 2], total = out[out.length - 1];
      return send(res, 200, { ok: true, rank: rank === null || rank === undefined ? null : rank + 1, total: total || 0, score: entry.score });
    }

    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, { ok: false, error: 'method' });
  } catch (err) {
    console.error('[rank]', err && err.message);
    return send(res, 500, { ok: false, error: 'server' });
  }
};
module.exports.score = score;
