#!/usr/bin/env node
/**
 * 会话修复：给缺 id 的 user/message 补一个 UUID，让整份会话重新可加载。
 *
 * 定义性约束：它修的不是「文件坏了」，而是**一条消息没有身份**。
 * DSH 写入时不校验消息 id（validateSessionEventData 不看），加载/恢复时才校验
 * （assertMessageEventShape）。所以缺 id 的消息会安安静静落盘，直到下次打开会话
 * 才让整份历史被判 corrupt。这个脚本做的就是把那个 id 补回去，其余字节一个不动。
 *
 * 用法：
 *   node scripts/repair-session.mjs                    # 只检查 $DSH_HOME/sessions，不改文件
 *   node scripts/repair-session.mjs --apply            # 检查 + 修复（自动备份 + 往返校验）
 *   node scripts/repair-session.mjs --session <路径>    # 只处理一个会话目录或一个 .zstd 文件
 *   node scripts/repair-session.mjs --home <DSH_HOME>   # 指定 DSH 主目录
 *   node scripts/repair-session.mjs --json             # 机器可读输出
 *
 * 安全：只改「缺 id 的那几行」，其他行按原始字节保留；写回前把原文件复制到
 * $DSH_HOME/_backups/session-repair/<时间戳>/ 下；写回后重新逐帧解码校验。
 * 任何一步对不上就回滚到备份并报错。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';

const ZSTD_MAGIC = 0xFD2FB528;
const SKIP_LO = 0x184D2A50;
const SKIP_HI = 0x184D2A5F;
const MESSAGE_EVENTS = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);

/** 按 zstd 帧格式切分：一个事件一个 frame，不能只解第一帧。 */
function splitFrames(buf) {
  const frames = [];
  let p = 0;
  while (p < buf.length) {
    const start = p;
    if (buf.length - p < 5) throw new Error(`偏移 ${p} 处尾部残留 ${buf.length - p} 字节`);
    const u = buf.readUInt32LE(p);
    if (u >= SKIP_LO && u <= SKIP_HI) {
      const size = buf.readUInt32LE(p + 4);
      p += 8 + size;
      frames.push({ start, end: p, skippable: true });
      continue;
    }
    if (u !== ZSTD_MAGIC) throw new Error(`偏移 ${p} 处不是 zstd 魔数`);
    const fhd = buf.readUInt8(p + 4);
    const fcsFlag = fhd >> 6;
    const singleSeg = (fhd >> 5) & 1;
    const checksum = (fhd >> 2) & 1;
    const dictFlag = fhd & 3;
    p += 5;
    if (!singleSeg) p += 1;
    p += [0, 1, 2, 4][dictFlag];
    p += fcsFlag === 0 ? (singleSeg ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
    for (;;) {
      if (buf.length - p < 3) throw new Error(`偏移 ${p} 处块头不完整`);
      const bh = buf.readUIntLE(p, 3);
      const last = bh & 1;
      const type = (bh >> 1) & 3;
      const size = bh >> 3;
      p += 3;
      if (type === 3) throw new Error(`偏移 ${p} 处块类型为保留值`);
      p += type === 1 ? 1 : size;
      if (p > buf.length) throw new Error(`块数据越界（偏移 ${p}）`);
      if (last) break;
    }
    if (checksum) p += 4;
    frames.push({ start, end: p, skippable: false });
  }
  return frames;
}

function decodeFrame(buf, frame) {
  const raw = buf.subarray(frame.start, frame.end);
  return frame.skippable ? raw.toString('utf8') : zlib.zstdDecompressSync(raw).toString('utf8');
}

function encodeFrame(text) {
  return zlib.zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isMessageEvent(type) {
  return MESSAGE_EVENTS.has(type);
}

function messageOf(event) {
  if (!isMessageEvent(event?.type)) return undefined;
  const data = event.data;
  if (typeof data !== 'object' || data === null) return undefined;
  return event.type === 'user/message' ? data : data.message;
}

/** 读出所有帧与每行的解析结果。不解压缩整份文件，逐帧来。 */
function readSession(file) {
  const buf = fs.readFileSync(file);
  const frames = splitFrames(buf);
  const decoded = [];
  let lineCount = 0;
  for (const frame of frames) {
    const text = decodeFrame(buf, frame);
    const lines = text.split('\n');
    // 帧不以换行结尾时，说明一行跨帧：这种文件不做逐帧改写，交给调用方拒绝。
    const safe = text.length === 0 || text.endsWith('\n');
    decoded.push({ frame, text, lines, safe });
    lineCount += text.split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === '')).length;
  }
  return { buf, frames, decoded, lineCount };
}

/**
 * 扫描一个文件：返回缺 id 的消息、以及能不能逐帧安全改写。
 * 一边扫一边记下每个坏行所在的帧号与行号。
 */
function analyze(file) {
  const { buf, decoded, lineCount } = readSession(file);
  const bad = [];
  let messages = 0;
  let unsafe = false;
  for (let fi = 0; fi < decoded.length; fi++) {
    const { text, safe } = decoded[fi];
    if (!safe) unsafe = true;
    const lines = text.split('\n');
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return { buf, decoded, lineCount, messages, bad, unsafe: true, error: `第 ${fi + 1} 帧第 ${li + 1} 行不是合法 JSON` };
      }
      const message = messageOf(event);
      if (message === undefined) continue;
      messages += 1;
      if (typeof message.id === 'string' && message.id !== '') continue;
      bad.push({ frame: fi, line: li, seq: event.seq, type: event.type, role: message.role ?? null, source: message.source?.kind ?? null });
    }
  }
  return { buf, decoded, lineCount, messages, bad, unsafe, error: null };
}

/** 逐帧改写：只碰含坏行的帧，其他帧原字节照搬。 */
function repair(file, analysis) {
  const patched = new Set();
  const badByFrame = new Map();
  for (const item of analysis.bad) {
    if (!badByFrame.has(item.frame)) badByFrame.set(item.frame, new Set());
    badByFrame.get(item.frame).add(item.line);
    patched.add(`${item.frame}:${item.line}`);
  }
  const parts = [];
  for (let fi = 0; fi < analysis.decoded.length; fi++) {
    const { frame, text } = analysis.decoded[fi];
    if (!badByFrame.has(fi)) {
      parts.push(analysis.buf.subarray(frame.start, frame.end));
      continue;
    }
    const lines = text.split('\n');
    for (const li of badByFrame.get(fi)) {
      const event = JSON.parse(lines[li]);
      const message = messageOf(event);
      message.id = randomUUID();
      lines[li] = JSON.stringify(event);
    }
    parts.push(encodeFrame(lines.join('\n')));
  }
  const out = Buffer.concat(parts);
  // 往返校验：帧数、行数、缺 id 数、未改行逐字节一致
  const check = analyzeBuffer(out);
  if (check.error) throw new Error(`写回校验失败：${check.error}`);
  if (check.bad.length !== 0) throw new Error(`写回校验失败：仍有 ${check.bad.length} 条缺 id`);
  if (check.lineCount !== analysis.lineCount) throw new Error(`写回校验失败：行数 ${check.lineCount} ≠ ${analysis.lineCount}`);
  const originalLines = analysis.decoded.flatMap(d => d.text.split('\n'));
  const repairedLines = check.decoded.flatMap(d => d.text.split('\n'));
  if (originalLines.length !== repairedLines.length) throw new Error('写回校验失败：拆行数不一致');
  for (let i = 0; i < originalLines.length; i++) {
    if (originalLines[i] === repairedLines[i]) continue;
    const before = JSON.parse(originalLines[i]);
    const after = JSON.parse(repairedLines[i]);
    const beforeMessage = messageOf(before);
    const afterMessage = messageOf(after);
    const wasMissing = beforeMessage && (typeof beforeMessage.id !== 'string' || beforeMessage.id === '');
    if (!wasMissing) throw new Error(`写回校验失败：第 ${i + 1} 行不是缺 id 的消息却被改动了`);
    if (typeof afterMessage.id !== 'string' || afterMessage.id === '') throw new Error(`写回校验失败：第 ${i + 1} 行没补上 id`);
    delete beforeMessage.id;
    delete afterMessage.id;
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error(`写回校验失败：第 ${i + 1} 行除了 id 还有别的改动`);
  }
  return out;
}

function analyzeBuffer(buf) {
  const frames = splitFrames(buf);
  const decoded = [];
  let lineCount = 0;
  const bad = [];
  let messages = 0;
  for (const frame of frames) {
    const text = frame.skippable ? buf.subarray(frame.start, frame.end).toString('utf8') : zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString('utf8');
    decoded.push({ frame, text, lines: text.split('\n'), safe: text.length === 0 || text.endsWith('\n') });
    const lines = text.split('\n');
    for (let li = 0; li < lines.length; li++) {
      if (!lines[li].trim()) continue;
      lineCount += 1;
      let event;
      try { event = JSON.parse(lines[li]); } catch { return { decoded, lineCount, messages, bad, error: `第 ${frame.start} 帧第 ${li + 1} 行不是合法 JSON` }; }
      const message = messageOf(event);
      if (message === undefined) continue;
      messages += 1;
      if (typeof message.id !== 'string' || message.id === '') bad.push({ seq: event.seq, type: event.type });
    }
  }
  return { decoded, lineCount, messages, bad, error: null };
}

function collectSessions(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/^session\.v\d.*\.jsonl\.zstd$/.test(entry.name)) out.push(p);
    }
  };
  walk(root);
  return out;
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function backupPathFor(home, sessionsRoot, file) {
  const rel = path.relative(sessionsRoot, file);
  // --session 指到 sessions 之外的目录时，别让 .. 把时间戳目录吃掉：就地留一份 .bak
  if (rel.startsWith('..') || path.isAbsolute(rel)) return `${file}.bak-${stamp()}`;
  const dir = path.join(home, '_backups', 'session-repair', stamp(), path.dirname(rel));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, path.basename(rel));
}

function main() {
  const args = process.argv.slice(2);
  const has = (flag) => args.includes(flag);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const apply = has('--apply');
  const asJson = has('--json');
  const home = path.resolve(valueOf('--home') ?? process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh'));
  const one = valueOf('--session');
  const sessionsRoot = path.join(home, 'sessions');

  let files;
  if (one !== undefined) {
    const target = path.resolve(one);
    if (!fs.existsSync(target)) {
      console.error(`找不到：${target}`);
      process.exit(2);
    }
    files = fs.statSync(target).isDirectory() ? collectSessions(target) : [target];
  } else {
    files = collectSessions(sessionsRoot);
  }

  const rows = [];
  for (const file of files) {
    let analysis;
    try {
      analysis = analyze(file);
    } catch (error) {
      rows.push({ file, status: 'unreadable', error: String(error.message ?? error) });
      continue;
    }
    if (analysis.error) {
      rows.push({ file, status: 'unreadable', error: analysis.error });
      continue;
    }
    if (analysis.bad.length === 0) {
      rows.push({ file, status: 'ok', lines: analysis.lineCount, messages: analysis.messages });
      continue;
    }
    if (analysis.unsafe) {
      rows.push({ file, status: 'needs-manual', bad: analysis.bad.length, reason: '存在跨帧的行，不能逐帧安全改写' });
      continue;
    }
    if (!apply) {
      rows.push({ file, status: 'dry-run', bad: analysis.bad.length, lines: analysis.lineCount, sample: analysis.bad.slice(0, 5) });
      continue;
    }
    const backup = backupPathFor(home, sessionsRoot, file);
    fs.copyFileSync(file, backup);
    const before = sha256(fs.readFileSync(file));
    const after = sha256(fs.readFileSync(backup));
    if (before !== after) {
      rows.push({ file, status: 'error', error: '备份哈希不一致，已中止' });
      continue;
    }
    let repaired;
    try {
      repaired = repair(file, analysis);
    } catch (error) {
      rows.push({ file, status: 'error', error: String(error.message ?? error), backup });
      continue;
    }
    const tmp = `${file}.repair-tmp`;
    fs.writeFileSync(tmp, repaired);
    fs.renameSync(tmp, file);
    const reread = analyze(file);
    if (reread.error || reread.bad.length !== 0 || reread.lineCount !== analysis.lineCount) {
      fs.copyFileSync(backup, file);
      rows.push({ file, status: 'rolled-back', error: '写回后校验不过，已从备份还原', backup });
      continue;
    }
    rows.push({ file, status: 'repaired', bad: analysis.bad.length, backup });
  }

  const summary = {
    scanned: rows.length,
    ok: rows.filter(r => r.status === 'ok').length,
    dryRun: rows.filter(r => r.status === 'dry-run').length,
    repaired: rows.filter(r => r.status === 'repaired').length,
    unreadable: rows.filter(r => r.status === 'unreadable' || r.status === 'error' || r.status === 'rolled-back').length,
  };

  if (asJson) {
    console.log(JSON.stringify({ apply, home, summary, rows }, null, 2));
  } else {
    console.log(`扫描 ${summary.scanned} 份会话（DSH_HOME=${home}）`);
    console.log(`完好 ${summary.ok}　待修 ${summary.dryRun}　已修 ${summary.repaired}　读不了/出错 ${summary.unreadable}`);
    for (const row of rows) {
      if (row.status === 'ok') continue;
      const rel = path.relative(home, row.file);
      if (row.status === 'dry-run') {
        console.log(`\n✗ ${rel}　缺 id ${row.bad} 条（行 ${row.lines}）`);
        for (const s of row.sample) console.log(`   seq ${s.seq} ${s.type} source=${s.source}`);
        console.log('   加 --apply 可原地修复（会先备份）');
      } else if (row.status === 'repaired') {
        console.log(`\n✔ ${rel}　补了 ${row.bad} 条 id　备份：${path.relative(home, row.backup)}`);
      } else {
        console.log(`\n! ${rel}　${row.status}${row.error ? '：' + row.error : ''}${row.backup ? `　备份：${path.relative(home, row.backup)}` : ''}`);
      }
    }
    if (!apply && summary.dryRun > 0) console.log('\n这只是检查，没有改任何文件。');
  }
  process.exitCode = summary.unreadable > 0 ? 1 : 0;
}

main();
