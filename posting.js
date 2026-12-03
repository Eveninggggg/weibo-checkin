/**
 * 微博超话 发帖 + 评论 模块（GitHub Actions 云端版）
 *
 * 职责：在「白名单超话」（默认取 WEIBO_KEYWORDS / WEIBO_POST_TOPICS）里，
 *       找到「水贴」栏目（微博移动端 = 最新发帖 sort_time），
 *       每个命中超话执行：发 1 帖 + 评论 4 条水贴。
 *       发帖/评论文本由调用方传入（每行一条的随机池）。
 *
 * 关键接口（均已实测 2026-12）：
 *   · 关注超话列表：GET /api/container/getIndex?containerid=100803_-_followsuper
 *   · 超话详情Tab： GET /api/container/getIndex?containerid={cid}  → "最新发帖"={cid}_sort_time
 *   · 水贴帖子列表：GET /api/container/getIndex?containerid={cid}_sort_time → cards[].mblog.id
 *   · 发帖：POST /api/statuses/update   body: content + topic_id + containerid + visible
 *   · 评论：POST /api/comments/create   body: id + mid + content
 *   · 所有 POST 必须在 header 带 X-XSRF-TOKEN（取自 document.cookie 的 XSRF-TOKEN）
 */
const { chromium } = require('playwright');
const { parseCookies } = require('./checkin');

const ORIGIN = 'https://m.weibo.cn';
const LIST_API = ORIGIN + '/api/container/getIndex?containerid=100803_-_followsuper';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

/** 安全转字符串 */
function safeStr(v, max) {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return String(s == null ? '' : s).slice(0, max || 200);
  } catch (e) {
    return String(v == null ? '' : v).slice(0, max || 200);
  }
}

/** 从数组随机抽一条；空数组返回 null */
function pickRandom(arr) {
  const list = (arr || []).filter(x => String(x || '').trim());
  if (!list.length) return null;
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * 生成「写操作间隔」随机函数：在 [min, max] 毫秒区间内均匀随机。
 * 若未传 gapMaxMs（老配置），退回到固定 gapMs + 抖动的旧行为。
 */
function makeGapFn(opt = {}) {
  if (Number.isFinite(opt.gapMaxMs)) {
    const lo = Math.max(0, Number.isFinite(opt.gapMinMs) ? opt.gapMinMs : 0);
    const hi = Math.max(lo, opt.gapMaxMs);
    return () => lo + Math.floor(Math.random() * (hi - lo + 1));
  }
  const base = Number.isFinite(opt.gapMs) ? opt.gapMs : 8000;
  return () => base + Math.floor(Math.random() * base * 0.5);
}

/** 关键词匹配：空列表=全匹配；支持 | 或 , 分隔的「或」组（与 checkin.js 一致） */
function matchKeyword(name, keywords) {
  const list = (keywords || []).map(s => String(s).trim()).filter(Boolean);
  if (!list.length) return true;
  const n = String(name || '');
  return list.some(k => k.split(/[|,]|\s+/).map(x => x.trim()).filter(Boolean).some(a => n.includes(a)));
}

/** 页面上下文 GET（等价真人浏览） */
async function pageFetch(page, url) {
  return page.evaluate(async (u) => {
    try {
      const r = await fetch(u, {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' },
      });
      let t = '';
      try { t = await r.text(); } catch (e) { t = ''; }
      if (typeof t !== 'string') t = String(t == null ? '' : t);
      let d = null;
      try { d = JSON.parse(t); } catch (e) { d = null; }
      return { status: r.status, data: d, raw: t.slice(0, 200) };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }, url);
}

/** 页面上下文 POST（带 XSRF-TOKEN，表单编码） */
async function pagePost(page, url, params) {
  return page.evaluate(async ({ u, p }) => {
    try {
      const xsrf = (document.cookie.match(/XSRF-TOKEN=([^;]+)/) || [])[1] || '';
      const r = await fetch(u, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json, text/plain, */*',
          'X-Requested-With': 'XMLHttpRequest',
          'X-XSRF-TOKEN': xsrf,
        },
        body: new URLSearchParams(p).toString(),
      });
      let t = '';
      try { t = await r.text(); } catch (e) { t = ''; }
      let d = null;
      try { d = JSON.parse(t); } catch (e) { d = null; }
      return { status: r.status, data: d, raw: t.slice(0, 300) };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }, { u: url, p: params });
}

/** 从关注超话列表提取 [{name, cid}]，cid = 100808xxxx（超话 containerid） */
function extractSuperTopics(data) {
  const out = [];
  const cards = (data && data.data && data.data.cards) || [];
  const seen = new Set();
  for (const card of cards) {
    for (const item of (card.card_group || [])) {
      if (!item || !item.title_sub || !item.scheme) continue;
      const m = String(item.scheme).match(/containerid=(100808[^&]+)/);
      if (!m) continue;
      const cid = decodeURIComponent(m[1]);
      if (seen.has(cid)) continue;
      seen.add(cid);
      out.push({ name: item.title_sub, cid });
    }
  }
  return out;
}

/** 从帖子列表响应提取水贴 mid 列表（去重，跳过已置顶/空） */
function extractPostIds(data) {
  const out = [];
  const seen = new Set();
  const cards = (data && data.data && data.data.cards) || [];
  function scan(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(scan); return; }
    if (o.mblog && typeof o.mblog === 'object') {
      const m = o.mblog;
      const id = String(m.mid || m.id || '');
      if (id && !seen.has(id)) { seen.add(id); out.push(id); }
    }
    Object.values(o).forEach(scan);
  }
  scan(cards);
  return out;
}

/**
 * 单账号执行 发帖+评论。
 * @param {string} cookieStr 账号 Cookie
 * @param {object} opt {
 *   topics: string[]        白名单超话关键词（空=全部关注超话）
 *   postTexts: string[]     发帖文本池
 *   commentTexts: string[]  评论文本池
 *   perTopic: number        每个超话评论几条（默认4）
 *   gapMinMs: number        写操作之间的最小等待毫秒（默认5000）
 *   gapMaxMs: number        写操作之间的最大等待毫秒（默认15000=15秒，在此区间内随机）
 *   gapMs: number           【兼容旧配置】固定基础间隔（默认8000，含抖动）
 *   log: function
 *   dryRun: boolean
 * }
 */
async function postAndComment(cookieStr, opt = {}) {
  const log = typeof opt.log === 'function' ? opt.log : () => {};
  const dryRun = !!opt.dryRun;
  const topics = opt.topics || [];
  const postTexts = opt.postTexts || [];
  const commentTexts = opt.commentTexts || [];
  const perTopic = Number.isFinite(opt.perTopic) ? opt.perTopic : 4;
  const gapMinMs = Number.isFinite(opt.gapMinMs) ? opt.gapMinMs : 5000;
  const gapMaxMs = Number.isFinite(opt.gapMaxMs) ? opt.gapMaxMs : 15000;
  const nextGap = makeGapFn({ gapMinMs, gapMaxMs });
  log(`发帖评论：写操作间隔在 ${(gapMinMs/1000).toFixed(0)}~${(gapMaxMs/1000).toFixed(0)} 秒内随机`);
  const result = {
    ok: false, uid: '', error: '',
    topics: [], posts: 0, comments: 0, failed: 0,
  };

  // 文本池为空 → 没必要启动浏览器
  if (!postTexts.length || !commentTexts.length) {
    result.error = 'no_texts';
    log('发帖/评论文本池为空（WEIBO_POST_TEXTS / WEIBO_COMMENT_TEXTS 未配置），跳过');
    return result;
  }

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const ctx = await browser.newContext({
      userAgent: UA_MOBILE,
      viewport: { width: 390, height: 844 },
      locale: 'zh-CN',
    });
    await ctx.addCookies(parseCookies(cookieStr));
    const page = await ctx.newPage();
    await page.goto(ORIGIN + '/?jumpfrom=weibocom', { waitUntil: 'domcontentloaded', timeout: 30000 });

    // 1) 校验登录态
    const cfg = await pageFetch(page, ORIGIN + '/api/config');
    const info = cfg.data && cfg.data.data;
    if (!info || !info.login) {
      result.error = 'not_logged_in';
      log(`发帖评论：登录态校验失败 ${safeStr(cfg.raw || cfg.data, 120)}`);
      return result;
    }
    result.uid = String(info.uid || '');

    // 2) 拉关注超话列表，筛出命中白名单的
    const list = await pageFetch(page, LIST_API);
    if (!list.data || list.data.ok !== 1) {
      result.error = 'list_failed';
      log(`发帖评论：超话列表拉取失败 ${safeStr(list.raw || list.data, 120)}`);
      return result;
    }
    const allTopics = extractSuperTopics(list.data);
    const hit = allTopics.filter(t => matchKeyword(t.name, topics));
    log(`发帖评论：关注超话 ${allTopics.length} 个，命中白名单 ${hit.length} 个 [${hit.map(t => t.name).join('、')}]`);
    if (!hit.length) {
      result.ok = true; // 没命中不算失败
      return result;
    }

    // 3) 每个命中超话：找水贴 → 发1帖 → 评论4帖
    for (const t of hit) {
      const row = { name: t.name, cid: t.cid, waterPosts: 0, post: null, comments: [], error: '' };
      result.topics.push(row);

      // 3a) 水贴列表（最新发帖 sort_time）；若该超话无内容则退回 feed
      let water = await pageFetch(page, `${ORIGIN}/api/container/getIndex?containerid=${encodeURIComponent(t.cid + '_-_sort_time')}`);
      let postIds = (water.data && water.data.ok === 1) ? extractPostIds(water.data) : [];
      if (!postIds.length) {
        const feed = await pageFetch(page, `${ORIGIN}/api/container/getIndex?containerid=${encodeURIComponent(t.cid + '_-_feed')}`);
        postIds = (feed.data && feed.data.ok === 1) ? extractPostIds(feed.data) : [];
      }
      row.waterPosts = postIds.length;
      log(`  「${t.name}」水贴 ${postIds.length} 条`);

      if (dryRun) {
        const demoPost = `#${t.name}[超话]# ${pickRandom(postTexts) || ''}`;
        const demoComments = postIds.slice(0, perTopic).map(() => pickRandom(commentTexts) || '');
        row.post = { text: demoPost, skipped: 'dry-run' };
        row.comments = demoComments.map(text => ({ text, skipped: 'dry-run' }));
        log(`  「${t.name}」DRY-RUN 将发帖: ${demoPost.slice(0, 60)}`);
        log(`  「${t.name}」DRY-RUN 将评论 ${demoComments.length} 条: ${demoComments.map(x => x.slice(0, 20)).join(' / ')}`);
        continue;
      }

      // 3b) 发帖：content 必须带 #超话名[超话]# 才会归入该超话
      const postContent = `#${t.name}[超话]# ${pickRandom(postTexts)}`;
      const postParams = {
        content: postContent,
        topic_id: `1022:${t.cid}`,
        containerid: `230283${t.cid.replace(/^100808/, '')}`,
        visible: '0', // 0=公开；如需仅自己可见改 1
      };
      const pr = await pagePost(page, ORIGIN + '/api/statuses/update', postParams);
      if (pr.data && pr.data.ok === 1) {
        result.posts += 1;
        row.post = { text: postContent, id: String((pr.data.data || {}).id || ''), ok: true };
        log(`  「${t.name}」✅ 发帖成功`);
      } else {
        result.failed += 1;
        row.post = { text: postContent, ok: false, error: safeStr(pr.data || pr.raw || pr.error, 120) };
        row.error = 'post_failed';
        log(`  「${t.name}」❌ 发帖失败: ${safeStr(pr.data || pr.raw || pr.error, 120)}`);
      }
      const waitPost = nextGap();
      log(`  「${t.name}」发帖后等待 ${(waitPost/1000).toFixed(1)} 秒`);
      await new Promise(res => setTimeout(res, waitPost));

      // 3c) 评论：从水贴里随机挑 perTopic 条，每条随机抽文本
      const pool = postIds.slice();
      for (let i = 0; i < perTopic; i++) {
        if (!pool.length) break;
        const idx = Math.floor(Math.random() * pool.length);
        const mid = pool.splice(idx, 1)[0];
        const text = pickRandom(commentTexts);
        const cr = await pagePost(page, ORIGIN + '/api/comments/create', { id: mid, mid: mid, content: text });
        if (cr.data && cr.data.ok === 1) {
          result.comments += 1;
          row.comments.push({ mid, text, ok: true });
          log(`  「${t.name}」✅ 评论 ${mid}: ${text.slice(0, 20)}`);
        } else {
          result.failed += 1;
          const err = safeStr(cr.data || cr.raw || cr.error, 120);
          row.comments.push({ mid, text, ok: false, error: err });
          log(`  「${t.name}」❌ 评论 ${mid} 失败: ${err}`);
        }
        const waitCmt = nextGap();
        log(`  「${t.name}」评论后等待 ${(waitCmt/1000).toFixed(1)} 秒`);
        await new Promise(res => setTimeout(res, waitCmt));
      }
    }

    result.ok = true;
    return result;
  } catch (e) {
    result.error = String((e && e.message) || e);
    log(`发帖评论异常: ${result.error}`);
    return result;
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { postAndComment, pickRandom, matchKeyword, extractSuperTopics, extractPostIds, makeGapFn };
