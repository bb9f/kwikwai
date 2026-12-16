/**
 * PPTX 文本提取：只用 Node 内置模块（node:fs/promises、node:zlib），零第三方依赖。
 * .pptx 本质是一个 ZIP 容器，里面装着 OOXML 部件。这里用一个最小 ZIP 读取器解包，
 * 再用正则从 XML 中抽文字 —— 这些 XML 都是 Office 机器生成的，结构稳定；
 * 所有正则都写成非贪婪且无嵌套量词，避免灾难性回溯。
 */
import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

// ZIP 的三种签名（小端）。
const SIG_EOCD = 0x06054b50; // PK\x05\x06 中央目录结束记录
const SIG_CEN = 0x02014b50; // PK\x01\x02 中央目录文件头
const SIG_LOC = 0x04034b50; // PK\x03\x04 本地文件头
const EOCD_SIZE = 22; // 不含尾部注释时的固定长度
const MAX_EOCD_SCAN = 66000; // 注释最长 64KiB，只可能出现在文件尾部
const ZIP64_SENTINEL = 0xffffffff; // 32 位字段写满表示真值在 ZIP64 扩展里
const ZIP64_COUNT_SENTINEL = 0xffff;

/**
 * Reads a zip (pptx is a zip) and returns a Map of entryName -> Buffer.
 *
 * 只支持经典 32 位 ZIP；遇到 ZIP64 直接抛错，而不是把垃圾数据当结果返回。
 * 目录项、命名奇怪的条目一律跳过，调用方自己过滤。
 *
 * @param {string} absPath absolute path to a .pptx (or .pptm) file
 * @returns {Promise<Map<string, Buffer>>} 条目名 -> 解压后的字节
 */
export async function readZipEntries(absPath) {
  const buf = await readFile(absPath);

  if (buf.length < EOCD_SIZE || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(`不是 ZIP 文件（缺少 PK 签名）：${absPath}`);
  }

  // --- 1) 从文件尾部向前找中央目录结束记录（EOCD）。 -----------------------
  // 它后面只可能跟一段不超过 64KiB 的注释，所以扫尾部就够。签名也可能恰好
  // 出现在注释内容里，因此优先采用“注释长度正好接到文件末尾”的那一条。
  let eocd = -1;
  let looseEocd = -1;
  const lowest = Math.max(0, buf.length - MAX_EOCD_SCAN);
  for (let i = buf.length - EOCD_SIZE; i >= lowest; i -= 1) {
    if (buf.readUInt32LE(i) !== SIG_EOCD) continue;
    if (i + EOCD_SIZE + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
    if (looseEocd === -1) looseEocd = i;
  }
  if (eocd === -1) eocd = looseEocd;
  if (eocd === -1) {
    throw new Error(`ZIP 结构损坏：找不到中央目录结束记录：${absPath}`);
  }

  const entryCount = buf.readUInt16LE(eocd + 10); // offset 10: 总条目数
  const centralDirOffset = buf.readUInt32LE(eocd + 16); // offset 16: 中央目录起点
  if (centralDirOffset === ZIP64_SENTINEL || entryCount === ZIP64_COUNT_SENTINEL) {
    throw new Error(`暂不支持 ZIP64 格式的 pptx 文件：${absPath}`);
  }

  // --- 2) 逐个走中央目录条目（固定 46 字节头 + 变长名称/扩展/注释）。 -------
  const entries = new Map();
  let p = centralDirOffset;
  for (let n = 0; n < entryCount; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CEN) break; // 结构异常就停，不抛错
    const method = buf.readUInt16LE(p + 10); // offset 10: 压缩方法
    const compressedSize = buf.readUInt32LE(p + 20); // offset 20: 压缩后大小
    const nameLen = buf.readUInt16LE(p + 28); // offset 28: 文件名长度
    const extraLen = buf.readUInt16LE(p + 30); // offset 30: 扩展字段长度
    const commentLen = buf.readUInt16LE(p + 32); // offset 32: 条目注释长度
    const localOffset = buf.readUInt32LE(p + 42); // offset 42: 本地头偏移
    const nameEnd = Math.min(p + 46 + nameLen, buf.length);
    const name = buf.toString('utf8', p + 46, nameEnd);
    p += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue; // 目录条目没有数据
    if (compressedSize === ZIP64_SENTINEL || localOffset === ZIP64_SENTINEL) {
      throw new Error(`暂不支持 ZIP64 格式的 pptx 文件（条目 "${name}"）：${absPath}`);
    }

    // 本地头同样是 30 字节固定部分 + 名称 + 扩展字段，数据跟在后面。
    // 注意：流式写入器会把本地头里的 size 字段写成 0，所以长度只信中央目录。
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== SIG_LOC) continue;
    const localNameLen = buf.readUInt16LE(localOffset + 26); // offset 26: 本地文件名长度
    const localExtraLen = buf.readUInt16LE(localOffset + 28); // offset 28: 本地扩展长度
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart > buf.length) continue;
    const dataEnd = Math.min(dataStart + compressedSize, buf.length);
    const payload = buf.subarray(dataStart, dataEnd);

    try {
      if (method === 0) entries.set(name, Buffer.from(payload)); // 存储：原样拷贝
      else if (method === 8) entries.set(name, inflateRawSync(payload)); // deflate
      else throw new Error(`不支持的 ZIP 压缩方法 ${method}（条目 "${name}"）`);
    } catch (err) {
      if (String(err && err.message).startsWith('不支持的 ZIP 压缩方法')) throw err;
      // 单个条目解压失败（截断等）不应让整份课件打不开，跳过即可。
    }
  }
  return entries;
}

// ------------------------------------------------------------------ XML helpers

/** 去掉 UTF-8 BOM。 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function codePointOr(fallback, cp) {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(cp);
  } catch {
    return fallback;
  }
}

/**
 * 解码 XML 文本：先处理数字实体，再处理五个命名实体。
 * `&amp;` 必须最后解码，这样 `&amp;lt;` 得到字面量 `&lt;` 而不是 `<`。
 */
function decodeXmlText(value) {
  if (!value) return '';
  let out = value.replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => codePointOr(m, parseInt(hex, 16)));
  out = out.replace(/&#(\d+);/g, (m, dec) => codePointOr(m, parseInt(dec, 10)));
  out = out
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
  return out.replace(/&amp;/g, '&');
}

/** 从单个起始标签里取属性值；只认空白（或标签开头）之后紧跟的名字，避免 `id` 命中 `r:id`。 */
function getAttr(tag, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[\\s])${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(tag);
  if (!m) return null;
  return decodeXmlText(m[1] !== undefined ? m[1] : m[2]);
}

/** 按精确名取条目，取不到再退化为大小写不敏感匹配（某些工具会改大小写）。 */
function findEntry(entries, name) {
  const direct = entries.get(name);
  if (direct) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of entries) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

/** 依次尝试若干候选部件名，返回第一个命中的 XML 文本（缺失返回空串）。 */
function xmlOf(entries, names) {
  for (const name of names) {
    const buf = findEntry(entries, name);
    if (buf) return stripBom(buf.toString('utf8'));
  }
  return '';
}

function dirOf(part) {
  const slash = part.lastIndexOf('/');
  return slash === -1 ? '' : part.slice(0, slash);
}

/** `ppt/slides/slide1.xml` -> `ppt/slides/_rels/slide1.xml.rels` */
function relsPathForPart(part) {
  const dir = dirOf(part);
  const base = dir ? part.slice(dir.length + 1) : part;
  return `${dir ? `${dir}/` : ''}_rels/${base}.rels`;
}

/** 把关系目标（相对、`../`、或 `/ppt/...` 绝对）解析成包内部件名。 */
function resolvePartTarget(target, baseDir) {
  if (!target) return null;
  let clean = String(target).replace(/\\/g, '/').trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* 保留原样 */
  }
  if (clean.startsWith('/')) return clean.slice(1); // 绝对部件名
  if (/^ppt\//i.test(clean)) return clean; // 已是根相对写法
  const segments = baseDir ? baseDir.split('/').filter(Boolean) : [];
  for (const part of clean.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  return segments.join('/');
}

/** 解析 .rels 文件 -> Map<Id, { target, type }>。 */
function parseRels(xml) {
  const rels = new Map();
  if (!xml) return rels;
  const re = /<Relationship\b[^>]*\/?>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const id = getAttr(m[0], 'Id');
    if (!id) continue;
    rels.set(id, {
      target: getAttr(m[0], 'Target') || '',
      type: getAttr(m[0], 'Type') || '',
    });
  }
  return rels;
}

/** 按文档顺序读出 <p:sldIdLst> 里的 <p:sldId>，并识别 show="0" 隐藏标记。 */
function readSlideIdList(presXml) {
  const ids = [];
  if (!presXml) return ids;
  const listMatch = /<p:sldIdLst\b[^>]*>([\s\S]*?)<\/p:sldIdLst>/i.exec(presXml);
  const scope = listMatch ? listMatch[1] : presXml; // 自闭合或缺失时退化为全文扫描
  const re = /<p:sldId\b[^>]*\/?>/gi;
  let m;
  while ((m = re.exec(scope)) !== null) {
    const rid = getAttr(m[0], 'r:id') || getAttr(m[0], 'r:embed');
    if (!rid) continue;
    const show = getAttr(m[0], 'show');
    ids.push({ rid, hidden: show === '0' || show === 'false' });
  }
  return ids;
}

/** 兜底：把所有 ppt/slides/slideN.xml 按数字排序（slide10 必须排在 slide9 之后）。 */
function fallbackSlideParts(entries) {
  const found = [];
  for (const name of entries.keys()) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
    if (m) found.push({ name, n: parseInt(m[1], 10) });
  }
  found.sort((a, b) => a.n - b.n || a.name.localeCompare(b.name));
  return found.map((f) => f.name);
}

/** 演示顺序的幻灯片部件列表（不假设 slide1.xml 就是第一页）。 */
function orderedSlideParts(presXml, rels, entries) {
  const ordered = [];
  const seen = new Set();
  for (const item of readSlideIdList(presXml)) {
    const rel = rels.get(item.rid);
    if (!rel) continue;
    const part = resolvePartTarget(rel.target, 'ppt');
    if (!part || seen.has(part) || !findEntry(entries, part)) continue;
    seen.add(part);
    ordered.push({ part, hidden: item.hidden });
  }
  if (ordered.length === 0) {
    for (const part of fallbackSlideParts(entries)) ordered.push({ part, hidden: false });
  }
  return ordered;
}

/** 形状的占位符类型（`<p:ph>` 只会出现在形状的 nv 属性块里），没有则返回 ''。 */
function placeholderType(shapeXml) {
  const ph = /<p:ph\b[^>]*\/?>/i.exec(shapeXml);
  if (!ph) return '';
  return getAttr(ph[0], 'type') || '';
}

/** 一个形状内的段落：同一段里的多个 <a:t> 直接拼接（它们是同一行的碎片）。 */
function paragraphLines(shapeXml) {
  const lines = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
  let m;
  while ((m = pRe.exec(shapeXml)) !== null) {
    const para = m[1];
    let line = '';
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
    let t;
    while ((t = tRe.exec(para)) !== null) line += decodeXmlText(t[1]);
    line = line.replace(/[\r\n\t]+/g, ' ').trim();
    if (line) lines.push(line);
  }
  return lines;
}

/** 从一页（或一页备注）的 XML 里取标题、正文、图片数量。 */
function extractSlideText(xml) {
  const result = { title: '', text: '', imageCount: 0 };
  if (!xml) return result;

  // 正则以形状为边界配对，<a:p> 的匹配被限制在形状内部，不会跨形状。
  const shapeRe = /<(p:sp|p:graphicFrame)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  const covered = [];
  const shapes = [];
  let m;
  while ((m = shapeRe.exec(xml)) !== null) {
    covered.push([m.index, m.index + m[0].length]);
    const ph = placeholderType(m[0]).toLowerCase();
    if (ph === 'sldnum') continue; // 备注页里的页码占位符不算内容
    const lines = paragraphLines(m[2]);
    if (lines.length === 0) continue;
    shapes.push({ ph, lines });
  }

  for (const shape of shapes) {
    if (shape.ph === 'title' || shape.ph === 'ctrtitle') {
      result.title = shape.lines[0];
      break;
    }
  }
  if (!result.title && shapes.length > 0) result.title = shapes[0].lines[0]; // 兜底：第一个有字的形状

  const blocks = shapes.map((s) => s.lines.join('\n'));
  // 安全网：图形框表格等没被上面形状正则覆盖到的 <a:t> 也补进来，避免丢字。
  const leftovers = [];
  const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi;
  let t;
  while ((t = tRe.exec(xml)) !== null) {
    if (covered.some(([start, end]) => t.index >= start && t.index < end)) continue;
    const line = decodeXmlText(t[1]).replace(/[\r\n\t]+/g, ' ').trim();
    if (line) leftovers.push(line);
  }
  if (leftovers.length > 0) blocks.push(leftovers.join('\n'));
  result.text = blocks.join('\n\n').trim();

  const pics = xml.match(/<p:pic\b/gi);
  const framePics = xml.match(/<pic:pic\b/gi);
  result.imageCount = (pics ? pics.length : 0) + (framePics ? framePics.length : 0);
  return result;
}

/** 备注部件的编号通常和幻灯片编号不一致，所以必须走 slideN.xml.rels 去找。 */
function readNotesText(entries, slidePart) {
  const relsBuf = findEntry(entries, relsPathForPart(slidePart));
  if (!relsBuf) return '';
  const rels = parseRels(stripBom(relsBuf.toString('utf8')));
  const baseDir = dirOf(slidePart);
  for (const rel of rels.values()) {
    const isNotes =
      (rel.type && rel.type.endsWith('/notesSlide')) || /notesSlide/i.test(rel.target || '');
    if (!isNotes) continue;
    const part = resolvePartTarget(rel.target, baseDir);
    if (!part) continue;
    const buf = findEntry(entries, part);
    if (!buf) continue;
    const info = extractSlideText(stripBom(buf.toString('utf8')));
    if (info.text) return info.text;
  }
  return '';
}

function toInt(value) {
  if (value === null || value === undefined) return null;
  const n = parseInt(String(value).trim(), 10);
  return Number.isFinite(n) ? n : null;
}

/** <p:sldSz cx="12192000" cy="6858000"/>（EMU），缺失返回 null。 */
function readSlideSize(presentationXml) {
  if (!presentationXml) return { width: null, height: null };
  const m = /<p:sldSz\b[^>]*\/?>/i.exec(presentationXml);
  if (!m) return { width: null, height: null };
  return { width: toInt(getAttr(m[0], 'cx')), height: toInt(getAttr(m[0], 'cy')) };
}

/** docProps/core.xml 里的标题与作者。 */
function readCoreProps(coreXml) {
  if (!coreXml) return { title: '', author: '' };
  const grab = (tag) => {
    const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(coreXml);
    return m ? decodeXmlText(m[1]).trim() : '';
  };
  return { title: grab('dc:title'), author: grab('dc:creator') };
}

/** 幻灯片根元素上的隐藏标记（Office 实际写在这里），作为 sldId 之外的补充判据。 */
function slideRootHidden(slideXml) {
  if (!slideXml) return false;
  const m = /<p:sld\b[^>]*>/i.exec(slideXml);
  return m ? getAttr(m[0], 'show') === '0' : false;
}

/**
 * Extracts per-slide text from a .pptx/.pptm file using only Node built-ins.
 *
 * 对“只是长得奇怪”的文件一律不抛错：缺 [Content_Types].xml、缺 rels、缺
 * presentation.xml 都会优雅退化（找不到顺序时按 slideN 数字排序）。只有
 * 根本不是 ZIP 的情况才抛错。
 *
 * @param {string} absPath absolute path to a .pptx (or .pptm) file
 * @returns {Promise<{
 *   meta: { title: string, author: string, slideCount: number, slideWidth: number|null, slideHeight: number|null },
 *   slides: Array<{
 *     index: number,
 *     label: string,
 *     title: string,
 *     text: string,
 *     notes: string,
 *     imageCount: number,
 *     hidden: boolean
 *   }>
 * }>}
 */
export async function extractPptx(absPath) {
  const entries = await readZipEntries(absPath);

  // 不读 [Content_Types].xml：它缺失也不影响抽取。
  const presentationXml = xmlOf(entries, ['ppt/presentation.xml']);
  const rels = parseRels(xmlOf(entries, ['ppt/_rels/presentation.xml.rels']));
  const { title: docTitle, author } = readCoreProps(
    xmlOf(entries, ['docProps/core.xml', 'ppt/docProps/core.xml']),
  );
  const size = readSlideSize(presentationXml);

  const parts = orderedSlideParts(presentationXml, rels, entries);
  const slides = parts.map((entry, index) => {
    const slideXml = xmlOf(entries, [entry.part]);
    const info = extractSlideText(slideXml);
    return {
      index,
      label: `Slide ${index + 1}`,
      title: info.title,
      text: info.text,
      notes: readNotesText(entries, entry.part),
      imageCount: info.imageCount,
      hidden: entry.hidden || slideRootHidden(slideXml),
    };
  });

  return {
    meta: {
      title: docTitle,
      author,
      slideCount: slides.length,
      slideWidth: size.width,
      slideHeight: size.height,
    },
    slides,
  };
}
