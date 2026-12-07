// scripts/repair-session.mjs 的回归：合成一份坏会话，干跑 → 修复 → 复检。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'repair-session.mjs');
const ZSTD_MAGIC = 0xFD2FB528;

/** 按帧切分（和脚本里同一套规则），用来把修复结果读回来看。 */
function splitFrames(buf) {
  const frames = [];
  let p = 0;
  while (p < buf.length) {
    const start = p;
    assert.equal(buf.readUInt32LE(p), ZSTD_MAGIC, '应当是 zstd 帧');
    const fhd = buf.readUInt8(p + 4);
    const fcsFlag = fhd >> 6, singleSeg = (fhd >> 5) & 1, checksum = (fhd >> 2) & 1, dictFlag = fhd & 3;
    p += 5;
    if (!singleSeg) p += 1;
    p += [0, 1, 2, 4][dictFlag];
    p += fcsFlag === 0 ? (singleSeg ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
    for (;;) {
      const bh = buf.readUIntLE(p, 3);
      const last = bh & 1, type = (bh >> 1) & 3, size = bh >> 3;
      p += 3;
      p += type === 1 ? 1 : size;
      if (last) break;
    }
    if (checksum) p += 4;
    frames.push([start, p]);
  }
  return frames;
}

function readEvents(file) {
  const buf = fs.readFileSync(file);
  const out = [];
  for (const [a, b] of splitFrames(buf)) {
    const text = zlib.zstdDecompressSync(buf.subarray(a, b)).toString('utf8');
    out.push(...text.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
  }
  return out;
}

function writeFixture(dir) {
  const events = [
    { type: 'session/header', seq: 0, time: Date.now(), data: { version: 4, id: 'fixture', createdAt: Date.now(), isSeeded: false } },
    { type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '缺 id' }], source: { kind: 'plugin:fixture' } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 2, time: Date.now(), data: { id: 'good-1', role: 'user', content: [{ type: 'text', text: '有 id' }], source: { kind: 'user' } }, surfaceOp: 'append' },
  ];
  fs.mkdirSync(dir, { recursive: true });
  const parts = events.map((e) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }));
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}

test('repair-session：干跑只报告，--apply 补 id、留备份、复检通过', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repair-'));
  const dir = path.join(home, 'sessions', 'ws', 'sess');
  const file = writeFixture(dir);

  const dry = execFileSync(process.execPath, [SCRIPT, '--session', dir], { encoding: 'utf8' });
  assert.match(dry, /待修 1/);
  assert.match(dry, /seq 1 user\/message/);
  assert.equal(readEvents(file)[1].data.id, undefined, '干跑不能改文件');

  const applied = execFileSync(process.execPath, [SCRIPT, '--session', dir, '--apply'], { encoding: 'utf8' });
  assert.match(applied, /已修 1/);

  const events = readEvents(file);
  assert.equal(events.length, 3, '事件数不能变');
  assert.ok(typeof events[1].data.id === 'string' && events[1].data.id.length > 0, '坏消息应补上 id');
  assert.equal(events[1].data.content[0].text, '缺 id', '正文不能被改');
  assert.equal(events[2].data.id, 'good-1', '已有 id 不能被换掉');

  const backups = fs.readdirSync(dir).filter((n) => n.includes('.bak-'));
  assert.equal(backups.length, 1, '必须留一份备份');

  const again = execFileSync(process.execPath, [SCRIPT, '--session', dir], { encoding: 'utf8' });
  assert.match(again, /完好 1/);
});
