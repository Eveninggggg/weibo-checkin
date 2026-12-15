/**
 * 微博超话签到 · 云端版核心逻辑
 * 复用桌面插件已验证的两条关键结论：
 *   1) 签到(button)请求必须从「页面上下文」发起（SW/纯 HTTP 会被风控 403·errno:100015）
 *   2) sign 会过期，遇 100015 需重新拉列表换新 sign 重试一次
 *
 * 以 Playwright 无头浏览器打开 m.weibo.cn 页面，在页面内 fetch 完成签到。
 */
const { chromium } = require('playwright');

const ORIGIN = 'https://m.weibo.cn';
const LIST_API = ORIGIN + '/api/container/getIndex?containerid=100803_-_followsuper';
const REFERER = ORIGIN + '/p/tabbar?containerid=100803_-_recentvisit&page_type=tabbar';

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

/**
 * Cookie → Playwright cookie 数组（按字段正确分配 domain）
 *
 * 【为什么必须分开写】
 * 微博的 Cookie 跨越两个域：.weibo.cn 和 .weibo.com。
 * 早期版本把全部字段都塞进 .weibo.cn，看似省事，实际会造成：
 *   · XSRF-TOKEN 等字段在两个域各有一份，同名的后写覆盖前写
 *   · SUB 被 .weibo.com 那份覆盖后，.weibo.cn 上反而没有 SUB
 *   · 微博读不到 .weibo.cn 的 SUB → 判定匿名访客 → retcode=6102
 *     直接跳 visitor.passport.weibo.cn，接口全部失败，
 *     表面上看起来像「Cookie 全部失效」，其实是写入方式错了。
 *
 * 实测：全部写成 .weibo.cn 只有 4 个 cookie 生效且登录失败；
 *       按域拆分后可写入 9 个，正常登录。
 *
 * 分配规则以微博实际的 Set-Cookie 为准：
 *   .weibo.com ：SCF / ALF / SSOLoginState / WEIBOCN_FROM / MLOGIN
 *   .weibo.cn  ：SUB / SUBP / _T_WM / M_WEIBOCN_PARAMS / mweibo_short_token
 *   两域都要   ：XSRF-TOKEN / WBPSESS（两个域各自独立下发同名值）
 */
const COOKIE_DOMAINS = {
  comOnly: ['SCF', 'ALF', 'SSOLoginState', 'WEIBOCN_FROM', 'MLOGIN'],
  // 这些字段微博会在两个域都下发，需各写一份（值相同即可）
  both: ['XSRF-TOKEN', 'WBPSESS'],
};

function parseCookies(cookieStr) {
  const pairs = String(cookieStr || '')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean)
    .map(kv => {
      const i = kv.indexOf('=');
      if (i <= 0) return null;
      return { name: kv.slice(0, i).trim(), value: kv.slice(i + 1).trim() };
    })
    .filter(Boolean);

  const out = [];
  const bothNames = new Set(COOKIE_DOMAINS.both);

  for (const { name, value } of pairs) {
    if (COOKIE_DOMAINS.comOnly.includes(name)) {
      // 只属于 .weibo.com
      out.push({ name, value, domain: '.weibo.com', path: '/' });
    } else if (bothNames.has(name)) {
      // 两个域各写一份
      out.push({ name, value, domain: '.weibo.com', path: '/' });
      out.push({ name, value, domain: '.weibo.cn', path: '/' });
    } else {
      // 其余（SUB / SUBP / _T_WM / M_WEIBOCN_PARAMS ...）归 .weibo.cn
      out.push({ name, value, domain: '.weibo.cn', path: '/' });
    }
  }

  // 同 name+domain 去重，保留最后一个（后写的值更新）
  const seen = new Map();
  for (const c of out) seen.set(`${c.domain}|${c.name}`, c);
  return [...seen.values()];
}

/** 安全转字符串并截断（JSON.stringify 可能因循环引用返回 undefined） */
function safeStr(v, max) {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return String(s == null ? '' : s).slice(0, max || 200);
  } catch (e) {
    return String(v == null ? '' : v).slice(0, max || 200);
  }
}

/**
 * 关键词匹配：默认【精确匹配】，空列表=全部；支持 | 或 , 分隔的「或」组。
 * 精确匹配避免「梓渝」误命中「梓渝的周边中转站」这类名字带关键词、
 * 但实际没关注的推荐超话（followsuper 接口会混入推荐项）。
 * 若确实想模糊包含，词前加 * 前缀，如 *梓渝。
 */
function matchKeyword(topicName, includeKeywords) {
  const list = (includeKeywords || []).map(s => String(s).trim()).filter(Boolean);
  if (!list.length) return true;
  const name = String(topicName || '').trim();
  return list.some(k => k.split(/[|,]|\s+/).map(x => x.trim()).filter(Boolean).some(a => {
    if (a.startsWith('*')) return name.includes(a.slice(1)); // 显式模糊
    return name === a;                                       // 默认精确
  }));
}

/** 从超话列表响应中提取 [{ name, level, canCheckin, scheme }] */
function extractTopics(data) {
  const out = [];
  const cards = (data && data.data && data.data.cards) || [];
  for (const card of cards) {
    // 超话通常在 card.card_group；兼容 card 本身就是一个超话项
    const items = [];
    if (Array.isArray(card.card_group)) items.push(...card.card_group);
    if (card.title_sub) items.push(card);
    for (const item of items) {
      // 【修复】旧版要求 item.buttons 存在，否则整条丢弃——梓渝若没 buttons 就被静默漏掉。
      // 现在只要 title_sub 就保留，buttons 缺失时按"待确认"处理而非丢弃。
      if (!item || !item.title_sub) continue;
      let canCheckin = false;
      let scheme = '';
      let status = '未知';
      const btns = Array.isArray(item.buttons) ? item.buttons : [];
      for (const btn of btns) {
        // 兼容按钮文案可能在 name / title / text 字段
        const nm = String((btn && (btn.name || btn.title || btn.text)) || '');
        if (nm === '签到' || (nm.indexOf('签到') !== -1 && nm.indexOf('已') === -1)) {
          canCheckin = true;
          scheme = (btn && (btn.scheme || btn.url)) || '';
          status = '可签到';
          break;
        }
        if (nm.indexOf('已签') !== -1 || ['今日已签', '明日再来'].indexOf(nm) !== -1) {
          status = '已签到'; break;
        }
      }
      // 没有 buttons：尝试从 item 自身的 scheme 找签到入口（保底）
      // 兼容标准 containerid= 和 URL 编码 containerid%3D 两种格式
      if (!canCheckin && status === '未知' && item.scheme) {
        const s = String(item.scheme);
        if (/containerid(%3D|=)100808[0-9a-z]+/i.test(s)) {
          canCheckin = true; scheme = s; status = '可签到(保底)';
        }
      }
      out.push({
        name: item.title_sub, level: item.desc1 || '', canCheckin, scheme, status,
        buttons: btns.map(b => String((b && (b.name || b.title || b.text)) || '')).filter(Boolean),
      });
    }
  }
  return out;
}

/** 在页面上下文里发 fetch（等价真人点按钮的网络环境） */
async function pageFetch(page, url) {
  return page.evaluate(async (u) => {
    try {
      const r = await fetch(u, {
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' },
        credentials: 'include',
      });
      // 注意：某些情况下（被风控拦截 / 连接被重置）响应体可能读不到，
      // r.text() 会返回 undefined 甚至抛错，这里必须兜底，否则 .slice 会崩。
      let text = '';
      try { text = await r.text(); } catch (e) { text = ''; }
      if (typeof text !== 'string') text = String(text == null ? '' : text);
      let data = null;
      try { data = JSON.parse(text); } catch (e) { data = null; }
      return { status: r.status, data, raw: text.slice(0, 300) };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }, url);
}

/**
 * 判断签到失败是否由 Cookie 失效（登录态丢失）引起。
 * 只有拿到明确信号才返回 true；请求失败/信号不明一律 false（保守放行，允许重试）。
 *
 * 依据两个可靠信号：
 *   1) 失败响应 errno=6102（访客/未登录）或 msg 含「请登录/未登录」等字样；
 *   2) /api/config 明确返回 login:false。
 * 不用 200003 / 100015 判断——它们属于瞬时签名/验证问题，应该重试。
 */
async function cookieLooksExpired(page, failResp) {
  const errno = String((failResp && failResp.data && failResp.data.errno) || '');
  const msg = String((failResp && failResp.data && failResp.data.msg) || '');
  if (errno === '6102') return true;
  if (/请登录|未登录|登录失效|请先登录|重新登录/.test(msg)) return true;
  const cfg = await pageFetch(page, ORIGIN + '/api/config');
  const info = cfg.data && cfg.data.data;
  if (info && typeof info.login !== 'undefined') return !info.login;
  return false;
}

/**
 * 单账号签到。返回结果对象（不抛异常）。
 * @param {string} cookieStr 账号 Cookie
 * @param {string[]} includeKeywords 关键词白名单
 * @param {object} opt { topicGapMs, log }
 */
async function checkinAccount(cookieStr, includeKeywords = [], opt = {}) {
  const topicGapMs = Number.isFinite(opt.topicGapMs) ? opt.topicGapMs : 4000;
  // 签到失败换签名重试次数（默认2，0=不重试）；可配 WEIBO_SIGN_RETRY_N
  const signRetryN = Number.isFinite(opt.signRetryN) ? Math.max(0, opt.signRetryN) : 2;
  // 列表为空重试：微博接口偶发返回 ok:1 但 cards 为空（限流/风控/抽风），
  // 之前会被当成「该号没关注任何超话」静默显示「无动作」。这里当场重试几次，
  // 仍为空才标记 listEmpty=true，交给上层做整轮兜底。
  const listRetryN = Number.isFinite(opt.listRetryN) ? Math.max(0, opt.listRetryN) : 3;
  const listRetryGapMs = Number.isFinite(opt.listRetryGapMs) ? Math.max(0, opt.listRetryGapMs) : 2500;
  // 关注列表最大翻页数：接口单页约 10 个，关注很多超话时目标可能排在很后面。
  // 旧版写死 5 页（约 50 个）导致"关注太多→目标超话在第 5 页之后→没识别到→假无动作"。
  // 默认 20 页（约 200 个超话）基本够用，可配 WEIBO_LIST_MAX_PAGES。
  const listMaxPages = Number.isFinite(opt.listMaxPages) ? Math.max(1, opt.listMaxPages) : 20;
  const log = typeof opt.log === 'function' ? opt.log : () => {};
  const dryRun = !!opt.dryRun;
  const result = {
    ok: false, uid: '', nickname: '',
    totalTopics: 0, matchedTopics: 0, checkedInBefore: 0,
    newlyCheckedIn: 0, failedCheckin: 0, topics: [], error: '', cookieExpired: false,
    listEmpty: false, listEmptyRetries: 0,  // 列表为空（接口抽风）标记 + 当场重试次数
  };

  const browser = await chromium.launch({
    headless: true,
    // 允许用环境变量指定浏览器可执行文件（本地/特殊环境），未设置时用 Playwright 自带 Chromium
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
    // 打开移动端首页，建立页面上下文
    await page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded', timeout: 30000 });

    // 1) 校验身份
    const cfg = await pageFetch(page, ORIGIN + '/api/config');
    const info = cfg.data && cfg.data.data;
    if (!info || !info.login) {
      result.error = 'not_logged_in';
      // 诊断增强：区分「请求失败/被踢到登录页」和「Cookie被判无效」，便于定位根因
      const detail = cfg.error
        ? `请求失败(${cfg.error})`
        : `HTTP ${cfg.status} 响应=${safeStr(cfg.raw || cfg.data, 200)}`;
      log(`登录态校验未通过 | ${detail} | 当前页=${safeStr(page.url(), 100)}`);
      return result;
    }
    result.uid = String(info.uid || '');
    result.nickname = info.nickname || info.screen_name || '';
    log(`身份校验通过 uid=${result.uid} 昵称=${result.nickname || '无'}`);

    // 2) 拉取超话列表（翻页拉全：接口单页最多 10 个，关注多的账号梓渝可能在第二页之后，
    //    只拉第一页会导致「部分账号不报错但整个账号啥都不干」）
    // 【空列表修复】微博接口偶发返回 ok:1 但 cards=[]（限流/风控/抽风），
    // 原逻辑直接 break 当成「没关注任何超话」→ 静默显示「无动作」。
    // 现在：空列表当场重试 listRetryN 次（带递增间隔），仍为空才标记 listEmpty=true。
    const MAX_LIST_PAGES = listMaxPages;
    const fetchTopicsOnce = async () => {
      let topics = [];
      const seenNames = new Set();
      let hardFail = false;
      // 【关键修复】followsuper 接口的翻页游标是 since_id，不是 page！
      // 旧版用 &page=N 翻页，该接口根本不认 page，每页都返回第一页的同样 10 个超话，
      // 导致关注超过 10 个、目标超话排在第 11 个之后时永远拉不到 → 假"无动作"。
      // 正确做法：从 data.cardlistInfo.since_id 取下一页游标，直到它为空。
      let sinceId = '';
      let emptyStreak = 0; // 连续空页计数：容忍偶发空页，避免提前截断
      for (let pg = 1; pg <= MAX_LIST_PAGES; pg++) {
        const url = LIST_API + (sinceId ? '&since_id=' + encodeURIComponent(sinceId) : '');
        const list = await pageFetch(page, url);
        if (!list.data || list.data.ok !== 1) {
          if (pg === 1) { hardFail = true; log(`超话列表拉取失败: HTTP ${list.status}`); }
          break; // 后续页偶尔失败不算致命，用已拉到的继续
        }
        const pageTopics = extractTopics(list.data);
        for (const t of pageTopics) {
          if (seenNames.has(t.name)) continue; // 跨页偶发重复，去重
          seenNames.add(t.name);
          topics.push(t);
        }
        // 取下一页游标；为空 = 真的到底了
        const nextSince = String((list.data.data && list.data.data.cardlistInfo && list.data.data.cardlistInfo.since_id) || '');
        if (!nextSince) break;
        if (nextSince === sinceId) break; // 游标没变，防止死循环
        sinceId = nextSince;
        if (!pageTopics.length) {
          emptyStreak += 1;
          if (emptyStreak >= 2) break; // 连续空页才放弃
        } else {
          emptyStreak = 0;
        }
        await new Promise(res => setTimeout(res, 600 + Math.random() * 500));
      }
      return { topics, hardFail };
    };

    let topics = [];
    let lastHardFail = false;
    for (let attempt = 0; attempt <= listRetryN; attempt++) {
      const got = await fetchTopicsOnce();
      topics = got.topics;
      lastHardFail = got.hardFail;
      if (topics.length) break; // 拉到了就跳出
      if (attempt < listRetryN) {
        result.listEmptyRetries = attempt + 1;
        const wait = listRetryGapMs * (attempt + 1) + Math.floor(Math.random() * 800);
        log(`⚠️ 超话列表为空（接口返回空/抽风），第 ${attempt + 1}/${listRetryN} 次当场重试，等待 ${(wait / 1000).toFixed(1)}s…`);
        await new Promise(res => setTimeout(res, wait));
        // 重试前刷新页面上下文，避免同一失效会话一直返回空
        try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (_) {}
      }
    }
    if (!topics.length) {
      // 仍为空：区分「硬失败」和「接口抽风返回空」，都标记为 listEmpty 交给上层兜底
      result.listEmpty = true;
      result.error = lastHardFail ? 'list_failed' : 'list_empty';
      log(`❌ 超话列表连续 ${listRetryN + 1} 次为空（${lastHardFail ? '请求失败' : '接口返回空'}），标记 listEmpty，等待整轮兜底重试`);
      return result;
    }
    result.totalTopics = topics.length;
    log(`超话列表获取成功，共 ${topics.length} 个（已翻页拉全）${result.listEmptyRetries ? `（当场重试 ${result.listEmptyRetries} 次后成功）` : ''}`);
    // 【诊断日志】把实际拉到的全部超话名 + 白名单打出来，一键核对"为什么没命中白名单"
    log(`签到·诊断：本次拉到关注超话 → [${topics.map(t => t.name).join('、')}]`);
    log(`签到·诊断：白名单关键词 = [${includeKeywords.join('、') || '（空=全部超话）'}]`);

    // 3) 逐个处理
    for (const t of topics) {
      const matched = matchKeyword(t.name, includeKeywords);
      // 【诊断日志】命中白名单的超话单独打印状态，一眼看清"为什么没签到"
      if (matched) {
        log(`签到·诊断：命中超话「${t.name}」→ 状态=${t.status} 可签到=${t.canCheckin} scheme=${t.scheme ? '有' : '无'} 按钮=[${(t.buttons || []).join('|')}]`);
      }
      if (!matched) continue;
      result.matchedTopics += 1;

      if (!t.canCheckin) {
        result.checkedInBefore += 1;
        result.topics.push({ name: t.name, level: t.level, action: '已签到' });
        log(`「${t.name}」已签到 → 跳过`);
        continue;
      }

      if (dryRun) {
        result.topics.push({ name: t.name, level: t.level, action: '待签到（dry-run 跳过）' });
        log(`「${t.name}」待签到（dry-run 模式，未执行）`);
        continue;
      }

      // 签到（页面上下文）+ 失败换签名重试
      // 重试策略（2026-12-05 再优化）：
      //   · 失败先判 Cookie 是否失效——失效就重试也没用，直接跳过该账号剩余动作；
      //   · 其他失败（100015 签名过期 / 200003 临时验证等）才换签名重试，次数可配 WEIBO_SIGN_RETRY_N。
      // 换签名会重拉全量列表（翻页），确保第二页之后的超话也能拿到新签名。
      const signUrl = (scheme) => scheme && scheme.startsWith('http') ? scheme : ORIGIN + scheme;
      let r = await pageFetch(page, signUrl(t.scheme));
      let retried = 0;

      // 首次失败：先确认是不是 Cookie 失效
      if (!(r.data && r.data.ok === 1) && await cookieLooksExpired(page, r)) {
        result.cookieExpired = true;
        const msg = (r.data && (r.data.msg || r.data.errno || r.data.ok)) || r.error || `HTTP ${r.status}`;
        result.failedCheckin += 1;
        result.topics.push({ name: t.name, level: t.level, action: 'Cookie失效-跳过', reason: String(msg) });
        log(`「${t.name}」⏭️ 签到失败且判定 Cookie 已失效，跳过重试（重试也没用）`);
        break; // 停止本账号剩余超话，交由上层跳过发帖/活动页
      }

      while (!(r.data && r.data.ok === 1) && retried < signRetryN) {
        retried += 1;
        const errno = String((r.data && r.data.errno) || '');
        log(`「${t.name}」签到失败(errno=${errno})，第 ${retried}/${signRetryN} 次换签名重试…`);
        // 重拉全量关注列表（用 since_id 游标翻页），取该超话最新签名
        let freshTopic = null;
        const seenFresh = new Set();
        let freshSince = '';
        for (let pg = 1; pg <= MAX_LIST_PAGES; pg++) {
          const fresh = await pageFetch(page, LIST_API + (freshSince ? '&since_id=' + encodeURIComponent(freshSince) : ''));
          if (!fresh.data || fresh.data.ok !== 1) break;
          const fts = extractTopics(fresh.data);
          const hit = fts.find(x => x.name === t.name && x.canCheckin);
          if (hit) { freshTopic = hit; break; }
          for (const x of fts) seenFresh.add(x.name);
          const nextSince = String((fresh.data.data && fresh.data.data.cardlistInfo && fresh.data.data.cardlistInfo.since_id) || '');
          if (!nextSince || nextSince === freshSince) break;
          freshSince = nextSince;
          await new Promise(res => setTimeout(res, 500 + Math.random() * 400));
        }
        const useScheme = freshTopic && freshTopic.canCheckin && freshTopic.scheme ? freshTopic.scheme : t.scheme;
        await new Promise(res => setTimeout(res, 1200 * retried + Math.random() * 800));
        r = await pageFetch(page, signUrl(useScheme));
        // 重试后仍失败：再确认一次，若中途失效则不再继续重试
        if (!(r.data && r.data.ok === 1) && await cookieLooksExpired(page, r)) {
          result.cookieExpired = true;
          const msg = (r.data && (r.data.msg || r.data.errno || r.data.ok)) || r.error || `HTTP ${r.status}`;
          result.failedCheckin += 1;
          result.topics.push({ name: t.name, level: t.level, action: 'Cookie失效-跳过', reason: String(msg) });
          log(`「${t.name}」⏭️ 重试中检测到 Cookie 已失效，停止后续重试`);
          break;
        }
      }
      if (result.cookieExpired) break; // 整个账号终止，避免对后续超话做无用请求

      if (r.data && r.data.ok === 1) {
        result.newlyCheckedIn += 1;
        result.topics.push({ name: t.name, level: t.level, action: retried ? `签到成功(重试${retried}次)` : '签到成功' });
        log(`「${t.name}」✅ 签到成功${retried ? `（重试 ${retried} 次后成功）` : ''}`);
      } else {
        result.failedCheckin += 1;
        const msg = (r.data && (r.data.msg || r.data.errno || r.data.ok)) || r.error || `HTTP ${r.status}`;
        result.topics.push({ name: t.name, level: t.level, action: '签到失败', reason: String(msg) });
        log(`「${t.name}」❌ 签到失败（已重试 ${retried} 次）: ${safeStr(r.data || r, 160)}`);
      }
      // 超话间隔（含随机抖动，降低机器特征）
      await new Promise(res => setTimeout(res, topicGapMs + Math.random() * 2000));
    }

    result.ok = true;
    return result;
  } catch (e) {
    result.error = String((e && e.message) || e);
    log(`异常: ${result.error}`);
    return result;
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { checkinAccount, parseCookies, matchKeyword, extractTopics };
