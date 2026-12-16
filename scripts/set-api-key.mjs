/**
 * scripts/set-api-key.mjs —— 把 DeepSeek API Key 写进 data/config.json。
 *
 * 为什么单独写个脚本，而不是用 PowerShell 直接改 JSON：
 * PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会写入 **BOM**，而带 BOM 的文件
 * 交给 `JSON.parse` 会直接抛错 —— 服务就再也读不了配置了。这个脚本用 Node 写 UTF-8，
 * 不带 BOM，而且会保留配置文件里其余字段。
 *
 * 用法（key 通过环境变量传入，不出现在命令行历史里）：
 *   $env:DEEPSEEK_API_KEY = 'sk-xxxx'
 *   node scripts/set-api-key.mjs
 *
 * 也支持通过参数传：node scripts/set-api-key.mjs sk-xxxx
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const FILE = path.join(ROOT, 'data', 'config.json');

const key = (process.env.DEEPSEEK_API_KEY || process.argv[2] || '').trim();

if (!key) {
  console.error('用法：');
  console.error("  $env:DEEPSEEK_API_KEY = 'sk-xxxx'; node scripts/set-api-key.mjs");
  console.error('  node scripts/set-api-key.mjs sk-xxxx');
  process.exit(1);
}

if (!key.startsWith('sk-')) {
  console.error('这个值不像 DeepSeek 的 API Key（应以 sk- 开头），已拒绝写入。');
  process.exit(1);
}

fs.mkdirSync(path.dirname(FILE), { recursive: true });

let config = {};
if (fs.existsSync(FILE)) {
  try {
    config = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    console.error(`读取 ${FILE} 失败：${err.message}`);
    process.exit(1);
  }
}

config.apiKey = key;
// 不带 BOM 的 UTF-8 —— 这一点很关键，见文件头说明
fs.writeFileSync(FILE, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

console.log(`已写入 apiKey（长度 ${key.length}，前缀 ${key.slice(0, 6)}…）`);
console.log(`配置文件：${FILE}`);
console.log('提示：该文件已在 .gitignore 中被忽略，不要提交它。');
