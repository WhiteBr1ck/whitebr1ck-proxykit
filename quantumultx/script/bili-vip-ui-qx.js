/*
 * Quantumult X · B 站 App 高画质 UI 防弹窗（仅配合 bili-trial-only.conf 使用）
 * 在 /x/v2/account/myinfo 与 /x/v2/account/mine 中标记客户端 VIP 状态，
 * 防止点击 1080P+ / 1080P60 / 4K / HDR 时在发 PlayViewUnite 之前直接弹大会员框。
 */
(function () {
  'use strict';

  function patchVipUi(url, obj) {
    if (!obj || typeof obj !== 'object' || !obj.data || typeof obj.data !== 'object') {
      return { obj: obj, changed: false };
    }
    if (!/\/x\/v2\/account\/(myinfo|mine)/.test(url)) {
      return { obj: obj, changed: false };
    }
    if (/\/x\/v2\/account\/mine/.test(url)) {
      obj.data.vip_type = 2;
    }
    if (!obj.data.vip || typeof obj.data.vip !== 'object') obj.data.vip = {};
    obj.data.vip.type = 2;
    obj.data.vip.status = 1;
    obj.data.vip.vip_pay_type = 1;
    if (!obj.data.vip.due_date || obj.data.vip.due_date < 4070880000000) {
      obj.data.vip.due_date = 4070880000000;
    }
    return { obj: obj, changed: true };
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { patchVipUi: patchVipUi };
    return;
  }

  try {
    if (typeof $response !== 'undefined' && $response && typeof $response.body === 'string' && $response.body.length > 1) {
      const url = (typeof $request !== 'undefined' && $request && $request.url) ? String($request.url) : '';
      const res = patchVipUi(url, JSON.parse($response.body));
      if (res.changed) {
        $done({ body: JSON.stringify(res.obj) });
        return;
      }
    }
  } catch (e) { /* pass through safely */ }
  if (typeof $done === 'function') $done({});
})();
