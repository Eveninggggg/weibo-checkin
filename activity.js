/**
 * 微博活动页任务模块（GitHub Actions 云端版）
 *
 * 职责：签到完成后、发帖评论转发之前，打开一个可配置的活动页（Secret：WEIBO_ACTIVITY_URL），
 *       停留 + 尝试完成页内可见的每日任务按钮（签到/领取/去完成/浏览等）。
 *       URL 留空 = 整个模块跳过（「我配置你就去做，我不配置你就不去做」）。
 *
 * 已知限制（2026-12 实测）：
 *   · 「微博娱乐互动」类 wbox 活动页（如 2026微博年度粉丝荣耀评选 的 t.cn 短链）
 *     是微博 App 客户端专属 H5，服务端会拒绝普通浏览器访问（返回「出错了，未知错误」），
 *     这类链接填进来会稳定失败并跳过，不影响其他流程。
 *   · 普通 H5 活动页（超话任务、任务中心等）可用本模块打开+点任务。
 *
 * 设计原则：
 *   · 活动页是「附加动作」：任何失败只记录日志，绝不影响签到/发帖主流程。
 *   · 只点「任务类」按钮（签到/领取/去完成/浏览/投票），不点「分享/邀请/支付」类，防误触。
 */
const { chromium } = require('playwright');
const { parseCookies } = require('./checkin');

const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

/** 任务按钮关键词：命中才会去点 */
const TASK_KEYWORDS = ['签到', '领取', '去完成', '去浏览', '去观看', '做任务', '立即签到', '点击签到'];
/** 绝不点击的关键词（防误触分享/付费） */
const FORBIDDEN_KEYWORDS = ['分享', '邀请', '支付', '充值', '下载', '安装', '开通'];

function safeStr(v, max) {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return String(s == null ? '' : s).slice(0, max || 200);
  } catch (e) {
    return String(v == null ? '' : v).slice(0, max || 200);
  }
}

/** 判断按钮文本是否是可点的任务 */
function isTaskText(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 30) return false;
  if (FORBIDDEN_KEYWORDS.some(k => t.includes(k))) return false;
  return TASK_KEYWORDS.some(k => t.includes(k));
}

/**
 * 单账号执行活动页任务。
 * @param {string} cookieStr 账号 Cookie
 * @param {object} opt {
 *   url: string          活动页地址（空=跳过，返回 skipped）
 *   stayMs: number       打开页面后停留毫秒（默认 8000，让浏览类任务计时）
 *   maxTasks: number     最多点几个任务按钮（默认 5）
 *   gapMinMs: number     任务之间最小间隔（默认 3000）
 *   gapMaxMs: number     任务之间最大间隔（默认 8000）
 *   log: function
 *   dryRun: boolean
 * }
 * @returns {ok, skipped, url, opened, tasksDone, taskNames[], error}
 */
async function runActivityTasks(cookieStr, opt = {}) {
  const log = typeof opt.log === 'function' ? opt.log : () => {};
  const result = { ok: false, skipped: false, url: String(opt.url || '').trim(), opened: false, tasksDone: 0, taskNames: [], error: '' };

  // URL 留空 → 不做（这是「配置了才做」的开关）
  if (!result.url) {
    result.skipped = true;
    return result;
  }

  const stayMs = Number.isFinite(opt.stayMs) ? Math.max(2000, opt.stayMs) : 8000;
  const maxTasks = Number.isFinite(opt.maxTasks) ? Math.max(0, opt.maxTasks) : 5;
  const gapMinMs = Number.isFinite(opt.gapMinMs) ? opt.gapMinMs : 3000;
  const gapMaxMs = Number.isFinite(opt.gapMaxMs) ? Math.max(gapMinMs, opt.gapMaxMs) : 8000;
  const dryRun = !!opt.dryRun;
  log(`活动页任务：${result.url.slice(0, 80)}｜停留 ${(stayMs / 1000).toFixed(1)} 秒｜最多点 ${maxTasks} 个任务${dryRun ? '（DRY-RUN 只看不点）' : ''}`);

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

    // 记录任务/领奖类接口响应（活动页完成任务通常是打接口）
    const apiHits = [];
    page.on('response', async (r) => {
      try {
        const u = r.url();
        if (/task|sign|award|receive|complete|prop|value|doAct|prize/i.test(u) && r.request().method() !== 'OPTIONS') {
          const body = await r.text();
          apiHits.push({ url: u.slice(0, 150), status: r.status(), body: safeStr(body, 150) });
        }
      } catch (e) { /* ignore */ }
    });

    // 打开活动页
    const resp = await page.goto(result.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(stayMs);
    result.opened = resp && resp.ok();
    const finalUrl = page.url();
    const bodyText = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    log(`活动页：HTTP ${resp ? resp.status() : '无'}｜最终地址 ${finalUrl.slice(0, 100)}`);

    // 常见失败特征识别
    if (/出错了|未知错误|打开微博客户端| visitor |Sina Visitor System/i.test(bodyText.slice(0, 500))) {
      result.error = 'page_blocked';
      log(`活动页：❌ 页面被客户端校验拦截（此类 wbox/App 专属 H5 无法在云端浏览器打开），跳过任务`);
      return result;
    }

    // 找任务按钮
    const candidates = await page.evaluate((kw) => {
      const els = Array.from(document.querySelectorAll('button, a, div, span, p'));
      const out = [];
      for (const e of els) {
        const t = (e.innerText || '').trim().replace(/\s+/g, ' ');
        if (!t || t.length > 30) continue;
        if (!kw.some(k => t.includes(k))) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) continue;   // 不可见
        const style = window.getComputedStyle(e);
        if (style.visibility === 'hidden' || style.display === 'none' || +style.opacity === 0) continue;
        out.push({ text: t.slice(0, 30), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
      }
      // 去重（同一位置同一文本）
      const seen = new Set();
      return out.filter(o => {
        const key = o.text + '@' + o.x + ',' + o.y;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 20);
    }, TASK_KEYWORDS);

    log(`活动页：找到 ${candidates.length} 个疑似任务按钮 [${candidates.map(c => c.text).join(' / ')}]`);

    if (dryRun) {
      result.taskNames = candidates.slice(0, maxTasks).map(c => c.text + '（dry-run）');
      result.tasksDone = 0;
      result.ok = true;
      log(`活动页：DRY-RUN 将尝试点击 ${result.taskNames.length} 个任务，不实际执行`);
      return result;
    }

    // 逐个点击任务（点击中心坐标，兼容各种事件绑定方式）
    for (let i = 0; i < Math.min(maxTasks, candidates.length); i++) {
      const c = candidates[i];
      try {
        await page.mouse.click(c.x, c.y);
        await page.waitForTimeout(2500);
        result.taskNames.push(c.text);
        result.tasksDone += 1;
        log(`活动页：✅ 已点击任务「${c.text}」`);
      } catch (e) {
        log(`活动页：⚠️ 点击「${c.text}」失败：${safeStr(e.message, 100)}`);
      }
      const wait = gapMinMs + Math.floor(Math.random() * (gapMaxMs - gapMinMs + 1));
      if (i < Math.min(maxTasks, candidates.length) - 1) {
        log(`活动页：任务间隔等待 ${(wait / 1000).toFixed(1)} 秒`);
        await new Promise(res => setTimeout(res, wait));
      }
    }

    // 打印抓到的任务接口调用（辅助判断任务是否真的完成）
    if (apiHits.length) {
      log(`活动页：捕获 ${apiHits.length} 次任务类接口请求`);
      apiHits.slice(0, 8).forEach(h => log(`    · [${h.status}] ${h.url} → ${h.body.slice(0, 80)}`));
    }

    result.ok = true;
    return result;
  } catch (e) {
    result.error = String((e && e.message) || e);
    log(`活动页任务异常: ${result.error}`);
    return result;
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { runActivityTasks, TASK_KEYWORDS };
