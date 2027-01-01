/*
 * Quantumult X · B 站 App gRPC 试用画质解锁（PlayViewUnite，支持 flag=0 未压缩 & flag=1 gzip 压缩请求帧）
 * - 自动解压 iOS B 站发出的 gzip 压缩 gRPC 请求体（flag=1），在 PlayViewUniteReq.vod (field 1) 中
 *   注入 isNeedTrial=1 (field 11) 与 fourk=1 (field 8)，完整保留所有未知字段与用户原选 qn；
 * - 输出为标准未压缩 gRPC 帧（flag=0），同步删除旧 Content-Length 与 grpc-encoding，避免 HTTP/2 帧长冲突。
 */
(function () {
  'use strict';

  /* ======================= 极简纯 JS Gunzip (RFC 1952 + RFC 1951 Inflate) ======================= */
  function buildHuffman(lengths, count) {
    const blCount = new Int32Array(16);
    let maxBits = 0;
    for (let i = 0; i < count; i++) {
      const len = lengths[i];
      if (len > 0) {
        blCount[len]++;
        if (len > maxBits) maxBits = len;
      }
    }
    if (maxBits === 0) return { maxBits: 0, table: new Int32Array(0) };
    const nextCode = new Int32Array(16);
    let code = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      code = (code + blCount[bits - 1]) << 1;
      nextCode[bits] = code;
    }
    const size = 1 << maxBits;
    const table = new Int32Array(size);
    table.fill(-1);
    for (let sym = 0; sym < count; sym++) {
      const len = lengths[sym];
      if (len === 0) continue;
      const c = nextCode[len]++;
      // 反转 bit 顺序以便低位优先直接查表
      let rev = 0;
      for (let b = 0; b < len; b++) rev = (rev << 1) | ((c >>> b) & 1);
      const step = 1 << len;
      const entry = (len << 16) | sym;
      for (let idx = rev; idx < size; idx += step) table[idx] = entry;
    }
    return { maxBits: maxBits, mask: size - 1, table: table };
  }

  const FIXED_LIT_LEN = (function () {
    const l = new Uint8Array(288);
    for (let i = 0; i <= 143; i++) l[i] = 8;
    for (let i = 144; i <= 255; i++) l[i] = 9;
    for (let i = 256; i <= 279; i++) l[i] = 7;
    for (let i = 280; i <= 287; i++) l[i] = 8;
    return buildHuffman(l, 288);
  })();

  const FIXED_DIST = (function () {
    const l = new Uint8Array(32);
    l.fill(5);
    return buildHuffman(l, 32);
  })();

  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  function inflateRaw(src, startOffset, endOffset) {
    let pos = startOffset;
    let bitBuf = 0;
    let bitCnt = 0;

    function needBits(n) {
      while (bitCnt < n) {
        if (pos >= endOffset) throw new Error('inflate eof');
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
    }
    function readBits(n) {
      if (n === 0) return 0;
      needBits(n);
      const v = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return v;
    }
    function readSym(huff) {
      needBits(huff.maxBits);
      const entry = huff.table[bitBuf & huff.mask];
      if (entry < 0) throw new Error('invalid huffman code');
      const len = entry >>> 16;
      bitBuf >>>= len;
      bitCnt -= len;
      return entry & 0xffff;
    }
    function readSymSafe(huff) {
      while (bitCnt < huff.maxBits && pos < endOffset) {
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
      const entry = huff.table[bitBuf & huff.mask];
      if (entry < 0) throw new Error('invalid huffman code');
      const len = entry >>> 16;
      if (len > bitCnt) throw new Error('inflate eof');
      bitBuf >>>= len;
      bitCnt -= len;
      return entry & 0xffff;
    }

    let out = new Uint8Array(Math.max(256, (endOffset - startOffset) * 3));
    let outLen = 0;
    function ensureCap(extra) {
      if (outLen + extra <= out.length) return;
      let next = out.length * 2;
      while (next < outLen + extra) next *= 2;
      const grown = new Uint8Array(next);
      grown.set(out.subarray(0, outLen));
      out = grown;
    }

    let bfinal = 0;
    while (!bfinal) {
      bfinal = readBits(1);
      const btype = readBits(2);
      if (btype === 0) {
        // 未压缩块：对齐到字节边界
        const drop = bitCnt & 7;
        bitBuf >>>= drop;
        bitCnt -= drop;
        // 若 bitBuf 中还有已预读的完整字节，回退 pos
        const unreadBytes = bitCnt >>> 3;
        pos -= unreadBytes;
        bitBuf = 0;
        bitCnt = 0;
        if (pos + 4 > endOffset) throw new Error('stored block header eof');
        const len = src[pos] | (src[pos + 1] << 8);
        const nlen = src[pos + 2] | (src[pos + 3] << 8);
        pos += 4;
        if ((len ^ 0xffff) !== nlen) throw new Error('stored block len mismatch');
        if (pos + len > endOffset) throw new Error('stored block eof');
        ensureCap(len);
        out.set(src.subarray(pos, pos + len), outLen);
        outLen += len;
        pos += len;
      } else if (btype === 1 || btype === 2) {
        let litHuff = FIXED_LIT_LEN;
        let distHuff = FIXED_DIST;
        if (btype === 2) {
          const hlit = readBits(5) + 257;
          const hdist = readBits(5) + 1;
          const hclen = readBits(4) + 4;
          const clLens = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
          const clHuff = buildHuffman(clLens, 19);
          const totalLens = hlit + hdist;
          const lens = new Uint8Array(totalLens);
          let idx = 0;
          while (idx < totalLens) {
            const sym = readSymSafe(clHuff);
            if (sym < 16) {
              lens[idx++] = sym;
            } else if (sym === 16) {
              if (idx === 0) throw new Error('bad repeat 16');
              const rep = readBits(2) + 3;
              const prev = lens[idx - 1];
              for (let r = 0; r < rep; r++) lens[idx++] = prev;
            } else if (sym === 17) {
              const rep = readBits(3) + 3;
              for (let r = 0; r < rep; r++) lens[idx++] = 0;
            } else if (sym === 18) {
              const rep = readBits(7) + 11;
              for (let r = 0; r < rep; r++) lens[idx++] = 0;
            } else {
              throw new Error('bad cl sym ' + sym);
            }
          }
          litHuff = buildHuffman(lens.subarray(0, hlit), hlit);
          distHuff = buildHuffman(lens.subarray(hlit, totalLens), hdist);
        }
        while (true) {
          const sym = readSymSafe(litHuff);
          if (sym < 256) {
            ensureCap(1);
            out[outLen++] = sym;
          } else if (sym === 256) {
            break;
          } else {
            const li = sym - 257;
            if (li < 0 || li >= LEN_BASE.length) throw new Error('bad len sym ' + sym);
            const length = LEN_BASE[li] + readBits(LEN_EXTRA[li]);
            const di = readSymSafe(distHuff);
            if (di < 0 || di >= DIST_BASE.length) throw new Error('bad dist sym ' + di);
            const dist = DIST_BASE[di] + readBits(DIST_EXTRA[di]);
            if (dist > outLen) throw new Error('dist out of range');
            ensureCap(length);
            for (let k = 0; k < length; k++) {
              out[outLen] = out[outLen - dist];
              outLen++;
            }
          }
        }
      } else {
        throw new Error('invalid deflate btype ' + btype);
      }
    }
    return out.subarray(0, outLen);
  }

  function gunzip(buf) {
    if (!buf || buf.length < 18) throw new Error('gzip too short');
    if (buf[0] !== 0x1f || buf[1] !== 0x8b || buf[2] !== 0x08) throw new Error('not gzip');
    const flg = buf[3];
    let pos = 10;
    if (flg & 0x04) { // FEXTRA
      if (pos + 2 > buf.length) throw new Error('gzip fextra eof');
      const xlen = buf[pos] | (buf[pos + 1] << 8);
      pos += 2 + xlen;
    }
    if (flg & 0x08) { // FNAME
      while (pos < buf.length && buf[pos] !== 0) pos++;
      pos++;
    }
    if (flg & 0x10) { // FCOMMENT
      while (pos < buf.length && buf[pos] !== 0) pos++;
      pos++;
    }
    if (flg & 0x02) pos += 2; // FHCRC
    if (pos >= buf.length - 8) throw new Error('gzip header overflow');
    return inflateRaw(buf, pos, buf.length - 8);
  }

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

  /* ======================= PlayViewUnite 请求改写（支持 flag=0 与 flag=1 gzip） ======================= */
  function patchVideoVod(vodBytes) {
    const fields = parseRawFields(vodBytes);
    const out = [];
    let sawFnval = false;
    let sawFourk = false;
    let sawPreferCodec = false;
    let sawTrial = false;
    let qn = 0;
    let finalFnval = 4048;
    let finalCodec = 2;

    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.fn === 3 && f.wire === 0) qn = Number(f.value);
      if (f.fn === 5 && f.wire === 0) {
        sawFnval = true;
        // 补齐 DASH(16)|HDR(64)|4K(128)|杜比音频(256)|杜比视界(512)|8K(1024)|AV1(2048) = 4048
        finalFnval = Number(f.value) | 4048;
        out.push(encodeFieldVarint(5, finalFnval));
      } else if (f.fn === 8 && f.wire === 0) {
        sawFourk = true;
        out.push(encodeFieldVarint(8, 1));
      } else if (f.fn === 9 && f.wire === 0) {
        sawPreferCodec = true;
        // HDR(125)/杜比视界(126) 必须 preferCodec=2 (HEVC) 服务端才下发轨；若已是 AV1(3) 则保留
        const curCodec = Number(f.value);
        finalCodec = curCodec === 3 ? 3 : 2;
        out.push(encodeFieldVarint(9, finalCodec));
      } else if (f.fn === 11 && f.wire === 0) {
        sawTrial = true;
        out.push(encodeFieldVarint(11, 1));
      } else {
        out.push(f.raw);
      }
    }
    if (!sawFnval) out.push(encodeFieldVarint(5, finalFnval));
    if (!sawFourk) out.push(encodeFieldVarint(8, 1));
    if (!sawPreferCodec) out.push(encodeFieldVarint(9, finalCodec));
    if (!sawTrial) out.push(encodeFieldVarint(11, 1));
    return { bytes: concatBytes(out), qn: qn, fnval: finalFnval, codec: finalCodec };
  }

  function patchPlayViewUniteRequestBytes(bodyBytes) {
    const buf = bodyBytes instanceof Uint8Array ? bodyBytes : new Uint8Array(bodyBytes);
    const frames = readGrpcFrames(buf);
    if (!frames || !frames.length) return null;

    let msgBytes = frames[0].data;
    const origFlag = frames[0].flag;
    if (origFlag === 1) {
      msgBytes = gunzip(msgBytes);
    } else if (origFlag !== 0) {
      return null;
    }

    const topFields = parseRawFields(msgBytes);
    let patchedVod = false;
    let reqQn = 0, reqFnval = 0, reqCodec = 0;
    const nextTop = [];
    for (let i = 0; i < topFields.length; i++) {
      const f = topFields[i];
      if (f.fn === 1 && f.wire === 2 && !patchedVod) {
        const res = patchVideoVod(f.value);
        reqQn = res.qn;
        // 仅当用户主动请求高画质（qn > 80，如 1080P+/1080P60/4K/HDR/杜比/8K）时才改包；
        // 普通 1080P 及以下（qn <= 80）直接返回 null 原样放行，减少对同连接评论/弹幕的干扰
        if (reqQn <= 80) return null;
        reqFnval = res.fnval;
        reqCodec = res.codec;
        nextTop.push(encodeFieldBytes(1, res.bytes));
        patchedVod = true;
      } else {
        nextTop.push(f.raw);
      }
    }
    if (!patchedVod) return null;

    const nextFrames = frames.slice();
    // 统一按未压缩 flag=0 发给服务端（gRPC 标准允许，且无须重压缩）
    nextFrames[0] = { flag: 0, data: concatBytes(nextTop) };
    const packed = packGrpcFrames(nextFrames);
    packed._meta = { origFlag: origFlag, qn: reqQn, fnval: reqFnval, codec: reqCodec, rawLen: msgBytes.length };
    return packed;
  }

  /* ======================= PlayViewUnite 响应清洗（保留单测兼容） ======================= */
  function patchStreamInfo(siBytes) {
    const fields = parseRawFields(siBytes);
    const out = [];
    let quality = 0;
    let changed = false;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.fn === 1 && f.wire === 0) quality = Number(f.value);
      if ((f.fn === 5 || f.fn === 6) && f.wire === 0 && f.value !== 0n) { changed = true; continue; }
      if (f.fn === 13 && f.wire === 2 && f.value.length > 0) { changed = true; continue; }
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
          if (sFields[j].fn === 2 && sFields[j].wire === 2 && sFields[j].value.length > 0) { hasDashVideo = true; break; }
        }
        if (hasDashVideo) {
          const nextStream = [];
          let streamChanged = false;
          for (let j = 0; j < sFields.length; j++) {
            const sf = sFields[j];
            if (sf.fn === 1 && sf.wire === 2) {
              const res = patchStreamInfo(sf.value);
              if (res.quality > 80) hasHighTrialStream = true;
              if (res.changed) { streamChanged = true; nextStream.push(encodeFieldBytes(1, res.bytes)); }
              else nextStream.push(sf.raw);
            } else nextStream.push(sf.raw);
          }
          if (streamChanged) { changed = true; out.push(encodeFieldBytes(5, concatBytes(nextStream))); }
          else out.push(f.raw);
        } else out.push(f.raw);
      } else out.push(f.raw);
    }
    return { bytes: changed ? concatBytes(out) : vodBytes, changed: changed, hasHighTrialStream: hasHighTrialStream };
  }

  function patchPlayViewUniteResponseBytes(bodyBytes) {
    const buf = bodyBytes instanceof Uint8Array ? bodyBytes : new Uint8Array(bodyBytes);
    const frames = readGrpcFrames(buf);
    if (!frames || !frames.length || frames[0].flag !== 0) return null;
    const topFields = parseRawFields(frames[0].data);
    let vodChanged = false, hasHighTrialStream = false, nextVodBytes = null;
    for (let i = 0; i < topFields.length; i++) {
      if (topFields[i].fn === 1 && topFields[i].wire === 2) {
        const res = patchVodInfo(topFields[i].value);
        vodChanged = res.changed; hasHighTrialStream = res.hasHighTrialStream; nextVodBytes = res.bytes;
        break;
      }
    }
    let droppedTrialBanner = false;
    const nextTop = [];
    for (let i = 0; i < topFields.length; i++) {
      const f = topFields[i];
      if (f.fn === 1 && f.wire === 2 && vodChanged && nextVodBytes) nextTop.push(encodeFieldBytes(1, nextVodBytes));
      else if (f.fn === 7 && f.wire === 2 && hasHighTrialStream) droppedTrialBanner = true;
      else nextTop.push(f.raw);
    }
    if (!vodChanged && !droppedTrialBanner) return null;
    const nextFrames = frames.slice();
    nextFrames[0] = { flag: 0, data: concatBytes(nextTop) };
    return packGrpcFrames(nextFrames);
  }

  /* ======================= 纯 JS Base64 编解码（iOS JSC 零依赖） ======================= */
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64_MAP = (function () {
    const m = new Int16Array(128);
    m.fill(-1);
    for (let i = 0; i < B64_CHARS.length; i++) m[B64_CHARS.charCodeAt(i)] = i;
    return m;
  })();

  function base64Decode(str) {
    const s = String(str || '').replace(/[^A-Za-z0-9+/=]/g, '');
    const out = [];
    for (let i = 0; i < s.length; i += 4) {
      const c0 = B64_MAP[s.charCodeAt(i)];
      const c1 = B64_MAP[s.charCodeAt(i + 1)];
      const c2 = s[i + 2] === '=' ? -1 : B64_MAP[s.charCodeAt(i + 2)];
      const c3 = s[i + 3] === '=' ? -1 : B64_MAP[s.charCodeAt(i + 3)];
      if (c0 < 0 || c1 < 0) break;
      out.push((c0 << 2) | (c1 >>> 4));
      if (c2 >= 0) out.push(((c1 & 15) << 4) | (c2 >>> 2));
      if (c3 >= 0) out.push(((c2 & 3) << 6) | c3);
    }
    return Uint8Array.from(out);
  }

  function base64Encode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      const triple = (a << 16) | (b << 8) | c;
      out += B64_CHARS[(triple >>> 18) & 63];
      out += B64_CHARS[(triple >>> 12) & 63];
      out += i + 1 < bytes.length ? B64_CHARS[(triple >>> 6) & 63] : '=';
      out += i + 2 < bytes.length ? B64_CHARS[triple & 63] : '=';
    }
    return out;
  }

  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  }

  function encodeFieldString(fieldNum, str) {
    return encodeFieldBytes(fieldNum, asciiBytes(String(str)));
  }

  /**
   * 改写 x-bili-metadata-bin：原样保留用户的 accessKey(1) 与 buvid(6)，
   * 仅将 mobiApp(2) / build(4) / channel(5) / platform(7) 设为服务端放行 isNeedTrial 的 android 7.76.0。
   */
  function patchMetadataBin(b64) {
    try {
      const raw = base64Decode(b64);
      if (!raw.length) return null;
      const fields = parseRawFields(raw);
      let accessKeyRaw = null;
      let buvidRaw = null;
      for (let i = 0; i < fields.length; i++) {
        if (fields[i].fn === 1 && fields[i].wire === 2) accessKeyRaw = fields[i].value;
        else if (fields[i].fn === 6 && fields[i].wire === 2) buvidRaw = fields[i].value;
      }
      const parts = [];
      if (accessKeyRaw && accessKeyRaw.length) parts.push(encodeFieldBytes(1, accessKeyRaw));
      parts.push(
        encodeFieldString(2, 'android'),
        encodeFieldString(3, ''),
        encodeFieldVarint(4, 7760700),
        encodeFieldString(5, 'master')
      );
      if (buvidRaw && buvidRaw.length) parts.push(encodeFieldBytes(6, buvidRaw));
      parts.push(encodeFieldString(7, 'android'));
      return base64Encode(concatBytes(parts));
    } catch (e) { return null; }
  }

  /**
   * 改写 x-bili-device-bin：原样保留 buvid(3)，其余客户端字段对齐 android 7.76.0。
   */
  function patchDeviceBin(b64) {
    try {
      const raw = base64Decode(b64);
      if (!raw.length) return null;
      const fields = parseRawFields(raw);
      let buvidRaw = null;
      for (let i = 0; i < fields.length; i++) {
        if (fields[i].fn === 3 && fields[i].wire === 2) buvidRaw = fields[i].value;
      }
      const parts = [
        encodeFieldVarint(1, 1),
        encodeFieldVarint(2, 7760700)
      ];
      if (buvidRaw && buvidRaw.length) parts.push(encodeFieldBytes(3, buvidRaw));
      parts.push(
        encodeFieldString(4, 'android'),
        encodeFieldString(5, 'android'),
        encodeFieldString(6, ''),
        encodeFieldString(7, 'master'),
        encodeFieldString(8, 'Xiaomi'),
        encodeFieldString(9, '23013RK75C'),
        encodeFieldString(10, '14'),
        encodeFieldString(13, '7.76.0')
      );
      return base64Encode(concatBytes(parts));
    } catch (e) { return null; }
  }

  function patchRequestHeaders(origHeaders) {
    const headers = Object.assign({}, origHeaders || {});
    let netKey = null;
    for (const k of Object.keys(headers)) {
      const lk = k.toLowerCase();
      // 删除旧 Content-Length 与 grpc-encoding（我们已将请求体解为未压缩 flag=0 帧）
      if (lk === 'content-length' || lk === 'grpc-encoding') {
        delete headers[k];
      } else if (lk === 'x-bili-network-bin') {
        netKey = k;
        headers[k] = 'CAEB';
      } else if (lk === 'x-bili-metadata-bin') {
        const nextMeta = patchMetadataBin(headers[k]);
        if (nextMeta) headers[k] = nextMeta;
      } else if (lk === 'x-bili-device-bin') {
        const nextDev = patchDeviceBin(headers[k]);
        if (nextDev) headers[k] = nextDev;
      } else if (lk === 'user-agent') {
        headers[k] = 'grpc-java-cronet/1.62.2';
      }
    }
    if (!netKey) headers['x-bili-network-bin'] = 'CAEB';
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
      gunzip: gunzip,
      base64Encode: base64Encode,
      base64Decode: base64Decode,
      patchMetadataBin: patchMetadataBin,
      patchDeviceBin: patchDeviceBin,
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
    if (typeof $request !== 'undefined' && $request && $request.bodyBytes && typeof $response === 'undefined') {
      const inBuf = $request.bodyBytes instanceof Uint8Array ? $request.bodyBytes : new Uint8Array($request.bodyBytes);
      const inFlag = inBuf.length ? inBuf[0] : -1;
      const patched = patchPlayViewUniteRequestBytes(inBuf);
      if (patched) {
        const meta = patched._meta || {};
        if (typeof console !== 'undefined' && console.log) {
          console.log('[bili-trial-qx] v9 ok flag=' + inFlag + '->0 qn=' + (meta.qn || 0) + ' codec=' + (meta.codec || 0) + ' fnval=' + (meta.fnval || 0) + ' bytes=' + inBuf.length + '->' + patched.length);
        }
        const out = {
          headers: patchRequestHeaders($request.headers),
          bodyBytes: patched.buffer.slice(patched.byteOffset, patched.byteOffset + patched.byteLength)
        };
        if ($request.url) out.url = $request.url;
        $done(out);
        return;
      }
      // qn <= 80 普通画质静默原样放行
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
