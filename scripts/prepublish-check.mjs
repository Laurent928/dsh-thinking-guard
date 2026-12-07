#!/usr/bin/env node
/**
 * 发布前检查。`npm publish` 会自动跑这个（挂在 prepublishOnly 上），失败就中止。
 * 也可以单独跑：`npm run check`。
 *
 * 2026-12-05 的教训：先 submit 上 npm、之后才改 README，结果 npm 页面上那句
 * 「只从 zip 安装」跟事实反着，而 npm 的包是不可变的——`package@version` 一旦用过
 * 永久作废，连 unpublish 重发都不行，只能再发一个版本号把文档补上去。
 *
 * 所以这个脚本只干一件事：在按下去之前，把「改了但没提交」「版本号不一致」
 * 「文档比代码旧」这几类问题挡在门外。
 */
import { execFileSync, execSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const problems = [];
const notes = [];

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', ...opts });
}

function read(file) {
  return readFileSync(join(ROOT, file), 'utf8');
}

function check(name, fn) {
  try {
    const detail = fn();
    notes.push({ ok: true, name, detail });
  } catch (error) {
    problems.push({ name, detail: error instanceof Error ? error.message : String(error) });
  }
}

// ① 工作树必须干净：有未提交改动就说明「改了没提交」，发出去的包会漏掉这些改动
check('工作树干净（没有未提交改动）', () => {
  const dirty = run('git', ['status', '--porcelain']).trim();
  if (dirty.length > 0) {
    throw new Error('有未提交的改动：\n' + dirty.split('\n').map((l) => '      ' + l).join('\n'));
  }
  return '没有未提交改动';
});

// ② 版本号四处一致：package.json / dsh.plugin.json / 两个 README 徽标
check('版本号四处一致', () => {
  const pkg = JSON.parse(read('package.json')).version;
  const manifest = JSON.parse(read('dsh.plugin.json')).version;
  const badge = /version-(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)-/;
  const zh = badge.exec(read('README.md'))?.[1];
  const en = badge.exec(read('README.en.md'))?.[1];
  const all = { 'package.json': pkg, 'dsh.plugin.json': manifest, 'README.md': zh, 'README.en.md': en };
  const distinct = new Set(Object.values(all).filter(Boolean));
  if (Object.values(all).some((v) => !v)) {
    throw new Error('有个地方没读到版本号：' + JSON.stringify(all));
  }
  if (distinct.size !== 1) {
    throw new Error(
      '版本号不一致：\n' +
        Object.entries(all).map(([k, v]) => `      ${k}: ${v}`).join('\n'),
    );
  }
  return pkg;
});

// ③ 打包清单：把即将进包的文件列出来看一眼，顺便挡住「文件根本没被 files 收进去」
check('打包清单包含关键文件', () => {
  // npm 在 Windows 上是 npm.cmd，execFileSync 找不到；走 shell 调
  const raw = execSync('npm pack --dry-run --json', {
    cwd: ROOT,
    encoding: 'utf8',
    // npm 会往 stderr 写进度条，stdout 才是 JSON
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const [info] = JSON.parse(raw);
  const files = new Set(info.files.map((f) => f.path));
  const required = [
    'package.json',
    'cordis.patch.yml',
    'dsh.plugin.json',
    'src/index.js',
    'src/history-scrub.js',
    'lib/client.js',
    'scripts/repair-session.mjs',
    // 2026-12-07：这些以前没进包，npm 页面上的 README 图片和链接全是断的
    'CHANGELOG.md',
    'assets/promo-readme-zh.svg',
    'assets/head/glyph.svg',
    'docs/semantic-samples.md',
    'install.cmd',
    'install.sh',
  ];
  const missing = required.filter((f) => !files.has(f));
  if (missing.length > 0) {
    throw new Error('包会漏掉这些文件：' + missing.join(', '));
  }
  // README 里引用的每个 assets/ 文件都必须在包里，否则 npm 页面上是断图
  const broken = [];
  for (const readme of ['README.md', 'README.en.md']) {
    for (const match of read(readme).matchAll(/assets\/[A-Za-z0-9_./-]+/g)) {
      if (!files.has(match[0])) broken.push(`${readme} → ${match[0]}`);
    }
  }
  if (broken.length > 0) {
    throw new Error('README 引用的图片不在包里：\n' + broken.map((l) => '      ' + l).join('\n'));
  }
  return `${info.files.length} 个文件 / ${(info.size / 1024).toFixed(1)} kB`;
});

// ④ 文档不能比最近的提交旧：改了 README 却没提交，打包时用的是工作区版本，
//    但 ① 已经挡住了「有未提交改动」，这条是兜底——确认 README 确实在仓库里
check('README 已纳入版本控制', () => {
  for (const file of ['README.md', 'README.en.md', 'CHANGELOG.md']) {
    run('git', ['ls-files', '--error-unmatch', file]);
    statSync(join(ROOT, file));
  }
  return 'README.md / README.en.md / CHANGELOG.md';
});

// ⑤ 提醒：CHANGELOG 里要有当前版本那一节
check('CHANGELOG 有当前版本一节', () => {
  const version = JSON.parse(read('package.json')).version;
  const changelog = read('CHANGELOG.md');
  if (!new RegExp('^## \\[' + version.replace(/\./g, '\\.') + '\\]', 'm').test(changelog)) {
    throw new Error(`CHANGELOG.md 里没有 [${version}] 这一节`);
  }
  return `[${version}]`;
});

// ⑥ 测试必须全过：2.4.0 发布时 client 的改名用例还是红的，闸门没拦住
check('测试全过', () => {
  const out = execSync('node --test', {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pass = /ℹ pass (\d+)/.exec(out)?.[1];
  const fail = /ℹ fail (\d+)/.exec(out)?.[1];
  if (fail !== '0') throw new Error(`有 ${fail ?? '?'} 个测试没过（pass=${pass ?? '?'}）`);
  return `${pass} 通过 / 0 失败`;
});

// ⑦ install.sh 在 git 里必须有执行位：ZIP 里曾经是 644，macOS/Linux 首页入口打不开
check('install.sh 带执行位', () => {
  const line = run('git', ['ls-files', '-s', 'install.sh']).trim();
  const mode = line.split(/\s+/)[0];
  if (mode !== '100755') throw new Error(`git 里的模式是 ${mode || '(空)'}，应为 100755`);
  return '100755';
});

// ---------- 输出 ----------
console.log('');
for (const note of notes) console.log(`  ✅ ${note.name}\n     ${note.detail}`);
for (const problem of problems) console.log(`  ❌ ${problem.name}\n     ${problem.detail}`);

if (problems.length === 0) {
  console.log('\n可以发布。\n');
  process.exit(0);
}

console.log(`\n${problems.length} 项没过，先别发。\n`);
process.exit(1);
