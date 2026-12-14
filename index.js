#!/usr/bin/env node
/**
 * 微博超话签到 · 云端版主入口（GitHub Actions / 任意 Node 环境通用）
 *
 * Cookie 来源（按优先级）：
 *   1) 环境变量 WEIBO_ACCOUNTS  —— JSON 数组字符串（GitHub Secrets 推荐）
 *       格式：[{"name":"兔","cookie":"WEIBOCN_FROM=...; SUB=...; ..."}, ...]
 *   2) 环境变量 WEIBO_ACCOUNT_1 / WEIBO_ACCOUNT_2 ... —— 每个变量一条
 *       格式："备注名<换行或|或TAB>cookie字符串"
 *   3) 本地文件 accounts.json —— 便于本地调试（不提交到仓库）
 *
 * 关键词白名单（可选）：环境变量 WEIBO_KEYWORDS，逗号分隔；留空 = 签到全部超话
 *
 * 发帖+评论（可选，默认关闭）：
 *   WEIBO_POST_TEXTS       发帖文本池，每行一条，随机抽；留空 = 不发帖
 *   WEIBO_COMMENT_TEXTS    评论文本池，每行一条，随机抽；留空 = 不评论
 *   WEIBO_POST_TOPICS      发帖评论针对的超话白名单（逗号分隔）；留空 = 沿用 WEIBO_KEYWORDS
 *   WEIBO_POST_COMMENT_N   每个超话评论几条（默认 4）
 *   WEIBO_POST_REPOST_N    每个超话转发几条（默认 2，0=不转发）
 *   WEIBO_POST_FILTER_WORDS帖子筛选关键词（逗号分隔）：只评论/转发含关键词的帖子；留空=不筛选
 *   WEIBO_COMMENT_FIXED    评论内容固定词（拼在随机文本前面）；留空=不拼
 *   WEIBO_REPOST_FIXED     转发内容固定词（拼在随机文本前面）；留空=不拼
 *   WEIBO_POST_GAP_MIN_MS  写操作间隔下限毫秒（默认 5000）
 *   WEIBO_POST_GAP_MAX_MS  写操作间隔上限毫秒（默认 15000=15秒，在区间内随机）
 *   WEIBO_POST_GAP_MS      【兼容旧配置】固定间隔毫秒；新配置优先
 *   说明：文本池两个都配了才会真正执行；只对「梓渝」执行就把 WEIBO_POST_TOPICS 设为「梓渝」。
 *
 * 活动页任务（可选，默认关闭）：
 *   WEIBO_ACTIVITY_URL       活动页地址；留空 = 完全跳过（配置了才做）
 *   WEIBO_ACTIVITY_STAY_MS   打开活动页后停留毫秒（默认 8000，浏览类任务需要停留计时）
 *   WEIBO_ACTIVITY_MAX_TASKS 最多自动点几个任务按钮（默认 5，0=只打开不点）
 *   说明：只点「签到/领取/去完成/浏览」类按钮；分享/邀请/支付类绝不点击。
 *         注意：微博 App 客户端专属的 wbox 活动页（如年度评选类 t.cn 短链）无法在云端
 *         浏览器打开，会自动识别并跳过，不影响签到/发帖。
 *   执行顺序：每个账号 = 签到 → 活动页任务 → 发帖评论转发。
 *
 * 邮件通知（可选，见 mailer.js）：
 *   SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / ALERT_TO
 *   配置后：① 每次签到结果发邮件  ② Cookie 7 天内到期发预警  ③ Cookie 失效立刻告警
 *   MAIL_ALWAYS=0 可关闭「每次都发」，仅保留异常/预警邮件（默认每天都发）
 *
 * 用法：
 *   node index.js                # 正式执行
 *   node index.js --dry-run      # 只校验身份+拉列表，不签到（安全自检）
 *   node index.js --once         # 同上别名（明确单次执行）
 */
const fs = require('fs');
const path = require('path');
const { notify, mailConfigured, recipients } = require('./mailer');
const {
  analyzeCookie, analyzeAccounts, formatTable, formatHtmlTable, levelLabel,
} = require('./cookie-age');

const DRY_RUN = process.argv.includes('--dry-run');
const COOKIE_CHECK_ONLY = process.argv.includes('--cookie-only') || process.env.MAIL_MODE === 'cookie-only';

/**
 * 懒加载签到模块。
 * checkin.js 依赖 playwright（几百 MB），而 --cookie-only 体检模式完全不碰浏览器，
 * 所以不能在文件顶部无条件 require——否则光做 Cookie 体检也要先装好浏览器。
 */
function loadCheckin() {
  try {
    return require('./checkin');
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND' && /playwright/.test(e.message)) {
      log('❌ 缺少依赖 playwright。请先执行：npm install && npx playwright install chromium');
      log('   提示：只想检查 Cookie 剩余天数的话，用 node index.js --cookie-only（不需要浏览器）');
      process.exit(3);
    }
    throw e;
  }
}

function log(msg) {
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${t}] ${msg}`);
}

/** 解析账号列表 */
function loadAccounts() {
  // 1) WEIBO_ACCOUNTS (JSON)
  const rawJson = process.env.WEIBO_ACCOUNTS;
  if (rawJson && rawJson.trim()) {
    try {
      const arr = JSON.parse(rawJson);
      if (Array.isArray(arr)) {
        return arr.map((a, i) => ({
          name: a.name || a.remark || `账号${i + 1}`,
          cookie: a.cookie || a.cookieStr || '',
        })).filter(a => a.cookie);
      }
    } catch (e) {
      log(`⚠️ WEIBO_ACCOUNTS 不是合法 JSON：${e.message}`);
    }
  }

  // 2) WEIBO_ACCOUNT_N
  const list = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (/^WEIBO_ACCOUNT_\d+$/.test(k) && v && v.trim()) {
      const t = v.trim();
      const m = t.match(/^([^\n\t|=]{1,30})[\n\t|=\s]+(.+)$/s);
      const cookie = m ? m[2].trim() : t;
      list.push({ name: m ? m[1].trim() : k, cookie });
    }
  }
  if (list.length) return list;

  // 3) 本地 accounts.json
  const p = path.join(__dirname, 'accounts.json');
  if (fs.existsSync(p)) {
    try {
      const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
      return arr.map((a, i) => ({ name: a.name || `账号${i + 1}`, cookie: a.cookie || '' })).filter(a => a.cookie);
    } catch (e) {
      log(`⚠️ accounts.json 解析失败：${e.message}`);
    }
  }
  return [];
}

/**
 * Fisher-Yates 洗牌：原地随机打乱账号顺序，每次进程运行都不同。
 * 目的：避免每天按固定顺序执行被微博识别为机器特征。用 crypto 真随机源替代 Math.random，
 * 保证同一秒内启动的多次运行也不会拿到相同顺序。
 */
function shuffleAccounts(arr) {
  const a = arr.slice();
  let usedCrypto = false;
  let next = () => Math.random();
  try {
    const crypto = require('crypto');
    if (crypto && typeof crypto.randomInt === 'function') {
      next = (n) => crypto.randomInt(n);
      usedCrypto = true;
    }
  } catch (e) { /* 无 crypto 时退回 Math.random */ }
  for (let i = a.length - 1; i > 0; i--) {
    const j = usedCrypto ? next(i + 1) : Math.floor(next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function loadKeywords() {
  const s = (process.env.WEIBO_KEYWORDS || '').trim();
  if (!s) return [];
  return s.split(/[,，]/).map(x => x.trim()).filter(Boolean);
}

/** 文本池：按行拆分（支持 Secret 里的 \n 真实换行），去空行 */
function loadTextPool(name) {
  const s = process.env[name] || '';
  return s.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
}

/** 发帖+评论配置 */
function loadPostConfig(keywords) {
  const postTexts = loadTextPool('WEIBO_POST_TEXTS');
  const commentTexts = loadTextPool('WEIBO_COMMENT_TEXTS');
  const enabled = postTexts.length > 0 && commentTexts.length > 0;
  const topicStr = (process.env.WEIBO_POST_TOPICS || '').trim();
  const topics = topicStr
    ? topicStr.split(/[,，]/).map(x => x.trim()).filter(Boolean)
    : keywords; // 未单独配置 → 沿用签到白名单
  const filterStr = (process.env.WEIBO_POST_FILTER_WORDS || '').trim();
  const filterWords = filterStr
    ? filterStr.split(/[,，]/).map(x => x.trim()).filter(Boolean)
    : [];
  return {
    enabled, postTexts, commentTexts, topics,
    postN: Number(process.env.WEIBO_POST_N || 1),
    perTopic: Number(process.env.WEIBO_POST_COMMENT_N || 4),
    repostN: Number(process.env.WEIBO_POST_REPOST_N || 2),
    filterWords,
    commentFixed: (process.env.WEIBO_COMMENT_FIXED || '').trim(),
    repostFixed: (process.env.WEIBO_REPOST_FIXED || '').trim(),
    gapMinMs: Number(process.env.WEIBO_POST_GAP_MIN_MS || 5000),
    gapMaxMs: Number(process.env.WEIBO_POST_GAP_MAX_MS || process.env.WEIBO_POST_GAP_MS || 15000),
  };
}

/** 活动页任务配置（URL 留空 = 不做） */
function loadActivityConfig() {
  const url = (process.env.WEIBO_ACTIVITY_URL || '').trim();
  return {
    url,
    stayMs: Number(process.env.WEIBO_ACTIVITY_STAY_MS || 8000),
    maxTasks: Number(process.env.WEIBO_ACTIVITY_MAX_TASKS || 5),
    gapMinMs: Number(process.env.WEIBO_ACTIVITY_GAP_MIN_MS || 3000),
    gapMaxMs: Number(process.env.WEIBO_ACTIVITY_GAP_MAX_MS || 8000),
  };
}

async function main() {
  log('================ 微博超话签到（云端版）开始 ================');
  if (DRY_RUN) log('模式：DRY-RUN（只校验与拉列表，不执行签到）');
  if (mailConfigured()) {
    log(`邮件通知：已启用 → ${recipients().join(', ')}`);
  } else {
    log('邮件通知：未配置（如需开启，请设置 SMTP_HOST/SMTP_USER/SMTP_PASS）');
  }

  let accounts = loadAccounts();
  // 账号执行顺序随机化（默认开启）：避免每天固定顺序被风控识别。
  // 设 WEIBO_SHUFFLE_ACCOUNTS=0 可关闭，恢复按配置里的原始顺序执行。
  if (accounts.length > 1 && process.env.WEIBO_SHUFFLE_ACCOUNTS !== '0') {
    accounts = shuffleAccounts(accounts);
    log(`🔀 账号顺序已随机打乱（本次执行顺序：${accounts.map(a => a.name).join(' → ')}）`);
  } else if (process.env.WEIBO_SHUFFLE_ACCOUNTS === '0') {
    log('账号顺序：按配置原始顺序执行（WEIBO_SHUFFLE_ACCOUNTS=0，已关闭随机）');
  }
  if (!accounts.length) {
    log('❌ 未找到任何账号。请配置 WEIBO_ACCOUNTS（JSON）或 WEIBO_ACCOUNT_N 环境变量。');
    if (mailConfigured()) {
      await notify(
        '【微博签到】配置异常：未找到任何账号',
        '签到脚本未找到任何账号。\n\n请检查 GitHub Secrets 中的 WEIBO_ACCOUNTS：\n' +
        '1) 名字必须是 WEIBO_ACCOUNTS（全大写+下划线）\n' +
        '2) 值必须是合法 JSON（可在 json.cn 校验）\n' +
        '3) 每个账号要有 name 和 cookie 两个字段'
      );
    }
    process.exit(2);
  }
  const keywords = loadKeywords();
  log(`账号数：${accounts.length}｜关键词白名单：${keywords.length ? keywords.join('、') : '（空 = 全部超话）'}`);
  const postCfg = loadPostConfig(keywords);
  const actCfg = loadActivityConfig();
  if (actCfg.url) {
    log(`活动页任务：已启用｜${actCfg.url.slice(0, 80)}｜停留 ${actCfg.stayMs / 1000} 秒｜最多点 ${actCfg.maxTasks} 个任务`);
  } else {
    log('活动页任务：未启用（配置 WEIBO_ACTIVITY_URL 后开启）');
  }
  if (postCfg.enabled) {
    log(`发帖+评论：已启用｜超话白名单：${postCfg.topics.length ? postCfg.topics.join('、') : '（全部关注超话）'}` +
      `｜发帖文本 ${postCfg.postTexts.length} 条｜评论文本 ${postCfg.commentTexts.length} 条｜每超话发 ${postCfg.postN} 帖｜每超话评论 ${postCfg.perTopic} 条｜每超话转发 ${postCfg.repostN} 条` +
      (postCfg.filterWords.length ? `｜只挑含 [${postCfg.filterWords.join('、')}] 的帖子` : '｜不筛选帖子') +
      `｜间隔 ${postCfg.gapMinMs/1000}~${postCfg.gapMaxMs/1000} 秒随机`);
  } else {
    log('发帖+评论：未启用（配置 WEIBO_POST_TEXTS 与 WEIBO_COMMENT_TEXTS 后开启）');
  }

  // ===== Cookie 时效分析（先体检，再决定还要不要跑签到） =====
  const nowSec = Math.floor(Date.now() / 1000);
  const age = analyzeAccounts(accounts, nowSec);
  log('---------------- Cookie 到期倒计时 ----------------');
  formatTable(age.rows).split('\n').forEach(line => log(line));
  log('---------------------------------------------------');
  if (age.soonExpiring.length) {
    log(`⚠️ 有 ${age.soonExpiring.length} 个账号 Cookie 即将到期（${age.warnDays} 天内）：` +
      age.soonExpiring.map(r => `${r.name}(${r.daysLeft >= 0 ? r.daysLeft.toFixed(1) + '天' : '已过期'})`).join('、'));
  }

  // ---- 手动重抓 Cookie 模式：只体检 + 发信，不签到（可反复运行核对） ----
  if (COOKIE_CHECK_ONLY) {
    log('模式：COOKIE-CHECK-ONLY（只做 Cookie 时效体检，不执行签到）');
    await sendCookieOnlyMail({ accounts, age });
    log('体检完成。');
    return;
  }

  // 已过期的账号不必再浪费请求去跑，直接标记
  const expiredNames = new Set(age.expired.map(r => r.name));

  // 真正要签到了，这时才加载 playwright 相关模块
  const { checkinAccount } = loadCheckin();
  const postAndComment = postCfg.enabled ? require('./posting').postAndComment : null;
  const runActivityTasks = actCfg.url ? require('./activity').runActivityTasks : null;

  const topicGapMs = Number(process.env.WEIBO_TOPIC_GAP_MS || 4000);
  const signRetryN = Number(process.env.WEIBO_SIGN_RETRY_N || 2); // 签到失败换签名重试次数，默认2
  // 列表为空当场重试次数/间隔（WEIBO_LIST_RETRY_N / WEIBO_LIST_RETRY_GAP_MS）
  const listRetryN = Number(process.env.WEIBO_LIST_RETRY_N || 3);
  const listRetryGapMs = Number(process.env.WEIBO_LIST_RETRY_GAP_MS || 2500);
  // 关注列表最大翻页数：关注超话多时目标可能排在很后面，旧版写死 5 页（约50个）导致漏拉。
  // 默认 20 页（约 200 个超话），可配 WEIBO_LIST_MAX_PAGES。
  const listMaxPages = Number(process.env.WEIBO_LIST_MAX_PAGES || 20);
  // 账号间隔：避免 22 个账号在同一秒内连续签到（这是最明显的机器特征）。
  //   · 单账号内部已有 4 秒超话间隔，但账号与账号之间原来是「零间隔接棒」；
  //   · 默认 30 秒，跑完最后一个账号不等，省时间；
  //   · 设 0 可关闭（例如本地调试）。
  const accountGapMs = Number(process.env.WEIBO_ACCOUNT_GAP_MS || 30000);

  // 主循环与兜底共用的模块参数（只差 dryRun），避免两处参数漂移
  const baseCheckinOpts = { topicGapMs, signRetryN, listRetryN, listRetryGapMs, listMaxPages, log };
  const basePostOpts = {
    topics: postCfg.topics, postTexts: postCfg.postTexts, commentTexts: postCfg.commentTexts,
    postN: postCfg.postN, perTopic: postCfg.perTopic, repostN: postCfg.repostN,
    filterWords: postCfg.filterWords, commentFixed: postCfg.commentFixed, repostFixed: postCfg.repostFixed,
    gapMinMs: postCfg.gapMinMs, gapMaxMs: postCfg.gapMaxMs,
  };

  let totalNew = 0, totalFail = 0, totalAlready = 0;
  let totalPosts = 0, totalComments = 0, totalReposts = 0, totalPostFail = 0;
  let totalActivityTasks = 0;
  const failures = [];
  const expiredAccounts = [];
  const accountResults = [];
  // 存在「空动作模块」的账号队列：签到空 / 发帖空（含评论/转发）。整轮跑完后集中兜底，
  // 只重跑"一个动作都没做成"的模块——既覆盖你说的「签到+转发+发帖全为空」场景，又不会重复发帖。
  const fallbackAccounts = [];

  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    const isLast = i === accounts.length - 1;

    // 已过期的直接跳过（省时间，且必然失败）
    if (expiredNames.has(acc.name)) {
      const row = age.rows.find(r => r.name === acc.name);
      log(`—— 账号「${acc.name}」跳过：Cookie 已过期（${(row && row.expireAt) || '未知'}）`);
      expiredAccounts.push(acc.name);
      failures.push(`${acc.name}: Cookie 已过期`);
      accountResults.push({ name: acc.name, status: 'expired', new: 0, already: 0, fail: 0, error: 'cookie_expired' });
      continue;
    }

    log(`—— 账号「${acc.name}」开始 ——`);
    // 本账号的「空动作」登记：签到/发帖任一模块啥都没做成，整轮结束后集中兜底。
    // 只有当模块确实零成功（不含 no_texts 配置问题）才登记，保证兜底重跑不会重复发帖。
    const acctState = { signEmpty: false, postEmpty: false };
    // 【故障隔离①】签到步骤：失败/异常只记录本账号，不影响后续步骤或账号。
    // 只有"Cookie 失效"才全局跳过该账号；其余失败（列表拉取失败/浏览器异常）照常往下跑活动页和发帖。
    let r = null;
    let signError = ''; // 签到模块的非 Cookie 失效类错误
    try {
      r = await checkinAccount(acc.cookie, keywords, { ...baseCheckinOpts, dryRun: DRY_RUN });
    } catch (e) {
      signError = '签到异常:' + String((e && e.message) || e).slice(0, 60);
      log(`❌ 账号「${acc.name}」${signError}（不影响活动页/发帖，继续）`);
    }

    // 只有明确的 Cookie 失效才全局跳过该账号剩余动作
    const cookieInvalid = !!(r && (r.error === 'not_logged_in' || r.cookieExpired));
    if (cookieInvalid) {
      const why = r.error === 'not_logged_in' ? '身份校验未登录' : '签到中判定失效';
      log(`⏭️ 账号「${acc.name}」Cookie 失效(${why}) → 跳过该账号全部动作（活动页/发帖），列入需重抓清单`);
      expiredAccounts.push(acc.name);
      failures.push(`${acc.name}: Cookie 已过期`);
      accountResults.push({
        name: acc.name, status: 'expired',
        new: r.newlyCheckedIn || 0, already: r.checkedInBefore || 0, fail: 0, error: 'cookie_expired',
      });
      continue;
    }

    // 列表为空（接口抽风）单独识别——不当成普通签到失败，交给整轮兜底重试
    const isListEmpty = !!(r && r.listEmpty);
    // 签到模块的非 Cookie 失效错误：只记录失败明细，不跳过发帖
    if (r && r.error && !isListEmpty) signError = r.error;
    if (signError) {
      log(`⚠️ 账号「${acc.name}」签到未跑通：${signError}（不影响活动页/发帖，继续）`);
      failures.push(`${acc.name}: 签到-${signError}`);
    }

    // 签到结果统计（r 为 null = 签到崩溃，计数按 0 处理）
    const signNew = r ? r.newlyCheckedIn : 0;
    const signAlready = r ? r.checkedInBefore : 0;
    const signFail = r ? r.failedCheckin : 0;
    log(`账号「${acc.name}」签到完成：总${r ? r.totalTopics : 0} 命中${r ? r.matchedTopics : 0} 已签${signAlready} 新签${signNew} 失败${signFail}`);
    if (isListEmpty) {
      log(`⚠️ 账号「${acc.name}」超话列表为空（当场重试 ${r.listEmptyRetries} 次仍空，接口抽风/限流），登记整轮兜底，稍后再试一次`);
    } else if (r && r.matchedTopics === 0) {
      log(`⚠️ 账号「${acc.name}」命中 0 个超话（白名单关键词没匹配到，或该账号没关注目标超话），本账号不会执行任何动作`);
    }
    if (r) {
      for (const t of r.topics) {
        log(`    · ${t.name} → ${t.action}${t.reason ? '（' + t.reason + '）' : ''}`);
      }
    }
    totalNew += signNew;
    totalFail += signFail;
    totalAlready += signAlready;
    const ar = {
      name: acc.name, status: isListEmpty ? 'list_empty' : (signError ? 'error' : 'ok'),
      new: signNew, already: signAlready, fail: signFail,
      uid: r ? r.uid : '', ...(signError ? { error: signError } : {}),
    };
    if (isListEmpty) {
      ar.listEmpty = true;
      ar.listEmptyRetries = r.listEmptyRetries || 0;
      // 签到模块零成功 → 登记兜底（先记标记，等发帖也跑完再统一入队，避免重复判断）
      acctState.signEmpty = true;
    }
    accountResults.push(ar);
    if (signFail > 0) failures.push(`${acc.name}: ${signFail} 个超话失败`);

    // ===== 活动页任务（独立于签到；失败不影响主流程）=====
    // 【故障隔离②】活动页任何异常（含 require/浏览器崩溃）都不影响签到结果和后续步骤
    let actResult = null;
    if (runActivityTasks) {
      log(`—— 账号「${acc.name}」活动页任务开始 ——`);
      try {
        actResult = await runActivityTasks(acc.cookie, {
          url: actCfg.url,
          stayMs: actCfg.stayMs,
          maxTasks: actCfg.maxTasks,
          gapMinMs: actCfg.gapMinMs,
          gapMaxMs: actCfg.gapMaxMs,
          log, dryRun: DRY_RUN,
        });
      } catch (e) {
        actResult = { tasksDone: 0, error: String((e && e.message) || e).slice(0, 120) };
      }
      const ar = accountResults[accountResults.length - 1];
      ar.activity = actResult.tasksDone || 0;
      if (actResult.error) {
        // 活动页是附加动作：失败只警告，不影响整体成败（避免 Actions 误标红）
        log(`⚠️ 账号「${acc.name}」活动页任务：${actResult.error === 'page_blocked' ? '页面被客户端校验拦截，已跳过（不影响签到/发帖）' : '异常 ' + actResult.error + '（不影响签到/发帖）'}`);
      } else {
        log(`账号「${acc.name}」活动页任务完成：点任务 ${actResult.tasksDone} 个`);
      }
    }

    // ===== 发帖 + 评论（独立于签到；失败不影响签到结果） =====
    // 【故障隔离③】发帖评论任何异常都不影响签到结果和后续账号
    if (postAndComment) {
      log(`—— 账号「${acc.name}」发帖+评论开始 ——`);
      let pr;
      try {
        pr = await postAndComment(acc.cookie, {
          ...basePostOpts, listRetryN, listRetryGapMs, listMaxPages, log, dryRun: DRY_RUN,
        });
      } catch (e) {
        pr = { posts: 0, comments: 0, reposts: 0, failed: 0, listEmpty: false, error: String((e && e.message) || e).slice(0, 120) };
      }
      if (actResult && actResult.tasksDone) totalActivityTasks += actResult.tasksDone;
      totalPosts += pr.posts || 0;
      totalComments += pr.comments || 0;
      totalReposts += pr.reposts || 0;
      totalPostFail += pr.failed || 0;
      const ar = accountResults[accountResults.length - 1];
      ar.posts = pr.posts || 0;
      ar.comments = pr.comments || 0;
      ar.reposts = pr.reposts || 0;
      ar.postFail = pr.failed || 0;
      ar.postError = pr.error || '';
      if (pr.listEmpty) {
        ar.postListEmpty = true;
        ar.postListEmptyRetries = pr.listEmptyRetries || 0;
      }
      if (pr.error && pr.error !== 'no_texts') {
        failures.push(`${acc.name}: 发帖评论-${pr.error}`);
      }
      log(`账号「${acc.name}」发帖评论完成：发帖${pr.posts} 评论${pr.comments} 转发${pr.reposts} 失败${pr.failed}` +
        (pr.error ? `（${pr.error}）` : ''));

      // 发帖模块「零成功写操作」→ 登记兜底（posts/comments/reposts 全 0 才登记，
      // 有过任一成功就不重跑，避免重复发帖/评论/转发）。no_texts 是配置问题，跳过。
      if ((pr.posts || 0) === 0 && (pr.comments || 0) === 0 && (pr.reposts || 0) === 0
          && pr.error !== 'no_texts') {
        acctState.postEmpty = true;
        if (pr.listEmpty) {
          log(`⚠️ 账号「${acc.name}」发帖列表为空（当场重试 ${pr.listEmptyRetries} 次仍空），登记整轮兜底`);
        }
      }
    }

    // 签到/发帖「零成功」模块 → 本账号入兜底队列（整轮结束后统一重跑空模块）。
    // 每个模块独立判定：签到零成功就重跑签到，发帖零成功就重跑发帖；
    // 两个都零成功（你说的"连着啥都没做"）就整体都重跑。只重跑零成功的模块，永不重复已成功动作。
    // 同账号没有 Cookie 失效（上面已 continue）；activity 是附加动作，不纳入兜底避免重复计数。
    const signZero = (signNew === 0 && signAlready === 0); // 签到新签+已签都 0
    if (acctState.signEmpty || signZero) acctState.signEmpty = true;
    if (acctState.signEmpty || acctState.postEmpty) {
      fallbackAccounts.push({
        acc,
        ar: accountResults[accountResults.length - 1],
        signEmpty: acctState.signEmpty,
        postEmpty: acctState.postEmpty,
      });
    }

    // 账号间隔：等上一个账号跑完再开下一个，模拟真人逐个操作（最后一个不等）
    if (accountGapMs > 0 && !isLast) {
      const jitter = Math.floor(Math.random() * accountGapMs * 0.6); // 0~60% 额外抖动
      const waitMs = accountGapMs + jitter;
      log(`⏳ 账号间隔：等待 ${(waitMs / 1000).toFixed(1)} 秒后继续下一个账号…`);
      await new Promise(res => setTimeout(res, waitMs));
    }
  }

  // ===== 整轮兜底：签到/发帖「零成功」的账号集中再试一轮 =====
  // 核心原则：只重跑「这次一个动作都没做成」的模块——
  //   · 签到幂等（已签的仍是已签），零成功时重跑安全；
  //   · 发帖/评论/转发只有 posts+comments+reposts 全 0 才重跑，有过任一成功就不碰，避免重复发帖。
  // 这样「签到+转发+发帖全为空」的账号会在这一轮整体重跑，正好对应用户观察的「无动作连着啥都没做」。
  if (fallbackAccounts.length && !DRY_RUN) {
    const signCnt = fallbackAccounts.filter(x => x.signEmpty).length;
    const postCnt = fallbackAccounts.filter(x => x.postEmpty).length;
    log(`\n========== 整轮兜底：${fallbackAccounts.length} 个账号（签到空 ${signCnt}｜发帖空 ${postCnt}）===========`);
    const recoveredNames = [];
    for (let i = 0; i < fallbackAccounts.length; i++) {
      const { acc, ar, signEmpty, postEmpty } = fallbackAccounts[i];
      // 兜底间隔：与账号间隔同源，模拟真人、给微博接口降温
      if (accountGapMs > 0) {
        const wait = accountGapMs + Math.floor(Math.random() * accountGapMs * 0.5);
        log(`⏳ 兜底前等待 ${(wait / 1000).toFixed(1)}s 后再试「${acc.name}」…`);
        await new Promise(res => setTimeout(res, wait));
      }
      const modules = [signEmpty ? '签到' : '', postEmpty ? '发帖' : ''].filter(Boolean).join('+');
      log(`—— 兜底重试「${acc.name}」（重跑：${modules}）——`);
      let signRecovered = false, postRecovered = false;

      // ---- ① 签到兜底 ----
      if (signEmpty) {
        let rr = null;
        try {
          rr = await checkinAccount(acc.cookie, keywords, { ...baseCheckinOpts, dryRun: false });
        } catch (e) {
          log(`❌ 「${acc.name}」签到兜底异常：${String((e && e.message) || e).slice(0, 80)}`);
        }
        if (rr && !rr.listEmpty && !rr.cookieExpired && (rr.newlyCheckedIn + rr.checkedInBefore) > 0) {
          // 兜底成功：用这次结果覆盖该账号的签到计数（首轮本来就是 0，直接覆盖不会重复）
          ar.status = 'ok';
          ar.new = rr.newlyCheckedIn || 0;
          ar.already = rr.checkedInBefore || 0;
          ar.fail = rr.failedCheckin || 0;
          ar.uid = rr.uid || ar.uid;
          ar.listEmpty = false;
          ar.signRecovered = true;
          totalNew += rr.newlyCheckedIn || 0;
          totalAlready += rr.checkedInBefore || 0;
          totalFail += rr.failedCheckin || 0;
          signRecovered = true;
          log(`✅ 「${acc.name}」签到兜底成功：拉到 ${rr.totalTopics} 个超话，命中 ${rr.matchedTopics}，新签 ${rr.newlyCheckedIn} 已签 ${rr.checkedInBefore}`);
        } else if (rr && !rr.listEmpty && rr.totalTopics > 0 && rr.matchedTopics === 0) {
          // 列表拉到了但白名单没匹配到：真·没关注目标超话，不是接口故障，兜底也无能为力，
          // 不误报成"兜底失败"，保留普通"无动作"即可。
          log(`「${acc.name}」签到兜底后列表正常(${rr.totalTopics}个)但按精确匹配未命中白名单 → 请对照上方「签到·诊断」里拉到的超话名与白名单关键词核对（可能是超话名与白名单不完全一致，或白名单填错）；不算失败`);
        } else {
          const why = rr ? (rr.error || '仍为空') : '异常';
          ar.signFallbackFinal = true;
          // 用兜底失败明细替换首轮明细，避免同一问题报两次
          const prefix = `${acc.name}: `;
          for (let k = failures.length - 1; k >= 0; k--) {
            if (failures[k].startsWith(prefix) && /签到-|个超话失败/.test(failures[k])) failures.splice(k, 1);
          }
          failures.push(`${acc.name}: 签到零成功，整轮兜底仍失败（${why}）`);
          log(`❌ 「${acc.name}」签到兜底后仍无动作（${why}）`);
        }
      }

      // ---- ② 发帖/评论/转发兜底（仅首轮零成功，安全不重复）----
      if (postEmpty && postAndComment) {
        await new Promise(res => setTimeout(res, 1500 + Math.floor(Math.random() * 1500))); // 签到与发帖之间留间隔
        let pr = null;
        try {
          pr = await postAndComment(acc.cookie, { ...basePostOpts, listRetryN, listRetryGapMs, listMaxPages, log, dryRun: false });
        } catch (e) {
          log(`❌ 「${acc.name}」发帖兜底异常：${String((e && e.message) || e).slice(0, 80)}`);
        }
        if (pr && ((pr.posts || 0) + (pr.comments || 0) + (pr.reposts || 0)) > 0) {
          // 兜底成功：首轮全 0，直接覆盖为本次计数
          ar.posts = pr.posts || 0;
          ar.comments = pr.comments || 0;
          ar.reposts = pr.reposts || 0;
          ar.postFail = pr.failed || 0;
          ar.postError = '';
          ar.postListEmpty = false;
          ar.postRecovered = true;
          totalPosts += pr.posts || 0;
          totalComments += pr.comments || 0;
          totalReposts += pr.reposts || 0;
          totalPostFail += pr.failed || 0;
          postRecovered = true;
          log(`✅ 「${acc.name}」发帖兜底成功：发帖${pr.posts} 评论${pr.comments} 转发${pr.reposts}`);
        } else {
          const why = pr ? (pr.error || '仍为空') : '异常';
          ar.postFallbackFinal = true;
          // 用兜底失败明细替换首轮明细，避免同一问题报两次
          const prefix = `${acc.name}: `;
          for (let k = failures.length - 1; k >= 0; k--) {
            if (failures[k].startsWith(prefix) && /发帖评论-/.test(failures[k])) failures.splice(k, 1);
          }
          failures.push(`${acc.name}: 发帖零成功，整轮兜底仍失败（${why}）`);
          log(`❌ 「${acc.name}」发帖兜底后仍无动作（${why}）`);
        }
      }

      if (signRecovered || postRecovered) {
        ar.recovered = true; // 邮件里标「兜底成功」
        const done = [signRecovered ? '签' : '', postRecovered ? '发' : ''].filter(Boolean).join('+');
        recoveredNames.push(`${acc.name}(${done})`);
        // 兜底已救回的模块：清掉它首轮留下的失败明细，避免 Actions 误标红 / 邮件误报「❌失败」。
        // 只删首轮的「签到-xxx / N个超话失败 / 发帖评论-xxx」，保留兜底仍失败的条目。
        const prefix = `${acc.name}: `;
        for (let k = failures.length - 1; k >= 0; k--) {
          const f = failures[k];
          if (!f.startsWith(prefix)) continue;
          if (/兜底仍失败/.test(f)) continue; // 兜底没救回来的模块，保留失败标记
          // 该模块确实被救回才删：签到救回删「签到-」「N个超话失败」；发帖救回删「发帖评论-」
          if ((signRecovered && /签到-|个超话失败/.test(f)) || (postRecovered && /发帖评论-/.test(f))) {
            failures.splice(k, 1);
          }
        }
      }
    }
    log(`========== 兜底结束：成功 ${recoveredNames.length}/${fallbackAccounts.length} 个${recoveredNames.length ? ' → ' + recoveredNames.join('、') : ''} ==========`);
  } else if (fallbackAccounts.length && DRY_RUN) {
    log(`（dry-run 模式，跳过对 ${fallbackAccounts.length} 个零成功账号的兜底重试）`);
  }

  log('================ 汇总 ================');
  log(`新签：${totalNew}｜已签：${totalAlready}｜失败：${totalFail}`);
  if (postCfg.enabled) {
    log(`发帖评论：发帖${totalPosts}｜评论${totalComments}｜转发${totalReposts}｜失败${totalPostFail}`);
  }
  if (actCfg.url) {
    log(`活动页任务：共完成 ${totalActivityTasks} 个（URL：${actCfg.url.slice(0, 60)}）`);
  }
  if (failures.length) {
    log('失败明细：');
    failures.forEach(f => log('  · ' + f));
  } else {
    log('全部完成 ✅');
  }

  // ===== 邮件通知（【故障隔离④】发信失败不影响运行结果判定） =====
  try {
    await sendSummaryMail({
      accounts, age, accountResults, failures,
      expiredAccounts, totalNew, totalAlready, totalFail,
      postCfg, totalPosts, totalComments, totalReposts, totalPostFail,
      actCfg, totalActivityTasks,
      dryRun: DRY_RUN,
    });
  } catch (e) {
    log(`⚠️ 汇总邮件发送失败（不影响签到/发帖结果，失败明细见上方日志）：${(e && e.message) || e}`);
  }

  if (failures.length) {
    process.exit(1); // 让 Actions 标记为失败，双重保险（GitHub 也会发通知）
  }
}

/**
 * 组装并发送汇总 / 告警邮件。
 * 邮件分级（标题一眼看出轻重）：
 *   ❌ 有 Cookie 失效 / 未登录 / 签到失败  → 必须处理
 *   ⚠️ 无失败但有 Cookie 进入提醒窗口      → 该准备重抓了
 *   ✅ 一切正常                            → 日常汇报（MAIL_ALWAYS=0 时只在异常时发）
 */
async function sendSummaryMail(ctx) {
  if (!mailConfigured()) return;

  const { accounts, age, accountResults, failures, expiredAccounts, totalNew, totalAlready, totalFail,
    postCfg, totalPosts, totalComments, totalReposts, totalPostFail, actCfg, totalActivityTasks, dryRun } = ctx;
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const postOn = !!(postCfg && postCfg.enabled);
  const actOn = !!(actCfg && actCfg.url);

  const hasFail = failures.length > 0;
  const hasSoon = age.soonExpiring.length > 0;
  const mailAlways = process.env.MAIL_ALWAYS !== '0';

  // MAIL_ALWAYS=0 时，只有异常才发
  if (!mailAlways && !hasFail && !hasSoon) {
    log('[mail] 一切正常且 MAIL_ALWAYS=0，跳过发信');
    return;
  }

  // ---- 待重抓清单 ----
  // 两类：① 登录态已失效（跑签到报 not_logged_in）② 3 天内真到期
  // 去重合并，但显示原因时以「失效」优先——失效账号的 ALF 可能还剩很多天，
  // 不能拿天数去解释它为什么要重抓。
  const invalidSet = new Set(expiredAccounts);
  const refetchNames = [...new Set([...expiredAccounts, ...age.urgent.map(r => r.name)])];
  const refetchRow = (name) => {
    if (invalidSet.has(name)) return { name, left: '登录态已失效', bad: true };
    const r = age.rows.find(x => x.name === name);
    const left = r && r.daysLeft !== null
      ? (r.daysLeft >= 0 ? `还剩 ${r.daysLeft.toFixed(1)} 天` : '已过期')
      : '已失效';
    return { name, left, bad: false };
  };

  let subject;
  if (expiredAccounts.length) {
    subject = `【微博签到】❌ ${expiredAccounts.length} 个账号 Cookie 已失效，需重新抓取 (${today})`;
  } else if (hasFail) {
    subject = `【微博签到】❌ 有超话签到失败，请查看 (${today})`;
  } else if (refetchNames.length) {
    subject = `【微博签到】⚠️ ${refetchNames.length} 个账号 Cookie 3 天内到期，尽快重抓 (${today})`;
  } else if (hasSoon) {
    subject = `【微博签到】⏳ ${age.soonExpiring.length} 个账号 Cookie ${age.warnDays} 天内到期 (${today})`;
  } else {
    subject = `【微博签到】✅ 全部成功 新签${totalNew} (${today})`;
  }

  // ---------- 纯文本正文 ----------
  const L = [];
  L.push(`微博超话签到报告 — ${today}${dryRun ? '（DRY-RUN 测试）' : ''}`);
  L.push('='.repeat(46));
  L.push(`账号数：${accounts.length}`);
  L.push(`新签到：${totalNew}｜已签到：${totalAlready}｜失败：${totalFail}`);
  if (postOn) L.push(`发帖：${totalPosts}｜评论：${totalComments}｜转发：${totalReposts || 0}｜发帖评论失败：${totalPostFail}`);
  if (actOn) L.push(`活动页任务：共完成 ${totalActivityTasks || 0} 个（${String(actCfg.url).slice(0, 60)}）`);
  L.push('');

  if (expiredAccounts.length) {
    L.push('❌ Cookie 已失效的账号（需重新登录抓取）：');
    expiredAccounts.forEach(n => L.push(`   · ${n}`));
    L.push('');
  }

  if (refetchNames.length) {
    L.push(`🔁 建议现在就重抓 Cookie（共 ${refetchNames.length} 个）：`);
    refetchNames.forEach(n => {
      const row = refetchRow(n);
      L.push(`   · ${row.name}（${row.left}）`);
    });
    L.push('   → 处理：无痕窗口重新登录该账号 → F12 复制新 Cookie → 更新 Secret「WEIBO_ACCOUNTS」');
    L.push('');
  }

  if (hasSoon && !refetchNames.length) {
    L.push(`⚠️ Cookie 进入提醒窗口（${age.warnDays} 天内到期）：`);
    age.soonExpiring.forEach(r => {
      L.push(`   · ${r.name}：${r.daysLeft >= 0 ? '还剩 ' + r.daysLeft.toFixed(1) + ' 天' : '已过期'}（${r.expireAt}）`);
    });
    L.push('   → 不用急，但建议这几周找时间重抓一遍');
    L.push('');
  }

  if (age.needRefetch.length) {
    L.push(`❔ 无法判断有效期（Cookie 里没有 ALF 字段，共 ${age.needRefetch.length} 个）：`);
    L.push('   · ' + age.needRefetch.map(r => r.name).join('、'));
    L.push('   → 只要能签到成功就不影响使用，可忽略');
    L.push('');
  }

  const failTopics = failures.filter(f => !/Cookie 已过期/.test(f));
  if (failTopics.length) {
    L.push('❌ 失败明细：');
    failTopics.forEach(f => L.push('   · ' + f));
    L.push('');
  }

  L.push('---------------- Cookie 到期倒计时 ----------------');
  L.push(formatTable(age.rows, invalidSet));
  L.push('---------------------------------------------------');
  L.push('');
  L.push(`提示：微博 Cookie 有效期约 30 天，到期前重新抓取并更新 GitHub Secret 即可。`);
  L.push(`      提醒阈值当前为 ${age.warnDays} 天（想改成 5 天：把 Secret「COOKIE_WARN_DAYS」填 5）。`);
  L.push('本邮件由「微博超话签到（云端版）」自动发送 · 制作人：乐子人 · 仅供学习自用');

  // ---------- HTML 正文 ----------
  const H = [];
  const headColor = expiredAccounts.length || hasFail ? '#cf222e' : (hasSoon ? '#bf8700' : '#1a7f37');
  H.push(`<div style="font-family:-apple-system,'Microsoft YaHei',sans-serif;font-size:14px;color:#24292f;max-width:680px">`);
  H.push(`<h2 style="color:${headColor};margin:0 0 12px">微博超话签到报告 — ${today}</h2>`);

  // 顶部数据条
  H.push(`<table style="border-collapse:collapse;margin:4px 0 14px"><tr>`);
  const stat = (label, value, color) =>
    `<td style="padding:8px 16px;background:#f6f8fa;border:1px solid #e1e4e8;text-align:center">` +
    `<div style="font-size:11.5px;color:#57606a">${label}</div>` +
    `<div style="font-size:19px;font-weight:700;color:${color}">${value}</div></td>`;
  H.push(stat('账号数', accounts.length, '#24292f'));
  H.push(stat('新签到', totalNew, '#1a7f37'));
  H.push(stat('已签到', totalAlready, '#24292f'));
  H.push(stat('失败', totalFail, totalFail ? '#cf222e' : '#1a7f37'));
  if (postOn) {
    H.push(stat('发帖', totalPosts, '#1a7f37'));
    H.push(stat('评论', totalComments, '#1a7f37'));
    H.push(stat('转发', totalReposts || 0, '#1a7f37'));
    if (totalPostFail) H.push(stat('发帖评论失败', totalPostFail, '#cf222e'));
  }
  if (actOn) H.push(stat('活动页任务', totalActivityTasks || 0, '#1a7f37'));
  if (age.soonExpiring.length) H.push(stat(`Cookie ≤${age.warnDays}天`, age.soonExpiring.length, '#bf8700'));
  H.push(`</tr></table>`);
  if (dryRun) H.push(`<p style="color:#8250df;margin:0 0 12px">（DRY-RUN 模式：只校验身份与拉列表，未真正签到）</p>`);

  if (expiredAccounts.length) {
    H.push(`<div style="background:#fdecec;border:1px solid #f5b5b5;border-radius:8px;padding:12px 16px;margin:12px 0">`);
    H.push(`<b style="color:#cf222e">❌ Cookie 已失效（${expiredAccounts.length} 个）</b><ul style="margin:6px 0;padding-left:20px">`);
    expiredAccounts.forEach(n => H.push(`<li>${escapeHtmlLite(n)}</li>`));
    H.push(`</ul></div>`);
  }

  if (refetchNames.length) {
    H.push(`<div style="background:#fff4e5;border:1px solid #ffcc80;border-radius:8px;padding:12px 16px;margin:12px 0">`);
    H.push(`<b style="color:#b06000">🔁 建议现在就重抓 Cookie（共 ${refetchNames.length} 个）</b>`);
    H.push(`<ul style="margin:6px 0;padding-left:20px">`);
    refetchNames.forEach(n => {
      const row = refetchRow(n);
      H.push(`<li><b>${escapeHtmlLite(row.name)}</b> — <span style="color:${row.bad ? '#cf222e' : '#b06000'}">${row.left}</span></li>`);
    });
    H.push(`</ul>`);
    H.push(`<div style="font-size:12.5px;color:#57606a;border-top:1px dashed #ffcc80;padding-top:8px">`);
    H.push(`处理步骤：开无痕窗口 → 登录该微博 → F12 → Network → 刷新 → 复制 Request Headers 里的 <code>Cookie</code> 整行 → 更新 Secret「WEIBO_ACCOUNTS」</div>`);
    H.push(`</div>`);
  }

  if (hasSoon && !refetchNames.length) {
    H.push(`<div style="background:#fff8e6;border:1px solid #ffe1a8;border-radius:8px;padding:12px 16px;margin:12px 0">`);
    H.push(`<b style="color:#bf8700">⏳ Cookie 进入提醒窗口（${age.warnDays} 天内到期）</b><ul style="margin:6px 0;padding-left:20px">`);
    age.soonExpiring.forEach(r => {
      H.push(`<li>${escapeHtmlLite(r.name)}：<b>${r.daysLeft >= 0 ? '还剩 ' + r.daysLeft.toFixed(1) + ' 天' : '已过期'}</b>（${r.expireAt}）</li>`);
    });
    H.push(`</ul><div style="font-size:12.5px;color:#57606a">不用急，但建议这几周找时间重抓一遍，避免某天突然失效。</div></div>`);
  }

  if (age.needRefetch.length) {
    H.push(`<div style="background:#f6f8fa;border:1px solid #e1e4e8;border-radius:8px;padding:10px 16px;margin:12px 0;font-size:12.5px;color:#57606a">`);
    H.push(`❔ <b>${age.needRefetch.length} 个账号</b>的 Cookie 里没有 ALF 字段，无法预判到期日：`);
    H.push(age.needRefetch.map(r => escapeHtmlLite(r.name)).join('、'));
    H.push(`　（能签到成功就不影响使用，可忽略）</div>`);
  }

  const failTopics2 = failures.filter(f => !/Cookie 已过期/.test(f));
  if (failTopics2.length) {
    H.push(`<div style="background:#fdecec;border:1px solid #f5b5b5;border-radius:8px;padding:12px 16px;margin:12px 0">`);
    H.push(`<b style="color:#cf222e">❌ 失败明细</b><ul style="margin:6px 0;padding-left:20px">`);
    failTopics2.forEach(f => H.push(`<li>${escapeHtmlLite(f)}</li>`));
    H.push(`</ul></div>`);
  }

  // 逐账号结果
  if (accountResults && accountResults.length) {
    H.push(`<h3 style="margin:18px 0 8px;font-size:15px">账号执行结果</h3>`);
    H.push(formatAccountHtml(accountResults));
  }

  H.push(`<h3 style="margin:18px 0 8px;font-size:15px">Cookie 到期倒计时</h3>`);
  H.push(formatHtmlTable(age.rows, invalidSet));
  H.push(`<p style="font-size:12px;color:#8a8f99;margin-top:16px;line-height:1.7">` +
    `微博 Cookie 有效期约 30 天，到期前重新抓取并更新 GitHub Secret 即可。<br>` +
    `提醒阈值当前 <b>${age.warnDays} 天</b>（想调整：新增 Secret「COOKIE_WARN_DAYS」填数字，如 5）。<br>` +
    `本邮件由「微博超话签到（云端版）」自动发送 · 制作人：乐子人 · 仅供学习自用</p>`);
  H.push(`</div>`);

  await notify(subject, L.join('\n'), H.join(''));
}

/** 逐账号执行结果 HTML 表 */
function formatAccountHtml(rows) {
  const badge = (r) => {
    if (r.status === 'expired') return '<span style="color:#cf222e">❌ 已失效</span>';
    if (r.status === 'error' && !r.listEmptyFinal && !r.signFallbackFinal && !r.postFallbackFinal) {
      return `<span style="color:#cf222e">❌ ${escapeHtmlLite(r.error || '异常')}</span>`;
    }
    // 兜底仍失败：签到/发帖零成功且整轮兜底也没救回来，单独标红
    if (r.signFallbackFinal || r.postFallbackFinal || r.listEmptyFinal) {
      const parts = [r.signFallbackFinal ? '签到' : '', r.postFallbackFinal ? '发帖' : '',
        r.listEmptyFinal && !r.signFallbackFinal ? '列表为空' : ''].filter(Boolean).join('/');
      return `<span style="color:#cf222e" title="零成功+整轮兜底仍失败">⚠️ 兜底失败(${parts})</span>`;
    }
    // 兜底成功：标明救回了哪些模块（兼容旧版 listEmpty 单模块）
    if (r.recovered) {
      const parts = [r.signRecovered ? '签' : '', r.postRecovered ? '发' : ''].filter(Boolean).join('+');
      return `<span style="color:#1a7f37" title="首轮零成功，整轮兜底后成功">✅ 兜底成功${parts ? '(' + parts + ')' : ''}</span>`;
    }
    if (r.status === 'list_empty' || r.postListEmpty) {
      return '<span style="color:#bf8700" title="列表为空，已登记整轮兜底">⏳ 待兜底</span>';
    }
    if (r.status === 'ok' && !r.new && !r.already && !r.fail && !r.posts && !r.comments && !r.reposts) {
      return '<span style="color:#bf8700">⚠️ 无动作</span>';
    }
    if (r.fail > 0 || r.postFail > 0) return '<span style="color:#bf8700">⚠️ 部分失败</span>';
    return '<span style="color:#1a7f37">✅ 正常</span>';
  };
  const showPost = rows.some(r => r.posts !== undefined || r.comments !== undefined || r.reposts !== undefined);
  const showAct = rows.some(r => r.activity !== undefined);
  const trs = rows.map((r) => `<tr>
    <td style="padding:6px 10px;border:1px solid #e1e4e8">${escapeHtmlLite(r.name)}</td>
    <td style="padding:6px 10px;border:1px solid #e1e4e8">${badge(r)}</td>
    <td style="padding:6px 10px;border:1px solid #e1e4e8;text-align:center">${r.new}</td>
    <td style="padding:6px 10px;border:1px solid #e1e4e8;text-align:center">${r.already}</td>
    <td style="padding:6px 10px;border:1px solid #e1e4e8;text-align:center;color:${r.fail ? '#cf222e' : '#57606a'}">${r.fail}</td>
    ${showAct ? `<td style="padding:6px 10px;border:1px solid #e1e4e8;text-align:center;color:#1a7f37">${r.activity || 0}</td>` : ''}
    ${showPost ? `<td style="padding:6px 10px;border:1px solid #e1e4e8;text-align:center;color:#1a7f37">${r.posts || 0}</td>
    <td style="padding:6px 10px;border:1px solid #e1e4e8;text-align:center;color:#1a7f37">${r.comments || 0}</td>
    <td style="padding:6px 10px;border:1px solid #e1e4e8;text-align:center;color:#1a7f37">${r.reposts || 0}</td>` : ''}
  </tr>`).join('');
  return `<table style="border-collapse:collapse;font-family:-apple-system,'Microsoft YaHei',sans-serif;font-size:13px">
    <tr style="background:#f6f8fa">
      <th style="padding:6px 10px;border:1px solid #e1e4e8;text-align:left">账号</th>
      <th style="padding:6px 10px;border:1px solid #e1e4e8;text-align:left">状态</th>
      <th style="padding:6px 10px;border:1px solid #e1e4e8">新签</th>
      <th style="padding:6px 10px;border:1px solid #e1e4e8">已签</th>
      <th style="padding:6px 10px;border:1px solid #e1e4e8">失败</th>
      ${showAct ? `<th style="padding:6px 10px;border:1px solid #e1e4e8">活动</th>` : ''}
      ${showPost ? `<th style="padding:6px 10px;border:1px solid #e1e4e8">发帖</th>
      <th style="padding:6px 10px;border:1px solid #e1e4e8">评论</th>
      <th style="padding:6px 10px;border:1px solid #e1e4e8">转发</th>` : ''}
    </tr>${trs}</table>`;
}

/** 只做 Cookie 体检时发的邮件（--cookie-only） */
async function sendCookieOnlyMail({ accounts, age }) {
  if (!mailConfigured()) {
    log('[mail] 未配置 SMTP，跳过发信（上方日志已打印倒计时表）');
    return;
  }
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const refetch = [...new Set([...age.expired.map(r => r.name), ...age.urgent.map(r => r.name)])];

  let subject;
  if (age.expired.length) subject = `【Cookie 体检】❌ ${age.expired.length} 个账号已失效 (${today})`;
  else if (refetch.length) subject = `【Cookie 体检】🔁 ${refetch.length} 个账号需重抓 (${today})`;
  else if (age.soonExpiring.length) subject = `【Cookie 体检】⏳ ${age.soonExpiring.length} 个账号即将到期 (${today})`;
  else subject = `【Cookie 体检】✅ ${accounts.length} 个账号全部正常 (${today})`;

  const L = [];
  L.push(`微博 Cookie 体检报告 — ${today}`);
  L.push('='.repeat(46));
  L.push(`共 ${accounts.length} 个账号`);
  L.push('');
  if (refetch.length) {
    L.push(`🔁 建议重抓（已失效或 3 天内到期）：${refetch.join('、')}`);
  } else if (age.soonExpiring.length) {
    L.push(`⏳ 即将到期（${age.warnDays} 天内）：${age.soonExpiring.map(r => r.name).join('、')}`);
  } else {
    const mins = age.rows.filter(r => r.daysLeft !== null).map(r => r.daysLeft);
    L.push(`✅ 没有账号进入提醒窗口${mins.length ? `（最短剩余 ${Math.min(...mins).toFixed(1)} 天）` : ''}`);
  }
  L.push('');
  L.push(formatTable(age.rows));
  L.push('');
  L.push('本邮件由「微博超话签到（云端版）」Cookie 体检模式发送 · 制作人：乐子人');

  const H = [];
  H.push(`<div style="font-family:-apple-system,'Microsoft YaHei',sans-serif;font-size:14px;color:#24292f;max-width:680px">`);
  H.push(`<h2 style="margin:0 0 12px;color:${refetch.length || age.expired.length ? '#cf222e' : (age.soonExpiring.length ? '#bf8700' : '#1a7f37')}">微博 Cookie 体检报告 — ${today}</h2>`);
  H.push(`<p style="margin:8px 0">共 <b>${accounts.length}</b> 个账号　进入提醒窗口：<b>${age.soonExpiring.length}</b>　已失效：<b style="color:${age.expired.length ? '#cf222e' : '#1a7f37'}">${age.expired.length}</b></p>`);
  if (refetch.length) {
    H.push(`<div style="background:#fff4e5;border:1px solid #ffcc80;border-radius:8px;padding:12px 16px;margin:12px 0">`);
    H.push(`<b style="color:#b06000">🔁 建议现在就重抓：</b>${refetch.map(escapeHtmlLite).join('、')}`);
    H.push(`<div style="font-size:12.5px;color:#57606a;margin-top:6px">无痕窗口重新登录 → F12 复制 Cookie → 更新 Secret「WEIBO_ACCOUNTS」</div></div>`);
  }
  H.push(`<h3 style="margin:18px 0 8px;font-size:15px">到期倒计时</h3>`);
  H.push(formatHtmlTable(age.rows, new Set(refetch)));
  H.push(`<p style="font-size:12px;color:#8a8f99;margin-top:16px">本邮件由「微博超话签到（云端版）」Cookie 体检模式发送 · 制作人：乐子人</p>`);
  H.push(`</div>`);

  await notify(subject, L.join('\n'), H.join(''));
}

/** 邮件正文用的极简转义（不引外部依赖，保持自包含） */
function escapeHtmlLite(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

main().catch(async (e) => {
  log(`❌ 致命错误：${(e && e.stack) || e}`);
  if (mailConfigured()) {
    await notify(
      '【微博签到】❌ 脚本异常退出',
      `签到脚本发生未预期错误：\n\n${(e && e.stack) || e}\n\n请到 GitHub Actions 页面查看完整日志。`
    );
  }
  process.exit(1);
});
