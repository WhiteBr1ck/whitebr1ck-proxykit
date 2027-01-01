/*
 * Quantumult X · B 站 App gRPC 试用画质解锁（PlayViewUnite）
 * - 请求期（script-request-body）：向 PlayViewUniteReq.vod (field 1) 注入 isNeedTrial=1 (field 11) 与 fourk=1 (field 8)，
 *   不改写用户所选 qn，完整保留所有未知 protobuf 字段；请求头将网络状态设为 WIFI（x-bili-network-bin）并偏好未压缩响应。
 * - 响应期（script-response-body）：若为未压缩 gRPC 帧（flag=0），仅对实际带有 dashVideo 的轨道清除
 *   StreamInfo.limit / needVip / superscript，并在存在高画质试用流时移除 qnTrialInfo 试看弹窗字段；
 *   遇到压缩帧或异常结构原样放行，绝不破坏播放。
 */
(function () {
  'use strict';

  /* ======================= 极简 Protobuf Wire 编解码 ======================= */
  function readVarint(buf, pos) {
    let result = 0n;
    let shift = 0n;
    let b;
    do {
      if (pos >= buf.length) throw new Error('varint eof');
      b = buf[pos++];
      result |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if (shift > 70n) throw new Error('varint overflow');
    } while (b & 0x80);
    return [result, pos];
  }

  function encodeVarint(val) {
    let v = BigInt(val);
    if (v < 0n) v = BigInt.asUintN(64, v);
    const out = [];
    while (v >= 0x80n) {
      out.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    out.push(Number(v));
    return Uint8Array.from(out);
  }

  function concatBytes(parts) {
    let total = 0;
    for (let i = 0; i < parts.length; i++) total += parts[i].length;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < parts.length; i++) {
      out.set(parts[i], off);
      off += parts[i].length;
    }
    return out;
  }

  function encodeFieldVarint(fieldNum, value) {
    return concatBytes([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
  }

  function encodeFieldBytes(fieldNum, payload) {
    return concatBytes([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
  }

  /**
   * 拆解单层 protobuf 为保真字段列表：每个元素保留原始字节 raw，避免未知字段丢失。
   */
  function parseRawFields(buf) {
    const fields = [];
    let pos = 0;
    while (pos < buf.length) {
      const start = pos;
      const tagRes = readVarint(buf, pos);
      const tag = Number(tagRes[0]);
      pos = tagRes[1];
      const fn = tag >>> 3;
      const wire = tag & 7;
      if (fn <= 0) throw new Error('invalid field number');
      let value = null;
      if (wire === 0) {
        const vr = readVarint(buf, pos);
        value = vr[0];
        pos = vr[1];
      } else if (wire === 1) {
        if (pos + 8 > buf.length) throw new Error('fixed64 eof');
        value = buf.subarray(pos, pos + 8);
        pos += 8;
      } else if (wire === 2) {
        const lr = readVarint(buf, pos);
        const len = Number(lr[0]);
        pos = lr[1];
        if (len < 0 || pos + len > buf.length) throw new Error('bytes eof');
        value = buf.subarray(pos, pos + len);
        pos += len;
      } else if (wire === 5) {
        if (pos + 4 > buf.length) throw new Error('fixed32 eof');
        value = buf.subarray(pos, pos + 4);
        pos += 4;
      } else {
        throw new Error('unsupported wire ' + wire);
      }
      fields.push({ fn: fn, wire: wire, value: value, raw: buf.subarray(start, pos) });
    }
    return fields;
  }

  /* ======================= gRPC 帧封装 ======================= */
  function readGrpcFrames(buf) {
    if (!buf || buf.length < 5) return null;
    const frames = [];
    let pos = 0;
    while (pos + 5 <= buf.length) {
      const flag = buf[pos];
      const len = ((buf[pos + 1] << 24) | (buf[pos + 2] << 16) | (buf[pos + 3] << 8) | buf[pos + 4]) >>> 0;
      if (pos + 5 + len > buf.length) return null;
      frames.push({ flag: flag, data: buf.subarray(pos + 5, pos + 5 + len) });
      pos += 5 + len;
    }
    if (pos !== buf.length || !frames.length) return null;
    return frames;
  }

  function packGrpcFrames(frames) {
    const parts = [];
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const len = f.data.length;
      const head = new Uint8Array([
        f.flag & 0xff,
        (len >>> 24) & 0xff,
        (len >>> 16) & 0xff,
        (len >>> 8) & 0xff,
        len & 0xff
      ]);
      parts.push(head, f.data);
    }
    return concatBytes(parts);
  }

  /* ======================= PlayViewUnite 请求改写 ======================= */
  function patchVideoVod(vodBytes) {
    const fields = parseRawFields(vodBytes);
    const out = [];
    let sawFourk = false;
    let sawTrial = false;

    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.fn === 8 && f.wire === 0) {
        sawFourk = true;
        out.push(encodeFieldVarint(8, 1));
      } else if (f.fn === 11 && f.wire === 0) {
        sawTrial = true;
        out.push(encodeFieldVarint(11, 1));
      } else {
        out.push(f.raw);
      }
    }
    if (!sawFourk) out.push(encodeFieldVarint(8, 1));
    if (!sawTrial) out.push(encodeFieldVarint(11, 1));
    return concatBytes(out);
  }

  function patchPlayViewUniteRequestBytes(bodyBytes) {
    const buf = bodyBytes instanceof Uint8Array ? bodyBytes : new Uint8Array(bodyBytes);
    const frames = readGrpcFrames(buf);
    if (!frames || !frames.length) return null;
    if (frames[0].flag !== 0) return null; // 压缩请求帧不强行改动

    const topFields = parseRawFields(frames[0].data);
    let patchedVod = false;
    const nextTop = [];
    for (let i = 0; i < topFields.length; i++) {
      const f = topFields[i];
      if (f.fn === 1 && f.wire === 2 && !patchedVod) {
        const newVod = patchVideoVod(f.value);
        nextTop.push(encodeFieldBytes(1, newVod));
        patchedVod = true;
      } else {
        nextTop.push(f.raw);
      }
    }
    if (!patchedVod) return null;

    const nextFrames = frames.slice();
    nextFrames[0] = { flag: 0, data: concatBytes(nextTop) };
    return packGrpcFrames(nextFrames);
  }

  /* ======================= PlayViewUnite 响应清洗 ======================= */
  function patchStreamInfo(siBytes) {
    const fields = parseRawFields(siBytes);
    const out = [];
    let quality = 0;
    let changed = false;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.fn === 1 && f.wire === 0) quality = Number(f.value);
      // 清除前端锁定：limit(5)=0, needVip(6)=0, superscript(13)移除
      if ((f.fn === 5 || f.fn === 6) && f.wire === 0 && f.value !== 0n) {
        changed = true;
        continue;
      }
      if (f.fn === 13 && f.wire === 2 && f.value.length > 0) {
        changed = true;
        continue;
      }
      out.push(f.raw);
    }
    return { bytes: changed ? concatBytes(out) : siBytes, quality: quality, changed: changed };
  }

  function patchVodInfo(vodBytes) {
    const fields = parseRawFields(vodBytes);
    const out = [];
    let changed = false;
    let hasHighTrialStream = false;

    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.fn === 5 && f.wire === 2) {
        const sFields = parseRawFields(f.value);
        let hasDashVideo = false;
        for (let j = 0; j < sFields.length; j++) {
          if (sFields[j].fn === 2 && sFields[j].wire === 2 && sFields[j].value.length > 0) {
            hasDashVideo = true;
            break;
          }
        }
        if (hasDashVideo) {
          const nextStream = [];
          let streamChanged = false;
          for (let j = 0; j < sFields.length; j++) {
            const sf = sFields[j];
            if (sf.fn === 1 && sf.wire === 2) {
              const res = patchStreamInfo(sf.value);
              if (res.quality > 80) hasHighTrialStream = true;
              if (res.changed) {
                streamChanged = true;
                nextStream.push(encodeFieldBytes(1, res.bytes));
              } else {
                nextStream.push(sf.raw);
              }
            } else {
              nextStream.push(sf.raw);
            }
          }
          if (streamChanged) {
            changed = true;
            out.push(encodeFieldBytes(5, concatBytes(nextStream)));
          } else {
            out.push(f.raw);
          }
        } else {
          out.push(f.raw);
        }
      } else {
        out.push(f.raw);
      }
    }
    return { bytes: changed ? concatBytes(out) : vodBytes, changed: changed, hasHighTrialStream: hasHighTrialStream };
  }

  function patchPlayViewUniteResponseBytes(bodyBytes) {
    const buf = bodyBytes instanceof Uint8Array ? bodyBytes : new Uint8Array(bodyBytes);
    const frames = readGrpcFrames(buf);
    if (!frames || !frames.length) return null;
    if (frames[0].flag !== 0) return null; // gzip 响应帧原样放行

    const topFields = parseRawFields(frames[0].data);
    let vodChanged = false;
    let hasHighTrialStream = false;
    let nextVodBytes = null;

    for (let i = 0; i < topFields.length; i++) {
      const f = topFields[i];
      if (f.fn === 1 && f.wire === 2) {
        const res = patchVodInfo(f.value);
        vodChanged = res.changed;
        hasHighTrialStream = res.hasHighTrialStream;
        nextVodBytes = res.bytes;
        break;
      }
    }

    let droppedTrialBanner = false;
    const nextTop = [];
    for (let i = 0; i < topFields.length; i++) {
      const f = topFields[i];
      if (f.fn === 1 && f.wire === 2 && vodChanged && nextVodBytes) {
        nextTop.push(encodeFieldBytes(1, nextVodBytes));
      } else if (f.fn === 7 && f.wire === 2 && hasHighTrialStream) {
        // 仅当确实拿到高画质流时移除 qnTrialInfo 试看弹窗提示
        droppedTrialBanner = true;
      } else {
        nextTop.push(f.raw);
      }
    }

    if (!vodChanged && !droppedTrialBanner) return null;
    const nextFrames = frames.slice();
    nextFrames[0] = { flag: 0, data: concatBytes(nextTop) };
    return packGrpcFrames(nextFrames);
  }

  function patchRequestHeaders(origHeaders) {
    const headers = Object.assign({}, origHeaders || {});
    for (const k of Object.keys(headers)) {
      const lk = k.toLowerCase();
      // 删除旧 Content-Length，让圈 X 按新 bodyBytes 长度重算，避免 HTTP/2 帧长不匹配把整条 gRPC 长连接卡死
      if (lk === 'content-length') {
        delete headers[k];
      } else if (lk === 'x-bili-network-bin') {
        // Network.type=1 (WIFI) -> base64([0x08, 0x01]) = "CAEB"
        headers[k] = 'CAEB';
      }
    }
    return headers;
  }

  function patchResponseHeaders(origHeaders) {
    const headers = Object.assign({}, origHeaders || {});
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'content-length') delete headers[k];
    }
    return headers;
  }

  /* ======================= Node 测试导出 / QX 运行入口 ======================= */
  if (typeof module === 'object' && module.exports) {
    module.exports = {
      readGrpcFrames: readGrpcFrames,
      packGrpcFrames: packGrpcFrames,
      patchPlayViewUniteRequestBytes: patchPlayViewUniteRequestBytes,
      patchPlayViewUniteResponseBytes: patchPlayViewUniteResponseBytes,
      patchRequestHeaders: patchRequestHeaders,
      patchResponseHeaders: patchResponseHeaders
    };
    return;
  }

  try {
    // 对齐 Biliverse/Global 圈 X 写法：删掉旧 Content-Length 并同时返回 url / headers / bodyBytes（ArrayBuffer）
    if (typeof $request !== 'undefined' && $request && $request.bodyBytes && typeof $response === 'undefined') {
      const inBuf = $request.bodyBytes instanceof Uint8Array ? $request.bodyBytes : new Uint8Array($request.bodyBytes);
      const inFlag = inBuf.length ? inBuf[0] : -1;
      const patched = patchPlayViewUniteRequestBytes(inBuf);
      if (patched) {
        if (typeof console !== 'undefined' && console.log) {
          console.log('[bili-trial-qx] ok flag=' + inFlag + ' bytes=' + inBuf.length + '->' + patched.length);
        }
        const out = {
          headers: patchRequestHeaders($request.headers),
          bodyBytes: patched.buffer.slice(patched.byteOffset, patched.byteOffset + patched.byteLength)
        };
        if ($request.url) out.url = $request.url;
        $done(out);
        return;
      }
      if (typeof console !== 'undefined' && console.log) {
        console.log('[bili-trial-qx] passthrough flag=' + inFlag + ' bytes=' + inBuf.length);
      }
      $done({});
      return;
    }

    if (typeof $response !== 'undefined' && $response && $response.bodyBytes) {
      const patched = patchPlayViewUniteResponseBytes($response.bodyBytes);
      if (patched) {
        $done({
          headers: patchResponseHeaders($response.headers),
          bodyBytes: patched.buffer.slice(patched.byteOffset, patched.byteOffset + patched.byteLength)
        });
        return;
      }
      $done({});
      return;
    }
  } catch (e) {
    if (typeof console !== 'undefined' && console.log) console.log('[bili-trial-qx] err:', String(e && e.message || e));
  }
  if (typeof $done === 'function') $done({});
})();
