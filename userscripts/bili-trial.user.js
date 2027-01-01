// ==UserScript==
// @name         bili试用
// @namespace    https://github.com/WhiteBr1ck/whitebr1ck-proxykit
// @version      2.3.0
// @description  B站网页端试用画质助手
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/WhiteBr1ck/whitebr1ck-proxykit/main/userscripts/bili-trial.user.js
// @downloadURL  https://raw.githubusercontent.com/WhiteBr1ck/whitebr1ck-proxykit/main/userscripts/bili-trial.user.js
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/festival/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      grpc.biliapi.net
// @connect      biliapi.net
// @connect      bilibili.com
// @connect      bilivideo.com
// @connect      bilivideo.cn
// @connect      bilivideo.net
// @connect      hdslb.com
// @connect      akamaized.net
// @connect      solseed.cn
// @connect      szbdyd.com
// @connect      alicdn.com
// @connect      myqcloud.com
// @connect      qcloudcdn.com
// @connect      cdnhwc1.com
// @connect      cdnhwc2.com
// @connect      kunlunca.com
// @connect      baishancdnx.cn
// @connect      bytecdn.cn
// @connect      ourdvs.com
// @connect      bsclink.cn
// @connect      wscdns.com
// @connect      ovscdns.com
// ==/UserScript==

(function () {
  'use strict';

  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (win.__biliTrial60fpsUserscript) return;
  win.__biliTrial60fpsUserscript = true;

  /* ======================= 模块加载（私有作用域） ======================= */
  const _mods = {};
  (function (globalThis) {
    /*
     * 哔哩哔哩 · 试看60帧 —— 核心逻辑（纯函数，可在浏览器 MAIN world 与 Node 测试中复用）
     *
     * 依据（对 2027-01 B 站网页播放器 bundle 与线上接口的实测）：
     *  - 取流接口：api.bilibili.com/x/player/wbi/playurl（UGC，需 WBI 签名）
     *              api.bilibili.com/pgc/player/web/v2/playurl（番剧/影视）
     *              api.bilibili.com/pugv/player/web/playurl（付费课程）
     *  - 清晰度 ID：720P60=74，1080P=80，1080P+=112，1080P60=116，4K=120，HDR=125，杜比视界=126，8K=127。
     *  - 官方试用通道：请求参数 try_look=1；服务端按账号/视频决定是否下发试用流，并在响应里给出
     *    view_info.qn_trial_info（trial_able / remaining_times / start / time_length）。
     *  - 前端锁定标记：support_formats[].limit_watch_reason / can_watch_qn_reason；
     *                  番剧视频的 video_info.is_preview；view_info 下的试看/付费提示字段。
     *
     * 本模块只做两件事：
     *  1) 改写请求（目标 qn、try_look=1、fnval 补全 DASH/4K 位、fourk=1），并用缓存的 WBI 密钥重新签名；
     *  2) 清理响应里的前端限制标记。不伪造视频流，不改变服务端实际下发的清晰度。
     */
    (function (root, factory) {
      'use strict';
      const api = factory();
      if (typeof module === 'object' && module.exports) module.exports = api;
      if (root) root.BiliTrialCore = api;
    })(typeof globalThis !== 'undefined' ? globalThis : this, function () {
      'use strict';
    
      /* ======================= MD5 ======================= */
    
      const MD5_S = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
      ];
      const MD5_K = (function () {
        const k = new Uint32Array(64);
        for (let i = 0; i < 64; i++) k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
        return k;
      })();
    
      function utf8Bytes(str) {
        if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
        // Node / 极老环境兜底
        const out = [];
        for (let i = 0; i < str.length; i++) {
          let c = str.charCodeAt(i);
          if (c < 0x80) out.push(c);
          else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
          else if (c >= 0xd800 && c < 0xdc00) {
            const c2 = str.charCodeAt(++i);
            c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
            out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
          } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        }
        return Uint8Array.from(out);
      }
    
      /** 标准 MD5，输入按 UTF-8 编码，返回 32 位小写十六进制。 */
      function md5(input) {
        const bytes = utf8Bytes(String(input));
        const bitLen = bytes.length * 8;
        const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6;
        const buf = new Uint8Array(paddedLen);
        buf.set(bytes);
        buf[bytes.length] = 0x80;
        // 64 位长度（小端）。JS 精确整数上限 2^53，足够。
        const dv = new DataView(buf.buffer);
        dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
        dv.setUint32(paddedLen - 4, Math.floor(bitLen / 4294967296), true);
    
        let a0 = 0x67452301 >>> 0, b0 = 0xefcdab89 >>> 0, c0 = 0x98badcfe >>> 0, d0 = 0x10325476 >>> 0;
        const M = new Uint32Array(16);
        for (let off = 0; off < paddedLen; off += 64) {
          for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
          let A = a0, B = b0, C = c0, D = d0;
          for (let i = 0; i < 64; i++) {
            let F, g;
            if (i < 16) { F = (B & C) | (~B & D); g = i; }
            else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
            else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
            else { F = C ^ (B | ~D); g = (7 * i) & 15; }
            const tmp = D;
            D = C; C = B;
            const sum = (A + F + MD5_K[i] + M[g]) >>> 0;
            B = (B + ((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i])))) >>> 0;
            A = tmp;
          }
          a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
        }
        const out = new Uint8Array(16);
        const odv = new DataView(out.buffer);
        odv.setUint32(0, a0, true); odv.setUint32(4, b0, true); odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
        let hex = '';
        for (let i = 0; i < 16; i++) hex += out[i].toString(16).padStart(2, '0');
        return hex;
      }
    
      /* ======================= WBI 签名 ======================= */
    
      // WBI 混淆表（公开算法，来自 bilibili-API-collect）
      const MIXIN_KEY_ENC_TAB = [
        46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
        27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
        37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
        22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
      ];
    
      /** 由 nav.wbi_img 的 img_key+sub_key（去扩展名后拼接）得到 32 位 mixin key。 */
      function mixinKey(raw) {
        const src = String(raw || '');
        let out = '';
        for (let i = 0; i < MIXIN_KEY_ENC_TAB.length; i++) out += src.charAt(MIXIN_KEY_ENC_TAB[i]);
        return out.slice(0, 32);
      }
    
      /**
       * 对 URLSearchParams 做标准 WBI 签名，返回最终 query（不含 '?'）。
       * 会就地写入 wts、移除旧 w_rid。参与签名的值先剔除 !'()* 字符。
       */
      function signWbi(params, key, nowSec) {
        const wts = String(nowSec || Math.floor(Date.now() / 1000));
        params.set('wts', wts);
        params.delete('w_rid');
        const entries = [];
        for (const pair of params.entries()) entries.push([pair[0], pair[1]]);
        entries.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
        const query = entries.map(function (kv) {
          return encodeURIComponent(kv[0]) + '=' + encodeURIComponent(String(kv[1]).replace(/[!'()*]/g, ''));
        }).join('&');
        const w_rid = md5(query + key);
        params.set('w_rid', w_rid);
        return query + '&w_rid=' + w_rid;
      }
    
      /* ======================= URL 识别 ======================= */
    
      /**
       * 判断是否为目标取流接口。
       * @returns {null | {kind: string, isWbi: boolean, path: string}}
       */
      function matchPlayUrl(rawUrl, base) {
        let u;
        try { u = new URL(rawUrl, base || 'https://www.bilibili.com'); } catch (e) { return null; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        const host = u.hostname.toLowerCase();
        if (host !== 'api.bilibili.com' && !host.endsWith('.bilibili.com')) return null;
        const p = u.pathname;
        if (!/\/playurl$/.test(p)) return null;
        let kind = null, isWbi = false;
        if (/\/x\/player\/wbi\/playurl$/.test(p)) { kind = 'ugc'; isWbi = true; }
        else if (/\/x\/player\/playurl$/.test(p)) { kind = 'ugc-legacy'; }
        else if (/\/pgc\/player\/web\/v2\/playurl$/.test(p)) { kind = 'pgc'; }
        else if (/\/pgc\/player\/web\/playurl$/.test(p)) { kind = 'pgc-v1'; }
        else if (/\/pugv\/player\/web\/playurl$/.test(p)) { kind = 'pugv'; }
        else return null;
        return { kind: kind, isWbi: isWbi, path: p };
      }
    
      /* ======================= 请求改写 ======================= */
    
      const FULL_FNVAL = 16 | 64 | 128 | 256 | 512 | 1024 | 2048; // DASH | HDR | 4K | 杜比音频 | 杜比视界 | 8K | AV1 = 4048
    
      const QUALITY_NAMES = {
        6: '240P', 16: '360P', 32: '480P', 64: '720P', 74: '720P60', 80: '1080P',
        112: '1080P+', 116: '1080P60', 120: '4K', 125: 'HDR', 126: '杜比视界', 127: '8K'
      };
    
      function qualityName(qn) {
        return QUALITY_NAMES[qn] || (qn ? ('qn' + qn) : '—');
      }
    
      /**
       * 改写一次取流请求。
       * @param {string} rawUrl 原始 URL
       * @param {object} cfg { enabled, minQn, forceTrial }
       * @param {object} opts { mixinKey, nowSec, base }
       * @returns {{url:string, applied:boolean, kind:string|null, originalQn:number, requestedQn:number, reason?:string}}
       */
      function rewritePlayUrl(rawUrl, cfg, opts) {
        const pass = { url: rawUrl, applied: false, kind: null, originalQn: 0, requestedQn: 0 };
        if (!cfg || !cfg.enabled) { pass.reason = 'disabled'; return pass; }
        const m = matchPlayUrl(rawUrl, opts && opts.base);
        if (!m) { pass.reason = 'not-playurl'; return pass; }
        pass.kind = m.kind;
        let u;
        try { u = new URL(rawUrl, (opts && opts.base) || 'https://www.bilibili.com'); } catch (e) { pass.reason = 'bad-url'; return pass; }
        const p = u.searchParams;
        const originalQn = parseInt(p.get('qn') || '0', 10) || 0;
        pass.originalQn = originalQn;
        const minQn = Number(cfg.minQn) || 0;
        const targetQn = Math.max(originalQn, minQn);
        let changed = false;
    
        if (targetQn !== originalQn || !p.has('qn')) { p.set('qn', String(targetQn)); changed = true; }
        if (cfg.forceTrial) { if (p.get('try_look') !== '1') { p.set('try_look', '1'); changed = true; } }
    
        // 目标画质高于 1080P（或显式提升了会员档）时补齐 DASH/4K 能力位，避免只拿到 durl(flv)。
        if (targetQn > 80 || minQn > 80) {
          const fnval = parseInt(p.get('fnval') || '0', 10) || 0;
          const want = fnval | FULL_FNVAL;
          if (want !== fnval || !p.has('fnval')) { p.set('fnval', String(want)); changed = true; }
          if (p.get('fourk') !== '1') { p.set('fourk', '1'); changed = true; }
          if (!p.has('fnver')) p.set('fnver', '0');
        }
    
        if (!changed) { pass.reason = 'no-change'; return pass; }
    
        if (m.isWbi) {
          // 任何参数变化都会让原 w_rid 失效：用 WBI 密钥重新签名。无密钥时放弃改写（不影响正常播放）。
          const key = opts && opts.mixinKey;
          if (!key) { pass.reason = 'no-wbi-key'; return pass; }
          const signed = signWbi(p, key, opts && opts.nowSec);
          pass.url = u.origin + u.pathname + '?' + signed;
          pass.applied = true;
          pass.requestedQn = targetQn;
          return pass;
        }
    
        pass.url = u.toString();
        pass.applied = true;
        pass.requestedQn = targetQn;
        return pass;
      }
    
      /* ======================= 响应清理 ======================= */
    
      /**
       * 清理一次 playurl 响应中的前端限制标记（就地修改传入对象）。
       * 不修改 dash / durl 媒体地址，不改动 quality 实值。
       * 兼容外层 { code, data }（UGC / pugv）与 { code, result }（PGC）。
       * @returns {{json:object, stats:object}}
       */
      function sanitizePlayUrlJson(json, cfg) {
        const stats = {
          changed: false, kind: '', quality: null, dashMax: null, dashIds: [],
          trialAble: null, previewBefore: null, previewAfter: null
        };
        if (!json || typeof json !== 'object' || !cfg || !cfg.enabled) return { json: json, stats: stats };
        const body = (json.data && typeof json.data === 'object') ? json.data
          : (json.result && typeof json.result === 'object') ? json.result : null;
        if (!body) return { json: json, stats: stats };
        stats.kind = json.data ? 'ugc' : 'pgc';
    
        const stripLocks = cfg.stripLocks !== false;
        const stripPreview = cfg.stripPreview !== false;
        const stripTrialUi = cfg.stripTrialUi !== false;
    
        // 1) 画质列表上的“需大会员 / 受限”标记
        function unlockFormats(list) {
          if (!Array.isArray(list)) return;
          for (const f of list) {
            if (!f || typeof f !== 'object') continue;
            if (stripLocks) {
              if ('limit_watch_reason' in f && f.limit_watch_reason) { f.limit_watch_reason = 0; stats.changed = true; }
              if ('can_watch_qn_reason' in f && f.can_watch_qn_reason) { f.can_watch_qn_reason = 0; stats.changed = true; }
            }
          }
        }
        unlockFormats(body.support_formats);
    
        const vinfo = (body.video_info && typeof body.video_info === 'object') ? body.video_info : null;
        if (vinfo) {
          unlockFormats(vinfo.support_formats);
          stats.quality = vinfo.quality != null ? vinfo.quality : stats.quality;
          if ('is_preview' in vinfo) {
            stats.previewBefore = vinfo.is_preview;
            if (stripPreview && vinfo.is_preview) { vinfo.is_preview = 0; stats.changed = true; }
            stats.previewAfter = vinfo.is_preview;
          }
          if (stripPreview) {
            if ('vip_status' in vinfo && vinfo.vip_status !== 1) { vinfo.vip_status = 1; stats.changed = true; }
            if ('can_watch_reason' in vinfo && vinfo.can_watch_reason) { vinfo.can_watch_reason = 0; stats.changed = true; }
          }
        } else if (body.quality != null) {
          stats.quality = body.quality;
        }
    
        // 2) 播放器 UI 的试看 / 付费提示（view_info）
        const view = body.view_info;
        if (view && typeof view === 'object') {
          if (view.qn_trial_info && typeof view.qn_trial_info === 'object') {
            stats.trialAble = !!view.qn_trial_info.trial_able;
            if (stripTrialUi) {
              view.qn_trial_info.trial_able = false;
              if ('remaining_times' in view.qn_trial_info) view.qn_trial_info.remaining_times = 0;
              stats.changed = true;
            }
          }
          if (stripTrialUi) {
            if (view.ai_repair_qn_trial_info) { delete view.ai_repair_qn_trial_info; stats.changed = true; }
            if (view.strategy_trial_info && typeof view.strategy_trial_info === 'object' && view.strategy_trial_info.enabled) {
              view.strategy_trial_info.enabled = false; stats.changed = true;
            }
          }
          if (stripPreview) {
            for (const k of ['end_page', 'pay_tip', 'open_prompt_bar', 'high_definition_trial_info']) {
              if (view[k]) { delete view[k]; stats.changed = true; }
            }
          }
        }
    
        // 3) 番剧业务信息里的会员状态（仅影响前端 UI 判断）
        const bi = body.play_view_business_info;
        if (bi && typeof bi === 'object' && bi.user_status && typeof bi.user_status === 'object') {
          const vip = bi.user_status.vip_info;
          if (vip && typeof vip === 'object' && stripPreview) {
            if ('status' in vip && vip.status !== 1) { vip.status = 1; stats.changed = true; }
            if ('real_vip' in vip) { vip.real_vip = true; stats.changed = true; }
          }
        }
    
        // 4) 统计：实际下发的最高清晰度（dash 视频轨 id 最大值）
        const dash = (vinfo && vinfo.dash) || body.dash || null;
        if (dash && Array.isArray(dash.video)) {
          const ids = [];
          for (const v of dash.video) {
            if (v && v.id != null && ids.indexOf(v.id) === -1) ids.push(v.id);
          }
          ids.sort(function (a, b) { return b - a; });
          stats.dashIds = ids;
          stats.dashMax = ids.length ? ids[0] : null;
        }
        return { json: json, stats: stats };
      }
    
      return {
        FULL_FNVAL: FULL_FNVAL,
        QUALITY_NAMES: QUALITY_NAMES,
        md5: md5,
        mixinKey: mixinKey,
        signWbi: signWbi,
        matchPlayUrl: matchPlayUrl,
        rewritePlayUrl: rewritePlayUrl,
        sanitizePlayUrlJson: sanitizePlayUrlJson,
        qualityName: qualityName
      };
    });
  })(_mods);

  (function (globalThis) {
    /*
     * 极简 protobuf wire 编解码 + B 站 gRPC PlayViewUnite 试用通道（纯函数，浏览器 SW 与 Node 通用）。
     *
     * 背景（来自对用户手机端 APK 的实际核对）：
     *  - 手机安装的是 B 站 Android 7.49.0 + BiliRoamingX(ReVanced) 补丁；
     *  - 补丁在 gRPC PlayViewUnite 请求的 VideoVod 里写入字段 11 isNeedTrial = true，
     *    命中服务端试用通道；网页 REST 接口（wbi/playurl）没有该参数，只能走 gRPC。
     *  - 网关：https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite
     *  - 鉴权：请求头 authorization: identify_v1 <app access_key>（app 登录态，不是网页 Cookie）。
     */
    (function (root, factory) {
      'use strict';
      const api = factory();
      if (typeof module === 'object' && module.exports) module.exports = api;
      if (root) root.BiliTrialGrpc = api;
    })(typeof globalThis !== 'undefined' ? globalThis : this, function () {
      'use strict';
    
      /* ---------------- varint / writer ---------------- */
    
      function varintBytes(value) {
        let v = BigInt(value);
        if (v < 0n) v = BigInt.asUintN(64, v);
        const out = [];
        while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
        out.push(Number(v));
        return Uint8Array.from(out);
      }
    
      function concat(parts) {
        let len = 0;
        for (const p of parts) len += p.length;
        const out = new Uint8Array(len);
        let at = 0;
        for (const p of parts) { out.set(p, at); at += p.length; }
        return out;
      }
    
      function utf8Encode(s) {
        if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(s));
        return Uint8Array.from(Buffer.from(String(s), 'utf8'));
      }
    
      function fieldVarint(num, value) {
        return concat([varintBytes((num << 3) | 0), varintBytes(value)]);
      }
    
      function fieldString(num, s) {
        const b = utf8Encode(s);
        return concat([varintBytes((num << 3) | 2), varintBytes(b.length), b]);
      }
    
      function fieldBytes(num, bytes) {
        return concat([varintBytes((num << 3) | 2), varintBytes(bytes.length), bytes]);
      }
    
      /* ---------------- reader ---------------- */
    
      function readVarint(buf, pos) {
        let result = 0n, shift = 0n, b;
        do {
          if (pos >= buf.length) throw new Error('varint eof');
          b = buf[pos++];
          result |= BigInt(b & 0x7f) << shift;
          shift += 7n;
          if (shift > 70n) throw new Error('varint too long');
        } while (b & 0x80);
        return [result, pos];
      }
    
      /** 解出一层字段：{ [fieldNumber]: [{wire, value}] }；wire=2 的 value 是 Uint8Array。 */
      function decodeFields(buf) {
        const out = {};
        let pos = 0;
        while (pos < buf.length) {
          let tag; [tag, pos] = readVarint(buf, pos);
          tag = Number(tag);
          const fn = tag >> 3, wire = tag & 7;
          let value;
          if (wire === 0) { let v; [v, pos] = readVarint(buf, pos); value = Number(v); }
          else if (wire === 1) { value = buf.slice(pos, pos + 8); pos += 8; }
          else if (wire === 2) { let len; [len, pos] = readVarint(buf, pos); const n = Number(len); value = buf.slice(pos, pos + n); pos += n; }
          else if (wire === 5) { value = buf.slice(pos, pos + 4); pos += 4; }
          else throw new Error('unsupported wire ' + wire + ' at ' + pos);
          (out[fn] = out[fn] || []).push({ wire, value });
        }
        return out;
      }
    
      function first(o, k) { return (o[k] && o[k][0]) ? o[k][0].value : undefined; }
      function utf8Decode(bytes) {
        if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
        return Buffer.from(bytes).toString('utf8');
      }
      function base64(bytes) {
        if (typeof btoa === 'function') {
          let s = ''; for (const b of bytes) s += String.fromCharCode(b);
          return btoa(s);
        }
        return Buffer.from(bytes).toString('base64');
      }
    
      /* ---------------- gRPC 帧 ---------------- */
    
      function grpcFrame(message) {
        const len = message.length;
        const head = new Uint8Array([0, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255]);
        return concat([head, message]);
      }
    
      function grpcFrames(body) {
        const frames = []; let pos = 0;
        while (pos + 5 <= body.length) {
          const flag = body[pos];
          const len = ((body[pos + 1] << 24) | (body[pos + 2] << 16) | (body[pos + 3] << 8) | body[pos + 4]) >>> 0;
          pos += 5;
          frames.push({ flag: flag, data: body.slice(pos, pos + len) });
          pos += len;
        }
        return frames;
      }
    
      /* ---------------- B 站 gRPC 请求构造 ---------------- */
    
      // 与 BiliRoamingX 的 Client.Pink 一致：android / appId 1 / 版本 7.76.0（客户端版本由服务端识别）
      const APP = { mobiApp: 'android', appId: 1, verCode: 7760700, verName: '7.76.0' };
    
      /**
       * 构造 PlayViewUnite 请求体（未加 gRPC 帧头）。
       * @param {{aid:number|string|bigint, cid:number|string|bigint, bvid?:string, qn?:number, fnval?:number, fnver?:number, fourk?:boolean, preferCodec?:number, isNeedTrial?:boolean}} p
       */
      function buildPlayViewUniteRequest(p) {
        const qn = Number(p.qn) || 0;
        const fnval = p.fnval != null ? Number(p.fnval) : 4048;
        const fnver = p.fnver != null ? Number(p.fnver) : 0;
        const fourk = p.fourk !== false;
        // VideoVod: aid=1 cid=2 qn=3 fnver=4 fnval=5 download=6 forceHost=7 fourk=8 preferCodec=9 isNeedTrial=11
        const vodParts = [
          fieldVarint(1, p.aid || 0),
          fieldVarint(2, p.cid || 0),
          fieldVarint(3, qn),
          fieldVarint(4, fnver),
          fieldVarint(5, fnval),
          fieldVarint(7, 0)
        ];
        if (fourk) vodParts.push(fieldVarint(8, 1));
        if (p.preferCodec) vodParts.push(fieldVarint(9, p.preferCodec));
        if (p.isNeedTrial) vodParts.push(fieldVarint(11, 1));
        const vod = concat(vodParts);
        // PlayViewUniteReq: vod=1, spmid=2, from_spmid=3, extra_content=4, bvid=5
        const reqParts = [fieldBytes(1, vod)];
        if (p.bvid) reqParts.push(fieldString(5, p.bvid));
        return concat(reqParts);
      }
    
      /** 构造请求头（含鉴权与元数据）。buvid 为浏览器已有设备 ID。 */
      function buildHeaders(opts) {
        const buvid = (opts && opts.buvid) || '';
        const accessKey = (opts && opts.accessKey) || '';
        // Metadata: accessKey=1, mobiApp=2, device=3, build=4, channel=5, buvid=6, platform=7
        const metaParts = [];
        if (accessKey) metaParts.push(fieldString(1, accessKey));
        metaParts.push(fieldString(2, APP.mobiApp), fieldString(3, ''), fieldVarint(4, APP.verCode),
          fieldString(5, 'master'), fieldString(6, buvid), fieldString(7, 'android'));
        const metadata = concat(metaParts);
        // Device: appId=1, build=2, buvid=3, mobiApp=4, platform=5, device=6, channel=7, brand=8, model=9, osver=10, versionName=13
        const device = concat([
          fieldVarint(1, APP.appId), fieldVarint(2, APP.verCode), fieldString(3, buvid),
          fieldString(4, APP.mobiApp), fieldString(5, 'android'), fieldString(6, ''),
          fieldString(7, 'master'), fieldString(8, 'Xiaomi'), fieldString(9, '23013RK75C'),
          fieldString(10, '14'), fieldString(13, APP.verName)
        ]);
        const headers = {
          'content-type': 'application/grpc',
          'te': 'trailers',
          'x-bili-metadata-bin': base64(metadata),
          'x-bili-device-bin': base64(device)
        };
        if (accessKey) headers['authorization'] = 'identify_v1 ' + accessKey;
        // 试用补丁会把网络类型改成 WIFI（Network.type=1）
        headers['x-bili-network-bin'] = base64(Uint8Array.from([0x08, 0x01]));
        return headers;
      }
    
      /* ---------------- 响应解析 ---------------- */
    
      /**
       * 解析 PlayViewUniteReply（第一帧 protobuf）。
       * 只取播放需要的字段：vodInfo 的 quality/timelength/streamList(streamInfo+dashVideo)，
       * 以及 qnTrialInfo、playArc 的时长信息。
       */
      function parsePlayViewUniteReply(messageBytes) {
        const top = decodeFields(messageBytes);
        const out = { vod: null, qnTrialInfo: null, playArc: null, hasSupplement: !!top[5] };
        const vodBytes = first(top, 1);
        if (vodBytes) {
          const vo = decodeFields(vodBytes);
          const streams = [];
          for (const ent of (vo[5] || [])) {
            let so; try { so = decodeFields(ent.value); } catch (e) { continue; }
            const siBytes = first(so, 1); const dvBytes = first(so, 2);
            if (!siBytes) continue;
            const si = decodeFields(siBytes);
            const streamInfo = {
              quality: first(si, 1) || 0, format: first(si, 2) ? utf8Decode(first(si, 2)) : '',
              description: first(si, 3) ? utf8Decode(first(si, 3)) : '', errCode: first(si, 4) || 0,
              limit: first(si, 5) || 0, needVip: !!(first(si, 6) || 0), needLogin: !!(first(si, 7) || 0),
              intact: !!(first(si, 8) || 0), noRexcode: !!(first(si, 9) || 0), attribute: first(si, 10) || 0,
              newDescription: first(si, 11) ? utf8Decode(first(si, 11)) : '', displayDesc: first(si, 12) ? utf8Decode(first(si, 12)) : '',
              superscript: first(si, 13) ? utf8Decode(first(si, 13)) : '', vipFree: !!(first(si, 14) || 0),
              subtitle: first(si, 15) ? utf8Decode(first(si, 15)) : '', scheme: first(si, 16) ? utf8Decode(first(si, 16)) : '',
              supportDrm: !!(first(si, 17) || 0)
            };
            let dashVideo = null;
            if (dvBytes) {
              const dv = decodeFields(dvBytes);
              dashVideo = {
                baseUrl: first(dv, 1) ? utf8Decode(first(dv, 1)) : '',
                backupUrl: (dv[2] || []).map(x => utf8Decode(x.value)),
                bandwidth: first(dv, 3) || 0, codecid: first(dv, 4) || 0,
                md5: first(dv, 5) ? utf8Decode(first(dv, 5)) : '', size: first(dv, 6) || 0,
                audioId: first(dv, 7) || 0, noRexcode: !!(first(dv, 8) || 0),
                frameRate: first(dv, 9) ? utf8Decode(first(dv, 9)) : '', width: first(dv, 10) || 0,
                height: first(dv, 11) || 0, widevinePssh: first(dv, 12) ? utf8Decode(first(dv, 12)) : ''
              };
            }
            streams.push({ streamInfo: streamInfo, dashVideo: dashVideo });
          }
          // 音频轨 DashItem（VodInfo 字段 6）：id=1 baseUrl=2 backupUrl=3 bandwidth=4 codecid=5 md5=6 size=7
          const audio = [];
          for (const ent of (vo[6] || [])) {
            let ao; try { ao = decodeFields(ent.value); } catch (e) { continue; }
            audio.push({
              id: first(ao, 1) || 0,
              baseUrl: first(ao, 2) ? utf8Decode(first(ao, 2)) : '',
              backupUrl: (ao[3] || []).map(function (x) { return utf8Decode(x.value); }),
              bandwidth: first(ao, 4) || 0,
              codecid: first(ao, 5) || 0,
              md5: first(ao, 6) ? utf8Decode(first(ao, 6)) : '',
              size: first(ao, 7) || 0,
              frameRate: first(ao, 8) ? utf8Decode(first(ao, 8)) : '',
              widevinePssh: first(ao, 9) ? utf8Decode(first(ao, 9)) : ''
            });
          }
          out.vod = {
            quality: first(vo, 1) || 0,
            format: first(vo, 2) ? utf8Decode(first(vo, 2)) : '',
            timelength: first(vo, 3) || 0,
            videoCodecid: first(vo, 4) || 0,
            streamList: streams,
            audio: audio
          };
        }
        if (top[7]) {
          const t = decodeFields(first(top, 7));
          out.qnTrialInfo = {
            trialAble: !!(first(t, 1) || 0), remainingTimes: first(t, 2) || 0, start: first(t, 3) || 0,
            timeLength: first(t, 4) || 0, trialQualityType: first(t, 9) || 0
          };
        }
        if (top[6]) {
          const a = decodeFields(first(top, 6));
          out.playArc = {
            aid: first(a, 2) || 0, cid: first(a, 3) || 0, videoType: first(a, 1) || 0,
            isPreview: !!(first(a, 9) || 0), watchTimeLength: first(a, 10) || 0,
            durationMs: first(a, 11) || 0, duration: first(a, 8) || 0
          };
        }
        return out;
      }
    
      /** 解析 gRPC 响应体：取第一帧并解析；无帧返回 null。 */
      function parseGrpcResponse(bodyBytes) {
        const frames = grpcFrames(bodyBytes);
        if (!frames.length) return null;
        return parsePlayViewUniteReply(frames[0].data);
      }
    
      /* ---------------- 转成网页播放器可吃的数据 ---------------- */
    
      /* ---------------- fMP4 头部解析（推导 SegmentBase）---------------- */
    
      function utf8BytesDecode(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        return s;
      }
    
      /**
       * 解析 fMP4 前若干 KB：ftyp + moov + sidx 的字节范围。
       * 返回 { initialization: '0-933', index_range: '934-1669' }（网页 dash 的 segment_base 形状）。
       * 说明：sidx 在长视频/多码率流里可能很大（几十 KB），只要盒子头已完整读到，
       * 就按其声明的 size 计算范围，不必等整个索引体下载完。
       */
      function parseFmp4SegmentBase(bytes) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const boxes = [];
        let p = 0;
        while (p + 8 <= bytes.length) {
          let size = view.getUint32(p);
          const type = utf8BytesDecode(bytes.subarray(p + 4, p + 8));
          let hdr = 8;
          if (size === 1) { size = Number(view.getBigUint64(p + 8)); hdr = 16; }
          else if (size === 0) { size = bytes.length - p; }
          if (size < hdr) break;
          // 盒子头已读到且 size 合理：即使盒体超出当前缓冲区，也按声明长度记录范围
          boxes.push({ type: type, start: p, end: p + size - 1, complete: p + size <= bytes.length });
          if (p + size > bytes.length) break;
          p += size;
        }
        const moov = boxes.find(function (b) { return b.type === 'moov' && b.complete; });
        const sidx = boxes.find(function (b) { return b.type === 'sidx'; });
        if (!moov || !sidx) return null;
        return { initialization: '0-' + moov.end, index_range: sidx.start + '-' + sidx.end };
      }
    
      function httpsify(u) {
        return typeof u === 'string' ? u.replace(/^http:\/\//, 'https://') : u;
      }
    
      /** 是否 B 站官方视频 CDN 域名（有 CORS 头、https 可用，且扩展的 DNR/host 权限已覆盖）。 */
      function isBiliVideoUrl(u) {
        try {
          const h = new URL(u).hostname.toLowerCase();
          return h === 'bilivideo.com' || h.endsWith('.bilivideo.com') || h.endsWith('.bilivideo.cn');
        } catch (e) { return false; }
      }
    
      /**
       * 给网页播放器挑选可用的 CDN 地址：gRPC 返回的主地址可能是 solseed.cn / 裸 IP:8000 等
       * 不支持 https+CORS 的第三方节点，网页 MSE 取流会 403/跨域失败；同一条流的备用地址里
       * 通常有官方 bilivideo.com 节点，优先放到 baseUrl。
       */
      function orderStreamUrls(primary, backups) {
        const list = [];
        const seen = new Set();
        for (const u of [primary].concat(backups || [])) {
          if (typeof u !== 'string' || !u) continue;
          const s = httpsify(u);
          if (!seen.has(s)) { seen.add(s); list.push(s); }
        }
        const official = list.filter(isBiliVideoUrl);
        const others = list.filter(function (u) { return !isBiliVideoUrl(u); });
        return official.concat(others);
      }
    
      /**
       * 把 gRPC 解析结果转成网页 `__playinfo__.data` 的形状（只含关键字段），
       * 便于注入层把试用流合并进页面已有 playinfo / playurl 响应。
       * @param parsed parsePlayViewUniteReply 的结果
       * @param ranges 可选 { video: { [quality]: {initialization, index_range} }, audio: { [id]: {...} } }
       *               每路流的 fMP4 头范围；缺省时该路不写 segment_base（网页播放器必需，必须提供）
       */
      function toWebPlayInfo(parsed, ranges) {
        if (!parsed || !parsed.vod) return null;
        const streams = parsed.vod.streamList || [];
        const vr = (ranges && ranges.video) || {};
        const ar = (ranges && ranges.audio) || {};
        const videos = [];
        for (const s of streams) {
          if (!s.dashVideo || !s.dashVideo.baseUrl) continue;
          const si = s.streamInfo;
          const seg = vr[si.quality] || null;
          const urls = orderStreamUrls(s.dashVideo.baseUrl, s.dashVideo.backupUrl);
          const item = {
            id: si.quality, baseUrl: urls[0] || '', base_url: urls[0] || '',
            backupUrl: urls.slice(1), backup_url: urls.slice(1),
            bandwidth: s.dashVideo.bandwidth, mimeType: 'video/mp4', mime_type: 'video/mp4',
            codecs: codecidToCodecs(s.dashVideo.codecid), width: s.dashVideo.width, height: s.dashVideo.height,
            frameRate: s.dashVideo.frameRate, frame_rate: s.dashVideo.frameRate,
            sar: '1:1', startWithSap: 1, start_with_sap: 1,
            codecid: s.dashVideo.codecid, size: s.dashVideo.size, md5: s.dashVideo.md5,
            audioId: s.dashVideo.audioId, noRexcode: s.dashVideo.noRexcode
          };
          if (seg) {
            item.SegmentBase = { Initialization: seg.initialization, indexRange: seg.index_range };
            item.segment_base = { initialization: seg.initialization, index_range: seg.index_range };
          }
          videos.push(item);
        }
        const seen = new Set();
        const formats = [];
        // 每档实际下发了哪些视频轨的 codecs 字符串（网页播放器用 support_formats[].codecs 判断
        // 这一档的 HEVC/HDR 是否可播；留空会让 HDR/HEVC 档被 getSupportedVideoIdList 过滤掉）。
        const codecsByQn = {};
        for (const v of videos) {
          if (!v.codecs) continue;
          if (!codecsByQn[v.id]) codecsByQn[v.id] = [];
          if (codecsByQn[v.id].indexOf(v.codecs) === -1) codecsByQn[v.id].push(v.codecs);
        }
        for (const s of streams) {
          const si = s.streamInfo;
          if (seen.has(si.quality)) continue; seen.add(si.quality);
          formats.push({
            quality: si.quality, format: si.format, new_description: si.newDescription || si.description,
            display_desc: si.displayDesc || '', superscript: si.superscript, codecs: codecsByQn[si.quality] || [],
            limit_watch_reason: 0, can_watch_qn_reason: 0
          });
        }
        // 音频轨：DashItem → 网页 dash.audio 项
        const audios = [];
        for (const a of (parsed.vod.audio || [])) {
          if (!a.baseUrl) continue;
          const seg = ar[a.id] || null;
          const urls = orderStreamUrls(a.baseUrl, a.backupUrl);
          const item = {
            id: a.id, baseUrl: urls[0] || '', base_url: urls[0] || '',
            backupUrl: urls.slice(1), backup_url: urls.slice(1),
            bandwidth: a.bandwidth, mimeType: 'audio/mp4', mime_type: 'audio/mp4', codecs: audioCodecs(a.codecid, a.id),
            width: 0, height: 0, frameRate: a.frameRate || '', frame_rate: a.frameRate || '',
            sar: '', startWithSap: 0, start_with_sap: 0,
            codecid: a.codecid, size: a.size, md5: a.md5
          };
          if (seg) {
            item.SegmentBase = { Initialization: seg.initialization, indexRange: seg.index_range };
            item.segment_base = { initialization: seg.initialization, index_range: seg.index_range };
          }
          audios.push(item);
        }
        const hasDash = videos.length > 0;
        return {
          code: 0, message: '0', ttl: 1, data: {
            from: 'local', result: 'suee', message: '',
            quality: parsed.vod.quality, format: parsed.vod.format, timelength: parsed.vod.timelength,
            accept_quality: formats.map(f => f.quality).sort(function (a, b) { return b - a; }),
            accept_description: formats.map(f => f.new_description || f.display_desc || ''),
            accept_format: formats.map(f => f.format).join(','),
            support_formats: formats,
            dash: { duration: parsed.vod.timelength, minBufferTime: 1.5, video: videos, audio: audios,
              dolby: null, flac: null },
            isDrm: false, is_preview: parsed.playArc ? parsed.playArc.isPreview : false
          }
        };
      }
    
      /**
       * 服务端在「AVC 偏好」下对 HDR 视频的处理：streamList 里会列出 qn>=125 的档位（125 HDR / 126 杜比视界），
       * 但不带 dashVideo 轨（只有 streamInfo）。此时需要改用 preferCodecType=2 (HEVC) 重新请求。
       * @returns {boolean}
       */
      function hasTierWithoutTrack(parsed) {
        try {
          const streams = (parsed && parsed.vod && parsed.vod.streamList) || [];
          return streams.some(function (s) {
            return s && s.streamInfo && s.streamInfo.quality >= 125 && (!s.dashVideo || !s.dashVideo.baseUrl);
          });
        } catch (e) { return false; }
      }
    
      /** 返回 streamList 里带实际 dash 视频轨的最高清晰度（无则 0）。 */
      function maxDashQuality(parsed) {
        try {
          const streams = (parsed && parsed.vod && parsed.vod.streamList) || [];
          let m = 0;
          for (const s of streams) {
            if (s && s.dashVideo && s.dashVideo.baseUrl && s.streamInfo && s.streamInfo.quality > m) m = s.streamInfo.quality;
          }
          return m;
        } catch (e) { return 0; }
      }
    
      function audioCodecs(codecid, id) {
        // 30216/30232/30280 等常见 AAC 音频
        if (codecid === 8) return 'ec-3';
        return 'mp4a.40.2';
      }
    
      function codecidToCodecs(codecid) {
        // 7=H.264(AVC) 12=HEVC 13=AV1
        if (codecid === 12) return 'hev1.1.6.L150.90';
        if (codecid === 13) return 'av01.0.00M.10.0.110.01.01.01.0';
        return 'avc1.640032';
      }
    
      return {
        APP: APP,
        varintBytes: varintBytes,
        fieldVarint: fieldVarint, fieldString: fieldString, fieldBytes: fieldBytes,
        decodeFields: decodeFields, grpcFrame: grpcFrame, grpcFrames: grpcFrames,
        buildPlayViewUniteRequest: buildPlayViewUniteRequest, buildHeaders: buildHeaders,
        parsePlayViewUniteReply: parsePlayViewUniteReply, parseGrpcResponse: parseGrpcResponse,
        toWebPlayInfo: toWebPlayInfo, base64: base64,
        parseFmp4SegmentBase: parseFmp4SegmentBase, httpsify: httpsify,
        isBiliVideoUrl: isBiliVideoUrl, orderStreamUrls: orderStreamUrls,
        hasTierWithoutTrack: hasTierWithoutTrack, maxDashQuality: maxDashQuality
      };
    });
  })(_mods);

  const core = _mods.BiliTrialCore;
  const grpc = _mods.BiliTrialGrpc;
  if (!core || !grpc) {
    console.error('[bili-trial] core/grpc init failed');
    return;
  }

  /* ======================= 配置与状态 ======================= */
  const KEY_AK = 'bt60_access_key';
  const KEY_ENABLED = 'bt60_enabled';

  // 纯解锁模式：minQn=0 不篡改用户原本请求的清晰度，仅在后台通过 gRPC 预拉最高可用试用流供用户自选
  const GRPC_MAX_QN = 127;
  const cfg = {
    enabled: GM_getValue(KEY_ENABLED, true) !== false,
    minQn: 0,
    forceTrial: true,
    stripLocks: true,
    stripPreview: true,
    stripTrialUi: true,
    grpcTrial: true
  };
  let accessKey = String(GM_getValue(KEY_AK, '') || '').trim();

  const ALLOWED_CONNECT_DOMAINS = [
    'grpc.biliapi.net', 'biliapi.net', 'bilibili.com',
    'bilivideo.com', 'bilivideo.cn', 'bilivideo.net',
    'hdslb.com', 'akamaized.net', 'solseed.cn', 'szbdyd.com',
    'alicdn.com', 'myqcloud.com', 'qcloudcdn.com',
    'cdnhwc1.com', 'cdnhwc2.com', 'kunlunca.com',
    'baishancdnx.cn', 'bytecdn.cn', 'ourdvs.com',
    'bsclink.cn', 'wscdns.com', 'ovscdns.com'
  ];
  const BARE_IP_RE = /^(\d{1,3}\.){3}\d{1,3}$|^\[?[0-9a-f:]+\]?$/i;

  function isWhitelistedConnectUrl(u) {
    try {
      const h = new URL(u).hostname.toLowerCase();
      if (!h || BARE_IP_RE.test(h)) return false;
      for (const dom of ALLOWED_CONNECT_DOMAINS) {
        if (h === dom || h.endsWith('.' + dom)) return true;
      }
      return false;
    } catch (e) { return false; }
  }

  function pickSafeStreamUrls(primary, backups) {
    const ordered = grpc.orderStreamUrls(primary, backups);
    const official = ordered.filter(function (u) { return grpc.isBiliVideoUrl(u); });
    if (official.length) return official;
    const whitelisted = ordered.filter(isWhitelistedConnectUrl);
    return whitelisted.length ? whitelisted : ordered;
  }

  const GRPC_URL = 'https://grpc.biliapi.net/bilibili.app.playerunite.v1.Player/PlayViewUnite';
  const APP_UA = 'grpc-java-cronet/1.62.2';
  const ANDROID_MEDIA_RE = /^https?:\/\/[^/]*(bilivideo\.(com|cn|net)|solseed\.cn|akamaized\.net|szbdyd\.com)(:\d+)?\/.*[?&]platform=android/i;
  const trialMediaPathSet = new Set();

  let buvid = '';
  try {
    buvid = (document.cookie.split('; ').find(function (c) { return c.indexOf('buvid3=') === 0; }) || '').slice(7);
  } catch (e) { /* ignore */ }

  const wbi = { raw: '', mixin: '', ts: 0 };

  const uiState = {
    phase: accessKey ? (cfg.enabled ? 'idle' : 'off') : 'no-key',
    unlockedQns: [],
    bestQn: 0,
    curQn: 0,
    error: ''
  };

  const stateListeners = new Set();
  function notifyState() {
    for (const fn of stateListeners) {
      try { fn(uiState); } catch (e) { /* ignore */ }
    }
  }
  function setUiState(patch) {
    Object.assign(uiState, patch);
    notifyState();
  }

  /* ======================= 通用工具 ======================= */
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function nowSec() { return Math.floor(Date.now() / 1000); }
  function getMixinKey() { return (wbi.mixin && Date.now() - wbi.ts < 6 * 3600 * 1000) ? wbi.mixin : ''; }

  function noteWbiFromJson(json) {
    try {
      const img = json && json.data && json.data.wbi_img;
      if (!img || !img.img_url || !img.sub_url) return;
      const raw = img.img_url.split('/').pop().replace(/\.png$/, '') + img.sub_url.split('/').pop().replace(/\.png$/, '');
      if (raw && raw !== wbi.raw) {
        wbi.raw = raw; wbi.mixin = core.mixinKey(raw); wbi.ts = Date.now();
      }
    } catch (e) { /* ignore */ }
  }

  function safeJson(text) {
    if (typeof text !== 'string' || text.length < 2) return null;
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  function isNavUrl(url) {
    try { return /^\/x\/web-interface\/nav$/.test(new URL(url, location.href).pathname); } catch (e) { return false; }
  }

  function parseRawHeaders(raw) {
    const map = {};
    const lines = String(raw || '').split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim().toLowerCase();
      const v = line.slice(idx + 1).trim();
      if (!k) continue;
      map[k] = map[k] ? (map[k] + ', ' + v) : v;
    }
    return map;
  }

  function resolveUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    try { return new URL(rawUrl, location.href).href; } catch (e) { return rawUrl; }
  }

  function recordTrialMediaUrls(web) {
    try {
      const dash = web && web.data && web.data.dash;
      if (!dash) return;
      const add = function (u) {
        if (!u || typeof u !== 'string') return;
        try {
          const parsed = new URL(u);
          trialMediaPathSet.add(parsed.origin + parsed.pathname);
        } catch (e) { /* ignore */ }
      };
      for (const list of [dash.video || [], dash.audio || []]) {
        for (const t of list) {
          add(t.baseUrl || t.base_url);
          for (const b of (t.backupUrl || t.backup_url || [])) add(b);
        }
      }
    } catch (e) { /* ignore */ }
  }

  function isAndroidTrialMediaUrl(rawUrl) {
    const full = resolveUrl(rawUrl);
    if (!full) return false;
    if (ANDROID_MEDIA_RE.test(full)) return true;
    if (trialMediaPathSet.size > 0 && /^https?:\/\//i.test(full)) {
      try {
        const u = new URL(full);
        if (trialMediaPathSet.has(u.origin + u.pathname)) return true;
      } catch (e) { /* ignore */ }
    }
    return false;
  }

  function clearVipSuperscript(json) {
    try {
      const body = (json && json.data && typeof json.data === 'object') ? json.data
        : (json && json.result && typeof json.result === 'object') ? json.result : null;
      if (!body) return;
      const lists = [body.support_formats, body.video_info && body.video_info.support_formats];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const f of list) {
          if (f && typeof f === 'object' && f.superscript) f.superscript = '';
        }
      }
    } catch (e) { /* ignore */ }
  }

  /* ======================= GM_xmlhttpRequest 封装 ======================= */
  function gmRequest(opts) {
    return new Promise(function (resolve, reject) {
      let aborted = false;
      const signal = opts.signal;
      if (signal && signal.aborted) {
        reject(new win.DOMException('The operation was aborted.', 'AbortError'));
        return;
      }
      let req = null;
      const onAbort = function () {
        aborted = true;
        try { if (req && typeof req.abort === 'function') req.abort(); } catch (e) { /* ignore */ }
        reject(new win.DOMException('The operation was aborted.', 'AbortError'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const cleanup = function () {
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ }
        }
      };

      try {
        req = GM_xmlhttpRequest({
          method: opts.method || 'GET',
          url: opts.url,
          headers: opts.headers || {},
          data: opts.data,
          anonymous: opts.anonymous !== false,
          responseType: opts.responseType || 'arraybuffer',
          timeout: opts.timeout || 15000,
          onload: function (res) {
            cleanup();
            if (aborted) return;
            resolve(res);
          },
          onerror: function (err) {
            cleanup();
            if (aborted) return;
            reject(new Error('GM_xmlhttpRequest error: ' + (err && (err.error || err.statusText) || 'network')));
          },
          ontimeout: function () {
            cleanup();
            if (aborted) return;
            reject(new Error('GM_xmlhttpRequest timeout'));
          },
          onabort: function () {
            cleanup();
            if (!aborted) reject(new win.DOMException('The operation was aborted.', 'AbortError'));
          }
        });
      } catch (e) {
        cleanup();
        reject(e);
      }
    });
  }

  /* ======================= App gRPC 取流（支持 AVC → HEVC/AV1 自动探测 HDR/8K） ======================= */
  async function fetchGrpcTrial(msg) {
    if (!accessKey) return { ok: false, error: '未填 Key' };

    const callGrpc = async function (preferCodec) {
      const reqMsg = grpc.buildPlayViewUniteRequest({
        aid: msg.aid, cid: msg.cid, bvid: msg.bvid,
        qn: msg.qn || GRPC_MAX_QN, fnval: 4048, fnver: 0, fourk: true, isNeedTrial: true,
        preferCodec: preferCodec || undefined
      });
      const frame = grpc.grpcFrame(reqMsg);
      const headers = Object.assign({ 'User-Agent': APP_UA }, grpc.buildHeaders({ buvid: msg.buvid || '', accessKey: accessKey }));
      const bodyBlob = new Blob([frame], { type: 'application/grpc' });

      let buf = null, grpcStatus = '', grpcMessage = '', lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await gmRequest({
            method: 'POST',
            url: GRPC_URL,
            headers: headers,
            data: bodyBlob,
            anonymous: true,
            responseType: 'arraybuffer',
            timeout: 12000
          });
          const hdrs = parseRawHeaders(res.responseHeaders);
          grpcStatus = hdrs['grpc-status'] || '';
          grpcMessage = hdrs['grpc-message'] || '';
          const got = res.response ? new Uint8Array(res.response) : new Uint8Array(0);
          if (got.length) { buf = got; lastErr = null; break; }
          lastErr = new Error('gRPC 空响应 (' + (grpcStatus || res.status) + ')');
        } catch (e) {
          lastErr = e;
        }
        await sleep(400 * (attempt + 1));
      }
      if (!buf) {
        return { ok: false, error: String(lastErr && lastErr.message || lastErr), grpcStatus: grpcStatus };
      }
      return { ok: true, parsed: grpc.parseGrpcResponse(buf), grpcStatus: grpcStatus || '' };
    };

    try {
      // 1) 先以默认编码偏好（AVC）请求；若服务端列出 >=125（HDR/杜比/8K）但未给视频轨，
      //    依次用 preferCodec=2 (HEVC) 与 preferCodec=3 (AV1) 补拉，解锁 HDR 真彩 / 杜比视界 / 8K。
      const first = await callGrpc(0);
      if (!first.ok) return { ok: false, error: first.error, grpcStatus: first.grpcStatus };
      let parsed = first.parsed;
      let grpcStatus = first.grpcStatus;

      if (typeof grpc.hasTierWithoutTrack === 'function' && grpc.hasTierWithoutTrack(parsed)) {
        const hevc = await callGrpc(2);
        if (hevc.ok && hevc.parsed && grpc.maxDashQuality(hevc.parsed) > grpc.maxDashQuality(parsed)) {
          parsed = hevc.parsed;
          grpcStatus = hevc.grpcStatus;
        }
        // 若仍有 8K(127) 档位缺轨，再尝试 AV1(3)
        const streamsNow = (parsed && parsed.vod && parsed.vod.streamList) || [];
        const stillMissing8k = streamsNow.some(function (s) {
          return s && s.streamInfo && s.streamInfo.quality >= 127 && (!s.dashVideo || !s.dashVideo.baseUrl);
        });
        if (stillMissing8k) {
          const av1 = await callGrpc(3);
          if (av1.ok && av1.parsed && grpc.maxDashQuality(av1.parsed) > grpc.maxDashQuality(parsed)) {
            parsed = av1.parsed;
            grpcStatus = av1.grpcStatus;
          }
        }
      }
      const ranges = { video: {}, audio: {} };
      const SEG_PROBE_BYTES = 65536;

      const measure = async function (candidates) {
        const safeCands = candidates.filter(isWhitelistedConnectUrl);
        const list = safeCands.length ? safeCands : candidates;
        for (const url of list) {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const r = await gmRequest({
                method: 'GET',
                url: url,
                headers: { 'User-Agent': APP_UA, 'Range': 'bytes=0-' + (SEG_PROBE_BYTES - 1), 'Referer': '' },
                anonymous: true,
                responseType: 'arraybuffer',
                timeout: 8000
              });
              if (r.status < 200 || r.status >= 300) break;
              const b = new Uint8Array(r.response);
              const seg = grpc.parseFmp4SegmentBase(b);
              if (seg) return seg;
              break;
            } catch (e) { /* retry same url once */ }
            await sleep(300 * (attempt + 1));
          }
        }
        return null;
      };

      const vod = parsed && parsed.vod;
      if (!vod) return { ok: false, error: '未返回视频流' };

      await Promise.all([
        ...(vod.streamList || []).map(function (s) {
          if (!s.dashVideo || !s.dashVideo.baseUrl) return Promise.resolve();
          const cands = pickSafeStreamUrls(s.dashVideo.baseUrl, s.dashVideo.backupUrl);
          return measure(cands).then(function (seg) {
            if (seg) ranges.video[s.streamInfo.quality] = seg;
          });
        }),
        ...(vod.audio || []).map(function (a) {
          if (!a.baseUrl) return Promise.resolve();
          const cands = pickSafeStreamUrls(a.baseUrl, a.backupUrl);
          return measure(cands).then(function (seg) {
            if (seg) ranges.audio[a.id] = seg;
          });
        })
      ]);

      const web = grpc.toWebPlayInfo(parsed, ranges);
      if (!web || !web.data) return { ok: true, empty: true, parsed: parsed };
      cleanTrackDomainsAndVipFlags(web);
      return {
        ok: true,
        parsed: { qnTrialInfo: parsed.qnTrialInfo, playArc: parsed.playArc },
        web: web,
        grpcStatus: grpcStatus || '',
        cid: String(msg.cid || ''),
        aid: String(msg.aid || ''),
        bvid: String(msg.bvid || '')
      };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  function cleanTrackDomainsAndVipFlags(web) {
    try {
      const d = web && web.data;
      if (!d) return;
      if (Array.isArray(d.support_formats)) {
        for (const f of d.support_formats) {
          if (!f || typeof f !== 'object') continue;
          f.limit_watch_reason = 0;
          f.can_watch_qn_reason = 0;
          f.superscript = '';
        }
      }
      if (d.dash) {
        for (const list of [d.dash.video || [], d.dash.audio || []]) {
          for (const t of list) {
            if (!t) continue;
            const urls = pickSafeStreamUrls(t.baseUrl || t.base_url, t.backupUrl || t.backup_url);
            if (urls.length) {
              t.baseUrl = urls[0];
              t.base_url = urls[0];
              t.backupUrl = urls.slice(1);
              t.backup_url = urls.slice(1);
            }
          }
        }
      }
    } catch (e) { /* ignore */ }
  }

  /* ======================= 按用户所选画质构造试用响应（绝不强制覆盖习惯） ======================= */
  function requestedQnOf(rawUrl) {
    try { return parseInt(new URL(rawUrl, location.href).searchParams.get('qn') || '0', 10) || 0; } catch (e) { return 0; }
  }

  function buildReplyForRequestedQn(baseReply, reqQn) {
    if (!baseReply || !baseReply.data) return null;
    // 普通免费清晰度（<=80，如 1080P/720P/480P）交给网页原生通道，不接管、不强行拉高
    if (reqQn && reqQn <= 80) return null;
    const d = baseReply.data;
    const avail = Array.isArray(d.accept_quality) ? d.accept_quality : [];
    if (!avail.length) return null;
    const targetQn = (reqQn && avail.indexOf(reqQn) !== -1) ? reqQn : 0;
    if (!targetQn) return null;
    const out = JSON.parse(JSON.stringify(baseReply));
    out.data.quality = targetQn;
    const fmt = (out.data.support_formats || []).find(function (f) { return f.quality === targetQn; });
    if (fmt && fmt.format) out.data.format = fmt.format;
    return out;
  }

  /* ======================= 媒体分片代理 ======================= */
  function extractRequestHeaders(input, init) {
    const out = {};
    const applyFrom = function (h) {
      if (!h) return;
      if (typeof h.forEach === 'function') {
        h.forEach(function (v, k) { out[k] = v; });
      } else if (Array.isArray(h)) {
        for (const pair of h) { if (pair && pair.length >= 2) out[pair[0]] = pair[1]; }
      } else if (typeof h === 'object') {
        for (const k of Object.keys(h)) out[k] = h[k];
      }
    };
    if (input && typeof input === 'object' && input.headers) applyFrom(input.headers);
    if (init && init.headers) applyFrom(init.headers);
    return out;
  }

  function buildMediaGmHeaders(srcHeaders) {
    const h = {};
    for (const k of Object.keys(srcHeaders || {})) {
      const lk = k.toLowerCase();
      if (lk === 'user-agent' || lk === 'referer' || lk === 'origin' || lk === 'host') continue;
      h[k] = srcHeaders[k];
    }
    h['User-Agent'] = APP_UA;
    h['Referer'] = '';
    h['Origin'] = 'https://www.bilibili.com';
    return h;
  }

  function proxyMediaFetch(rawUrl, input, init) {
    const fullUrl = resolveUrl(rawUrl);
    const method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
    const signal = (init && init.signal) || (input && typeof input === 'object' && input.signal) || undefined;
    const gmHeaders = buildMediaGmHeaders(extractRequestHeaders(input, init));

    return gmRequest({
      method: method,
      url: fullUrl,
      headers: gmHeaders,
      anonymous: true,
      responseType: 'arraybuffer',
      timeout: 30000,
      signal: signal
    }).then(function (res) {
      const hMap = parseRawHeaders(res.responseHeaders);
      const respHeaders = new win.Headers();
      for (const k of Object.keys(hMap)) {
        if (k === 'content-encoding' || k === 'transfer-encoding') continue;
        try { respHeaders.set(k, hMap[k]); } catch (e) { /* ignore */ }
      }
      respHeaders.set('Access-Control-Allow-Origin', 'https://www.bilibili.com');
      respHeaders.set('Access-Control-Expose-Headers', 'Content-Length,Content-Range');
      const status = res.status || 200;
      const body = (method === 'HEAD' || status === 204 || status === 304) ? null : res.response;
      const r = new win.Response(body, { status: status, statusText: res.statusText || 'OK', headers: respHeaders });
      try { Object.defineProperty(r, 'url', { value: res.finalUrl || fullUrl }); } catch (e) { /* ignore */ }
      return r;
    }).catch(function (err) {
      if (err && err.name === 'AbortError') throw err;
      throw new win.TypeError('Failed to fetch: ' + (err && err.message || err));
    });
  }

  /* ======================= 拦截 B 站大会员弹窗与试看提示 ======================= */
  const VIP_KEYWORDS_RE = /(开通大会员|续费大会员|升级大会员|成为大会员|大会员专享|大会员免费看|大会员畅享|开通会员享|高帧率.*大会员|1080P60.*大会员|大会员.*1080P60|高清晰度试看|试看已结束|购买大会员)/;
  const VIP_IFRAME_RE = /(pay|vip|big)\.bilibili\.com/i;
  const LOGIN_SAFE_RE = /(扫码登录|密码登录|短信登录|立即登录|登录\/注册)/;

  function isOwnUi(el) {
    return !!(el && el.closest && el.closest('#bt60-ctrl-wrap'));
  }

  function looksLikeVipPopup(el) {
    if (!el || el.nodeType !== 1 || isOwnUi(el)) return false;
    const cls = String(el.className || '');
    const id = String(el.id || '');
    if (/(bpx-player-try-look|bpx-player-pay-panel|bpx-player-vip-dialog|vip-pay-modal|bili-vip-dialog|bili-vip-modal)/i.test(cls + ' ' + id)) {
      return true;
    }
    try {
      const ifr = el.querySelector && el.querySelector('iframe');
      if (ifr && VIP_IFRAME_RE.test(String(ifr.src || ''))) return true;
    } catch (e) { /* ignore */ }

    const isModalLike = /(dialog|modal|popup|mask|overlay|toast|prompt|tip|pay|vip)/i.test(cls + ' ' + id)
      || (el.getAttribute && el.getAttribute('role') === 'dialog');
    if (!isModalLike) return false;

    const text = String(el.textContent || '').trim();
    if (!text || text.length > 3000) return false;
    if (LOGIN_SAFE_RE.test(text) && !VIP_KEYWORDS_RE.test(text)) return false;
    return VIP_KEYWORDS_RE.test(text);
  }

  function dismissVipPopup(el) {
    if (!el || !el.isConnected || isOwnUi(el)) return false;
    try {
      const closeBtn = el.querySelector && el.querySelector(
        '.bili-dialog-close, .close-btn, .bpx-player-dialog-close, [class*="close-icon"], [aria-label="关闭"], [aria-label="close"]'
      );
      if (closeBtn && typeof closeBtn.click === 'function' && !el.dataset.bt60Closed) {
        el.dataset.bt60Closed = '1';
        closeBtn.click();
      }
      el.style.setProperty('display', 'none', 'important');
      if (el.parentNode && !/(bpx-player-toast-wrap|bpx-player-dialog-wrap)/i.test(String(el.className || ''))) {
        el.remove();
      }
      if (document.body && document.body.style.overflow === 'hidden') {
        document.body.style.overflow = '';
      }
      if (document.documentElement && document.documentElement.style.overflow === 'hidden') {
        document.documentElement.style.overflow = '';
      }
      return true;
    } catch (e) { return false; }
  }

  function scanAndDismissVipPopups(root) {
    if (!cfg.enabled) return;
    const base = root && root.nodeType === 1 ? root : document.body;
    if (!base) return;
    if (looksLikeVipPopup(base)) {
      dismissVipPopup(base);
      return;
    }
    try {
      const candidates = base.querySelectorAll(
        '.bili-dialog-m, .bili-modal, .bili-mini-mask, .bpx-player-dialog-wrap, .bpx-player-toast-item, .bpx-player-try-look, .bpx-player-pay-panel, .bpx-player-vip-dialog, [class*="vip-modal"], [class*="vip-dialog"], [class*="pay-modal"], [role="dialog"]'
      );
      for (const node of candidates) {
        if (looksLikeVipPopup(node)) dismissVipPopup(node);
      }
      const iframes = base.querySelectorAll('iframe');
      for (const ifr of iframes) {
        if (!VIP_IFRAME_RE.test(String(ifr.src || ''))) continue;
        const container = ifr.closest('.bili-dialog-m, .bili-modal, .bpx-player-dialog-wrap, [class*="modal"], [class*="dialog"], [class*="mask"]') || ifr.parentElement;
        if (container && !isOwnUi(container)) dismissVipPopup(container);
      }
    } catch (e) { /* ignore */ }
  }

  /* ======================= 页面内嵌 __playinfo__ ======================= */
  let inlineValue;
  try {
    Object.defineProperty(win, '__playinfo__', {
      configurable: true,
      enumerable: true,
      get: function () { return inlineValue; },
      set: function (v) {
        inlineValue = v;
        if (cfg.enabled) handleInline(v);
      }
    });
  } catch (e) { /* ignore */ }

  function handleInline(v) {
    try {
      if (!v || typeof v !== 'object') return;
      core.sanitizePlayUrlJson(v, cfg);
      clearVipSuperscript(v);
      askGrpcTrial();
    } catch (e) { /* ignore */ }
  }

  /* ======================= 拦截 fetch ======================= */
  const origFetch = win.fetch;
  if (typeof origFetch === 'function') {
    win.fetch = function (input, init) {
      let rawUrl = '';
      try { rawUrl = typeof input === 'string' ? input : (input && (input.url || input.href)) || ''; } catch (e) { rawUrl = ''; }

      if (cfg.enabled && isAndroidTrialMediaUrl(rawUrl)) {
        return proxyMediaFetch(rawUrl, input, init);
      }

      let info = null;
      try { info = core.rewritePlayUrl(rawUrl, cfg, { mixinKey: getMixinKey(), nowSec: nowSec() }); } catch (e) { info = null; }
      const playKind = info && info.kind;
      const nav = isNavUrl(rawUrl);
      const foreign = playKind ? isForeignPlayUrl(rawUrl) : false;

      if (playKind && cfg.enabled && !foreign) {
        try { notePlayUrlRequest(rawUrl); } catch (e) { /* ignore */ }
      }

      const sendNative = () => {
        let p;
        try {
          if (playKind && info.applied) {
            if (init && typeof init === 'object') {
              p = origFetch.call(this, info.url, init);
            } else if (input && typeof input === 'object' && typeof input.url === 'string') {
              p = origFetch.call(this, new win.Request(info.url, input));
            } else {
              p = origFetch.call(this, info.url);
            }
          } else {
            p = origFetch.apply(this, arguments);
          }
        } catch (e) {
          return origFetch.apply(this, arguments);
        }

        if (!playKind && !nav) return p;

        return p.then(function (resp) {
          if (!resp) return resp;
          if (nav) {
            try { resp.clone().json().then(noteWbiFromJson).catch(function () {}); } catch (e) { /* ignore */ }
            return resp;
          }
          if (!resp.ok) return resp;
          const ct = (resp.headers && resp.headers.get('content-type')) || '';
          if (ct.indexOf('json') === -1) return resp;
          return resp.clone().json().then(function (json) {
            if (json && (json.code === -403 || json.code === -352)) refreshWbi();
            let stats;
            try { ({ stats } = core.sanitizePlayUrlJson(json, cfg)); } catch (e) { return resp; }
            clearVipSuperscript(json);
            if (!cfg.enabled) return resp;
            const headers = new win.Headers(resp.headers);
            headers.set('content-type', 'application/json; charset=utf-8');
            headers.delete('content-length');
            headers.delete('content-encoding');
            return new win.Response(JSON.stringify(json), { status: resp.status, statusText: resp.statusText, headers: headers });
          }).catch(function () { return resp; });
        });
      };

      // 当用户手动在 B 站画质菜单选了高画质（>80）时，按用户选中的确切 qn 返回对应试用流
      if (playKind && cfg.enabled && cfg.grpcTrial && !foreign && accessKey) {
        const cid = cidOf(rawUrl);
        const reqQn = requestedQnOf(rawUrl);
        if (cid && reqQn > 80) {
          if (trialWeb && trialWeb.reply && String(cid) === String(trialWeb.cid)) {
            const matched = buildReplyForRequestedQn(trialWeb.reply, reqQn);
            if (matched) {
              return Promise.resolve(new win.Response(JSON.stringify(matched), {
                status: 200,
                headers: { 'content-type': 'application/json; charset=utf-8' }
              }));
            }
          } else if (activeTrialPromise && String(cid) === String(active.cid)) {
            // 若用户进页面瞬间立刻手选了高画质，短暂等待后台 gRPC 预拉完成再返回
            return Promise.race([activeTrialPromise, sleep(5000)]).then(function () {
              if (trialWeb && trialWeb.reply && String(cid) === String(trialWeb.cid)) {
                const matched = buildReplyForRequestedQn(trialWeb.reply, reqQn);
                if (matched) {
                  return new win.Response(JSON.stringify(matched), {
                    status: 200,
                    headers: { 'content-type': 'application/json; charset=utf-8' }
                  });
                }
              }
              return sendNative();
            });
          }
        }
      }

      return sendNative();
    };
  }

  /* ======================= 拦截 XMLHttpRequest ======================= */
  const XHR = win.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const proto = XHR.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    const origSetHeader = proto.setRequestHeader;
    const origAbort = proto.abort;
    const origGetHeader = proto.getResponseHeader;
    const origGetAllHeaders = proto.getAllResponseHeaders;

    const origReadyStateDesc = Object.getOwnPropertyDescriptor(proto, 'readyState');
    const origStatusDesc = Object.getOwnPropertyDescriptor(proto, 'status');
    const origStatusTextDesc = Object.getOwnPropertyDescriptor(proto, 'statusText');
    const origResponseUrlDesc = Object.getOwnPropertyDescriptor(proto, 'responseURL');
    const origTextDesc = Object.getOwnPropertyDescriptor(proto, 'responseText');
    const origRespDesc = Object.getOwnPropertyDescriptor(proto, 'response');

    function fireXhrEvent(xhr, type, init) {
      try {
        const ev = init ? new win.ProgressEvent(type, init) : new win.Event(type);
        xhr.dispatchEvent(ev);
      } catch (e) { /* ignore */ }
    }

    proto.open = function (method, url) {
      this.__bt60MediaProxy = null;
      this.__bt60TrialReply = null;
      this.__bt60Info = null;
      this.__bt60Cache = null;

      try {
        const raw = String(url);
        if (cfg.enabled && isAndroidTrialMediaUrl(raw)) {
          const fullUrl = resolveUrl(raw);
          this.__bt60MediaProxy = {
            method: String(method || 'GET').toUpperCase(),
            url: fullUrl,
            headers: {},
            aborted: false,
            gmReq: null,
            readyState: 1,
            status: 0,
            statusText: '',
            responseURL: fullUrl,
            response: null,
            responseText: '',
            responseHeadersRaw: '',
            responseHeadersMap: {}
          };
          fireXhrEvent(this, 'readystatechange');
          return;
        }

        this.__bt60Info = core.rewritePlayUrl(raw, cfg, { mixinKey: getMixinKey(), nowSec: nowSec() });
        this.__bt60Foreign = (this.__bt60Info && this.__bt60Info.kind) ? isForeignPlayUrl(raw) : false;
        if (this.__bt60Info && this.__bt60Info.kind && cfg.enabled && !this.__bt60Foreign) {
          try { notePlayUrlRequest(raw); } catch (e) { /* ignore */ }
        }
        if (this.__bt60Info && this.__bt60Info.kind && cfg.enabled && cfg.grpcTrial && !this.__bt60Foreign && trialWeb && trialWeb.reply) {
          const cid = cidOf(raw);
          const reqQn = requestedQnOf(raw);
          if (cid && String(cid) === String(trialWeb.cid) && reqQn > 80) {
            const matched = buildReplyForRequestedQn(trialWeb.reply, reqQn);
            if (matched) {
              this.__bt60TrialReply = JSON.stringify(matched);
              return origOpen.apply(this, [method, 'data:application/json;charset=utf-8,' + encodeURIComponent(this.__bt60TrialReply), true]);
            }
          }
        }
        if (this.__bt60Info && this.__bt60Info.applied) {
          const args = Array.prototype.slice.call(arguments);
          args[1] = this.__bt60Info.url;
          return origOpen.apply(this, args);
        }
      } catch (e) { /* ignore */ }
      return origOpen.apply(this, arguments);
    };

    proto.setRequestHeader = function (name, value) {
      if (this.__bt60MediaProxy) {
        this.__bt60MediaProxy.headers[name] = value;
        return;
      }
      return origSetHeader.apply(this, arguments);
    };

    proto.abort = function () {
      const mp = this.__bt60MediaProxy;
      if (mp) {
        mp.aborted = true;
        try { if (mp.gmReq && typeof mp.gmReq.abort === 'function') mp.gmReq.abort(); } catch (e) { /* ignore */ }
        mp.readyState = 4;
        fireXhrEvent(this, 'readystatechange');
        fireXhrEvent(this, 'abort', { lengthComputable: false, loaded: 0, total: 0 });
        fireXhrEvent(this, 'loadend', { lengthComputable: false, loaded: 0, total: 0 });
        return;
      }
      return origAbort.apply(this, arguments);
    };

    proto.getResponseHeader = function (name) {
      const mp = this.__bt60MediaProxy;
      if (mp) {
        const k = String(name || '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(mp.responseHeadersMap, k) ? mp.responseHeadersMap[k] : null;
      }
      return origGetHeader.apply(this, arguments);
    };

    proto.getAllResponseHeaders = function () {
      const mp = this.__bt60MediaProxy;
      if (mp) return mp.responseHeadersRaw;
      return origGetAllHeaders.apply(this, arguments);
    };

    if (origReadyStateDesc && origReadyStateDesc.get) {
      Object.defineProperty(proto, 'readyState', {
        configurable: true, enumerable: true,
        get: function () { return this.__bt60MediaProxy ? this.__bt60MediaProxy.readyState : origReadyStateDesc.get.call(this); }
      });
    }
    if (origStatusDesc && origStatusDesc.get) {
      Object.defineProperty(proto, 'status', {
        configurable: true, enumerable: true,
        get: function () { return this.__bt60MediaProxy ? this.__bt60MediaProxy.status : origStatusDesc.get.call(this); }
      });
    }
    if (origStatusTextDesc && origStatusTextDesc.get) {
      Object.defineProperty(proto, 'statusText', {
        configurable: true, enumerable: true,
        get: function () { return this.__bt60MediaProxy ? this.__bt60MediaProxy.statusText : origStatusTextDesc.get.call(this); }
      });
    }
    if (origResponseUrlDesc && origResponseUrlDesc.get) {
      Object.defineProperty(proto, 'responseURL', {
        configurable: true, enumerable: true,
        get: function () { return this.__bt60MediaProxy ? this.__bt60MediaProxy.responseURL : origResponseUrlDesc.get.call(this); }
      });
    }

    function sanitized(xhr, raw, asObject) {
      const info = xhr.__bt60Info;
      const out = function () {
        if (asObject) return raw;
        return typeof raw === 'string' ? raw : JSON.stringify(raw);
      };
      if (!info || !info.kind || !cfg.enabled) return out();
      if (asObject) {
        if (!raw || typeof raw !== 'object') return raw;
        try {
          const before = JSON.stringify(raw);
          const cache = xhr.__bt60Cache;
          if (cache && cache.before === before) return asObject ? cache.obj : cache.text;
          core.sanitizePlayUrlJson(raw, cfg);
          clearVipSuperscript(raw);
          const text = JSON.stringify(raw);
          xhr.__bt60Cache = { before: before, text: text, obj: JSON.parse(text) };
          return asObject ? xhr.__bt60Cache.obj : text;
        } catch (e) { return raw; }
      } else {
        if (typeof raw !== 'string') return raw;
        const cache = xhr.__bt60Cache;
        if (cache && cache.beforeText === raw) return cache.text;
        const json = safeJson(raw);
        if (!json) return raw;
        try {
          core.sanitizePlayUrlJson(json, cfg);
          clearVipSuperscript(json);
          const text = JSON.stringify(json);
          xhr.__bt60Cache = { beforeText: raw, text: text };
          return text;
        } catch (e) { return raw; }
      }
    }

    if (origTextDesc && origTextDesc.get) {
      Object.defineProperty(proto, 'responseText', {
        configurable: true, enumerable: true,
        get: function () {
          if (this.__bt60MediaProxy) return this.__bt60MediaProxy.responseText;
          if (this.__bt60TrialReply) return this.__bt60TrialReply;
          const raw = origTextDesc.get.call(this);
          try { if (this.__bt60Info && this.__bt60Info.kind) return sanitized(this, raw, false); } catch (e) { /* ignore */ }
          return raw;
        }
      });
    }

    if (origRespDesc && origRespDesc.get) {
      Object.defineProperty(proto, 'response', {
        configurable: true, enumerable: true,
        get: function () {
          if (this.__bt60MediaProxy) return this.__bt60MediaProxy.response;
          if (this.__bt60TrialReply) {
            if (this.responseType === 'json') { try { return JSON.parse(this.__bt60TrialReply); } catch (e) { return null; } }
            return this.__bt60TrialReply;
          }
          const value = origRespDesc.get.call(this);
          try {
            if (!this.__bt60Info || !this.__bt60Info.kind) return value;
            const rt = this.responseType;
            if (rt === '' || rt === 'text') return sanitized(this, value, false);
            if (rt === 'json') return sanitized(this, value, true);
          } catch (e) { /* ignore */ }
          return value;
        }
      });
    }

    proto.send = function () {
      const mp = this.__bt60MediaProxy;
      if (mp) {
        const xhr = this;
        const gmHeaders = buildMediaGmHeaders(mp.headers);
        fireXhrEvent(xhr, 'loadstart', { lengthComputable: false, loaded: 0, total: 0 });
        mp.gmReq = GM_xmlhttpRequest({
          method: mp.method,
          url: mp.url,
          headers: gmHeaders,
          anonymous: true,
          responseType: 'arraybuffer',
          timeout: 30000,
          onprogress: function (ev) {
            if (mp.aborted) return;
            if (mp.readyState < 3) {
              mp.readyState = 3;
              fireXhrEvent(xhr, 'readystatechange');
            }
            fireXhrEvent(xhr, 'progress', {
              lengthComputable: !!ev.lengthComputable,
              loaded: ev.loaded || 0,
              total: ev.total || 0
            });
          },
          onload: function (res) {
            if (mp.aborted) return;
            mp.status = res.status || 200;
            mp.statusText = res.statusText || 'OK';
            mp.responseURL = res.finalUrl || mp.url;
            const hMap = parseRawHeaders(res.responseHeaders);
            hMap['access-control-allow-origin'] = 'https://www.bilibili.com';
            hMap['access-control-expose-headers'] = 'Content-Length,Content-Range';
            mp.responseHeadersMap = hMap;
            mp.responseHeadersRaw = Object.keys(hMap).map(function (k) { return k + ': ' + hMap[k]; }).join('\r\n') + '\r\n';

            const ab = res.response;
            const rt = xhr.responseType;
            if (rt === 'arraybuffer') {
              mp.response = ab;
            } else if (rt === 'blob') {
              mp.response = new win.Blob([ab], { type: hMap['content-type'] || 'application/octet-stream' });
            } else {
              const txt = ab ? new TextDecoder('utf-8').decode(new Uint8Array(ab)) : '';
              mp.responseText = txt;
              mp.response = rt === 'json' ? safeJson(txt) : txt;
            }

            if (mp.readyState < 2) { mp.readyState = 2; fireXhrEvent(xhr, 'readystatechange'); }
            if (mp.readyState < 3) { mp.readyState = 3; fireXhrEvent(xhr, 'readystatechange'); }
            mp.readyState = 4;
            fireXhrEvent(xhr, 'readystatechange');
            const total = ab ? ab.byteLength : 0;
            fireXhrEvent(xhr, 'load', { lengthComputable: true, loaded: total, total: total });
            fireXhrEvent(xhr, 'loadend', { lengthComputable: true, loaded: total, total: total });
          },
          onerror: function () {
            if (mp.aborted) return;
            mp.readyState = 4;
            fireXhrEvent(xhr, 'readystatechange');
            fireXhrEvent(xhr, 'error', { lengthComputable: false, loaded: 0, total: 0 });
            fireXhrEvent(xhr, 'loadend', { lengthComputable: false, loaded: 0, total: 0 });
          },
          ontimeout: function () {
            if (mp.aborted) return;
            mp.readyState = 4;
            fireXhrEvent(xhr, 'readystatechange');
            fireXhrEvent(xhr, 'timeout', { lengthComputable: false, loaded: 0, total: 0 });
            fireXhrEvent(xhr, 'loadend', { lengthComputable: false, loaded: 0, total: 0 });
          }
        });
        return;
      }
      return origSend.apply(this, arguments);
    };
  }

  /* ======================= 试用流后台解锁（不强切用户画质） ======================= */
  const MAX_TRIAL_ATTEMPTS = 6;
  const trialReq = {};
  let active = { cid: '', aid: '', bvid: '' };
  let trialWeb = null;
  let activeTrialPromise = null;

  function urlBvid() {
    try { const m = /\/video\/(BV[0-9A-Za-z]+)/.exec(location.pathname); return m ? m[1] : ''; } catch (e) { return ''; }
  }

  function isForeignPlayUrl(rawUrl) {
    try {
      const b = new URL(rawUrl, location.href).searchParams.get('bvid') || '';
      const cur = urlBvid();
      return !!(b && cur && b !== cur);
    } catch (e) { return false; }
  }

  function readVideoIds() {
    try {
      const st = win.__INITIAL_STATE__ || {};
      const vd = st.videoData || {};
      const pi = (win.__playinfo__ && win.__playinfo__.data) || {};
      const aid = st.aid || vd.aid || 0;
      const cid = st.cid || vd.cid || pi.last_play_cid || 0;
      const stateBvid = st.bvid || vd.bvid || '';
      const bvid = urlBvid() || stateBvid;
      if (bvid && stateBvid && bvid !== stateBvid) return { aid: 0, cid: 0, bvid: bvid };
      return { aid: aid || 0, cid: cid || 0, bvid: bvid || '' };
    } catch (e) { return { aid: 0, cid: 0, bvid: '' }; }
  }

  function resetTrialRetries(clearDone) {
    for (const k of Object.keys(trialReq)) {
      const st = trialReq[k];
      if (clearDone || !st.done) {
        if (st.timer) { clearTimeout(st.timer); st.timer = 0; }
        delete trialReq[k];
      }
    }
  }

  function resetActive(cid, aid, bvid, force) {
    cid = String(cid || ''); aid = aid ? String(aid) : '';
    if (!force && active.cid === cid && active.aid === aid) { if (bvid) active.bvid = bvid; return false; }
    active = { cid: cid, aid: aid, bvid: bvid || '' };
    trialWeb = null;
    activeTrialPromise = null;
    for (const k of Object.keys(trialReq)) { if (trialReq[k].timer) clearTimeout(trialReq[k].timer); delete trialReq[k]; }
    try { win.__bt60GrpcTrial = null; win.__bt60TrialBest = null; } catch (e) { /* ignore */ }
    setUiState({
      phase: !cfg.enabled ? 'off' : (!accessKey ? 'no-key' : 'idle'),
      unlockedQns: [], bestQn: 0, error: ''
    });
    return true;
  }

  function askGrpcTrialFor(cid, aid, bvid) {
    if (!cfg.enabled) { setUiState({ phase: 'off', error: '' }); return; }
    if (!accessKey) { setUiState({ phase: 'no-key', error: '' }); return; }
    if (!cfg.grpcTrial || !cid || (!aid && !bvid)) return;

    const key = String(cid);
    const st = trialReq[key];
    if (st && (st.done || st.inFlight)) return;
    const state = st || (trialReq[key] = { attempts: 0, inFlight: false, done: false, timer: 0 });
    if (state.attempts >= MAX_TRIAL_ATTEMPTS) return;
    if (state.timer) { clearTimeout(state.timer); state.timer = 0; }
    state.attempts++;
    state.inFlight = true;
    setUiState({ phase: 'loading', error: '' });

    activeTrialPromise = fetchGrpcTrial({ aid: aid || 0, cid: cid, bvid: bvid || '', qn: GRPC_MAX_QN, buvid: buvid })
      .then(onGrpcTrialResponse)
      .catch(function (e) {
        onGrpcTrialResponse({ ok: false, error: String(e && e.message || e), cid: String(cid), aid: String(aid || ''), bvid: bvid || '' });
      });
  }

  function askGrpcTrial() {
    if (!cfg.enabled) { setUiState({ phase: 'off', error: '' }); return; }
    if (!accessKey) { setUiState({ phase: 'no-key', error: '' }); return; }
    const ids = readVideoIds();
    if ((!ids.aid && !ids.bvid) || !ids.cid) return;
    resetActive(ids.cid, ids.aid, ids.bvid);
    askGrpcTrialFor(ids.cid, ids.aid, ids.bvid);
  }

  function notePlayUrlRequest(rawUrl) {
    if (isForeignPlayUrl(rawUrl)) return;
    let cid = '', aid = '', bvid = '';
    try {
      const u = new URL(rawUrl, location.href);
      cid = u.searchParams.get('cid') || '';
      aid = u.searchParams.get('aid') || u.searchParams.get('avid') || '';
      bvid = u.searchParams.get('bvid') || urlBvid() || '';
    } catch (e) { return; }
    if (!cid) return;
    if (String(active.cid) !== String(cid)) resetActive(cid, aid, bvid);
    else { if (aid && !active.aid) active.aid = String(aid); if (bvid) active.bvid = bvid; }
    askGrpcTrialFor(cid, aid || active.aid, bvid || active.bvid);
  }

  function onGrpcTrialResponse(resp) {
    if (!resp) { setUiState({ phase: 'error', error: '无响应' }); return; }
    const arc = (resp.parsed && resp.parsed.playArc) || {};
    const cid = String(resp.cid || arc.cid || readVideoIds().cid || '');
    const aid = String(resp.aid || arc.aid || '');
    const bvid = String(resp.bvid || active.bvid || '');
    if (!cid) return;
    if (bvid && active.bvid && bvid !== active.bvid) return;
    if (!active.cid || cid !== active.cid) return;

    const key = String(cid);
    let st = trialReq[key];
    if (!st) st = trialReq[key] = { attempts: 0, inFlight: false, done: false, timer: 0 };
    st.inFlight = false;

    if (!resp.ok || !resp.web || !resp.web.data) {
      const errMsg = resp.error || '拉取失败';
      setUiState({ phase: 'error', error: errMsg });
      if (!st.done && st.attempts < MAX_TRIAL_ATTEMPTS && cfg.grpcTrial && accessKey && cfg.enabled) {
        const delay = Math.min(1000 * Math.pow(2, st.attempts - 1), 8000);
        st.timer = setTimeout(function () { st.timer = 0; askGrpcTrialFor(cid, aid || active.aid, active.bvid); }, delay);
      }
      return;
    }

    st.done = true;
    if (st.timer) { clearTimeout(st.timer); st.timer = 0; }
    const trial = (resp.parsed && resp.parsed.qnTrialInfo) || null;
    const usable = sanitizeTrialTracks(resp.web);
    const usedWeb = usable || resp.web;
    recordTrialMediaUrls(usedWeb);
    trialWeb = { web: usedWeb, reply: usedWeb, cid: cid, aid: aid, bvid: bvid, trialAble: trial ? trial.trialAble : null, parsed: resp.parsed || {} };
    mergeGrpcTrial(usedWeb.data, resp.parsed || {});
    try { win.dispatchEvent(new win.CustomEvent('bt60-trial-ready', { detail: { quality: usedWeb.data.quality } })); } catch (e) { /* ignore */ }

    const unlockedQns = ((usedWeb.data && usedWeb.data.accept_quality) || []).filter(function (q) { return q > 80; });
    const best = unlockedQns.length ? unlockedQns[0] : (usedWeb.data.quality || 0);
    const curQn = readPlayerCurrentQn();
    const isUsingTrial = curQn > 80 && unlockedQns.indexOf(curQn) !== -1;
    setUiState({
      phase: isUsingTrial ? 'active' : 'ready',
      unlockedQns: unlockedQns,
      bestQn: best,
      curQn: curQn || uiState.curQn,
      error: ''
    });
  }

  function readPlayerCurrentQn() {
    try {
      const p = win.player;
      if (!p || typeof p.getQuality !== 'function') return 0;
      const q = p.getQuality() || {};
      return (typeof q.realQ === 'number' && q.realQ) || q.nowQ || 0;
    } catch (e) { return 0; }
  }

  function sanitizeTrialTracks(web) {
    try {
      if (!web || !web.data || !web.data.dash) return null;
      const d = web.data;
      const okTrack = function (t) { return t && t.SegmentBase && t.SegmentBase.Initialization && t.SegmentBase.indexRange; };
      const videos = (d.dash.video || []).filter(okTrack);
      const audios = (d.dash.audio || []).filter(okTrack);
      if (!videos.length || !audios.length) return null;
      const availIds = new Set(videos.map(function (v) { return v.id; }));
      const out = JSON.parse(JSON.stringify(web));
      out.data.dash.video = videos;
      out.data.dash.audio = audios;
      out.data.support_formats = (out.data.support_formats || []).filter(function (f) { return availIds.has(f.quality); });
      for (const f of out.data.support_formats) {
        f.limit_watch_reason = 0;
        f.can_watch_qn_reason = 0;
        f.superscript = '';
      }
      out.data.accept_quality = out.data.support_formats.map(function (f) { return f.quality; }).sort(function (a, b) { return b - a; });
      const best = Math.max.apply(null, videos.map(function (v) { return v.id; }));
      out.data.quality = best;
      out.data.format = (out.data.support_formats.find(function (f) { return f.quality === best; }) || {}).format || out.data.format;
      return out;
    } catch (e) { return null; }
  }

  function cidOf(rawUrl) {
    try { return new URL(rawUrl, location.href).searchParams.get('cid') || ''; } catch (e) { return ''; }
  }

  function mergeGrpcTrial(grpcData, parsed) {
    try {
      // 解锁浏览器 HDR 显示门槛：让 B 站网页播放器在非 HDR 显示器上报环境下也允许展示/切换 HDR 真彩(125)
      try {
        if (grpcData && grpcData.dash && Array.isArray(grpcData.dash.video) &&
            grpcData.dash.video.some(function (v) { return v && v.id >= 125; })) {
          if (win.localStorage && win.localStorage.getItem('bilibili_player_force_hdr') !== '1') {
            win.localStorage.setItem('bilibili_player_force_hdr', '1');
          }
        }
      } catch (e) { /* ignore */ }
      win.__bt60GrpcTrial = { web: grpcData, parsed: parsed, at: Date.now() };
      const target = win.__playinfo__;
      if (!target || !target.data) return;
      const d = target.data;
      // 只补充可用轨道与解锁清晰度标记，不改动 d.quality 以免覆盖用户默认画质习惯
      if (d.dash && grpcData.dash && Array.isArray(grpcData.dash.video) && grpcData.dash.video.length) {
        const have = new Set((d.dash.video || []).map(function (v) { return v.id + ':' + v.codecid; }));
        for (const v of grpcData.dash.video) {
          const sig = v.id + ':' + v.codecid;
          if (!have.has(sig)) { d.dash.video.push(v); have.add(sig); }
        }
      }
      if (Array.isArray(grpcData.support_formats) && Array.isArray(d.support_formats)) {
        const avail = new Set(((grpcData.dash && grpcData.dash.video) || []).map(function (v) { return v.id; }));
        for (const f of grpcData.support_formats) {
          if (!avail.has(f.quality)) continue;
          const existing = d.support_formats.find(function (x) { return x.quality === f.quality; });
          if (existing) {
            existing.limit_watch_reason = 0;
            existing.can_watch_qn_reason = 0;
            existing.superscript = '';
            if (Array.isArray(f.codecs) && f.codecs.length) {
              existing.codecs = Array.from(new Set((existing.codecs || []).concat(f.codecs)));
            }
          } else {
            d.support_formats.push(Object.assign({}, f, { limit_watch_reason: 0, can_watch_qn_reason: 0, superscript: '' }));
          }
        }
        if (Array.isArray(d.accept_quality)) {
          for (const q of avail) {
            if (d.accept_quality.indexOf(q) === -1) d.accept_quality.push(q);
          }
          d.accept_quality.sort(function (a, b) { return b - a; });
        }
      }
      if (d.view_info && typeof d.view_info === 'object') {
        if (d.view_info.qn_trial_info) d.view_info.qn_trial_info.trial_able = false;
        delete d.view_info.high_definition_trial_info;
        delete d.view_info.pay_tip;
        delete d.view_info.open_prompt_bar;
      }
    } catch (e) { /* ignore */ }
  }

  /* ======================= B 站播放器原生风格 UI ======================= */
  const UI_STYLE = `
    .bpx-player-try-look,
    .bpx-player-pay-panel,
    .bpx-player-vip-dialog,
    .bt60-unlocked-item [class*="badge-bigvip"],
    .bt60-unlocked-item [class*="badge-vip"] {
      display: none !important;
    }

    .bpx-player-control-wrap:has(#bt60-ctrl-wrap.bt60-open),
    .bpx-player-control-entity:has(#bt60-ctrl-wrap.bt60-open) {
      opacity: 1 !important;
      visibility: visible !important;
    }

    #bt60-ctrl-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      height: 22px;
      margin-right: 12px;
      vertical-align: middle;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", "PingFang SC", "Microsoft YaHei", sans-serif;
      user-select: none;
    }

    #bt60-ctrl-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 22px;
      padding: 0 4px;
      border: none;
      background: transparent;
      color: hsla(0, 0%, 100%, 0.85) !important;
      font-size: 13px;
      font-weight: 500;
      line-height: 22px;
      white-space: nowrap;
      cursor: pointer;
      transition: color 140ms ease;
    }
    #bt60-ctrl-btn:hover,
    #bt60-ctrl-wrap.bt60-open #bt60-ctrl-btn {
      color: #00AEEC !important;
    }

    .bt60-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex-shrink: 0;
      background: rgba(255, 255, 255, 0.32);
      transition: background-color 180ms ease;
    }
    .bt60-dot[data-state="active"]  { background: #00AEEC; }
    .bt60-dot[data-state="ready"]   { background: #2AC864; }
    .bt60-dot[data-state="loading"] { background: #00AEEC; animation: bt60-pulse 1.1s ease-in-out infinite; }
    .bt60-dot[data-state="no-key"]  { background: #FFB020; }
    .bt60-dot[data-state="error"]   { background: #FB7299; }

    @keyframes bt60-pulse {
      0%, 100% { opacity: 0.35; }
      50% { opacity: 1; }
    }

    #bt60-panel {
      position: absolute;
      bottom: 38px;
      left: 50%;
      width: 236px;
      padding: 14px;
      border-radius: 6px;
      background: rgba(21, 21, 21, 0.94);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.48);
      color: #ffffff !important;
      font-size: 12px;
      line-height: 1.4;
      text-align: left;
      z-index: 100001;
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transform-origin: bottom center;
      transform: translate(-50%, 8px) scale(0.97);
      transition:
        opacity 150ms cubic-bezier(0.2, 0, 0, 1),
        transform 180ms cubic-bezier(0.2, 0, 0, 1),
        visibility 180ms;
    }

    #bt60-ctrl-wrap.bt60-open #bt60-panel {
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
      transform: translate(-50%, 0) scale(1);
    }

    #bt60-panel .bt60-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    #bt60-panel .bt60-head {
      padding-bottom: 10px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }

    #bt60-panel .bt60-title {
      font-size: 13px;
      font-weight: 600;
      color: #ffffff !important;
    }

    #bt60-panel .bt60-switch {
      position: relative;
      width: 34px;
      height: 18px;
      border: none;
      border-radius: 9px;
      padding: 0;
      background: rgba(255, 255, 255, 0.22);
      cursor: pointer;
      transition: background-color 160ms ease;
    }
    #bt60-panel .bt60-switch[aria-checked="true"] {
      background: #00AEEC;
    }
    #bt60-panel .bt60-switch::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 14px;
      height: 14px;
      border-radius: 50%;
      background: #ffffff;
      transition: transform 160ms cubic-bezier(0.2, 0, 0, 1);
    }
    #bt60-panel .bt60-switch[aria-checked="true"]::after {
      transform: translateX(16px);
    }

    #bt60-panel .bt60-status {
      padding: 10px 0;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    }
    #bt60-panel .bt60-status-main {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      color: rgba(255, 255, 255, 0.94) !important;
      font-weight: 500;
    }
    #bt60-panel .bt60-status-text {
      color: rgba(255, 255, 255, 0.94) !important;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 112px;
    }
    #bt60-panel .bt60-status-meta {
      color: rgba(255, 255, 255, 0.56) !important;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 104px;
    }

    #bt60-panel .bt60-sec {
      padding-top: 10px;
    }
    #bt60-panel .bt60-label {
      color: rgba(255, 255, 255, 0.6) !important;
      font-size: 12px;
    }

    #bt60-panel .bt60-key-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    #bt60-panel .bt60-key-input-wrap {
      position: relative;
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
    }
    #bt60-panel .bt60-key-input {
      width: 100%;
      height: 28px;
      padding: 0 26px 0 8px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 4px;
      background: rgba(255, 255, 255, 0.06);
      color: #ffffff !important;
      font-size: 12px;
      outline: none;
      box-sizing: border-box;
      transition: border-color 140ms ease;
    }
    #bt60-panel .bt60-key-input:focus {
      border-color: #00AEEC;
    }
    #bt60-panel .bt60-key-input::placeholder {
      color: rgba(255, 255, 255, 0.34);
    }
    #bt60-panel .bt60-eye-btn {
      position: absolute;
      right: 4px;
      width: 20px;
      height: 20px;
      border: none;
      background: transparent;
      color: rgba(255, 255, 255, 0.48) !important;
      cursor: pointer;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: color 140ms ease;
    }
    #bt60-panel .bt60-eye-btn:hover {
      color: rgba(255, 255, 255, 0.88) !important;
    }

    #bt60-panel .bt60-save-btn {
      height: 28px;
      padding: 0 10px;
      border: none;
      border-radius: 4px;
      background: #00AEEC;
      color: #ffffff !important;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      flex-shrink: 0;
      transition: background-color 140ms ease;
    }
    #bt60-panel .bt60-save-btn:hover {
      background: #1EC0F7;
    }
    #bt60-panel .bt60-save-btn.bt60-saved {
      background: #2AC864;
    }

    #bt60-panel .bt60-key-tag {
      font-size: 11px;
      color: rgba(255, 255, 255, 0.48) !important;
    }
    #bt60-panel .bt60-key-tag[data-ok="1"] {
      color: #2AC864 !important;
    }
  `;

  let styleInjected = false;
  let uiRefs = null;
  let panelOpen = false;

  function injectStyles() {
    if (styleInjected || !document.head) return;
    const st = document.createElement('style');
    st.id = 'bt60-style';
    st.textContent = UI_STYLE;
    document.head.appendChild(st);
    styleInjected = true;
  }

  function setPanelOpen(next) {
    panelOpen = !!next;
    if (uiRefs && uiRefs.wrap) {
      uiRefs.wrap.classList.toggle('bt60-open', panelOpen);
    }
  }

  function formatStatusText(st) {
    if (!cfg.enabled || st.phase === 'off') return { text: '已关闭', meta: '—', dot: 'off' };
    if (!accessKey || st.phase === 'no-key') return { text: '未填 Key', meta: '—', dot: 'no-key' };
    if (st.phase === 'loading') return { text: '解锁中', meta: '—', dot: 'loading' };
    if (st.phase === 'error') return { text: st.error || '拉取失败', meta: '重试中', dot: 'error' };
    if (st.phase === 'active') {
      const curLabel = core.qualityName(st.curQn || st.bestQn);
      const topLabel = st.bestQn ? ('最高 ' + core.qualityName(st.bestQn)) : '已解锁';
      return { text: curLabel, meta: topLabel, dot: 'active' };
    }
    if (st.phase === 'ready') {
      const topLabel = st.bestQn ? ('最高 ' + core.qualityName(st.bestQn)) : '无可解锁高画质';
      return { text: st.unlockedQns.length ? '已解锁' : '无试用高画质', meta: topLabel, dot: 'ready' };
    }
    return { text: st.curQn ? core.qualityName(st.curQn) : '等待视频', meta: '—', dot: 'idle' };
  }

  function renderUiState() {
    if (!uiRefs) return;
    const view = formatStatusText(uiState);
    uiRefs.btnDot.setAttribute('data-state', view.dot);
    uiRefs.statusDot.setAttribute('data-state', view.dot);
    uiRefs.statusText.textContent = view.text;
    uiRefs.statusText.title = view.text;
    uiRefs.statusMeta.textContent = view.meta;
    uiRefs.statusMeta.title = uiState.unlockedQns.length
      ? ('已解锁: ' + uiState.unlockedQns.map(core.qualityName).join(' / '))
      : view.meta;
    uiRefs.switchBtn.setAttribute('aria-checked', cfg.enabled ? 'true' : 'false');
    uiRefs.keyTag.textContent = accessKey ? '已设置' : '未设置';
    uiRefs.keyTag.setAttribute('data-ok', accessKey ? '1' : '0');
    syncNativeQualityMenuBadges();
  }
  stateListeners.add(renderUiState);

  function buildPlayerControl() {
    const wrap = document.createElement('div');
    wrap.id = 'bt60-ctrl-wrap';

    const btn = document.createElement('button');
    btn.id = 'bt60-ctrl-btn';
    btn.type = 'button';
    btn.innerHTML = '<span class="bt60-dot" data-state="idle"></span><span>试用</span>';

    const panel = document.createElement('div');
    panel.id = 'bt60-panel';
    panel.innerHTML =
      '<div class="bt60-row bt60-head">' +
        '<span class="bt60-title">bili试用</span>' +
        '<button type="button" class="bt60-switch" role="switch" aria-checked="true" aria-label="开关"></button>' +
      '</div>' +
      '<div class="bt60-row bt60-status">' +
        '<span class="bt60-status-main"><span class="bt60-dot" data-state="idle"></span><span class="bt60-status-text">等待视频</span></span>' +
        '<span class="bt60-status-meta">—</span>' +
      '</div>' +
      '<div class="bt60-sec">' +
        '<div class="bt60-row" style="margin-bottom:6px">' +
          '<span class="bt60-label">Access Key</span>' +
          '<span class="bt60-key-tag" data-ok="0">未设置</span>' +
        '</div>' +
        '<div class="bt60-key-row">' +
          '<div class="bt60-key-input-wrap">' +
            '<input type="password" class="bt60-key-input" placeholder="输入 App access_key" autocomplete="off" spellcheck="false" />' +
            '<button type="button" class="bt60-eye-btn" title="显示/隐藏" aria-label="显示或隐藏">' +
              '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>' +
            '</button>' +
          '</div>' +
          '<button type="button" class="bt60-save-btn">保存</button>' +
        '</div>' +
      '</div>';

    wrap.appendChild(btn);
    wrap.appendChild(panel);

    const btnDot = btn.querySelector('.bt60-dot');
    const switchBtn = panel.querySelector('.bt60-switch');
    const statusDot = panel.querySelector('.bt60-status .bt60-dot');
    const statusText = panel.querySelector('.bt60-status-text');
    const statusMeta = panel.querySelector('.bt60-status-meta');
    const keyTag = panel.querySelector('.bt60-key-tag');
    const keyInput = panel.querySelector('.bt60-key-input');
    const eyeBtn = panel.querySelector('.bt60-eye-btn');
    const saveBtn = panel.querySelector('.bt60-save-btn');

    keyInput.value = accessKey;

    for (const evName of ['click', 'mousedown', 'dblclick', 'keydown', 'keyup', 'keypress']) {
      panel.addEventListener(evName, function (e) { e.stopPropagation(); });
    }

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      setPanelOpen(!panelOpen);
      if (panelOpen) {
        keyInput.value = accessKey;
        renderUiState();
      }
    });

    switchBtn.addEventListener('click', function () {
      cfg.enabled = !cfg.enabled;
      GM_setValue(KEY_ENABLED, cfg.enabled);
      if (!cfg.enabled) {
        setUiState({ phase: 'off', error: '' });
      } else {
        setUiState({ phase: accessKey ? 'idle' : 'no-key', error: '' });
        resetTrialRetries(true);
        askGrpcTrial();
      }
    });

    eyeBtn.addEventListener('click', function () {
      keyInput.type = keyInput.type === 'password' ? 'text' : 'password';
    });

    let saveFeedbackTimer = 0;
    function commitKey() {
      const nextKey = String(keyInput.value || '').trim();
      accessKey = nextKey;
      GM_setValue(KEY_AK, nextKey);
      clearTimeout(saveFeedbackTimer);
      saveBtn.textContent = nextKey ? '已保存' : '已清除';
      saveBtn.classList.add('bt60-saved');
      saveFeedbackTimer = setTimeout(function () {
        saveBtn.textContent = '保存';
        saveBtn.classList.remove('bt60-saved');
      }, 1400);

      if (!nextKey) {
        setUiState({ phase: 'no-key', unlockedQns: [], bestQn: 0, error: '' });
      } else if (cfg.enabled) {
        resetTrialRetries(true);
        askGrpcTrial();
      }
      renderUiState();
    }

    saveBtn.addEventListener('click', commitKey);
    keyInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitKey();
      } else if (e.key === 'Escape') {
        setPanelOpen(false);
      }
    });

    uiRefs = { wrap, btn, panel, btnDot, switchBtn, statusDot, statusText, statusMeta, keyTag, keyInput, saveBtn };
    renderUiState();
    return wrap;
  }

  function findPlayerRightBar() {
    const bar = document.querySelector('.bpx-player-control-bottom-right')
      || document.querySelector('.bpx-player-ctrl-bottom-right');
    if (bar) return bar;
    const qBtn = document.querySelector('.bpx-player-ctrl-quality');
    return (qBtn && qBtn.parentElement) || null;
  }

  function ensureUiMounted() {
    injectStyles();
    const existing = document.getElementById('bt60-ctrl-wrap');
    if (existing && existing.isConnected) return true;
    const rightBar = findPlayerRightBar();
    if (!rightBar) return false;
    const wrap = buildPlayerControl();
    const qualityBtn = rightBar.querySelector('.bpx-player-ctrl-quality');
    if (qualityBtn && qualityBtn.parentNode === rightBar) {
      rightBar.insertBefore(wrap, qualityBtn);
    } else {
      rightBar.insertBefore(wrap, rightBar.firstChild);
    }
    return true;
  }

  function parseQualityItemQn(item) {
    if (!item || !item.getAttribute) return 0;
    const dv = parseInt(item.getAttribute('data-value') || item.getAttribute('data-qn') || '0', 10);
    if (dv > 0) return dv;
    const txt = String(item.textContent || '').replace(/\s+/g, '');
    if (/8K/i.test(txt)) return 127;
    if (/杜比/.test(txt)) return 126;
    if (/HDR/i.test(txt)) return 125;
    if (/4K/i.test(txt)) return 120;
    if (/1080P60|60帧/i.test(txt)) return 116;
    if (/1080P\+|高码率/i.test(txt)) return 112;
    if (/1080P/i.test(txt)) return 80;
    if (/720P60/i.test(txt)) return 74;
    if (/720P/i.test(txt)) return 64;
    if (/480P/i.test(txt)) return 32;
    if (/360P/i.test(txt)) return 16;
    return 0;
  }

  function syncNativeQualityMenuBadges() {
    try {
      const items = document.querySelectorAll('.bpx-player-ctrl-quality-menu-item');
      if (!items || !items.length) return;
      const unlocked = new Set(cfg.enabled ? (uiState.unlockedQns || []) : []);
      for (const item of items) {
        const qn = parseQualityItemQn(item);
        item.classList.toggle('bt60-unlocked-item', qn > 80 && unlocked.has(qn));
      }
    } catch (e) { /* ignore */ }
  }

  function requestPlayerQuality(qn) {
    try {
      const p = win.player;
      if (!p || typeof p.requestQuality !== 'function') return false;
      p.requestQuality(qn);
      setUiState({ phase: 'active', curQn: qn });
      return true;
    } catch (e) { return false; }
  }

  function bindGlobalUiEvents() {
    // 捕获期接管 B 站原生清晰度菜单点击：对已解锁的高画质直接调 player.requestQuality，绕开菜单层大会员弹窗拦截
    document.addEventListener('click', function (e) {
      if (cfg.enabled && accessKey) {
        const item = e.target && e.target.closest && e.target.closest('.bpx-player-ctrl-quality-menu-item');
        if (item) {
          const qn = parseQualityItemQn(item);
          if (qn > 80) {
            const avail = (trialWeb && trialWeb.reply && trialWeb.reply.data && trialWeb.reply.data.accept_quality) || [];
            if (avail.indexOf(qn) !== -1) {
              e.preventDefault();
              e.stopImmediatePropagation();
              e.stopPropagation();
              requestPlayerQuality(qn);
              return;
            }
            if (activeTrialPromise && !trialWeb) {
              e.preventDefault();
              e.stopImmediatePropagation();
              e.stopPropagation();
              Promise.race([activeTrialPromise, sleep(5000)]).then(function () {
                const readyAvail = (trialWeb && trialWeb.reply && trialWeb.reply.data && trialWeb.reply.data.accept_quality) || [];
                if (readyAvail.indexOf(qn) !== -1) requestPlayerQuality(qn);
              });
              return;
            }
          }
        }
      }
      if (!panelOpen || !uiRefs) return;
      if (!uiRefs.wrap.contains(e.target)) setPanelOpen(false);
    }, true);

    document.addEventListener('keydown', function (e) {
      if (panelOpen && e.key === 'Escape') setPanelOpen(false);
    });
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('打开 bili试用 面板', function () {
      ensureUiMounted();
      setPanelOpen(true);
    });
  }

  /* ======================= WBI 预热、DOM 监听与 SPA 同步 ======================= */
  function refreshWbi() {
    if (typeof origFetch !== 'function') return;
    try {
      origFetch.call(win, 'https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' })
        .then(function (r) { return r.json(); })
        .then(noteWbiFromJson)
        .catch(function () {});
    } catch (e) { /* ignore */ }
  }
  refreshWbi();
  setInterval(function () { if (!getMixinKey()) refreshWbi(); }, 30 * 60 * 1000);

  function startDomWatchers() {
    bindGlobalUiEvents();
    ensureUiMounted();
    scanAndDismissVipPopups(document.body);

    if (typeof MutationObserver === 'function' && document.body) {
      const obs = new MutationObserver(function (mutations) {
        let needUi = !document.getElementById('bt60-ctrl-wrap');
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (!node || node.nodeType !== 1 || isOwnUi(node)) continue;
            if (cfg.enabled) scanAndDismissVipPopups(node);
            if (needUi && (node.classList && (node.classList.contains('bpx-player-control-bottom-right') || node.classList.contains('bpx-player-ctrl-quality') || (node.querySelector && (node.querySelector('.bpx-player-control-bottom-right') || node.querySelector('.bpx-player-ctrl-quality')))))) {
              needUi = false;
              ensureUiMounted();
            }
          }
        }
      });
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        startDomWatchers();
        setTimeout(askGrpcTrial, 300);
      }, { once: true });
    } else {
      startDomWatchers();
      setTimeout(askGrpcTrial, 300);
    }
  } catch (e) { /* ignore */ }

  let lastHref = location.href;
  setInterval(function () {
    try {
      ensureUiMounted();
      syncNativeQualityMenuBadges();
      const cur = readPlayerCurrentQn();
      if (cur && cur !== uiState.curQn) {
        const isUsingTrial = !!(trialWeb && cur > 80 && uiState.unlockedQns.indexOf(cur) !== -1);
        const nextPhase = trialWeb ? (isUsingTrial ? 'active' : 'ready') : uiState.phase;
        setUiState({ curQn: cur, phase: nextPhase });
      }
      if (location.href === lastHref) return;
      lastHref = location.href;
      const b = urlBvid();
      if (!b) { resetActive('', '', ''); return; }
      if (b !== active.bvid) {
        resetActive('', '', b, true);
        const ids = readVideoIds();
        if (ids.cid && ids.bvid === b) { resetActive(ids.cid, ids.aid, b); askGrpcTrialFor(ids.cid, ids.aid, b); }
      }
    } catch (e) { /* ignore */ }
  }, 800);
})();
