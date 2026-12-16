/**
 * scripts/clean-empty-threads.mjs —— 清理"光浏览页面"留下的空线程文件。
 *
 * 背景：早期版本在**浏览页面时**就会调 findOrCreateThread 建线程记录，
 * 于是翻一遍 30 页的课件就留下 28 个空文件（实测数据）。
 * 现在建线程已延迟到"真的提问"（见 src/api.js 的 create 开关），
 * 这个脚本用于清理已经产生的存量。
 *
 * ══════════════════════════════════════════════════════════════════
 * 安全规则：只删除**同时满足**以下三条的线程，任何一条不满足都跳过并列出原因
 * ══════════════════════════════════════════════════════════════════
 *   1. messages 为空
 *   2. 没有 digest（整理卡片）—— 有卡片说明这段对话有价值
 *   3. 没有 contextPageIds —— 用户在范围面板里选定过、但还没提问。
 *      删掉会丢掉他刚设好的提问范围，属于"看不出来的数据损失"。
 *
 * 默认**预演**，只报告不删除。加 --apply 才真的删。
 *
 * 用法：
 *   node scripts/clean-empty-threads.mjs
 *   node scripts/clean-empty-threads.mjs --apply
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA = path.join(process.cwd(), 'data', 'decks');
const APPLY = process.argv.includes('--apply');

async function main() {
  let decks;
  try {
    decks = await fs.readdir(DATA);
  } catch {
    console.log(`找不到数据目录：${DATA}`);
    process.exit(1);
  }

  let total = 0;
  let empty = 0;
  let skipped = 0;
  let bytes = 0;

  for (const deckId of decks) {
    const dir = path.join(DATA, deckId, 'threads');
    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      continue; // 这个课件没有 threads 目录
    }
    const files = names.filter((n) => n.endsWith('.json'));
    if (!files.length) continue;

    let deckEmpty = 0;
    const reasons = [];

    for (const name of files) {
      total += 1;
      const file = path.join(dir, name);
      let thread;
      try {
        thread = JSON.parse(await fs.readFile(file, 'utf8'));
      } catch {
        continue; // 读不动的文件不碰
      }

      if (Array.isArray(thread.messages) && thread.messages.length > 0) continue; // 有对话，保留
      if (thread.digest) {
        skipped += 1;
        reasons.push(`${name} 有整理卡片`);
        continue;
      }
      if (Array.isArray(thread.contextPageIds) && thread.contextPageIds.length) {
        skipped += 1;
        reasons.push(`${name} 设过提问范围`);
        continue;
      }

      const size = (await fs.stat(file)).size;
      if (APPLY) await fs.unlink(file);
      deckEmpty += 1;
      empty += 1;
      bytes += size;
    }

    if (deckEmpty || reasons.length) {
      console.log(
        `  ${deckId}：${files.length} 个线程，` +
          `${APPLY ? '已删除' : '可删除'} ${deckEmpty} 个空线程` +
          (reasons.length ? `，跳过 ${reasons.length} 个` : ''),
      );
      for (const r of reasons.slice(0, 5)) console.log(`        跳过 ${r}`);
      if (reasons.length > 5) console.log(`        …… 另有 ${reasons.length - 5} 个`);
    }
  }

  console.log('');
  console.log(`  线程总数        ${total}`);
  console.log(`  ${APPLY ? '已删除' : '可删除'}空线程    ${empty}`);
  console.log(`  跳过            ${skipped}`);
  console.log(`  释放空间        ${(bytes / 1024).toFixed(1)} KB`);
  if (!APPLY && empty) {
    console.log('\n  以上是预演，没有删除任何文件。加 --apply 才真的删。');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
