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

/** 组合内容：固定词在前 + 随机文本（固定词为空则纯随机文本） */
function composeText(fixed, randomText) {
  const f = String(fixed || '').trim();
  const r = String(randomText || '').trim();
  if (f && r) return `${f} ${r}`;
  return f || r;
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

/**
 * 关键词匹配：默认【精确匹配】，空列表=全匹配；支持 | 或 , 分隔的「或」组（与 checkin.js 一致）。
 * 精确匹配避免「梓渝」误命中「梓渝的周边中转站」这类名字带关键词、
 * 但实际没关注的推荐超话（followsuper 接口会混入推荐项）。
 * 若确实想模糊包含，词前加 * 前缀，如 *梓渝。
 */
function matchKeyword(name, keywords) {
  const list = (keywords || []).map(s => String(s).trim()).filter(Boolean);
  if (!list.length) return true;
  const n = String(name || '').trim();
  return list.some(k => k.split(/[|,]|\s+/).map(x => x.trim()).filter(Boolean).some(a => {
    if (a.startsWith('*')) return n.includes(a.slice(1)); // 显式模糊
    return n === a;                                       // 默认精确
  }));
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

/**
 * 从任意 scheme 字符串里提取超话 containerid（100808 开头）。
 * 兼容 containerid=100808xxx、containerid%3D100808xxx（URL 编码）、/100808xxx 等多种格式。
 */
function parseSuperCid(scheme) {
  const s = String(scheme || '');
  // 【修复】微博超话 cid 新格式为「100808 + 字母数字混合」(如梓渝 100808b605a0014c09819072d77e8e4798710b)，
  // 旧正则 100808\d+ 只认纯数字，遇到带字母的 cid 会提取失败 → 水贴 cid 为空 → 拉不到水贴 → 评论/转发全跳过。
  // 放宽为 [0-9a-z]+，兼容纯数字(旧)与字母数字混合(新)两种格式。
  let m = s.match(/containerid=(100808[0-9a-z]+)/i);
  if (!m) m = s.match(/containerid%3D(100808[0-9a-z]+)/i);
  if (!m) m = s.match(/(100808[0-9a-z]{6,})/i);
  return m ? m[1] : '';
}

/**
 * 从关注超话列表提取 [{name, cid}]，cid = 100808xxxx（超话 containerid）。
 * 【修复】旧版只认 item.scheme，且要求它含 containerid=100808，否则整条丢弃——
 * 若某些超话（如梓渝）卡片的 scheme 字段格式不同/为空，就会被静默跳过 →
 * "明明关注了却命中 0 个白名单"。现在与签到保持一致：只要有 title_sub 就视为一个超话，
 * cid 从 item.scheme、item.buttons[].scheme、item.containerid 等多处兜底提取。
 */
function extractSuperTopics(data) {
  const out = [];
  const cards = (data && data.data && data.data.cards) || [];
  const seen = new Set();
  for (const card of cards) {
    // 超话通常在 card.card_group 里；兼容 card 本身就是一个超话项的情况
    const items = [];
    if (Array.isArray(card.card_group)) items.push(...card.card_group);
    if (card.title_sub) items.push(card);
    for (const item of items) {
      if (!item || !item.title_sub) continue;
      // cid 多来源兜底：item.scheme → 按钮 scheme → item.containerid/id
      let cid = parseSuperCid(item.scheme);
      if (!cid && Array.isArray(item.buttons)) {
        for (const b of item.buttons) {
          cid = parseSuperCid(b && (b.scheme || b.containerid));
          if (cid) break;
        }
      }
      if (!cid) cid = parseSuperCid(item.containerid || item.id);
      const name = item.title_sub;
      if (seen.has(name)) continue; // 按名字去重（cid 可能为空）
      seen.add(name);
      out.push({ name, cid });
    }
  }
  return out;
}

/** 从帖子列表响应提取水贴 mid 列表（去重，跳过已置顶/空） */
function extractPostIds(data) {
  return extractPosts(data).map(p => p.id);
}

/** 从帖子列表响应提取水贴 [{id, text}]（text 已去除HTML标签，用于关键词筛选） */
function extractPosts(data) {
  const out = [];
  const seen = new Set();
  const cards = (data && data.data && data.data.cards) || [];
  function stripHtml(s) {
    return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  }
  function scan(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(scan); return; }
    if (o.mblog && typeof o.mblog === 'object') {
      const m = o.mblog;
      const id = String(m.mid || m.id || '');
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push({ id, text: stripHtml(m.text) });
      }
    }
    Object.values(o).forEach(scan);
  }
  scan(cards);
  return out;
}

/** 按关键词筛选帖子：关键词空 = 全部保留；否则帖子文本含任一关键词才保留 */
function filterPosts(posts, words) {
  const list = (words || []).map(s => String(s).trim()).filter(Boolean);
  if (!list.length) return posts.slice();
  return posts.filter(p => list.some(w => (p.text || '').includes(w)));
}

/**
 * 单账号执行 发帖+评论。
 * @param {string} cookieStr 账号 Cookie
 * @param {object} opt {
 *   topics: string[]        白名单超话关键词（空=全部关注超话）
 *   postTexts: string[]     发帖文本池
 *   commentTexts: string[]  评论文本池
 *   postN: number           每个超话发几帖（默认1，0=不发帖）
 *   perTopic: number        每个超话评论几条（默认4）
 *   repostN: number         每个超话转发几条（默认2，0=不转发）
 *   filterWords: string[]   帖子筛选关键词：只挑文本含任一关键词的帖子（空=不筛选）
 *   commentFixed: string    评论内容固定词（拼在随机文本前面，空=不拼）
 *   repostFixed: string     转发内容固定词（拼在随机文本前面，空=不拼）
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
  const postN = Number.isFinite(opt.postN) ? Math.max(0, opt.postN) : 1;
  const perTopic = Number.isFinite(opt.perTopic) ? opt.perTopic : 4;
  const repostN = Number.isFinite(opt.repostN) ? Math.max(0, opt.repostN) : 2;
  const filterWords = Array.isArray(opt.filterWords) ? opt.filterWords : [];
  const commentFixed = String(opt.commentFixed || '').trim();
  const repostFixed = String(opt.repostFixed || '').trim();
  const gapMinMs = Number.isFinite(opt.gapMinMs) ? opt.gapMinMs : 5000;
  const gapMaxMs = Number.isFinite(opt.gapMaxMs) ? opt.gapMaxMs : 15000;
  const nextGap = makeGapFn({ gapMinMs, gapMaxMs });
  log(`发帖评论：写操作间隔在 ${(gapMinMs/1000).toFixed(0)}~${(gapMaxMs/1000).toFixed(0)} 秒内随机` +
    (postN ? `｜每超话发 ${postN} 帖` : '｜不发帖') +
    (repostN ? `｜每超话转发 ${repostN} 条` : '｜不转发') +
    (filterWords.filter(Boolean).length ? `｜只挑含 [${filterWords.join('、')}] 的帖子` : '｜不筛选帖子') +
    (commentFixed ? `｜评论固定词「${commentFixed}」` : '') +
    (repostFixed ? `｜转发固定词「${repostFixed}」` : ''));
  const result = {
    ok: false, uid: '', error: '',
    topics: [], posts: 0, comments: 0, reposts: 0, failed: 0,
    // 【空列表修复】列表接口偶发返回 ok:1 但 cards=[]（限流/风控/抽风），
    // 之前会当成「该号没命中任何超话」静默返回 → 上层看到 posts/comments/reposts 全 0
    // 却无法区分「真没关注」还是「接口抽风」。这里当场重试几次，仍空才标记 listEmpty。
    listEmpty: false, listEmptyRetries: 0,
  };
  // 空列表当场重试次数/间隔（与 checkin.js 同源，可由上层透传）
  const listRetryN = Number.isFinite(opt.listRetryN) ? Math.max(0, opt.listRetryN) : 3;
  const listRetryGapMs = Number.isFinite(opt.listRetryGapMs) ? Math.max(0, opt.listRetryGapMs) : 2500;
  // 关注列表最大翻页数：旧版写死 5 页（约 50 个），关注超话多时目标排在第 5 页之后
  // 就会命中 0 → 发帖全空 → 兜底也翻不到 → 误报"仍为空"。默认 20 页（约 200 个），可配。
  const listMaxPages = Number.isFinite(opt.listMaxPages) ? Math.max(1, opt.listMaxPages) : 20;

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

    // 2) 拉关注超话列表（翻页拉全，单页上限 10 个），筛出命中白名单的
    // 【空列表修复】接口偶发 ok:1 但 cards=[]，之前直接当成「没命中任何超话」静默返回。
    // 现在当场重试 listRetryN 次（带递增间隔+刷新页面），仍为空才标记 listEmpty=true，
    // 交给上层做整轮兜底，不再伪装成「无动作」。
    const MAX_LIST_PAGES = listMaxPages;
    const fetchTopicsOnce = async () => {
      let topics = [];
      const seenCids = new Set();
      let hardFail = false;
      // 【关键修复】followsuper 接口翻页游标是 since_id，不是 page（page 每页都返回第一页的10个）。
      let sinceId = '';
      let emptyStreak = 0;
      for (let pg = 1; pg <= MAX_LIST_PAGES; pg++) {
        const url = LIST_API + (sinceId ? '&since_id=' + encodeURIComponent(sinceId) : '');
        const list = await pageFetch(page, url);
        if (!list.data || list.data.ok !== 1) {
          if (pg === 1) {
            hardFail = true;
            log(`发帖评论：超话列表拉取失败 ${safeStr(list.raw || list.data, 120)}`);
          }
          break;
        }
        const pageTopics = extractSuperTopics(list.data);
        for (const t of pageTopics) {
          // cid 可能为空（如关注超话的 scheme 里没带 containerid），空 cid 时按名字去重
          const dedup = t.cid || ('name:' + t.name);
          if (seenCids.has(dedup)) continue;
          seenCids.add(dedup);
          topics.push(t);
        }
        const nextSince = String((list.data.data && list.data.data.cardlistInfo && list.data.data.cardlistInfo.since_id) || '');
        if (!nextSince) break;
        if (nextSince === sinceId) break; // 游标没变，防死循环
        sinceId = nextSince;
        if (!pageTopics.length) {
          emptyStreak += 1;
          if (emptyStreak >= 2) break;
        } else {
          emptyStreak = 0;
        }
        await new Promise(res => setTimeout(res, 600 + Math.random() * 500));
      }
      return { topics, hardFail };
    };

    let allTopics = [];
    let lastHardFail = false;
    for (let attempt = 0; attempt <= listRetryN; attempt++) {
      const got = await fetchTopicsOnce();
      allTopics = got.topics;
      lastHardFail = got.hardFail;
      if (allTopics.length) break; // 拉到了就继续
      if (attempt < listRetryN) {
        result.listEmptyRetries = attempt + 1;
        const wait = listRetryGapMs * (attempt + 1) + Math.floor(Math.random() * 800);
        log(`发帖评论：超话列表为空，第 ${attempt + 1}/${listRetryN} 次当场重试，等待 ${(wait / 1000).toFixed(1)} 秒后重拉…`);
        await new Promise(res => setTimeout(res, wait));
        try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (e) { /* 刷新失败不影响下次 fetch */ }
      }
    }
    if (!allTopics.length) {
      // 仍为空：区分「请求失败」和「接口返回空」，都标 listEmpty 交给上层兜底
      result.listEmpty = true;
      result.error = lastHardFail ? 'list_failed' : 'list_empty';
      log(`发帖评论：连续 ${listRetryN + 1} 次列表为空（${lastHardFail ? '拉取失败' : '接口抽风'}），标记 listEmpty，等待整轮兜底重试`);
      return result;
    }
    if (result.listEmptyRetries) {
      log(`发帖评论：超话列表在当场重试 ${result.listEmptyRetries} 次后拉到 ${allTopics.length} 个`);
    }
    const hit = allTopics.filter(t => matchKeyword(t.name, topics));
    // 【诊断日志】把实际拉到的全部超话名 + 白名单打出来，一键核对"为什么没命中"
    log(`发帖评论·诊断：本次从接口拉到关注超话 ${allTopics.length} 个 → [${allTopics.map(t => t.name).join('、')}]`);
    log(`发帖评论·诊断：白名单关键词 = [${topics.join('、') || '（空=全部超话）'}]｜命中 ${hit.length} 个 [${hit.map(t => t.name).join('、')}]`);
    log(`发帖评论：关注超话 ${allTopics.length} 个，命中白名单 ${hit.length} 个 [${hit.map(t => t.name).join('、')}]`);
    if (!hit.length) {
      result.ok = true; // 没命中不算失败
      return result;
    }

    // 3) 每个命中超话：每条评论/转发前都刷新拉最新水贴，保证操作的是新帖
    for (const t of hit) {
      const row = { name: t.name, cid: t.cid, waterPosts: 0, post: null, comments: [], reposts: [], error: '' };
      result.topics.push(row);

      const MAX_PAGES = 5;               // 一次最多往后翻几页
      const usedIds = new Set();          // 本轮已用过的帖子，不再重复评论/转发

      /** 拉某页水贴（第1页用 sort_time 最新发帖，无内容退回 feed） */
      const fetchPage = async (pg) => {
        const url = `${ORIGIN}/api/container/getIndex?containerid=${encodeURIComponent(t.cid + '_-_sort_time')}${pg > 1 ? '&page=' + pg : ''}`;
        let r = await pageFetch(page, url);
        if (pg === 1 && !(r.data && r.data.ok === 1)) {
          const feed = await pageFetch(page, `${ORIGIN}/api/container/getIndex?containerid=${encodeURIComponent(t.cid + '_-_feed')}`);
          if (feed.data && feed.data.ok === 1) r = feed;
        }
        return (r.data && r.data.ok === 1) ? extractPosts(r.data) : [];
      };

      /** 刷新拉最新帖：从第1页开始找未用过的命中帖；不够自动往后翻页 */
      const pickFreshPost = async () => {
        for (let pg = 1; pg <= MAX_PAGES; pg++) {
          const posts = await fetchPage(pg);
          const cands = filterPosts(posts, filterWords).filter(p => !usedIds.has(p.id));
          if (cands.length) {
            const pick = cands[Math.floor(Math.random() * cands.length)];
            usedIds.add(pick.id);
            return pick;
          }
          if (pg > 1 && !posts.length) break; // 后面没有更多帖了
        }
        return null;
      };

      // 首次拉取，展示该超话当前水贴情况
      const firstPage = await fetchPage(1);
      row.waterPosts = filterPosts(firstPage, filterWords).length;
      log(`  「${t.name}」最新水贴 ${row.waterPosts} 条（每条评论/转发前都会刷新拉最新）`);

      if (dryRun) {
        const demoPosts = [];
        for (let i = 0; i < postN; i++) {
          demoPosts.push(`${pickRandom(postTexts) || ''} #${t.name}[超话]#`);
        }
        const demoComments = [];
        for (let i = 0; i < perTopic; i++) {
          const p = await pickFreshPost();
          if (!p) break;
          demoComments.push({ id: p.id, text: composeText(commentFixed, pickRandom(commentTexts)) });
        }
        const demoReposts = [];
        for (let i = 0; i < repostN; i++) {
          const p = await pickFreshPost();
          if (!p) break;
          demoReposts.push({ id: p.id, text: composeText(repostFixed, pickRandom(commentTexts)) });
        }
        if (demoPosts.length) row.post = { text: demoPosts[demoPosts.length - 1], skipped: 'dry-run', count: demoPosts.length };
        row.comments = demoComments.map(c => ({ mid: c.id, text: c.text, skipped: 'dry-run' }));
        row.reposts = demoReposts.map(c => ({ mid: c.id, text: c.text, skipped: 'dry-run' }));
        log(`  「${t.name}」DRY-RUN 将发帖 ${demoPosts.length} 条: ${demoPosts.map(x => x.slice(0, 30)).join(' / ')}`);
        log(`  「${t.name}」DRY-RUN 将评论 ${demoComments.length} 条: ${demoComments.map(x => x.text.slice(0, 25)).join(' / ')}`);
        if (repostN) log(`  「${t.name}」DRY-RUN 将转发 ${demoReposts.length} 条: ${demoReposts.map(x => x.text.slice(0, 25)).join(' / ')}`);
        continue;
      }

      // 3b) 发帖：#超话名[超话]# 标必须存在才会归入该超话，放在文案末尾（实测开头/末尾都有效）
      //     每超话发 postN 帖（WEIBO_POST_N 可配），每条之间也走随机间隔
      for (let pi = 0; pi < postN; pi++) {
        const postContent = `${pickRandom(postTexts)} #${t.name}[超话]#`;
        const postParams = {
          content: postContent,
          topic_id: `1022:${t.cid}`,
          containerid: `230283${t.cid.replace(/^100808/, '')}`,
          visible: '0', // 0=公开；如需仅自己可见改 1
        };
        const pr = await pagePost(page, ORIGIN + '/api/statuses/update', postParams);
        if (pr.data && pr.data.ok === 1) {
          result.posts += 1;
          row.post = { text: postContent, id: String((pr.data.data || {}).id || ''), ok: true, count: (row.post && row.post.count ? row.post.count : 0) + 1 };
          log(`  「${t.name}」✅ 发帖成功 (${pi + 1}/${postN})`);
        } else {
          result.failed += 1;
          row.post = { text: postContent, ok: false, error: safeStr(pr.data || pr.raw || pr.error, 120) };
          row.error = 'post_failed';
          log(`  「${t.name}」❌ 发帖失败 (${pi + 1}/${postN}): ${safeStr(pr.data || pr.raw || pr.error, 120)}`);
        }
        const waitPost = nextGap();
        log(`  「${t.name}」发帖后等待 ${(waitPost/1000).toFixed(1)} 秒`);
        await new Promise(res => setTimeout(res, waitPost));
      }

      // 3c) 评论：每条前都刷新拉最新帖，内容 = 评论固定词 + 随机文本
      for (let i = 0; i < perTopic; i++) {
        const target = await pickFreshPost();
        if (!target) { log(`  「${t.name}」没有更多新帖可评论，跳过剩余`); break; }
        const mid = target.id;
        const text = composeText(commentFixed, pickRandom(commentTexts));
        const cr = await pagePost(page, ORIGIN + '/api/comments/create', { id: mid, mid: mid, content: text });
        if (cr.data && cr.data.ok === 1) {
          result.comments += 1;
          row.comments.push({ mid, text, ok: true });
          log(`  「${t.name}」✅ 评论 ${mid}: ${text.slice(0, 25)}`);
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

      // 3d) 转发：每条前都刷新拉最新帖，内容 = 转发固定词 + 随机文本
      for (let i = 0; i < repostN; i++) {
        const target = await pickFreshPost();
        if (!target) { log(`  「${t.name}」没有更多新帖可转发，跳过剩余`); break; }
        const mid = target.id;
        const text = composeText(repostFixed, pickRandom(commentTexts));
        const rp = await pagePost(page, ORIGIN + '/api/statuses/repost', { id: mid, mid: mid, content: text });
        if (rp.data && rp.data.ok === 1) {
          result.reposts += 1;
          row.reposts.push({ mid, text, id: String((rp.data.data || {}).id || ''), ok: true });
          log(`  「${t.name}」✅ 转发 ${mid}: ${text.slice(0, 25)}`);
        } else {
          result.failed += 1;
          const err = safeStr(rp.data || rp.raw || rp.error, 120);
          row.reposts.push({ mid, text, ok: false, error: err });
          log(`  「${t.name}」❌ 转发 ${mid} 失败: ${err}`);
        }
        const waitRp = nextGap();
        log(`  「${t.name}」转发后等待 ${(waitRp/1000).toFixed(1)} 秒`);
        await new Promise(res => setTimeout(res, waitRp));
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

module.exports = { postAndComment, pickRandom, composeText, matchKeyword, extractSuperTopics, extractPostIds, extractPosts, filterPosts, makeGapFn };
