/*
 * Quantumult X · B 站 App 净化脚本（保留「会员购」买谷子入口 + 配合 gRPC 试用解锁画质 UI）
 */
(function () {
  'use strict';

  function isMallEntry(item) {
    if (!item || typeof item !== 'object') return false;
    const bag = [item.name, item.title, item.tab_id, item.uri, item.id]
      .map(function (v) { return String(v || ''); })
      .join(' ')
      .toLowerCase();
    return /会员购|mall|show\.bilibili\.com/.test(bag);
  }

  function isAdFeedItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.ad_info) return true;
    const ct = String(item.card_type || '');
    const cg = String(item.card_goto || '');
    if (/^(cm_|ad_)/i.test(ct) || /^(ad_|banner)/i.test(cg)) return true;
    if (Array.isArray(item.banner_item)) {
      const nonAd = item.banner_item.filter(function (b) { return b && !b.is_ad; });
      if (!nonAd.length) return true;
      item.banner_item = nonAd;
    }
    return false;
  }

  function cleanJsonByUrl(url, obj) {
    if (!obj || typeof obj !== 'object') return { obj: obj, changed: false };
    let changed = false;

    // 1) 开屏广告预加载
    if (/\/x\/v2\/splash\/list/.test(url)) {
      if (obj.data) {
        if (Array.isArray(obj.data.show) && obj.data.show.length) { obj.data.show = []; changed = true; }
        if (Array.isArray(obj.data.list) && obj.data.list.length) {
          for (const it of obj.data.list) {
            if (it && typeof it === 'object') {
              it.duration = 0;
              it.begin_time = 2240150400;
              it.end_time = 2240150400;
            }
          }
          changed = true;
        }
      }
      return { obj: obj, changed: changed };
    }

    // 2) 首页 Tab 与底栏（顶栏与底栏均显式放行「会员购」，英文词加边界避免误伤 upload/add/ipad 等）
    if (/\/x\/resource\/show\/tab/.test(url)) {
      if (obj.data) {
        if (Array.isArray(obj.data.top)) {
          const nextTop = obj.data.top.filter(function (it) {
            if (!it) return false;
            if (isMallEntry(it)) return true;
            const id = String(it.tab_id || it.name || '').toLowerCase();
            return /消息|message/.test(id);
          });
          if (nextTop.length && nextTop.length !== obj.data.top.length) {
            obj.data.top = nextTop;
            changed = true;
          }
        }
        if (Array.isArray(obj.data.bottom)) {
          const nextBottom = obj.data.bottom.filter(function (it) {
            if (!it) return false;
            if (isMallEntry(it)) return true;
            const bag = [it.name, it.tab_id, it.uri].map(function (v) { return String(v || ''); }).join(' ').toLowerCase();
            if (/游戏|\bgame\b|活动|\bpromo\b|\bad\b/.test(bag)) return false;
            return true;
          });
          if (nextBottom.length !== obj.data.bottom.length) {
            obj.data.bottom = nextBottom;
            changed = true;
          }
        }
      }
      return { obj: obj, changed: changed };
    }

    // 3) 我的页面（去推广横幅，保留会员购/订单/常用服务，并同步防弹窗 VIP 状态）
    if (/\/x\/v2\/account\/mine/.test(url)) {
      if (obj.data) {
        obj.data.vip_type = 2;
        if (!obj.data.vip || typeof obj.data.vip !== 'object') obj.data.vip = {};
        obj.data.vip.type = 2;
        obj.data.vip.status = 1;
        obj.data.vip.vip_pay_type = 1;
        if (!obj.data.vip.due_date || obj.data.vip.due_date < 4070880000000) {
          obj.data.vip.due_date = 4070880000000;
        }
        changed = true;
        for (const k of ['vip_section', 'vip_section_v2', 'live_tip', 'answer']) {
          if (obj.data[k]) { delete obj.data[k]; changed = true; }
        }
        if (Array.isArray(obj.data.sections_v2)) {
          for (const sec of obj.data.sections_v2) {
            if (!sec || !Array.isArray(sec.items)) continue;
            const nextItems = sec.items.filter(function (it) {
              if (!it) return false;
              if (isMallEntry(it)) return true;
              const title = String(it.title || '');
              return !/(游戏中心|免流量|个性装扮广告|高能加油站|青少年模式推荐|必火推广|创作推广)/.test(title);
            });
            if (nextItems.length !== sec.items.length) {
              sec.items = nextItems;
              changed = true;
            }
          }
        }
      }
      return { obj: obj, changed: changed };
    }

    // 4) 账号信息 UI 防弹窗（对应原 bilibili.conf 的 myinfo 规则，配合 gRPC 试用流放行高画质点击）
    if (/\/x\/v2\/account\/myinfo/.test(url)) {
      if (obj.data && typeof obj.data === 'object') {
        if (!obj.data.vip || typeof obj.data.vip !== 'object') obj.data.vip = {};
        obj.data.vip.type = 2;
        obj.data.vip.status = 1;
        obj.data.vip.vip_pay_type = 1;
        if (!obj.data.vip.due_date || obj.data.vip.due_date < 4070880000000) {
          obj.data.vip.due_date = 4070880000000;
        }
        changed = true;
      }
      return { obj: obj, changed: changed };
    }

    // 5) 首页推荐流去广告
    if (/\/x\/v2\/feed\/index/.test(url)) {
      if (obj.data && Array.isArray(obj.data.items)) {
        const nextItems = obj.data.items.filter(function (it) { return !isAdFeedItem(it); });
        if (nextItems.length !== obj.data.items.length) {
          obj.data.items = nextItems;
          changed = true;
        }
      }
      return { obj: obj, changed: changed };
    }

    // 6) 去除强制全局活动皮肤（保留用户自己的装扮 user_equip）
    if (/\/x\/resource\/show\/skin/.test(url)) {
      if (obj.data && obj.data.common_equip) {
        delete obj.data.common_equip;
        changed = true;
      }
      return { obj: obj, changed: changed };
    }

    // 7) 热搜发现去广告项
    if (/\/x\/v2\/search\/square/.test(url)) {
      if (Array.isArray(obj.data)) {
        const next = obj.data.filter(function (b) {
          if (!b) return false;
          const t = String(b.type || '').toLowerCase();
          return t !== 'ad' && t !== 'game';
        });
        if (next.length !== obj.data.length) { obj.data = next; changed = true; }
      }
      return { obj: obj, changed: changed };
    }

    // 8) 追番 / 影视页去广告模块
    if (/\/pgc\/page\/(bangumi|cinema\/tab)/.test(url)) {
      const modules = (obj.result && obj.result.modules) || (obj.data && obj.data.modules);
      if (Array.isArray(modules)) {
        for (const mod of modules) {
          if (mod && Array.isArray(mod.items)) {
            const nextItems = mod.items.filter(function (it) {
              return it && !it.is_ad && !(it.report && it.report.ad_cb);
            });
            if (nextItems.length !== mod.items.length) {
              mod.items = nextItems;
              changed = true;
            }
          }
        }
      }
      return { obj: obj, changed: changed };
    }

    // 9) 直播间去推广挂件
    if (/\/xlive\/app-room\/v1\/index\/getInfoByRoom/.test(url)) {
      if (obj.data) {
        for (const k of ['activity_banner_info', 'shopping_info']) {
          if (obj.data[k]) { obj.data[k] = null; changed = true; }
        }
      }
      return { obj: obj, changed: changed };
    }

    // 10) 动态流去广告
    if (/\/dynamic_svr\/v1\/dynamic_svr\/dynamic_(history|new)/.test(url)) {
      if (obj.data && Array.isArray(obj.data.cards)) {
        const nextCards = obj.data.cards.filter(function (c) {
          if (!c) return false;
          if (c.extra && c.extra.is_ad) return false;
          if (c.desc && c.desc.type === 256) return false;
          return true;
        });
        if (nextCards.length !== obj.data.cards.length) {
          obj.data.cards = nextCards;
          changed = true;
        }
      }
      return { obj: obj, changed: changed };
    }

    return { obj: obj, changed: changed };
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { cleanJsonByUrl: cleanJsonByUrl, isMallEntry: isMallEntry, isAdFeedItem: isAdFeedItem };
    return;
  }

  try {
    if (typeof $response !== 'undefined' && $response && typeof $response.body === 'string' && $response.body.length > 1) {
      const url = (typeof $request !== 'undefined' && $request && $request.url) ? String($request.url) : '';
      const parsed = JSON.parse($response.body);
      const res = cleanJsonByUrl(url, parsed);
      if (res.changed) {
        $done({ body: JSON.stringify(res.obj) });
        return;
      }
    }
  } catch (e) { /* pass through safely */ }
  if (typeof $done === 'function') $done({});
})();
