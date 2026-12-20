/*
* 我的书架 — 纯静态前端（GitHub Pages），无构建步骤，无 CDN。
*
* 数据：仓库 sandy6675/my-bookshelf 的 data.json + covers/。
* 编辑：照 Kindle 家庭看板那套，凭 fine-grained 令牌经 api.github.com
* Contents API 写回；令牌只存本机浏览器 localStorage，源码里没有令牌。
* 无令牌 = 只读。扫码用 vendor/ 里的 ZXing 纯 JS 解码（iOS Safari 没有
* BarcodeDetector，这里完全不依赖它）。EPUB 在浏览器本地用 JSZip 解析，
* 书文件本身永远不上传。
*
* 本文件上半部是纯逻辑（ISBN / EPUB / MOBI / 去重 / 条码解码），不碰 DOM，
* 可在 Node 里 require 后复用同一套逻辑做测试；下半部才是浏览器 UI。
*/
(function (root) {
'use strict';

/* ============================ 配置 ============================ */
var CONFIG = {
owner: 'sandy6675',
repo: 'my-bookshelf',
branch: 'main',
dataPath: 'data.json',
tokenKey: 'myBookshelfGithubToken',
isbnTimeoutMs: 6000
};

/* ======================= 纯逻辑：ISBN ======================= */
function isbn13Valid(s) {
if (!/^\d{13}$/.test(s)) return false;
var sum = 0;
for (var i = 0; i < 12; i++) sum += (+s[i]) * (i % 2? 3: 1);
return (10 - (sum % 10)) % 10 === +s[12];
}
function isbn10Valid(s) {
if (!/^\d{9}[\dX]$/.test(s)) return false;
var sum = 0;
for (var i = 0; i < 9; i++) sum += (+s[i]) * (10 - i);
sum += s[9] === 'X'? 10: +s[9];
return sum % 11 === 0;
}
function isbn10To13(s) {
var core = '978' + s.slice(0, 9), sum = 0;
for (var i = 0; i < 12; i++) sum += (+core[i]) * (i % 2? 3: 1);
return core + ((10 - (sum % 10)) % 10);
}
/* 从任意字符串里清洗出合法 ISBN（统一成 13 位），没有就返回 ''。
* 认：9787514219753 / 978-7-5142-1975-3 / urn:isbn:... / ISBN 7-5142-1975-X 等。
* 校验位不对的一律不认，避免把 UUID 里的数字串误当 ISBN。 */
function cleanIsbn(raw) {
if (raw == null) return '';
var s = String(raw).toUpperCase();
// 先找 13 位（含连字符/空格分隔的 978/979 开头）
var cands = s.match(/97[89](?:[\s-]?\d){10}/g) || [];
for (var i = 0; i < cands.length; i++) {
var d = cands[i].replace(/\D/g, '');
if (d.length === 13 && isbn13Valid(d)) return d;
}
// 裸 13 位数字（不带 978 前缀判断时兜底，但仍要过校验位）
cands = s.match(/\d{13}/g) || [];
for (i = 0; i < cands.length; i++) if (isbn13Valid(cands[i])) return cands[i];
// ISBN-10：要求带 ISBN 字样或整串基本就是它，免得误抓
var m = s.match(/ISBN(?:-1[03])?[:\s]*([0-9][0-9\s-]{8,16}[\dX])/);
var pool = m? [m[1]]: (/^[\s0-9-]{10,17}[\dX]\s*$/.test(s)? [s]: []);
for (i = 0; i < pool.length; i++) {
var t = pool[i].replace(/[\s-]/g, '');
if (t.length === 10 && isbn10Valid(t)) return isbn10To13(t);
}
return '';
}
function isBookEan(s) { return /^97[89]\d{10}$/.test(s || '') && isbn13Valid(s);}
/* 前端查不到中文书目时，扫到的 ISBN 本身就够入库：书名先用占位，
* pendingEnrichment=true，Muse 事后补全书目并查重合并。占位书名不是
* 真书名，查重时绝不拿它做同名/子串比对（多本待补全会互相误报）。 */
function pendingIsbnTitle(isbn) { return '待补全 ISBN ' + cleanIsbn(isbn); }
function isPendingIsbnTitle(title) {
  return /^待补全 ISBN 97[89]\d{10}$/.test(String(title == null ? '' : title).trim());
}
/* 保存时的书名口径：有真书名用真书名；书名空/还是旧占位但有合法 ISBN，
* 用（按当前 ISBN 重新生成的）占位书名；两者都无返回 null，表单拦下。 */
/* 扫码查找：全架（实体+电子）按清洗后的 ISBN 精确找。老书没记 ISBN 的
* 找不到是预期内，UI 要把这句说清，别让用户以为架上真没有。 */
function findBooksByIsbn(books, isbn) {
  var code = cleanIsbn(isbn);
  if (!code) return [];
  return (books || []).filter(function (b) { return cleanIsbn(b && b.isbn) === code; });
}

/* 绑定老书候选：按书名/作者搜，无 ISBN 的排前面（老书逐本扫一次绑定，
* 不重复入库）；已有别的 ISBN 的也列出但排后面，UI 绑定前要确认覆盖。 */
function bindCandidates(books, query, limit) {
  var q = String(query || '').trim().toLowerCase();
  var list = (books || []).filter(function (b) {
    if (!q) return true;
    return (b.title || '').toLowerCase().indexOf(q) >= 0 ||
      (b.author || '').toLowerCase().indexOf(q) >= 0;
  });
  list.sort(function (a, b) {
    var ea = cleanIsbn(a.isbn) ? 1 : 0, eb = cleanIsbn(b.isbn) ? 1 : 0;
    if (ea !== eb) return ea - eb;
    return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN');
  });
  return list.slice(0, limit || 30);
}
/* 把扫到的 ISBN 写到架上老书：只动 isbn/pendingEnrichment/updatedAt，
* 出版社封面页数留 Muse 事后补；可重放（冲突重试时再跑一遍无副作用）。 */
function applyIsbnBinding(data, id, isbn, now) {
  var code = cleanIsbn(isbn);
  if (!code) throw new Error('ISBN 不合法');
  var x = (data.books || []).find(function (y) { return +y.id === +id; });
  if (!x) throw new Error('这本书已被删除');
  x.isbn = code;
  x.pendingEnrichment = true;
  if (now) x.updatedAt = now;
  return x;
}
function titleForSave(title, isbn) {
  var t = String(title == null ? '' : title).trim(), code = cleanIsbn(isbn);
  if (t && !isPendingIsbnTitle(t)) return { title: t, placeholder: false };
  if (code) return { title: pendingIsbnTitle(code), placeholder: true };
  return null;
}

/* 书名+作者规范化（去重用）：全角转半角、去标点空白、去常见著译后缀、小写 */
function normalizeText(s) {
s = String(s == null? '': s);
s = s.replace(/[！-～]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);});
s = s.replace(/　/g, ' ').toLowerCase();
s = s.replace(/(\[[^\]]{1,12}\]|【[^】]{1,12}】|\([^)]{1,12}\)|（[^）]{1,12}）)/g, ''); // [美]（新版）之类
s = s.replace(/著|译|编著|主编|编|作者/g, '');
s = s.replace(/[^\p{L}\p{N}]+/gu, '');
return s;
}
function bookKey(b) {
var isbn = cleanIsbn(b && b.isbn);
if (isbn) return 'isbn:' + isbn;
var t = normalizeText(b && b.title), a = normalizeText(b && b.author);
return t? 'ta:' + t + '|' + a: '';
}
function titleKey(b) { var t = normalizeText(b && b.title); return t? 't:' + t: '';}

/* ==================== 纯逻辑：极简 XML 读取 ====================
* 不用 DOMParser，Node 和浏览器跑同一套。只够读 container.xml / OPF：
* 按标签名（忽略命名空间前缀）取元素文本与属性。 */
function xmlUnescape(s) {
return String(s == null? '': s)
.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
.replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCodePoint(parseInt(h, 16));})
.replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(+d);})
.replace(/&quot;/g, '"').replace(/&apos;/g, "'")
.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function parseAttrs(s) {
var out = {}, re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, m;
while ((m = re.exec(s))) out[m[1].split(':').pop()] = xmlUnescape(m[2]!= null? m[2]: m[3]);
return out;
}
/* 返回 [{attrs, text}]，tag 不带命名空间前缀 */
function xmlElements(xml, tag) {
var out = [];
var re = new RegExp('<(?:[A-Za-z_][\\w.-]*:)?' + tag + '(?=[\\s/>])([^>]*?)(/>|>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?' + tag + '\\s*>)', 'g');
var m;
while ((m = re.exec(xml))) {
out.push({ attrs: parseAttrs(m[1] || ''), text: xmlUnescape((m[3] || '').replace(/<[^>]+>/g, '')).trim()});
}
return out;
}
function dirOf(p) { var i = p.lastIndexOf('/'); return i < 0? '': p.slice(0, i + 1);}
/* OPF 里的相对 href → zip 内路径（解 %XX、消.././） */
function resolveZipPath(baseDir, href) {
href = String(href || '').split('#')[0];
try { href = decodeURIComponent(href);} catch (e) { /* 保留原样 */}
var parts = (href.charAt(0) === '/'? href.slice(1): baseDir + href).split('/');
var out = [];
parts.forEach(function (p) {
if (p === '' || p === '.') return;
if (p === '..') out.pop(); else out.push(p);
});
return out.join('/');
}

function parseContainerXml(xml) {
var roots = xmlElements(xml, 'rootfile');
for (var i = 0; i < roots.length; i++) {
if (roots[i].attrs['full-path']) return roots[i].attrs['full-path'];
}
return '';
}

/* 解析 OPF：dc:title/creator/contributor/publisher/date/identifier/language，
* 封面认 EPUB3 properties="cover-image"、EPUB2 <meta name="cover">、
* 再兜底 manifest 里 id/href 带 cover 的图片。 */
function parseOpf(xml, opfPath) {
var base = dirOf(opfPath || '');
function texts(tag) { return xmlElements(xml, tag).map(function (e) { return e.text;}).filter(Boolean);}
var identifiers = xmlElements(xml, 'identifier');
var isbn = '';
// 先挑明说 scheme=ISBN 的，再扫全部 identifier
var ordered = identifiers.slice().sort(function (a, b) {
var f = function (e) { return /isbn/i.test((e.attrs.scheme || '') + ' ' + (e.attrs.id || ''))? 0: 1;};
return f(a) - f(b);
});
for (var i = 0; i < ordered.length &&!isbn; i++) isbn = cleanIsbn(ordered[i].text);
var dates = texts('date');
var year = null;
for (i = 0; i < dates.length &&!year; i++) {
var m = dates[i].match(/(1[5-9]\d\d|20\d\d)/); if (m) year = +m[1];
}
var creators = xmlElements(xml, 'creator');
var authors = [], translators = [];
creators.forEach(function (c) {
if (!c.text) return;
if (/^trl$/i.test(c.attrs.role || '')) translators.push(c.text); else authors.push(c.text);
});
xmlElements(xml, 'contributor').forEach(function (c) {
if (c.text && /^trl$/i.test(c.attrs.role || '')) translators.push(c.text);
});
var items = xmlElements(xml, 'item').map(function (e) { return e.attrs;});
var byId = {}; items.forEach(function (it) { if (it.id) byId[it.id] = it;});
var coverItem = null;
items.forEach(function (it) {
if (!coverItem && /(^|\s)cover-image(\s|$)/.test(it.properties || '')) coverItem = it;
});
if (!coverItem) {
xmlElements(xml, 'meta').forEach(function (e) {
if (!coverItem && /^cover$/i.test(e.attrs.name || '') && byId[e.attrs.content]) coverItem = byId[e.attrs.content];
});
}
if (!coverItem) {
items.forEach(function (it) {
if (!coverItem && /^image\//.test(it['media-type'] || '') &&
/cover/i.test((it.id || '') + ' ' + (it.href || ''))) coverItem = it;
});
}
return {
title: texts('title')[0] || '',
author: authors.join('，'),
translator: translators.join('，'),
publisher: texts('publisher')[0] || '',
publishYear: year,
isbn: isbn,
language: texts('language')[0] || '',
description: texts('description')[0] || '',
coverPath: coverItem && coverItem.href? resolveZipPath(base, coverItem.href): '',
coverMediaType: coverItem? (coverItem['media-type'] || ''): ''
};
}

/* EPUB（ArrayBuffer/Uint8Array/Blob 均可，交给 JSZip）→ 元数据 + 封面字节。
* JSZipLib 显式传入，浏览器传 window.JSZip，Node 测试传 require 的同一份。 */
function parseEpubBuffer(buf, JSZipLib) {
return JSZipLib.loadAsync(buf).then(function (zip) {
function findFile(path) {
if (zip.file(path)) return zip.file(path);
var lower = path.toLowerCase(), found = null;
zip.forEach(function (p, f) { if (!found &&!f.dir && p.toLowerCase() === lower) found = f;});
return found;
}
var container = findFile('META-INF/container.xml');
var opfPathP;
if (container) {
opfPathP = container.async('string').then(parseContainerXml);
} else opfPathP = Promise.resolve('');
return opfPathP.then(function (opfPath) {
if (!opfPath ||!findFile(opfPath)) {
zip.forEach(function (p, f) { if (!opfPath &&!f.dir && /\.opf$/i.test(p)) opfPath = p;});
}
if (!opfPath ||!findFile(opfPath)) throw new Error('EPUB 里找不到 OPF 元数据');
return findFile(opfPath).async('string').then(function (opfXml) {
var meta = parseOpf(opfXml, opfPath);
meta.opfPath = opfPath;
var cf = meta.coverPath? findFile(meta.coverPath): null;
if (!cf) { meta.coverBytes = null; return meta;}
return cf.async('uint8array').then(function (bytes) {
meta.coverBytes = bytes && bytes.length? bytes: null;
return meta;
}, function () { meta.coverBytes = null; return meta;});
});
});
});
}

/* ==================== 纯逻辑：MOBI / AZW3 尽力读 ====================
* PalmDB 名 + MOBI 头全名 + EXTH（100 作者 / 101 出版社 / 104 ISBN /
* 106 出版日期 / 503 标题）。读不懂就抛错，上层退回文件名。 */
function parseMobiBuffer(buf) {
var u8 = buf instanceof Uint8Array? buf: new Uint8Array(buf);
var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
function u16(o) { return dv.getUint16(o, false);}
function u32(o) { return dv.getUint32(o, false);}
function ascii(o, n) {
var s = ''; for (var i = 0; i < n && o + i < u8.length; i++) s += String.fromCharCode(u8[o + i]);
return s;
}
if (u8.length < 80) throw new Error('文件太小，不是 MOBI');
var palmName = ascii(0, 32).replace(/\0.*$/, '').trim();
var numRecords = u16(76);
if (!numRecords || 78 + numRecords * 8 > u8.length) throw new Error('PalmDB 记录表读不懂');
var rec0 = u32(78);
if (rec0 + 16 + 8 > u8.length) throw new Error('首记录超出已读范围');
var out = { title: palmName, author: '', translator: '', publisher: '', publishYear: null, isbn: '', mobi: false};
if (ascii(rec0 + 16, 4)!== 'MOBI') return out; // 老 PalmDOC：只有 PalmDB 名
out.mobi = true;
var mh = rec0 + 16, mobiLen = u32(mh + 4), encoding = u32(mh + 12);
var dec = new TextDecoder(encoding === 65001? 'utf-8': 'windows-1252');
function text(o, n) {
if (o < 0 || n <= 0 || o + n > u8.length) return '';
return dec.decode(u8.subarray(o, o + n)).replace(/\0+$/, '').trim();
}
if (mobiLen >= 92) {
var full = text(rec0 + u32(mh + 84), u32(mh + 88));
if (full) out.title = full;
}
var exthFlags = mobiLen >= 132? u32(mh + 128): 0;
var ex = mh + mobiLen;
if ((exthFlags & 0x40) && ascii(ex, 4) === 'EXTH' && ex + 12 <= u8.length) {
var count = u32(ex + 8), p = ex + 12, authors = [];
for (var i = 0; i < count && p + 8 <= u8.length; i++) {
var type = u32(p), len = u32(p + 4);
if (len < 8 || p + len > u8.length + 8) break;
var v = text(p + 8, len - 8);
if (type === 100 && v) authors.push(v);
else if (type === 101) out.publisher = v;
else if (type === 104) out.isbn = cleanIsbn(v);
else if (type === 106) { var m = v.match(/(1[5-9]\d\d|20\d\d)/); if (m) out.publishYear = +m[1];}
else if (type === 503 && v) out.title = v;
p += len;
}
out.author = authors.join('，');
}
return out;
}

/* 文件名 → 书名猜测（去扩展名、去常见下载站尾巴） */
function titleFromFilename(name) {
return String(name || '').replace(/\.(epub|mobi|azw3|azw|kfx|pdf|txt)$/i, '')
.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}
/* Kindle KFX 是加密容器，不读、不解密文件内容：只认文件名。
* Kindle 下载名常是「八十天环游地球(译文名著精选)_B0099MTWJK.kfx」，
* 末尾 10 位是 ASIN（多为 B 开头，老书也可能是 ISBN-10 式数字）。
* 书名连丛书括号一起保留（去重按规范化书名，Muse 补全时再清洗）；
* 认不出 ASIN 时整名当书名。附属的 .sdr 文件夹（阅读进度/索引）不是书。 */
function parseKfxFilename(name) {
var s = String(name || '').replace(/\.kfx$/i, '');
var m = s.match(/^(.*?)[_\-\s(\[]+(B[0-9A-Z]{9}|\d{9}[\dX])[)\]]?\s*$/i);
if (m && m[1].trim()) return { title: titleFromFilename(m[1]), asin: m[2].toUpperCase() };
return { title: titleFromFilename(s), asin: '' };
}
function isImportableBookFile(name, relPath) {
if (/(^|\/)[^\/]*\.sdr(\/|$)/i.test(String(relPath || name || ''))) return false;
return /\.(epub|mobi|azw3|azw|kfx|pdf)$/i.test(String(name || ''));
}
/* 把 KFX 的 ASIN 备注并进已有记录（已记过不重复加）。 */
function mergeRemark(oldRemark, add) {
var a = String(oldRemark || '').trim(), b = String(add || '').trim();
if (!b || a.indexOf(b) >= 0) return a;
return a ? a + '；' + b : b;
}

/* ==================== 纯逻辑：导入去重 ====================
* candidates: 待导入电子书（已按批内同书合并过）
* existing: data.json 全部书
* 给每条标 kind: 'new' | 'dup-ebook'，并带 physicalMatch（实体书已有）。
* 匹配顺序：ISBN → 书名+作者 →（仅当一方没作者时）纯书名。 */
function findMatch(cand, books) {
var ck = bookKey(cand), ct = titleKey(cand);
var i, b;
if (ck && ck.indexOf('isbn:') === 0) {
for (i = 0; i < books.length; i++) if (bookKey(books[i]) === ck) return books[i];
}
var cta = 'ta:' + normalizeText(cand.title) + '|' + normalizeText(cand.author);
for (i = 0; i < books.length; i++) {
b = books[i];
if ('ta:' + normalizeText(b.title) + '|' + normalizeText(b.author) === cta && normalizeText(cand.title)) return b;
}
if (ct) {
for (i = 0; i < books.length; i++) {
b = books[i];
if (titleKey(b) === ct && (!normalizeText(cand.author) ||!normalizeText(b.author))) return b;
}
}
return null;
}
function classifyImport(candidates, existing) {
var ebooks = existing.filter(function (b) { return b.type === 'ebook';});
var physical = existing.filter(function (b) { return b.type!== 'ebook';});
return candidates.map(function (c) {
var dup = findMatch(c, ebooks), phys = findMatch(c, physical);
return {
cand: c,
kind: dup? 'dup-ebook': 'new',
dupEbook: dup || null,
physicalMatch: phys || null,
checked: true // 新增默认勾；重复默认勾=只合并位置；实体书已有也默认可新增，预览里标注
};
});
}
/* 批内同书合并（同 ISBN，或同书名+作者）：位置/格式并集，元数据优先有值的，
* 封面优先 EPUB 抽到的。 */
function mergeBatch(candidates) {
var out = [];
candidates.forEach(function (c) {
var hit = null;
for (var i = 0; i < out.length; i++) {
if (findMatch(c, [out[i]])) { hit = out[i]; break;}
}
if (!hit) { out.push(c); return;}
(c.locations || []).forEach(function (l) {
if (hit.locations.indexOf(l) < 0) hit.locations.push(l);
});
var fmts = (hit.format || '').split('/').filter(Boolean);
(c.format || '').split('/').filter(Boolean).forEach(function (f) {
if (fmts.indexOf(f) < 0) fmts.push(f);
});
hit.format = fmts.join('/');
['title', 'author', 'translator', 'publisher', 'isbn'].forEach(function (k) {
if (!hit[k] && c[k]) hit[k] = c[k];
});
if (!hit.publishYear && c.publishYear) hit.publishYear = c.publishYear;
if (!hit._coverBytes && c._coverBytes) { hit._coverBytes = c._coverBytes; hit._coverType = c._coverType;}
hit.remark = mergeRemark(hit.remark, c.remark); // KFX 的 ASIN 备注别在同批合并时丢了
hit.pendingEnrichment =!!(hit.pendingEnrichment && c.pendingEnrichment) ||!hit.isbn && hit.pendingEnrichment;
hit._files = (hit._files || 1) + (c._files || 1);
});
return out;
}

/* ==================== 纯逻辑：单本入库同名查重 ====================
* 与上面电子书文件夹导入的 findMatch/classifyImport 是两套口径，互不影响：
* 导入去重是自动合并，口径必须严（ISBN → 书名+作者精确键），这里一个字不动；
* 单本入库（扫码/输 ISBN/手动）是「弹窗让用户选」，口径按用户要求放宽，
* 宁多提示不漏：ISBN 相同、书名相同、去卷次/版本/副标题后相同、书名有一段
* 相同、互为子串、高度相似都报候选，不同卷次也报（弹窗把卷次差异标清楚，
* 用户选「另一版本新增」即可）。作者/译者只加分排序，不当门槛——老书没
* ISBN、作者写法又五花八门，拿作者当门槛正是《一生》《漂亮朋友》《忏悔录》
* 三本扫码重复没拦住的原因。
* 合理下限（防泛滥）：单字书名只认书名/书名主干完全相同，不做子串；
* 「小说/全集/中国」这类纯泛称的 2 字词不做子串/分段命中（书名本身完全
* 相同仍报）；相似度要 ≥75%（或有一段 ≥5 字、或 ≥4 字且占短书名六成）。 */
function dupNfkc(s) { return String(s == null ? '' : s).normalize('NFKC').toLowerCase(); }
function dupNormalize(s) { return dupNfkc(s).replace(/[^\p{L}\p{N}]+/gu, ''); }
var DUP_GENERIC = {};
['小说','作品','全集','选集','文集','诗集','散文','故事','大全','百科','手册','教程',
 '导论','概论','研究','历史','世界','中国','经典','名著','合集','丛书','系列','读本',
 '教材','读物','之书','之旅'].forEach(function (w) { DUP_GENERIC[w] = 1; });

function dupNumeralValue(s) {
  if (/^\d+$/.test(s)) return +s;
  var roman = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
  if (roman[s]) return roman[s];
  var d = { '零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5,
            '六': 6, '七': 7, '八': 8, '九': 9 };
  if (s === '十') return 10;
  var m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? d[m[1]] : 1) * 10 + (m[2] ? d[m[2]] : 0);
  return d[s] != null ? d[s] : null;
}
/* 从规范化书名里找卷次：第七卷 / 上册 / 三体Ⅱ（NFKC 后 ii）/ 三体1 / 三体二 /
* vol2。只认贴着汉字的 1–2 位数字和罗马数字（「1984」「2001太空漫游」
* 「第22条军规」不当卷次），罗马不认单独的 x（《嫌疑人X的献身》）。 */
function dupVolume(full) {
  var m = full.match(/第([一二三四五六七八九十百零〇\d]+)(卷|部|册|集|辑|季|篇)/);
  if (m) return { label: m[0], value: dupNumeralValue(m[1]), index: m.index };
  m = full.match(/(上中下|上下)(册|卷)/);
  if (m) return { label: m[0], value: '全', index: m.index };
  m = full.match(/(上|中|下)(卷|册|部|篇)/);
  if (m) return { label: m[0], value: m[1], index: m.index };
  m = full.match(/(?:vol|volume|part|book)(\d{1,2}|viii|vii|vi|iv|ix|iii|ii|i|v)(?=$|[^a-z0-9])/);
  if (m) return { label: m[0].toUpperCase(), value: dupNumeralValue(m[1]), index: m.index };
  m = full.match(/卷([一二三四五六七八九十\d]+)/) || full.match(/([一二三四五六七八九十\d]+)(卷|辑)/);
  if (m) return { label: m[0], value: dupNumeralValue(m[1]), index: m.index };
  m = full.match(/([㐀-鿿])(viii|vii|vi|iv|ix|iii|ii|i|v)(?=$|[㐀-鿿])/);
  if (m) return { label: m[2].toUpperCase(), value: dupNumeralValue(m[2]), index: m.index + 1 };
  var re = /([㐀-鿿])(\d{1,2})(?=$|[㐀-鿿])/g;
  while ((m = re.exec(full))) {
    if (m[1] !== '第') return { label: m[2], value: +m[2], index: m.index + 1 };
  }
  if (full.length >= 3) {
    m = full.match(/([^一二三四五六七八九十第])([一二三四五六七八九十])$/);
    if (m) return { label: m[2], value: dupNumeralValue(m[2]), index: full.length - 1 };
  }
  return null;
}
/* 剥版本后缀：全译本/修订版/典藏版/第3版/全2册/套装…（「全集」不剥） */
function dupStripEdition(s) {
  var words = ['全新修订版','修订增补版','增订修订版','完整全译本','中英对照版','修订版',
    '增订版','增补版','增修版','扩充版','全新版','最新版','重印版','全译本','新译本',
    '完整版','完全版','典藏版','珍藏版','收藏版','精装版','平装版','纪念版','插图版',
    '图文版','注释版','注疏版','导读版','学术版','普及版','青少年版','儿童版','双语版',
    '影印版','限量版','豪华版','经典版','权威版','官方版','终极版','最终版','大字版',
    '大字本','口袋版','袖珍版','合订本','汇校本','校注本','软精装','新版','旧版','再版',
    '全译','全本','足本','套装','全套','精装','平装'];
  var pats = [/第[一二三四五六七八九十\d]+版$/, /\d+周年(纪念)?版$/,
    /全[一二三四五六七八九十\d]+册$/, /共[一二三四五六七八九十\d]+册$/,
    /[一二三四五六七八九十\d]+册(套装)?$/, /(上中下|上下)[册卷]$/, /套装\d*册?$/];
  var changed = true;
  while (changed && s) {
    changed = false;
    for (var i = 0; i < words.length; i++) {
      if (s.length > words[i].length && s.slice(-words[i].length) === words[i]) {
        s = s.slice(0, -words[i].length); changed = true; break;
      }
    }
    if (changed) continue;
    for (i = 0; i < pats.length; i++) {
      var m = s.match(pats[i]);
      if (m && m.index > 0) { s = s.slice(0, m.index); changed = true; break; }
    }
  }
  return s;
}
/* 书名主干：剥版本后缀，再在卷次处截断（希腊三部曲Ⅰ追逐阳光之岛 → 希腊三部曲；
* 三体1 → 三体；王小波全集第七卷 → 王小波全集） */
function dupCore(normalized) {
  var s = dupStripEdition(normalized);
  var v = dupVolume(s);
  if (v && v.index > 0) s = dupStripEdition(s.slice(0, v.index).replace(/[之的]$/, '')) || s;
  return s;
}
/* 书名的几种形态：full 全名规范化（留卷次/副标题）、core 主名主干
* （去括号、取冒号/破折号前一段、去卷次版本）、segments 各段
* （《名家名译…:格兰特船长的儿女》的真书名在冒号后，靠分段命中）、volume 卷次。
* 规范化：NFKC（全半角、Ⅰ→I、①→1）、小写、去空格标点书名号。 */
function duplicateTitleForms(title) {
  var raw = dupNfkc(title);
  var full = dupNormalize(raw);
  var noBrackets = raw.replace(/\([^)]*\)|\[[^\]]*\]|【[^】]*】|〔[^〕]*〕/g, ' ');
  var segs = noBrackets.split(/[:：;；|/\\—–―~～·•]+|\s+-\s+|--+|_+/).map(dupNormalize).filter(Boolean);
  if (!segs.length && full) segs = [full];
  var segCores = segs.map(dupCore).filter(Boolean);
  return {
    full: full,
    core: (segs.length ? dupCore(segs[0]) : '') || dupCore(full) || full,
    segments: segs,
    segmentCores: segCores,
    volume: dupVolume(full)
  };
}
function dupEditRatio(a, b) {
  if (!a || !b) return 0;
  var prev = [], i, j;
  for (j = 0; j <= b.length; j++) prev[j] = j;
  for (i = 1; i <= a.length; i++) {
    var cur = [i];
    for (j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}
function dupLongestCommon(a, b) {
  var best = '', prev = new Array(b.length + 1).fill(0), i, j;
  for (i = 1; i <= a.length; i++) {
    var cur = new Array(b.length + 1).fill(0);
    for (j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best.length) best = a.slice(i - cur[j], i);
      }
    }
    prev = cur;
  }
  return best;
}
function dupTitleMatch(A, B) {
  if (!A.full || !B.full) return null;
  if (A.full === B.full) return { score: 100, reason: '书名相同' };
  if (A.core && A.core === B.core) {
    return { score: 94, reason: '去掉卷次/版本/副标题后书名相同（「' + A.core + '」）' };
  }
  var poolA = A.segments.concat(A.segmentCores), poolB = B.segments.concat(B.segmentCores);
  for (var i = 0; i < poolA.length; i++) for (var j = 0; j < poolB.length; j++) {
    if (poolA[i].length >= 2 && poolA[i] === poolB[j] && !DUP_GENERIC[poolA[i]]) {
      return { score: 90, reason: '书名有一段相同（「' + poolA[i] + '」）' };
    }
  }
  var strsA = [A.full, A.core], strsB = [B.full, B.core], best = null;
  strsA.forEach(function (a) { strsB.forEach(function (b) {
    if (!a || !b || a === b) return;
    var short = a.length <= b.length ? a : b, long = a.length <= b.length ? b : a;
    if (short.length >= 2 && !DUP_GENERIC[short] && long.indexOf(short) >= 0 &&
        (!best || short.length > best.length)) best = short;
  }); });
  if (best) {
    return { score: 80 + Math.min(8, best.length),
             reason: '书名互为子串（「' + best + '」）' };
  }
  var ratio = Math.max(dupEditRatio(A.core, B.core), dupEditRatio(A.full, B.full));
  if (Math.min(A.core.length, B.core.length) >= 3 && ratio >= 0.75) {
    return { score: 60 + ratio * 20,
             reason: '书名高度相似（约 ' + Math.round(ratio * 100) + '%）' };
  }
  var lcs = dupLongestCommon(A.full.slice(0, 100), B.full.slice(0, 100));
  var minLen = Math.min(A.full.length, B.full.length);
  if (lcs.length >= 5 || (lcs.length >= 4 && lcs.length >= minLen * 0.6)) {
    return { score: 68, reason: '书名有一长段重合（「' + lcs + '」）' };
  }
  return null;
}
/* 作者/译者拆人：去国别括号（[法国]）、著/译等角色词，按 ,，/、; 拆；
* 「莫泊桑 / [法国] 居伊·德·莫泊桑 著，盛澄华 译」→ 作者[莫泊桑,居伊德莫泊桑]
* 译者[盛澄华]。比对认子串（莫泊桑 ⊂ 居伊德莫泊桑、卢梭 ⊂ 让雅克卢梭），
* 西文名另认末词（Gerald Durrell → durrell）。 */
function dupPeople(book) {
  var authors = [], translators = [];
  function clean(s) {
    s = dupNfkc(s).replace(/\[[^\]]{1,10}\]|\([^)]{1,10}\)|【[^】]{1,10}】/g, ' ');
    s = s.replace(/^\s*(作者|著者|译者|翻译|主编|编著|编译|著|译|编)\s*[:：]?\s*/, '');
    s = s.replace(/\s*(等著|等译|等编|著者|译者|主编|编著|编译|校订|著|译|编|撰|校|注)\s*$/, '');
    if (s.trim().length > 2) s = s.replace(/等\s*$/, '');
    return s.replace(/\s+/g, ' ').trim();
  }
  function add(list, raw) {
    var label = clean(raw), key = dupNormalize(label);
    if (!key || list.some(function (p) { return p.key === key; })) return;
    var variants = [key];
    var words = label.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      var last = dupNormalize(words[words.length - 1]);
      if (last.length >= 3 && variants.indexOf(last) < 0) variants.push(last);
    }
    list.push({ label: label, key: key, variants: variants });
  }
  function feed(str, forceTranslator) {
    String(str || '').split(/[,，;；、/|／&]+|\s+and\s+/i).forEach(function (seg) {
      if (!seg.trim()) return;
      add(forceTranslator || /译\s*$|译者|翻译/.test(dupNfkc(seg)) ? translators : authors, seg);
    });
  }
  feed(book && book.author, false);
  feed(book && book.translator, true);
  return { authors: authors, translators: translators };
}
function dupPersonMatch(listA, listB) {
  for (var i = 0; i < listA.length; i++) for (var j = 0; j < listB.length; j++) {
    var a = listA[i], b = listB[j];
    var exact = a.variants.some(function (v) { return b.variants.indexOf(v) >= 0; });
    var short = a.key.length <= b.key.length ? a : b, long = short === a ? b : a;
    if (exact || (short.key.length >= 2 && long.key.indexOf(short.key) >= 0)) return short.label;
  }
  return '';
}
/* 单本入库查重入口：同类型候选（可合并）+ 另一形态候选（只提示，不阻止、
* 不能合并过去）。ISBN 完全相同必报且排最前，哪怕书名对不上。 */
function findDuplicateCandidates(cand, books) {
  var candType = cand && cand.type === 'ebook' ? 'ebook' : 'physical';
  var candIsbn = cleanIsbn(cand && cand.isbn);
  // 无书名/占位书名时只按 ISBN 查重（书名形态留空，卷次等也不猜）
  var candTitle = cand && cand.title && !isPendingIsbnTitle(cand.title) ? cand.title : '';
  var A = duplicateTitleForms(candTitle);
  var peopleA = dupPeople(cand || {});
  var sameType = [], otherType = [];
  (books || []).forEach(function (b) {
    if (cand && cand.id && +cand.id === +b.id) return; // 自己（编辑时复用也不误报）
    var isbnHit = !!(candIsbn && cleanIsbn(b.isbn) === candIsbn);
    var B = duplicateTitleForms(isPendingIsbnTitle(b.title) ? '' : b.title);
    var tm = candTitle && B.full ? dupTitleMatch(A, B) : null;
    if (!isbnHit && !tm) return;
    var reasons = [], score = 0;
    if (isbnHit) { score += 1000; reasons.push('ISBN 完全相同（' + candIsbn + '）'); }
    if (tm) { score += tm.score; reasons.push(tm.reason); }
    var peopleB = dupPeople(b);
    var tr = dupPersonMatch(peopleA.translators, peopleB.translators);
    var au = dupPersonMatch(peopleA.authors, peopleB.authors);
    if (tr) { score += 8; reasons.push('译者相同（' + tr + '）'); } // 译者相同是强信号
    if (au) { score += 6; reasons.push('作者相同（' + au + '）'); }
    if (!tr && !au) {
      var any = dupPersonMatch(peopleA.authors.concat(peopleA.translators),
                               peopleB.authors.concat(peopleB.translators));
      if (any) { score += 4; reasons.push('作者/译者有重合（' + any + '）'); }
    }
    if (cand.publisher && b.publisher && dupNormalize(cand.publisher) === dupNormalize(b.publisher)) {
      score += 2; reasons.push('出版社相同');
    }
    if (cand.publishYear && b.publishYear && +cand.publishYear === +b.publishYear) score += 1;
    var va = A.volume, vb = B.volume;
    if (va && vb && va.value === vb.value) { score += 10; reasons.push('卷次相同（' + vb.label + '）'); }
    var entry = {
      book: b, score: score, reasons: reasons, isbnMatch: isbnHit,
      sameType: (b.type === 'ebook' ? 'ebook' : 'physical') === candType,
      volume: {
        incoming: va ? va.label : '', existing: vb ? vb.label : '',
        different: !!(va && vb && va.value !== vb.value)
      }
    };
    (entry.sameType ? sameType : otherType).push(entry);
  });
  function byScore(x, y) {
    return y.score - x.score || String(x.book.title || '').localeCompare(String(y.book.title || ''), 'zh-CN');
  }
  return { sameType: sameType.sort(byScore), otherType: otherType.sort(byScore) };
}
function dupIsEmpty(v) { return v == null || v === '' || (Array.isArray(v) && !v.length); }
/* 合并到已有书：只补书目空字段。书名、来源、购买日期/价格、备注、阅读状态、
* 评分、笔记、版本/待补全标记一律保留已有记录原样（空的也不从新书拿——
* 那些是已有记录的个人/来源信息）。封面：已有 cover 或 coverUrl 任一就完全
* 不动（新扫的封面可能是别的版本）；都没有才拿新书的（仓库路径优先于 URL）。
* 电子书例外：存放位置/格式做并集（同一本书多处有，正该记全）；实体书位置
* 空才补。 */
function mergeIntoExisting(existing, incoming) {
  var out = JSON.parse(JSON.stringify(existing)), filled = [];
  var labels = { author: '作者', translator: '译者', publisher: '出版社',
    publishYear: '出版年份', isbn: 'ISBN', pages: '页数', cover: '封面',
    binding: '装帧', language: '语言', subtitle: '副标题', series: '丛书',
    originalTitle: '原作名', location: '位置', locations: '存放位置', format: '格式' };
  ['author', 'translator', 'publisher', 'publishYear', 'binding', 'language',
   'subtitle', 'series', 'originalTitle'].forEach(function (k) {
    if (dupIsEmpty(out[k]) && !dupIsEmpty(incoming[k])) { out[k] = incoming[k]; filled.push(labels[k]); }
  });
  var isbn = cleanIsbn(incoming.isbn);
  if (dupIsEmpty(out.isbn) && isbn) { out.isbn = isbn; filled.push(labels.isbn); }
  var pages = incoming.pages != null ? incoming.pages : incoming.pageCount;
  if (dupIsEmpty(out.pages) && dupIsEmpty(out.pageCount) && !dupIsEmpty(pages)) {
    out.pages = pages; out.pageCount = pages; filled.push(labels.pages);
  }
  if (dupIsEmpty(out.cover) && dupIsEmpty(out.coverUrl)) {
    if (!dupIsEmpty(incoming.cover)) { out.cover = incoming.cover; filled.push(labels.cover); }
    else if (!dupIsEmpty(incoming.coverUrl)) { out.coverUrl = incoming.coverUrl; filled.push(labels.cover); }
  }
  if (out.type === 'ebook') {
    var locs = (out.locations || (out.location ? [out.location] : [])).slice(), grew = false;
    (incoming.locations || (incoming.location ? [incoming.location] : [])).forEach(function (l) {
      if (l && locs.indexOf(l) < 0) { locs.push(l); grew = true; }
    });
    if (grew) { out.locations = locs; out.location = locs[0] || ''; filled.push(labels.locations); }
    var fmts = (out.format || '').split('/').filter(Boolean), fGrew = false;
    (incoming.format || '').split('/').filter(Boolean).forEach(function (f) {
      if (fmts.indexOf(f) < 0) { fmts.push(f); fGrew = true; }
    });
    if (fGrew) { out.format = fmts.join('/'); filled.push(labels.format); }
  } else if (dupIsEmpty(out.location) && !dupIsEmpty(incoming.location)) {
    out.location = incoming.location; filled.push(labels.location);
  }
  if (incoming.updatedAt) out.updatedAt = incoming.updatedAt;
  return { book: out, filled: filled };
}
/* 用户在查重弹窗里的决定 → 落到 books 数组（UI 的 commit 重放和测试共用）。
* cancel 不动数据；merge 在当前数据里按 id 找目标再补缺项（冲突重试时
* 补的是仓库最新版，不是页面旧副本）；add 若 id 已被占用换新 id，绝不覆盖。 */
function applyDuplicateDecision(books, incoming, decision) {
  decision = decision || { action: 'add' };
  if (decision.action === 'cancel') return { action: 'cancel', changed: false, id: null, filled: [] };
  if (decision.action === 'merge') {
    var i = books.findIndex(function (b) { return +b.id === +decision.targetId; });
    if (i < 0) throw new Error('要合并的那本书已不在书架上（可能刚被删），重新加载后再试');
    var r = mergeIntoExisting(books[i], incoming);
    books[i] = r.book;
    return { action: 'merge', changed: true, id: r.book.id, filled: r.filled, book: r.book };
  }
  var clean = {};
  Object.keys(incoming).forEach(function (k) {
    if (k.charAt(0) !== '_') clean[k] = JSON.parse(JSON.stringify(incoming[k]));
  });
  if (!clean.id || books.some(function (b) { return +b.id === +clean.id; })) {
    clean.id = books.reduce(function (mx, b) { return Math.max(mx, +b.id || 0); }, 0) + 1;
  }
  books.push(clean);
  return { action: 'add', changed: true, id: clean.id, filled: [], book: clean };
}

/* ==================== 纯逻辑：条码解码 ====================
* luminance: Uint8ClampedArray 灰度（0 黑 255 白）。
* ZXing EAN13Reader + TRY_HARDER；混合二值化不行再试全局直方图。 */
function decodeEan13(Z, lum, w, h) {
var hints = new Map();
hints.set(Z.DecodeHintType.TRY_HARDER, true);
hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13]);
var src = new Z.RGBLuminanceSource(lum, w, h);
var binarizers = [Z.HybridBinarizer, Z.GlobalHistogramBinarizer];
for (var i = 0; i < binarizers.length; i++) {
try {
var bmp = new Z.BinaryBitmap(new binarizers[i](src));
var r = new Z.EAN13Reader().decode(bmp, hints);
var t = r.getText? r.getText(): String(r.text || '');
if (/^\d{13}$/.test(t)) return t;
} catch (e) { /* 没读到，换一种二值化 */}
}
return null;
}
function rotateLum(lum, w, h, deg) {
if (deg === 180) {
var o = new Uint8ClampedArray(lum.length);
for (var i = 0; i < lum.length; i++) o[i] = lum[lum.length - 1 - i];
return { lum: o, w: w, h: h};
}
var out = new Uint8ClampedArray(w * h);
for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
if (deg === 90) out[x * h + (h - 1 - y)] = lum[y * w + x];
else out[(w - 1 - x) * h + y] = lum[y * w + x]; // 270
}
return { lum: out, w: h, h: w};
}
/* 四周补白边：照片拍得太满、条码静区被切掉时 ZXing 会拒读（自测实证），补白可救 */
function padLum(lum, w, h, pad) {
var W = w + pad * 2, H = h + pad * 2, out = new Uint8ClampedArray(W * H).fill(255);
for (var y = 0; y < h; y++) out.set(lum.subarray(y * w, (y + 1) * w), (y + pad) * W + pad);
return { lum: out, w: W, h: H };
}
/* 静态图多尝试：正/补白/倒/左右转 90°。实时取景只跑正向（偶尔补一帧竖的），保速度。 */
function decodeEan13Multi(Z, lum, w, h) {
var t = decodeEan13(Z, lum, w, h);
if (t) return t;
var p = padLum(lum, w, h, Math.max(24, Math.round(w * 0.08)));
t = decodeEan13(Z, p.lum, p.w, p.h);
if (t) return t;
var degs = [180, 90, 270];
for (var i = 0; i < degs.length; i++) {
var r = rotateLum(lum, w, h, degs[i]);
t = decodeEan13(Z, r.lum, r.w, r.h);
if (t) return t;
}
return null;
}

/* ======================= 纯逻辑：分类筛选 / 排序 =======================
 * 一本一个主类型 + 多标签；年代按原作/内容，不按这版出版年。
 * 同维度多选是「或」，跨维度是「与」；面板计数按「除本维度外」的
 * 已选条件重算，所以点任何有计数的标签都不会点出空结果。 */
var CLASS_CATEGORIES = ['外国文学', '中国现当代文学', '中国古典', '哲学·思想',
  '传记·回忆', '社会·文化·教育', '儿童·青少年', '科普·百科', '历史'];
var CLASS_ERAS = ['古代（1500前）', '近世（1500–1799）', '19世纪', '20世纪上半',
  '20世纪下半', '21世纪', '跨年代选本'];
var CLASS_NATIONALITIES_MAJOR = ['中国', '英国', '法国', '俄国', '美国', '日本', '德国'];
var CLASS_NATIONALITIES_OTHER = ['奥地利', '古希腊', '土耳其', '意大利', '西班牙',
  '以色列', '匈牙利', '阿拉伯', '挪威', '古罗马', '澳大利亚', '阿根廷', '捷克',
  '哥伦比亚', '印度', '加拿大', '瑞典', '丹麦', '爱尔兰', '韩国'];
var CLASS_TAGS_COMMON = ['小说', '短篇小说', '散文·随笔', '诗歌', '戏剧', '史诗',
  '寓言', '冒险', '科幻', '推理', '四大名著', '鉴赏辞典', 'DK', '百科', '自然',
  '通史', '绘本', '日记', '家庭教育', '工具书'];
var FILTER_PRESETS = [
  { id: 'son', label: '儿子可读' }, { id: 'daughter', label: '女儿可读' },
  { id: 'dk', label: 'DK百科' }, { id: 'jianshang', label: '鉴赏辞典' },
  { id: 'toscan', label: '待扫码' }
];
/* 作者归一：author 字段常混着 [法] 标记、译者、朝代和异写
 * （如「查尔斯·狄更斯 著，宋兆霖 译」「托尔斯泰列夫」「Gerald Durrell」）。
 * 筛选/作者排序先过这里：去标记与译者等角色段，合著拆开，再查别名表。
 * 维护办法：新异写往 AUTHOR_ALIASES 对应作者后面加一项即可；实在特殊
 * 的一本书可在数据里写 authorKey（字符串或数组）直接指定归一作者。
 * 大仲马/小仲马、村上春树/村上龙、勃朗特姐妹这类绝不合并。 */
var AUTHOR_ALIASES = {
  '狄更斯': ['查尔斯·狄更斯', 'Charles Dickens'],
  '雨果': ['维克多·雨果', '维克托·雨果', 'Victor Hugo'],
  '凡尔纳': ['儒勒·凡尔纳', '儒勒凡尔纳', 'Jules Verne'],
  '大仲马': ['亚历山大·大仲马', 'Alexandre Dumas'],
  '莫泊桑': ['居伊·德·莫泊桑', 'Guy de Maupassant'],
  '巴尔扎克': ['奥诺雷·德·巴尔扎克'],
  '福楼拜': ['居斯塔夫·福楼拜', '福罗拜'],
  '加缪': ['阿尔贝·加缪', '阿贝尔·加缪', 'Albert Camus'],
  '卢梭': ['让-雅克·卢梭', '让雅克·卢梭'],
  '普希金': ['亚历山大·普希金', '亚历山大·谢尔盖耶维奇·普希金'],
  '陀思妥耶夫斯基': ['费奥多尔·陀思妥耶夫斯基', '陀思妥也夫斯基', '杜思妥也夫斯基',
    'Fyodor Dostoevsky'],
  '托尔斯泰': ['列夫·托尔斯泰', '列夫·尼古拉耶维奇·托尔斯泰', '托尔斯泰列夫',
    '列夫托尔斯泰', 'Leo Tolstoy', 'Lev Tolstoy'],
  '屠格涅夫': ['伊万·屠格涅夫', '伊万·谢尔盖耶维奇·屠格涅夫', '伊凡·屠格涅夫'],
  '果戈理': ['果戈里', '尼古拉·果戈理', '尼古拉·瓦西里耶维奇·果戈理'],
  '契诃夫': ['安东·契诃夫', '安东·巴甫洛维奇·契诃夫'],
  '维克托·阿斯塔菲耶夫': ['维克托阿斯塔菲耶夫', '阿斯塔菲耶夫'],
  '托马斯·哈代': ['托马斯哈代', '哈代', 'Thomas Hardy'],
  '多丽丝·莱辛': ['多丽丝莱辛', 'Doris Lessing'],
  '杰拉尔德·达雷尔': ['杰拉德·达雷尔', '吉拉德·达雷尔', 'Gerald Durrell'],
  '莎士比亚': ['威廉·莎士比亚', 'William Shakespeare'],
  '简·奥斯丁': ['奥斯丁', '奥斯汀', '简·奥斯汀', 'Jane Austen'],
  '弗吉尼亚·伍尔夫': ['弗吉尼亚伍尔芙', '伍尔芙', '伍尔夫', 'Virginia Woolf'],
  '乔治·奥威尔': ['奥威尔', 'George Orwell'],
  '柯南·道尔': ['阿瑟·柯南·道尔', 'Arthur Conan Doyle'],
  '阿加莎·克里斯蒂': ['克里斯蒂', 'Agatha Christie'],
  '肯·福莱特': ['肯福莱特', 'Ken Follett'],
  '比尔·布莱森': ['比尔布莱森', 'Bill Bryson'],
  '阿瑟·克拉克': ['亚瑟·克拉克', '阿瑟·查尔斯·克拉克', 'Arthur C. Clarke', 'Arthur Clarke'],
  '茨威格': ['斯·茨威格', '斯蒂芬·茨威格', '史蒂芬·茨威格', 'Stefan Zweig'],
  '卡夫卡': ['弗兰茨·卡夫卡', 'Franz Kafka'],
  '歌德': ['约翰·沃尔夫冈·冯·歌德'],
  '马克·吐温': ['马克吐温', 'Mark Twain'],
  '海明威': ['欧内斯特·海明威', 'Ernest Hemingway'],
  '菲茨杰拉德': ['弗司各特菲茨杰拉德', '弗·司各特·菲茨杰拉德', 'F. Scott Fitzgerald'],
  '梭罗': ['亨利戴维梭罗', '亨利·戴维·梭罗', 'Henry David Thoreau'],
  '梅尔维尔': ['赫尔曼梅尔维尔', '赫尔曼·梅尔维尔'],
  '斯蒂芬·金': ['史蒂芬·金', 'Stephen King'],
  '伍绮诗': ['Celeste Ng'],
  '奥尔罕·帕慕克': ['奥尔罕帕慕克', '帕慕克', 'Orhan Pamuk'],
  '博尔赫斯': ['豪尔赫·路易斯·博尔赫斯'],
  '马尔克斯': ['加西亚·马尔克斯', '加夫列尔·加西亚·马尔克斯'],
  '村上春树': ['Haruki Murakami'],
  '但丁': ['但丁·阿利吉耶里'],
  '薄迦丘': ['乔万尼薄迦丘', '乔万尼·薄迦丘'],
  '蕾切尔·卡森': ['蕾切尔卡森', 'Rachel Carson']
};
var AUTHOR_ALIAS_LOOKUP = (function () {
  var out = {};
  function key(v) {
    return String(v || '').toLowerCase().replace(/[\s·・•.\-—_\'’，,、\/()（）\[\]【】]/g, '');
  }
  Object.keys(AUTHOR_ALIASES).forEach(function (canon) {
    out[key(canon)] = canon;
    AUTHOR_ALIASES[canon].forEach(function (a) { out[key(a)] = canon; });
  });
  out._key = key;
  return out;
})();
function canonicalAuthorName(name) {
  var v = String(name || '').trim();
  // 去掉开头的国籍/朝代标记，可叠：[法]、（清）、(俄)、【英】
  while (/^(\[[^\]]+\]|（[^）]+）|\([^)]+\)|【[^】]+】)\s*/.test(v)) {
    v = v.replace(/^(\[[^\]]+\]|（[^）]+）|\([^)]+\)|【[^】]+】)\s*/, '');
  }
  v = v.replace(/^(作者|原著|著者)[:：]\s*/, '')
       .replace(/\s*(著|编著|主编|编选|编写|编|作者|原著|撰|等)$/, '')
       .trim();
  if (!v || /^(匿名|佚名|不详|无|unknown|anonymous)$/i.test(v)) return '';
  if (/(^|[^A-Za-z])DK([^A-Za-z]|$)/i.test(v)) return 'DK'; // DK出版社/英国DK公司/编写组
  if (/[\u4e00-\u9fff]/.test(v)) v = v.replace(/\s+/g, ''); // 中文名里空格多是排版
  return AUTHOR_ALIAS_LOOKUP[AUTHOR_ALIAS_LOOKUP._key(v)] || v;
}
function normalizedAuthors(b) {
  b = b || {};
  var rawList;
  if (b.authorKey != null && b.authorKey !== '') { // 数据里人工指定，优先
    rawList = Array.isArray(b.authorKey) ? b.authorKey : [b.authorKey];
  } else {
    rawList = [];
    // 只按中文逗号/分号分段（英文「Tolstoy, Leo」不拆）；译者校者等角色段整段丢
    String(b.author || '').split(/[，；;|]/).forEach(function (seg) {
      seg = seg.trim();
      if (!seg) return;
      // 中英双写同一人（如「Franz Kafka, 卡夫卡」）：英文逗号一侧中文一侧拉丁，
      // 只留中文侧，否则整串查不到别名、会被算成另一个作者。
      // 纯拉丁的「Tolstoy, Leo」不拆，仍是一个人。
      var commaParts = seg.split(',');
      if (commaParts.length === 2) {
        var hasCjk = commaParts.map(function (p) { return /[\u4e00-\u9fff]/.test(p); });
        if (hasCjk[0] !== hasCjk[1]) seg = commaParts[hasCjk[0] ? 0 : 1].trim();
      }
      if (/(^|\s)(译|校|绘|注|评|审校|校译|校订|校注|插图|绘图|译注|注译|注释|评注)$/.test(seg)) return;
      if (/^(译者|校对|插图|绘图|注释)[:：]/.test(seg)) return;
      seg.replace(/\s*(著|编著|主编|编选|编写|编|作者|原著|撰)$/, '')
         .split(/[、\/／&＋+]|\s+和\s+/).forEach(function (n) { rawList.push(n); });
    });
  }
  var out = [];
  rawList.forEach(function (n) {
    var c = canonicalAuthorName(n);
    if (c && out.indexOf(c) < 0) out.push(c);
  });
  return out;
}
/* 某批书里至少 min 本的作者（合著各算一本），按本数降序、同数按名 */
function authorsAtLeast(books, min) {
  var counts = {};
  (books || []).forEach(function (b) {
    normalizedAuthors(b).forEach(function (a) { counts[a] = (counts[a] || 0) + 1; });
  });
  return Object.keys(counts).filter(function (a) { return counts[a] >= (min || 2); })
    .sort(function (a, b) { return counts[b] - counts[a] || zhCmp(a, b); })
    .map(function (a) { return { name: a, count: counts[a] }; });
}
var FILTER_DIMS = ['category', 'nationality', 'era', 'tags', 'publisher', 'author'];
function emptyFilters() {
  return { category: [], nationality: [], era: [], tags: [], publisher: [], author: [],
           origin: '', preset: '' };
}
function bookFacetValues(b, dim) {
  b = b || {};
  if (dim === 'category') return [b.category || '待分类'];
  if (dim === 'nationality') return [b.nationality || '未标'];
  if (dim === 'era') return [b.era || '未标'];
  if (dim === 'publisher') return [b.publisher || '未标出版社'];
  if (dim === 'tags') return Array.isArray(b.tags) ? b.tags : [];
  if (dim === 'author') return normalizedAuthors(b);
  return [];
}
function matchesPreset(b, id) {
  if (!id) return true;
  var tags = Array.isArray(b.tags) ? b.tags : [];
  var readers = Array.isArray(b.readers) ? b.readers : [];
  if (id === 'son') return readers.indexOf('儿子可读') >= 0;
  if (id === 'daughter') return readers.indexOf('女儿可读') >= 0;
  if (id === 'dk') return tags.indexOf('DK') >= 0;
  if (id === 'jianshang') return tags.indexOf('鉴赏辞典') >= 0;
  if (id === 'toscan') return b.editionConfirmed === false || (!b.cover && !b.coverUrl);
  return true;
}
function matchesFilters(b, f, except) {
  f = f || emptyFilters();
  for (var i = 0; i < FILTER_DIMS.length; i++) {
    var dim = FILTER_DIMS[i];
    if (dim === except) continue;
    var sel = f[dim] || [];
    if (!sel.length) continue;
    var vals = bookFacetValues(b, dim);
    if (!sel.some(function (s) { return vals.indexOf(s) >= 0; })) return false;
  }
  if (except !== 'origin' && f.origin) {
    if (f.origin === '中国' && b.nationality !== '中国') return false;
    if (f.origin === '外国' && (!b.nationality || b.nationality === '中国')) return false;
  }
  if (except !== 'preset' && !matchesPreset(b, f.preset)) return false;
  return true;
}
function filterBooks(books, f, except) {
  return (books || []).filter(function (b) { return matchesFilters(b, f, except); });
}
function facetCounts(books, f, dim) {
  var counts = {};
  filterBooks(books, f, dim).forEach(function (b) {
    bookFacetValues(b, dim).forEach(function (v) { counts[v] = (counts[v] || 0) + 1; });
  });
  return counts;
}
function filtersActive(f) {
  f = f || emptyFilters();
  return FILTER_DIMS.some(function (d) { return (f[d] || []).length; }) || !!f.origin || !!f.preset;
}
function zhCmp(a, b) { return String(a || '').localeCompare(String(b || ''), 'zh-CN'); }
function orderIndex(list, v, last) {
  var i = list.indexOf(v);
  return i < 0 ? (last == null ? list.length : last) : i;
}
function eraRank(v, desc) {
  if (!v || v === '未标') return 99;
  if (v === '跨年代选本') return 90;
  var i = CLASS_ERAS.indexOf(v);
  if (i < 0) return 95;
  return desc ? -i : i;
}
function sortBooks(list, sort) {
  var out = (list || []).slice();
  function byTitle(a, b) { return zhCmp(a.title, b.title) || (+a.id || 0) - (+b.id || 0); }
  if (sort === 'title') out.sort(byTitle);
  else if (sort === 'author') out.sort(function (a, b) {
    var aa = normalizedAuthors(a)[0] || '', bb = normalizedAuthors(b)[0] || '';
    if (!aa && bb) return 1;
    if (aa && !bb) return -1;
    return zhCmp(aa, bb) || byTitle(a, b);
  });
  else if (sort === 'publishYear') out.sort(function (a, b) {
    var ya = a.publishYear == null ? -1 : +a.publishYear;
    var yb = b.publishYear == null ? -1 : +b.publishYear;
    return yb - ya || byTitle(a, b);
  });
  else if (sort === 'eraAsc' || sort === 'eraDesc') out.sort(function (a, b) {
    return eraRank(a.era, sort === 'eraDesc') - eraRank(b.era, sort === 'eraDesc') || byTitle(a, b);
  });
  else if (sort === 'nationality') {
    var order = CLASS_NATIONALITIES_MAJOR.concat(CLASS_NATIONALITIES_OTHER);
    out.sort(function (a, b) {
      var ra = a.nationality ? orderIndex(order, a.nationality, 80) : 99;
      var rb = b.nationality ? orderIndex(order, b.nationality, 80) : 99;
      return ra - rb || zhCmp(a.nationality, b.nationality) || byTitle(a, b);
    });
  } else out.sort(function (a, b) { // 最近购买；没填购买日期的按入库日
    var ka = a.purchaseDate || String(a.createdAt || '').slice(0, 10);
    var kb = b.purchaseDate || String(b.createdAt || '').slice(0, 10);
    return kb < ka ? -1 : kb > ka ? 1 : (+b.id || 0) - (+a.id || 0);
  });
  return out;
}
/* 按年代/国籍排序时分组（输入须已用 sortBooks 排好）；其他排序返回 null */
function groupBooks(list, sort) {
  if (sort !== 'eraAsc' && sort !== 'eraDesc' && sort !== 'nationality') return null;
  var groups = [];
  (list || []).forEach(function (b) {
    var label = sort === 'nationality' ? (b.nationality || '未标') : (b.era || '未标');
    var g = groups[groups.length - 1];
    if (!g || g.label !== label) { g = { label: label, books: [] }; groups.push(g); }
    g.books.push(b);
  });
  return groups;
}

var Core = {
CONFIG: CONFIG, isbn13Valid: isbn13Valid, isbn10Valid: isbn10Valid,
isbn10To13: isbn10To13, cleanIsbn: cleanIsbn, isBookEan: isBookEan,
normalizeText: normalizeText, bookKey: bookKey, parseContainerXml: parseContainerXml,
parseOpf: parseOpf, parseEpubBuffer: parseEpubBuffer, parseMobiBuffer: parseMobiBuffer,
titleFromFilename: titleFromFilename, parseKfxFilename: parseKfxFilename,
isImportableBookFile: isImportableBookFile, mergeRemark: mergeRemark, findMatch: findMatch,
classifyImport: classifyImport, mergeBatch: mergeBatch,
normalizeDuplicateText: dupNormalize, duplicateTitleForms: duplicateTitleForms,
findDuplicateCandidates: findDuplicateCandidates,
pendingIsbnTitle: pendingIsbnTitle, isPendingIsbnTitle: isPendingIsbnTitle,
titleForSave: titleForSave, findBooksByIsbn: findBooksByIsbn, bindCandidates: bindCandidates, applyIsbnBinding: applyIsbnBinding, mergeIntoExisting: mergeIntoExisting,
applyDuplicateDecision: applyDuplicateDecision,
decodeEan13: decodeEan13, decodeEan13Multi: decodeEan13Multi, rotateLum: rotateLum,
CLASS_CATEGORIES: CLASS_CATEGORIES, CLASS_ERAS: CLASS_ERAS,
CLASS_NATIONALITIES_MAJOR: CLASS_NATIONALITIES_MAJOR, CLASS_NATIONALITIES_OTHER: CLASS_NATIONALITIES_OTHER,
CLASS_TAGS_COMMON: CLASS_TAGS_COMMON, FILTER_PRESETS: FILTER_PRESETS,
emptyFilters: emptyFilters, bookFacetValues: bookFacetValues, matchesPreset: matchesPreset,
matchesFilters: matchesFilters, filterBooks: filterBooks, facetCounts: facetCounts,
filtersActive: filtersActive, sortBooks: sortBooks, groupBooks: groupBooks,
AUTHOR_ALIASES: AUTHOR_ALIASES, canonicalAuthorName: canonicalAuthorName,
normalizedAuthors: normalizedAuthors, authorsAtLeast: authorsAtLeast
};
if (typeof module!== 'undefined' && module.exports) module.exports = Core;
root.BookshelfCore = Core;
if (typeof document === 'undefined') return; // Node 测试到此为止

/* ============================ 浏览器 UI ============================ */
var API_BASE = 'https://api.github.com/repos/' + CONFIG.owner + '/' + CONFIG.repo;
var state = {
  data: null, sha: null, tab: 'physical', query: '', sort: 'recent',
  filters: emptyFilters(), filterPanel: '', natExpanded: false, // 筛选不记上次，打开默认全部
  view: { name: 'home' }, loadedFrom: '', coverBlobs: {} // 本次会话新封面的本地预览
};
var app = document.getElementById('app');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function token() { try { return localStorage.getItem(CONFIG.tokenKey) || ''; } catch (e) { return ''; } }
function canEdit() { return !!token(); }
function toast(msg, ms) {
  var t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._id);
  toast._id = setTimeout(function () { t.hidden = true; }, ms || 4200);
}
function fetchT(url, opt, ms) {
  var c = new AbortController();
  var id = setTimeout(function () { c.abort(); }, ms || 20000);
  opt = opt || {}; opt.signal = c.signal;
  return fetch(url, opt).finally(function () { clearTimeout(id); });
}
function ghHeaders() {
  return { 'authorization': 'Bearer ' + token(), 'accept': 'application/vnd.github+json',
           'x-github-api-version': '2022-11-28' };
}
function b64decodeUtf8(b64) {
  var bin = atob(String(b64).replace(/\s/g, ''));
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function b64encodeBytes(bytes) {
  var bin = '', CH = 0x8000;
  for (var i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}
function b64encodeUtf8(str) { return b64encodeBytes(new TextEncoder().encode(str)); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function nowIso() { return new Date().toISOString(); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

/* ---- 数据加载：有令牌走 API 拿最新（并记 sha），无令牌读同目录 data.json ---- */
function fetchRemoteData() {
  return fetchT(API_BASE + '/contents/' + CONFIG.dataPath + '?ref=' + CONFIG.branch,
    { headers: ghHeaders(), cache: 'no-store' }).then(function (r) {
    if (!r.ok) throw new Error('GitHub HTTP ' + r.status);
    return r.json();
  }).then(function (d) {
    if (d.content) return { sha: d.sha, data: JSON.parse(b64decodeUtf8(d.content)) };
    // data.json 超过 1MB 时 Contents API 不回正文，改按 blob sha 取
    return fetchT(API_BASE + '/git/blobs/' + d.sha, { headers: ghHeaders() })
      .then(function (r) { if (!r.ok) throw new Error('GitHub blob HTTP ' + r.status); return r.json(); })
      .then(function (b) { return { sha: d.sha, data: JSON.parse(b64decodeUtf8(b.content)) }; });
  });
}
function loadData() {
  var p;
  if (canEdit()) {
    p = fetchRemoteData().then(function (r) {
      state.sha = r.sha; state.loadedFrom = 'GitHub 最新数据'; return r.data;
    }).catch(function (e) {
      toast('令牌拉最新数据失败（' + e.message + '），先按网站上的数据只读显示。令牌可能不对或过期，到「设置」检查。', 7000);
      state.sha = null; state.loadedFrom = '网站 data.json（令牌拉取失败）';
      return fetchStaticData();
    });
  } else {
    state.loadedFrom = '网站 data.json';
    p = fetchStaticData();
  }
  return p.then(function (d) {
    if (!d || !Array.isArray(d.books)) throw new Error('data.json 格式不对');
    state.data = d;
  });
}
function fetchStaticData() {
  return fetchT(CONFIG.dataPath + '?t=' + Date.now(), { cache: 'no-store' }).then(function (r) {
    if (!r.ok) throw new Error('data.json HTTP ' + r.status);
    return r.json();
  });
}

/* ---- 写回：变更写成可重放的函数。409/422 冲突 → 重新拉取、在最新数据上
 *      重放同一次变更（真合并，不是拿旧页面覆盖别人）、重试一次并提示。 ---- */
function putData(data, sha, message) {
  var body = { message: message, branch: CONFIG.branch,
    content: b64encodeUtf8(JSON.stringify(data, null, 2) + '\n') };
  if (sha) body.sha = sha;
  return fetchT(API_BASE + '/contents/' + CONFIG.dataPath, {
    method: 'PUT',
    headers: Object.assign({ 'content-type': 'application/json' }, ghHeaders()),
    body: JSON.stringify(body)
  }, 30000);
}
function commit(message, applyFn) {
  if (!canEdit()) return Promise.reject(new Error('没有令牌，只读'));
  function attempt(baseData, sha, isRetry) {
    var next = clone(baseData);
    applyFn(next);
    next.version = next.version || 1;
    next.updatedAt = nowIso();
    return putData(next, sha, message).then(function (r) {
      if (r.ok) return r.json().then(function (d) {
        state.data = next; state.sha = d.content.sha;
        toast((isRetry ? '刚才仓库里已有更新，已重新拉取合并后保存成功。' : '已保存到 GitHub。') +
          '网站（Pages）约几分钟内更新，当前页面已经是最新，不用等。', 6000);
        return next;
      });
      if ((r.status === 409 || r.status === 422) && !isRetry) {
        return fetchRemoteData().then(function (remote) {
          return attempt(remote.data, remote.sha, true);
        });
      }
      return r.text().then(function (t) {
        throw new Error('保存失败 HTTP ' + r.status + (r.status === 401 || r.status === 403
          ? '（令牌不对、过期或没给这个仓库 Contents 读写）' : '') + ' ' + t.slice(0, 140));
      });
    });
  }
  var start = state.sha ? Promise.resolve({ data: state.data, sha: state.sha })
                        : fetchRemoteData();
  return start.then(function (s) { return attempt(s.data, s.sha, false); });
}
function nextId(data) {
  return data.books.reduce(function (m, b) { return Math.max(m, +b.id || 0); }, 0) + 1;
}
/* 可重放的新增/更新：冲突重试时若 id 已被别的书占用，换新 id */
function upsertBook(data, book) {
  var i = data.books.findIndex(function (b) { return +b.id === +book.id; });
  if (i >= 0 && book._isNew && normalizeText(data.books[i].title) !== normalizeText(book.title)) {
    book.id = nextId(data); i = -1;
  }
  var clean = {};
  Object.keys(book).forEach(function (k) {
    if (k.charAt(0) !== '_') clean[k] = clone(book[k]);
  });
  if (i >= 0) data.books[i] = Object.assign({}, data.books[i], clean);
  else data.books.push(clean);
  return book.id;
}

/* ============================ 通用渲染 ============================ */
var STATUS = { unread: '未读', reading: '在读', read: '已读', finished: '已读',
               want: '想读', dropped: '弃读' };
function statusLabel(s) { return STATUS[s] || s || ''; }
function safeImgUrl(u) {
  u = String(u || '').trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (/^[\w./-]+$/.test(u) && u.indexOf('..') < 0) return u;
  return '';
}
function coverHtml(b, cls) {
  var local = b.cover && state.coverBlobs[b.cover];
  var src = local || safeImgUrl(b.cover) || safeImgUrl(b.coverUrl);
  var ph = '<span class="ph">' + esc(b.title || '（无书名）') +
    (b.author ? '<span class="a">' + esc(b.author) + '</span>' : '') + '</span>';
  if (!src) return '<div class="cover ' + (cls || '') + '">' + ph + '</div>';
  var fallback = (!local && b.cover && safeImgUrl(b.coverUrl)) ? safeImgUrl(b.coverUrl) : '';
  return '<div class="cover ' + (cls || '') + '"><img loading="lazy" alt="" src="' + esc(src) + '"' +
    ' data-cover="' + esc(!local && b.cover ? b.cover : '') + '"' +
    ' data-fallback="' + esc(fallback) + '" data-ph="' + esc(b.title || '（无书名）') + '"></div>';
}
/* 封面：仓库 covers/ 实文件优先；没有时（如分支直部署、无 Actions 解码）
   懒加载 assets/covers.b64.json 打包封面；再退 coverUrl；最后书名块。 */
var _coverBundle = null;
function loadCoverBundle() {
  if (!_coverBundle) {
    _coverBundle = Promise.all(['assets/covers.b64.json', 'assets/covers-ebooks.b64.json'].map(function (u) {
      return fetch(u).then(function (r) { return r.ok ? r.json() : {}; }).catch(function () { return {}; });
    })).then(function (parts) { return Object.assign({}, parts[0], parts[1]); });
  }
  return _coverBundle;
}
document.addEventListener('error', function (e) {
  var img = e.target;
  if (!img || img.tagName !== 'IMG' || !img.closest || !img.closest('.cover')) return;
  if (img.dataset.cover) {
    var key = img.dataset.cover; img.dataset.cover = '';
    loadCoverBundle().then(function (bundle) {
      var b64 = bundle[key] || bundle[key.split('/').pop()];
      if (b64 && img.isConnected) {
        if (typeof b64 === 'object') b64 = b64.base64 || b64.content || '';
        img.src = 'data:image/jpeg;base64,' + b64;
      } else if (img.isConnected) {
        img.dispatchEvent(new Event('error'));
      }
    });
    return;
  }
  if (img.dataset.fallback) { img.src = img.dataset.fallback; img.dataset.fallback = ''; return; }
  var box = img.closest('.cover');
  box.innerHTML = '<span class="ph">' + esc(img.dataset.ph || '') + '</span>';
}, true);

function go(view) { state.view = view; render(); window.scrollTo(0, 0); }
function render() {
  stopScan();
  if (!state.data) { app.innerHTML = '<p class="muted pad">正在加载书架…</p>'; return; }
  var v = state.view;
  if (v.name === 'detail') return renderDetail(v.id);
  if (v.name === 'settings') return renderSettings();
  if (v.name === 'notes') return renderNotesSearch();
  if (v.name === 'form') return renderForm(v);
  if (v.name === 'add') return renderAdd(v);
  if (v.name === 'scan') return renderScan(v);
  if (v.name === 'scan-result') return renderScanResult(v);
  if (v.name === 'import') return renderImport();
  return renderHome();
}

/* ============================ 首页：搜索 + 分类筛选 ============================ */
var SORT_OPTIONS = [
  { id: 'recent', label: '最近购买', short: '排序' },
  { id: 'eraAsc', label: '年代 古→今', short: '古→今' },
  { id: 'eraDesc', label: '年代 今→古', short: '今→古' },
  { id: 'nationality', label: '国籍', short: '国籍' },
  { id: 'title', label: '书名', short: '书名' },
  { id: 'author', label: '作者', short: '作者' },
  { id: 'publishYear', label: '出版年 新→旧', short: '出版年' }
];
function tabBooks() {
  return state.data.books.filter(function (b) {
    return (b.type === 'ebook' ? 'ebook' : 'physical') === state.tab;
  });
}
function queryBooks() { // 当前页签 + 搜索文字；筛选计数以此为底
  var q = state.query.trim().toLowerCase();
  var qIsbn = q.replace(/[\s-]/g, '');
  return tabBooks().filter(function (b) {
    if (!q) return true;
    return (b.title || '').toLowerCase().indexOf(q) >= 0 ||
      (b.author || '').toLowerCase().indexOf(q) >= 0 ||
      normalizedAuthors(b).join(' ').toLowerCase().indexOf(q) >= 0 ||
      (b.translator || '').toLowerCase().indexOf(q) >= 0 ||
      (qIsbn && String(b.isbn || '').indexOf(qIsbn) >= 0);
  });
}
function visibleBooks() {
  return sortBooks(filterBooks(queryBooks(), state.filters), state.sort);
}
function rerenderHomeKeepScroll() {
  var y = window.scrollY;
  var body = document.querySelector('.fsheet-body');
  var sy = body ? body.scrollTop : 0;
  renderHome();
  window.scrollTo(0, y);
  var body2 = document.querySelector('.fsheet-body');
  if (body2) body2.scrollTop = sy;
}
function fchip(dim, val, count, selected) {
  if (!count && !selected) return '';
  return '<button type="button" class="fchip' + (selected ? ' on' : '') +
    '" data-fdim="' + esc(dim) + '" data-fval="' + esc(val) + '">' + esc(val) +
    '<span class="n">' + count + '</span></button>';
}
function facetChips(base, dim, order) {
  var counts = facetCounts(base, state.filters, dim);
  var sel = state.filters[dim];
  var vals = order ? order.slice() : Object.keys(counts).sort(function (a, b) {
    return counts[b] - counts[a] || zhCmp(a, b);
  });
  Object.keys(counts).concat(sel).forEach(function (v) {
    if (vals.indexOf(v) < 0) vals.push(v);
  });
  return vals.map(function (v) {
    return fchip(dim, v, counts[v] || 0, sel.indexOf(v) >= 0);
  }).join('');
}
function filterPanelHtml(base) {
  var p = state.filterPanel, f = state.filters, title = '', body = '';
  if (p === 'category') {
    title = '类型';
    body = '<div class="fchips">' + facetChips(base, 'category', CLASS_CATEGORIES.concat(['待分类'])) + '</div>';
  } else if (p === 'era') {
    title = '年代（按作品内容）';
    body = '<div class="fchips">' + facetChips(base, 'era', CLASS_ERAS.concat(['未标'])) + '</div>';
  } else if (p === 'nationality') {
    title = '作者国籍';
    var counts = facetCounts(base, f, 'nationality');
    var sel = f.nationality;
    body = '<div class="fchips">' + CLASS_NATIONALITIES_MAJOR.map(function (v) {
      return fchip('nationality', v, counts[v] || 0, sel.indexOf(v) >= 0);
    }).join('');
    var others = Object.keys(counts).concat(sel).filter(function (v, i, a) {
      return CLASS_NATIONALITIES_MAJOR.indexOf(v) < 0 && a.indexOf(v) === i;
    }).sort(function (a, b) {
      var order = CLASS_NATIONALITIES_OTHER.concat(['未标']);
      return orderIndex(order, a, 80) - orderIndex(order, b, 80) || zhCmp(a, b);
    });
    var otherN = others.reduce(function (s, v) { return s + (counts[v] || 0); }, 0);
    var otherSel = others.some(function (v) { return sel.indexOf(v) >= 0; });
    if (others.length) {
      body += '<button type="button" class="fchip more' + (otherSel ? ' on' : '') +
        '" id="f-nat-other">其他<span class="n">' + otherN + '</span> ' +
        (state.natExpanded ? '▴' : '▾') + '</button>';
    }
    body += '</div>';
    if (state.natExpanded && others.length) {
      body += '<div class="fchips" style="margin-top:8px">' + others.map(function (v) {
        return fchip('nationality', v, counts[v] || 0, sel.indexOf(v) >= 0);
      }).join('') + '</div>';
    }
  } else if (p === 'more') {
    title = '更多筛选';
    var noOrigin = filterBooks(base, f, 'origin');
    var cn = noOrigin.filter(function (b) { return b.nationality === '中国'; }).length;
    var fr = noOrigin.filter(function (b) { return b.nationality && b.nationality !== '中国'; }).length;
    // 作者：资格按本页签全量算（>=2 本），计数按其他已选条件重算；
    // 这样组合筛选后计数可变 1，但作者不会因为跌破 2 就从名单消失
    var authorCounts = facetCounts(base, f, 'author');
    var authorVals = authorsAtLeast(tabBooks(), 2).map(function (a) { return a.name; });
    f.author.forEach(function (v) { if (authorVals.indexOf(v) < 0) authorVals.push(v); });
    var authorChips = authorVals.map(function (v) {
      return fchip('author', v, authorCounts[v] || 0, f.author.indexOf(v) >= 0);
    }).join('');
    body = (authorChips ? '<h3>作者（2 本及以上）</h3><div class="fchips">' + authorChips + '</div>' : '') +
      '<h3>中国 / 外国</h3><div class="fchips">' +
      (cn || f.origin === '中国' ? '<button type="button" class="fchip' + (f.origin === '中国' ? ' on' : '') +
        '" data-forigin="中国">中国<span class="n">' + cn + '</span></button>' : '') +
      (fr || f.origin === '外国' ? '<button type="button" class="fchip' + (f.origin === '外国' ? ' on' : '') +
        '" data-forigin="外国">外国<span class="n">' + fr + '</span></button>' : '') + '</div>' +
      '<h3>标签</h3><div class="fchips">' + facetChips(base, 'tags', null) + '</div>' +
      '<h3>出版社</h3><div class="fchips">' + facetChips(base, 'publisher', null) + '</div>';
  } else if (p === 'sort') {
    title = '排序';
    body = SORT_OPTIONS.map(function (o) {
      return '<button type="button" class="fsort' + (state.sort === o.id ? ' on' : '') +
        '" data-fsort="' + o.id + '">' + esc(o.label) +
        (state.sort === o.id ? '<span>✓</span>' : '') + '</button>';
    }).join('');
  } else return '';
  return '<div class="fsheet-overlay" id="fsheet-overlay"><div class="fsheet" role="dialog" aria-label="' + esc(title) + '">' +
    '<div class="fsheet-head"><b>' + esc(title) + '</b>' +
    '<span class="muted small">' + filterBooks(base, f).length + ' 本</span>' +
    '<button type="button" class="btn primary" id="fsheet-done">好了</button></div>' +
    '<div class="fsheet-body">' + body + '</div></div></div>';
}

function renderHome() {
  var phys = state.data.books.filter(function (b) { return b.type !== 'ebook'; }).length;
  var ebo = state.data.books.length - phys;
  var base = queryBooks();
  var list = visibleBooks();
  var f = state.filters;
  var active = filtersActive(f);
  var h = '';
  h += '<div class="tabs" role="tablist">' +
    '<button data-tab="physical" class="' + (state.tab === 'physical' ? 'on' : '') + '">实体书 <span class="n">' + phys + '</span></button>' +
    '<button data-tab="ebook" class="' + (state.tab === 'ebook' ? 'on' : '') + '">电子书 <span class="n">' + ebo + '</span></button></div>';
  h += '<div class="toolbar"><input type="search" id="q" placeholder="搜书名 / 作者 / ISBN" value="' + esc(state.query) + '">' +
    '<button class="btn primary scan-btn" id="btn-scan-search" aria-label="扫码查找 ISBN" title="扫 ISBN 条码查找">' +
    '<svg viewBox="0 0 24 18" width="22" height="17" aria-hidden="true" fill="currentColor">' +
    '<rect x="1" y="1" width="2" height="16"/><rect x="5" y="1" width="1" height="16"/>' +
    '<rect x="8" y="1" width="3" height="16"/><rect x="13" y="1" width="1" height="16"/>' +
    '<rect x="16" y="1" width="2" height="16"/><rect x="20" y="1" width="1" height="16"/>' +
    '<rect x="22.5" y="1" width="1.5" height="16"/></svg><span>扫码</span></button></div>';
  // 筛选条：点维度弹底部面板；预设一排横滑
  var moreN = f.tags.length + f.publisher.length + f.author.length + (f.origin ? 1 : 0);
  var sortOpt = SORT_OPTIONS.filter(function (o) { return o.id === state.sort; })[0] || SORT_OPTIONS[0];
  function dimBtn(panel, label, n) {
    return '<button type="button" class="fbtn' + (n ? ' on' : '') + '" data-panel="' + panel + '">' +
      esc(label) + (n ? '<span class="n">' + n + '</span>' : '') + ' ▾</button>';
  }
  h += '<div class="fbar">' +
    '<button type="button" class="fbtn' + (!active ? ' on' : '') + '" id="f-all">全部 ' +
      (state.tab === 'physical' ? phys : ebo) + '</button>' +
    dimBtn('category', '类型', f.category.length) +
    dimBtn('nationality', '国籍', f.nationality.length) +
    dimBtn('era', '年代', f.era.length) +
    dimBtn('more', '更多', moreN) +
    '<button type="button" class="fbtn' + (state.sort !== 'recent' ? ' on' : '') +
      '" data-panel="sort">' + esc(sortOpt.short) + ' ▾</button></div>';
  var noPreset = filterBooks(base, f, 'preset');
  h += '<div class="fpresets">' + FILTER_PRESETS.map(function (p) {
    var n = noPreset.filter(function (b) { return matchesPreset(b, p.id); }).length;
    var on = f.preset === p.id;
    return '<button type="button" class="fchip' + (on ? ' on' : '') + '" data-preset="' + p.id + '"' +
      (!n && !on ? ' disabled' : '') + '>' + esc(p.label) + '<span class="n">' + n + '</span></button>';
  }).join('') + '</div>';
  if (active) {
    var chips = [];
    FILTER_DIMS.forEach(function (dim) {
      f[dim].forEach(function (v) {
        chips.push('<button type="button" class="fchip on small-chip" data-fdim="' + dim +
          '" data-fval="' + esc(v) + '">' + esc(v) + ' ×</button>');
      });
    });
    if (f.origin) chips.push('<button type="button" class="fchip on small-chip" data-forigin="' +
      esc(f.origin) + '">' + esc(f.origin) + ' ×</button>');
    if (f.preset) {
      var pl = FILTER_PRESETS.filter(function (p) { return p.id === f.preset; })[0];
      chips.push('<button type="button" class="fchip on small-chip" data-preset="' + f.preset +
        '">' + esc(pl ? pl.label : f.preset) + ' ×</button>');
    }
    h += '<div class="factive"><div class="fchips">' + chips.join('') + '</div>' +
      '<div class="factive-line"><b>' + list.length + ' 本</b>' +
      '<button type="button" class="back" id="f-clear">清除全部</button></div></div>';
  }
  if (canEdit()) {
    h += '<div class="actions"><button class="btn primary" id="btn-add">＋ 入库一本</button>' +
      '<button class="btn" id="btn-import">导入电子书文件夹</button></div>';
  } else {
    h += '<div class="notice">现在是<b>只读</b>。要增删改、记笔记、导入电子书，先到右上「设置」粘贴 GitHub 令牌（只存这台设备的浏览器里）。</div>';
  }
  h += '<div class="countline">' + ((state.query || active) ? '找到 ' + list.length + ' 本' :
    (state.tab === 'physical' ? '实体书 ' + phys + ' 本' : '电子书 ' + ebo + ' 本')) +
    ' · 数据来源：' + esc(state.loadedFrom) + '</div>';
  function bookCard(b) {
    return '<button class="book" data-book="' + esc(b.id) + '">' + coverHtml(b) +
      '<div class="t">' + esc(b.title || '（无书名）') + '</div>' +
      '<div class="au">' + esc(b.author || '') + '</div>' +
      (b.pendingEnrichment ? '<span class="badge pending">待 Muse 补全</span>' : '') +
      (!b.category ? '<span class="badge pending">待分类</span>' : '') +
      ((b.notes || []).length ? '<span class="badge">笔记 ' + b.notes.length + '</span>' : '') +
      '</button>';
  }
  if (!list.length) {
    h += '<p class="muted pad">' + (active ? '这个组合没有书。点「清除全部」重来。' :
      state.query ? '没有匹配的书。' :
      state.tab === 'ebook' ? '电子书还是空的。点「导入电子书文件夹」，选电脑 / U盘 / BOOX 里的书文件夹，本地解析入库（书文件不上传）。' :
      '还没有书。') + '</p>';
  } else {
    var groups = groupBooks(list, state.sort);
    h += groups ? groups.map(function (g) {
      return '<h2 class="fgroup">' + esc(g.label) + ' <span class="muted">' + g.books.length + ' 本</span></h2>' +
        '<div class="grid">' + g.books.map(bookCard).join('') + '</div>';
    }).join('') : '<div class="grid">' + list.map(bookCard).join('') + '</div>';
  }
  h += filterPanelHtml(base);
  app.innerHTML = h;
  app.querySelectorAll('[data-tab]').forEach(function (el) {
    el.onclick = function () {
      state.tab = el.dataset.tab; state.filters = emptyFilters(); state.filterPanel = '';
      renderHome();
    };
  });
  var q = document.getElementById('q');
  q.oninput = function () {
    state.query = q.value;
    var pos = q.selectionStart; renderHome();
    var q2 = document.getElementById('q'); q2.focus();
    try { q2.setSelectionRange(pos, pos); } catch (e) {}
  };
  document.getElementById('f-all').onclick = function () {
    state.filters = emptyFilters(); state.filterPanel = ''; renderHome();
  };
  var fc = document.getElementById('f-clear');
  if (fc) fc.onclick = function () {
    state.filters = emptyFilters(); state.filterPanel = ''; state.query = ''; renderHome();
  };
  app.querySelectorAll('[data-panel]').forEach(function (el) {
    el.onclick = function () { state.filterPanel = el.dataset.panel; rerenderHomeKeepScroll(); };
  });
  app.querySelectorAll('[data-fdim]').forEach(function (el) {
    el.onclick = function () {
      var sel = state.filters[el.dataset.fdim], i = sel.indexOf(el.dataset.fval);
      if (i >= 0) sel.splice(i, 1); else sel.push(el.dataset.fval);
      rerenderHomeKeepScroll();
    };
  });
  app.querySelectorAll('[data-forigin]').forEach(function (el) {
    el.onclick = function () {
      state.filters.origin = state.filters.origin === el.dataset.forigin ? '' : el.dataset.forigin;
      rerenderHomeKeepScroll();
    };
  });
  app.querySelectorAll('[data-preset]').forEach(function (el) {
    el.onclick = function () {
      state.filters.preset = state.filters.preset === el.dataset.preset ? '' : el.dataset.preset;
      rerenderHomeKeepScroll();
    };
  });
  app.querySelectorAll('[data-fsort]').forEach(function (el) {
    el.onclick = function () {
      state.sort = el.dataset.fsort; state.filterPanel = ''; renderHome(); window.scrollTo(0, 0);
    };
  });
  var no = document.getElementById('f-nat-other');
  if (no) no.onclick = function () { state.natExpanded = !state.natExpanded; rerenderHomeKeepScroll(); };
  var overlay = document.getElementById('fsheet-overlay');
  if (overlay) {
    overlay.onclick = function (e) {
      if (e.target === overlay) { state.filterPanel = ''; rerenderHomeKeepScroll(); }
    };
    document.getElementById('fsheet-done').onclick = function () {
      state.filterPanel = ''; rerenderHomeKeepScroll();
    };
  }
  app.querySelectorAll('[data-book]').forEach(function (el) {
    el.onclick = function () { go({ name: 'detail', id: +el.dataset.book }); };
  });
  // 扫码查找只读也能用（只查架上数据）；入库才要令牌
  document.getElementById('btn-scan-search').onclick = function () {
    go({ name: 'scan', type: state.tab, purpose: 'search' });
  };
  var ba = document.getElementById('btn-add'), bi = document.getElementById('btn-import');
  if (ba) ba.onclick = function () { go({ name: 'add', type: state.tab }); };
  if (bi) bi.onclick = function () { go({ name: 'import' }); };
}

/* ============================ 详情与笔记 ============================ */
function findBook(id) { return state.data.books.find(function (b) { return +b.id === +id; }); }
function citation(b, n) {
  if (b.type === 'ebook') {
    return '《' + (b.title || '') + '》' + (n.chapter ? '· ' + n.chapter : '') +
      '（电子书章节引用，不是纸书页码）';
  }
  return '《' + (b.title || '') + '》第' + (n.page != null ? n.page : '?') + '页';
}
function noteHtml(b, n, showDelete) {
  return '<div class="note">' +
    (n.excerpt ? '<div class="ex">' + esc(n.excerpt) + '</div>' : '') +
    (n.note ? '<div class="mine">' + esc(n.note) + '</div>' : '') +
    '<div class="cite">' + esc(citation(b, n)) +
    (n.tags && n.tags.length ? ' · ' + n.tags.map(function (t) { return '<span class="badge">' + esc(t) + '</span>'; }).join('') : '') +
    (n.createdAt ? ' · ' + esc(String(n.createdAt).slice(0, 10)) : '') + '</div>' +
    (showDelete ? '<button class="btn danger small" data-del-note="' + esc(n.id) + '">删这条笔记</button>' : '') +
    '</div>';
}

function renderDetail(id) {
  var b = findBook(id);
  if (!b) { app.innerHTML = '<button class="back" id="bk">‹ 回书架</button><p class="pad">这本书不在了。</p>';
    document.getElementById('bk').onclick = function () { go({ name: 'home' }); }; return; }
  var ebook = b.type === 'ebook';
  var rows = [];
  function row(k, v) { if (v !== '' && v != null && !(Array.isArray(v) && !v.length)) rows.push([k, v]); }
  row('作者', b.author); row('译者', b.translator); row('出版社', b.publisher);
  row('出版年份', b.publishYear); row('ISBN', b.isbn);
  row('页数', b.pages != null ? b.pages : b.pageCount);
  row('来源', b.source); row('购买日期', b.purchaseDate);
  row('价格', b.purchasePriceYuan != null ? '¥' + b.purchasePriceYuan : '');
  if (ebook) {
    row('格式', b.format);
    row('存放位置', (b.locations && b.locations.length ? b.locations : (b.location ? [b.location] : [])));
  } else row('位置', b.location);
  row('状态', statusLabel(b.status));
  row('评分', b.rating != null ? '★'.repeat(Math.round(b.rating)) + ' ' + b.rating + '/5' : '');
  row('类型', b.category || '待分类'); row('作者国籍', b.nationality);
  row('年代', b.era);
  row('标签', (b.tags || []).join(' · '));
  row('适合', (b.readers || []).filter(function (r) { return /可读$/.test(r); }).join(' · '));
  row('版本', b.editionConfirmed === false ? '版本待确认' : '');
  row('备注', b.remark);
  // 契约外多出来的标量字段有则显示（binding/language 等），内部字段不露
  var known = ['id','type','title','author','translator','publisher','publishYear','isbn','pages',
    'pageCount','cover','coverUrl','source','purchaseDate','purchasePriceYuan','location','locations',
    'format','status','rating','remark','editionConfirmed','pendingEnrichment','notes','noteCount',
    'createdAt','updatedAt','nationality','era','category','tags','readers'];
  var labels = { binding: '装帧', language: '语言', subtitle: '副标题', series: '丛书',
                 originalTitle: '原作名', doubanRating: '豆瓣评分' };
  Object.keys(b).forEach(function (k) {
    if (known.indexOf(k) < 0 && (typeof b[k] === 'string' || typeof b[k] === 'number') && b[k] !== '') {
      row(labels[k] || k, b[k]);
    }
  });
  var h = '<button class="back" id="bk">‹ 回书架</button>';
  h += '<div class="card"><div class="detail-head">' + coverHtml(b) +
    '<div class="meta"><h1>' + esc(b.title || '（无书名）') + '</h1>' +
    '<span class="badge">' + (ebook ? '电子书' : '实体书') + '</span>' +
    (b.pendingEnrichment ? '<span class="badge pending">待 Muse 补全</span>' : '') +
    (b.author ? '<div class="muted" style="margin-top:6px">' + esc(b.author) + '</div>' : '') +
    '</div></div>';
  h += '<dl class="fields">' + rows.map(function (r) {
    var v = Array.isArray(r[1]) ? r[1].map(esc).join('<br>') : esc(r[1]).replace(/\n/g, '<br>');
    return '<dt>' + esc(r[0]) + '</dt><dd>' + v + '</dd>';
  }).join('') + '</dl>';
  if (canEdit()) {
    h += '<div class="actions"><button class="btn" id="btn-edit">编辑这本书</button>' +
      '<button class="btn danger" id="btn-del">删除这本书</button></div>';
  }
  h += '</div>';
  var notes = b.notes || [];
  h += '<div class="card"><h2>笔记（' + notes.length + '）</h2>';
  if (ebook) h += '<p class="small muted">电子书没有固定纸书页码，笔记按章节引用，页面上会明确标注，不冒充纸书页码。</p>';
  h += notes.length ? notes.map(function (n) { return noteHtml(b, n, canEdit()); }).join('')
                    : '<p class="muted">还没有笔记。</p>';
  if (canEdit()) {
    h += '<h3>记一条</h3>' +
      (ebook
        ? '<label class="f"><span>章节（必填，如：第三章 沉默的春天）</span><input type="text" id="n-chapter"></label>'
        : '<label class="f"><span>页码（必填，引用会写成《' + esc(b.title || '') + '》第X页）</span><input type="number" id="n-page" min="1" inputmode="numeric"></label>') +
      '<label class="f"><span>摘录原文</span><textarea id="n-excerpt" rows="3"></textarea></label>' +
      '<label class="f"><span>我的笔记</span><textarea id="n-note" rows="3"></textarea></label>' +
      '<label class="f"><span>标签（逗号分隔，可空）</span><input type="text" id="n-tags"></label>' +
      '<button class="btn primary" id="btn-note">保存笔记</button> <span class="small muted" id="n-msg"></span>';
  }
  h += '</div>';
  app.innerHTML = h;
  document.getElementById('bk').onclick = function () { go({ name: 'home' }); };
  if (!canEdit()) return;
  document.getElementById('btn-edit').onclick = function () {
    go({ name: 'form', book: clone(b), isNew: false });
  };
  document.getElementById('btn-del').onclick = function () {
    if (!confirm('删除《' + (b.title || '') + '》？它的笔记也会一起删。GitHub 历史里还能找回，但页面上就没了。')) return;
    commit('bookshelf: delete ' + (b.title || b.id), function (data) {
      data.books = data.books.filter(function (x) { return +x.id !== +b.id; });
    }).then(function () { go({ name: 'home' }); })
      .catch(function (e) { toast(e.message, 7000); });
  };
  app.querySelectorAll('[data-del-note]').forEach(function (el) {
    el.onclick = function () {
      if (!confirm('删这条笔记？')) return;
      commit('bookshelf: delete note', function (data) {
        var x = data.books.find(function (y) { return +y.id === +b.id; });
        if (x) { x.notes = (x.notes || []).filter(function (n) { return String(n.id) !== el.dataset.delNote; });
                 x.noteCount = x.notes.length; x.updatedAt = nowIso(); }
      }).then(function () { renderDetail(id); })
        .catch(function (e) { toast(e.message, 7000); });
    };
  });
  document.getElementById('btn-note').onclick = function () {
    var msg = document.getElementById('n-msg');
    var note = { id: uid(), page: null, chapter: '',
      excerpt: document.getElementById('n-excerpt').value.trim(),
      note: document.getElementById('n-note').value.trim(),
      tags: document.getElementById('n-tags').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean),
      createdAt: nowIso() };
    if (ebook) {
      note.chapter = document.getElementById('n-chapter').value.trim();
      if (!note.chapter) { msg.textContent = '电子书笔记要填章节。'; return; }
    } else {
      var p = parseInt(document.getElementById('n-page').value, 10);
      if (!p || p < 1) { msg.textContent = '实体书笔记页码必填（正整数）。'; return; }
      note.page = p;
    }
    if (!note.excerpt && !note.note) { msg.textContent = '摘录和笔记至少写一样。'; return; }
    msg.textContent = '保存中…';
    commit('bookshelf: note on ' + (b.title || b.id), function (data) {
      var x = data.books.find(function (y) { return +y.id === +b.id; });
      if (!x) throw new Error('这本书已被删除');
      x.notes = x.notes || [];
      if (!x.notes.some(function (n) { return n.id === note.id; })) x.notes.push(clone(note));
      x.noteCount = x.notes.length; x.updatedAt = nowIso();
    }).then(function () { renderDetail(id); })
      .catch(function (e) { msg.textContent = ''; toast(e.message, 7000); });
  };
}

function renderNotesSearch() {
  var all = [];
  state.data.books.forEach(function (b) {
    (b.notes || []).forEach(function (n) { all.push({ b: b, n: n }); });
  });
  app.innerHTML = '<button class="back" id="bk">‹ 回书架</button><h1>跨书搜笔记</h1>' +
    '<input type="search" id="nq" placeholder="搜摘录 / 笔记 / 标签 / 章节 / 书名">' +
    '<div class="countline" id="nc"></div><div id="nres"></div>';
  document.getElementById('bk').onclick = function () { go({ name: 'home' }); };
  function draw() {
    var q = document.getElementById('nq').value.trim().toLowerCase();
    var hits = all.filter(function (x) {
      if (!q) return true;
      return [x.b.title, x.b.author, x.n.excerpt, x.n.note, x.n.chapter,
              (x.n.tags || []).join(' ')].join(' ').toLowerCase().indexOf(q) >= 0;
    }).sort(function (a, c) { return String(c.n.createdAt || '') < String(a.n.createdAt || '') ? -1 : 1; });
    document.getElementById('nc').textContent =
      '共 ' + all.length + ' 条笔记' + (q ? '，匹配 ' + hits.length + ' 条' : '');
    document.getElementById('nres').innerHTML = hits.length
      ? hits.map(function (x) {
          return '<div class="card">' + noteHtml(x.b, x.n, false) +
            '<button class="btn small" data-book="' + esc(x.b.id) + '">看《' + esc(x.b.title || '') + '》</button></div>';
        }).join('')
      : '<p class="muted pad">' + (all.length ? '没有匹配的笔记。' : '还没有任何笔记。进一本书的详情页就能记。') + '</p>';
    app.querySelectorAll('[data-book]').forEach(function (el) {
      el.onclick = function () { go({ name: 'detail', id: +el.dataset.book }); };
    });
  }
  document.getElementById('nq').oninput = draw;
  draw();
}

/* ============================ 设置 / 令牌 ============================ */
function renderSettings() {
  var has = canEdit();
  app.innerHTML = '<button class="back" id="bk">‹ 回书架</button><h1>设置</h1>' +
  '<div class="card"><h2>编辑令牌</h2>' +
  '<p>' + (has ? '<span class="ok">这台设备已存令牌，可以编辑。</span>' : '这台设备还没有令牌，当前只读。') + '</p>' +
  '<p class="small">照 Kindle 家庭看板那套：在 GitHub 建一个 <b>fine-grained 令牌</b>，' +
  'Repository access 只选 <code>' + CONFIG.owner + '/' + CONFIG.repo + '</code>，' +
  'Permissions 只给 <b>Contents: Read and write</b>，其余都不给。粘贴一次，只存这台设备浏览器 ' +
  'localStorage，不进源码、不发给任何第三方；换设备再粘一次。</p>' +
  '<p class="small warn">家庭看板那枚令牌不能复用——它只授权了 kindle-daily-board 仓库，写不了这个书架仓库。要为书架单独建一枚。</p>' +
  '<label class="f"><span>粘贴令牌</span><input type="password" id="tk" autocomplete="off" placeholder="github_pat_…"></label>' +
  '<div class="actions"><button class="btn primary" id="tk-save">保存令牌并验证</button>' +
  (has ? '<button class="btn danger" id="tk-del">删除本机令牌</button>' : '') + '</div>' +
  '<p class="small" id="tk-msg"></p></div>' +
  '<div class="card"><h2>数据</h2><p class="small">数据在 GitHub 仓库 <code>' +
  CONFIG.owner + '/' + CONFIG.repo + '</code> 的 <code>data.json</code> 和 <code>covers/</code>。' +
  '每次编辑都是一次提交，会自动重新部署网站，约几分钟；当前页面保存完就是最新的。' +
  '现在这页数据来源：' + esc(state.loadedFrom) + '。</p>' +
  '<button class="btn" id="btn-reload">重新加载数据</button></div>';
  document.getElementById('bk').onclick = function () { go({ name: 'home' }); };
  document.getElementById('btn-reload').onclick = function () {
    loadData().then(function () { toast('已重新加载'); renderSettings(); })
      .catch(function (e) { toast('加载失败：' + e.message, 7000); });
  };
  document.getElementById('tk-save').onclick = function () {
    var v = document.getElementById('tk').value.trim();
    var msg = document.getElementById('tk-msg');
    if (!v) { msg.textContent = '先粘贴令牌。'; return; }
    var old = token();
    try { localStorage.setItem(CONFIG.tokenKey, v); } catch (e) { msg.textContent = '浏览器不让存 localStorage（无痕模式？）'; return; }
    msg.textContent = '验证中（用令牌拉一次仓库数据）…';
    fetchRemoteData().then(function (r) {
      state.data = r.data; state.sha = r.sha; state.loadedFrom = 'GitHub 最新数据';
      toast('令牌可用，已切换到最新数据，可以编辑了。');
      renderSettings();
    }).catch(function (e) {
      if (old) localStorage.setItem(CONFIG.tokenKey, old); else localStorage.removeItem(CONFIG.tokenKey);
      msg.innerHTML = '<span class="err">令牌验证失败（' + esc(e.message) + '），没有保存。' +
        '检查：是不是只授权了别的仓库（比如家庭看板那枚）、Contents 有没有给读写、令牌过期没有。</span>';
    });
  };
  var del = document.getElementById('tk-del');
  if (del) del.onclick = function () {
    localStorage.removeItem(CONFIG.tokenKey); state.sha = null;
    toast('本机令牌已删，回到只读。令牌本身还在 GitHub 上，要彻底作废去 GitHub 设置里撤销。', 6000);
    renderSettings();
  };
}

/* ============================ ISBN 自动补全 ============================
 * 2026-12-18 系统排查后，浏览器直连、免费无 key、实测 CORS 放行（*）的源：
 *   Google Books（国内网络多半不通，无 key 还可能 429）
 *   Open Library（中文书收录少，但 DK 等大社书常有）
 *   World of Books（英国二手书 Shopify 店，/products/book-<ISBN>.js 跨域全开，
 *     给书名+封面；中文书只收录一部分，如《红楼梦》北京联合版查得到）
 *   shlf.bid（Open Library/Wikidata 聚合，只取书名作者——它的年份是作品年
 *     不是版本年，绝不填出版年份）
 * 豆瓣（无 CORS 头、官方 API 要 apikey）、微信读书（要登录）、多抓鱼（接口
 * 401 要登录）、当当/京东（WAF）、国图/CALIS/上图（无 CORS 或要 key）、
 * 聚合/极速/ISBNdb（注册 key/付费）纯前端都查不了；免费 CORS 代理实测
 * allorigins 超时、cors.lol 要付费 key、codetabs 已关。这里不假装能查：
 * 查不到/不全标 pendingEnrichment，服务端（豆瓣 4/4 测试 ISBN 全中）补。
 * 每源独立 6 秒超时、并行跑，互不阻塞，结果里写清哪源没通。 */
function isbnSourceGoogle(isbn) {
  return fetchT('https://www.googleapis.com/books/v1/volumes?q=isbn:' + isbn + '&maxResults=5',
    {}, CONFIG.isbnTimeoutMs).then(function (r) {
    if (r.status === 429) throw new Error('HTTP 429 限流（无 key 配额）');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (d) {
    var items = d.items || [];
    if (!items.length) return null;
    var hit = items.find(function (it) {
      return ((it.volumeInfo || {}).industryIdentifiers || []).some(function (x) {
        return cleanIsbn(x.identifier) === isbn;
      });
    }) || items[0];
    var v = hit.volumeInfo || {};
    var img = (v.imageLinks || {}).thumbnail || (v.imageLinks || {}).smallThumbnail || '';
    return {
      title: [v.title, v.subtitle].filter(Boolean).join('：'),
      author: (v.authors || []).join('，'),
      publisher: v.publisher || '',
      publishYear: v.publishedDate ? +(String(v.publishedDate).match(/\d{4}/) || [])[0] || null : null,
      pages: v.pageCount || null,
      coverUrl: img.replace(/^http:/, 'https:')
    };
  });
}
function isbnSourceOpenLibrary(isbn) {
  return fetchT('https://openlibrary.org/api/books?bibkeys=ISBN:' + isbn + '&jscmd=data&format=json',
    {}, CONFIG.isbnTimeoutMs).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (d) {
    var v = d['ISBN:' + isbn];
    if (!v) return null;
    var authors = (v.authors || []).map(function (a) { return a.name; })
      .filter(function (n) { return n && !/^(匿名|anonymous|unknown)$/i.test(n.trim()); });
    var ym = String(v.publish_date || '').match(/\d{4}/);
    return {
      title: v.title || '',
      author: authors.join('，'),
      publisher: (v.publishers || []).map(function (p) { return p.name; }).join('，'),
      publishYear: ym ? +ym[0] : null,
      pages: v.number_of_pages || null,
      coverUrl: (v.cover || {}).large || (v.cover || {}).medium || ''
    };
  });
}
function isbnSourceWorldOfBooks(isbn) {
  return fetchT('https://www.worldofbooks.com/products/book-' + isbn + '.js',
    {}, CONFIG.isbnTimeoutMs).then(function (r) {
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (d) {
    if (!d || !d.title) return null;
    var img = d.featured_image || (d.images || [])[0] || '';
    return { title: d.title, author: '', publisher: '', publishYear: null,
      pages: null, coverUrl: img ? ('https:' + String(img).replace(/^https?:/, '')) : '' };
  });
}
function isbnSourceShlf(isbn) {
  return fetchT('https://shlf.bid/api/v1/isbn/' + isbn, {}, CONFIG.isbnTimeoutMs)
    .then(function (r) {
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      var b = d && d.book;
      if (!b || !b.title) return null;
      return { title: b.title,
        author: (b.authors || []).map(function (a) { return a.name; }).filter(Boolean).join('，'),
        publisher: '', publishYear: null, pages: null, coverUrl: '' };
    });
}
function lookupIsbn(isbn) {
  var sources = [
    { name: 'Google Books', fn: isbnSourceGoogle },
    { name: 'Open Library', fn: isbnSourceOpenLibrary },
    { name: 'World of Books', fn: isbnSourceWorldOfBooks },
    { name: 'shlf.bid', fn: isbnSourceShlf }
  ];
  return Promise.all(sources.map(function (s) {
    return s.fn(isbn).then(
      function (v) { return { name: s.name, ok: true, value: v }; },
      function (e) {
        var why = e.name === 'AbortError' ? '超时 ' + (CONFIG.isbnTimeoutMs / 1000) + ' 秒（国内网络可能不通）'
          : /failed to fetch|load failed|network/i.test(e.message) ? '连不上（国内网络可能不通）' : e.message;
        return { name: s.name, ok: false, error: why };
      });
  })).then(function (results) {
    var merged = { title: '', author: '', publisher: '', publishYear: null, pages: null, coverUrl: '' };
    var notes = [];
    results.forEach(function (r) {
      if (!r.ok) { notes.push(r.name + '：没通（' + r.error + '）'); return; }
      if (!r.value) { notes.push(r.name + '：通了，但没收录这个 ISBN'); return; }
      var names = { title: '书名', author: '作者', publisher: '出版社', publishYear: '年份', pages: '页数', coverUrl: '封面' };
      var got = Object.keys(merged).filter(function (k) { return r.value[k]; })
        .map(function (k) { return names[k]; });
      notes.push(r.name + '：查到 ' + (got.length ? got.join('/') : '空记录'));
      Object.keys(merged).forEach(function (k) { if (!merged[k] && r.value[k]) merged[k] = r.value[k]; });
    });
    var core = { title: '书名', author: '作者', publisher: '出版社', publishYear: '年份', pages: '页数' };
    var missing = Object.keys(core).filter(function (k) { return !merged[k]; })
      .map(function (k) { return core[k]; });
    return { fields: merged, notes: notes, missing: missing,
             found: results.some(function (r) { return r.ok && r.value; }) };
  });
}

/* ============================ 入库入口 / 表单 ============================ */
function blankBook(type) {
  return { id: 0, type: type || 'physical', title: '', author: '', translator: '',
    publisher: '', publishYear: null, isbn: '', pages: null, cover: '', coverUrl: '',
    source: '', purchaseDate: '', purchasePriceYuan: null, location: '', locations: [],
    format: '', status: 'unread', rating: null, remark: '', editionConfirmed: true,
    pendingEnrichment: false, notes: [], nationality: '', era: '', category: '',
    tags: [], readers: [] }; // 未标分类的新书进「待分类」，Muse 同步时标
}
function renderAdd(v) {
  var type = v.type || 'physical';
  app.innerHTML = '<button class="back" id="bk">‹ 回书架</button><h1>入库一本</h1>' +
  '<div class="tabs"><button id="t-p" class="' + (type === 'physical' ? 'on' : '') + '">实体书</button>' +
  '<button id="t-e" class="' + (type === 'ebook' ? 'on' : '') + '">电子书</button></div>' +
  '<div class="card"><h2>① 扫 ISBN 条码</h2>' +
  '<p class="small muted">网页内纯 JS 解码（ZXing），后置相机高分辨率 + 取景框裁剪，约每秒解 10 次。' +
  '把书背条码横着放进框里、条码两边留一点白（贴边反而读不出）、光线足一点。</p>' +
  '<button class="btn primary" id="btn-scan">打开相机扫条码</button>' +
  '<p class="small muted" style="margin-top:10px">实时扫不出来时的兜底：拍一张条码照片再识别。</p>' +
  '<label class="btn" style="display:inline-block">拍照识别条码' +
  '<input type="file" id="photo" accept="image/*" capture="environment" hidden></label>' +
  '<p class="small" id="scan-msg"></p></div>' +
  '<div class="card"><h2>② 手输 ISBN</h2>' +
  '<div class="row"><input type="text" id="isbn-in" inputmode="numeric" placeholder="9787…（连字符可有可无）">' +
  '<button class="btn primary" id="btn-isbn" style="flex:0 0 auto">查询补全</button></div>' +
  '<p class="small" id="isbn-msg"></p>' +
  '<p class="small muted">浏览器直连 Google Books / Open Library / World of Books / shlf.bid（豆瓣等中文库被 CORS 挡，纯前端查不了）。' +
  '中文书常常查不全——查到多少预填多少，缺的标「待 Muse 补全」，不会编。</p></div>' +
  '<div class="card"><h2>③ 手动填</h2><button class="btn" id="btn-manual">直接填表单</button>' +
  (type === 'ebook' ? '<p class="small muted" style="margin-top:10px">整批电子书别一本本填：</p>' +
    '<button class="btn" id="btn-import2">导入电子书文件夹</button>' : '') + '</div>';
  document.getElementById('bk').onclick = function () { go({ name: 'home' }); };
  document.getElementById('t-p').onclick = function () { renderAdd({ type: 'physical' }); };
  document.getElementById('t-e').onclick = function () { renderAdd({ type: 'ebook' }); };
  document.getElementById('btn-scan').onclick = function () { go({ name: 'scan', type: type }); };
  document.getElementById('btn-manual').onclick = function () {
    go({ name: 'form', book: blankBook(type), isNew: true });
  };
  var bi = document.getElementById('btn-import2');
  if (bi) bi.onclick = function () { go({ name: 'import' }); };
  document.getElementById('btn-isbn').onclick = function () {
    var raw = document.getElementById('isbn-in').value;
    var isbn = cleanIsbn(raw);
    var msg = document.getElementById('isbn-msg');
    if (!isbn) { msg.innerHTML = '<span class="err">这不是合法 ISBN（位数或校验位不对），核对一下书背/版权页。</span>'; return; }
    startIsbnBook(isbn, type, msg);
  };
  document.getElementById('photo').onchange = function (e) {
    var f = e.target.files[0], msg = document.getElementById('scan-msg');
    if (!f) return;
    msg.textContent = '识别照片中…';
    decodeImageFile(f).then(function (code) {
      if (!code) { msg.innerHTML = '<span class="err">照片里没读出 EAN-13 条码。靠近一点、条码占满画面、别反光再拍，或手输 ISBN。</span>'; return; }
      if (!isBookEan(code)) { msg.innerHTML = '<span class="warn">读到 ' + esc(code) + '，但不是 978/979 开头的图书 ISBN。</span>'; return; }
      msg.textContent = '读到 ISBN ' + code + '，查询中…';
      startIsbnBook(code, type, msg);
    }).catch(function (err) { msg.textContent = '照片读取失败：' + err.message; });
  };
}
function startIsbnBook(isbn, type, msgEl) {
  var dup = state.data.books.find(function (b) {
    return cleanIsbn(b.isbn) === isbn && (b.type === 'ebook') === (type === 'ebook');
  });
  var other = state.data.books.find(function (b) {
    return cleanIsbn(b.isbn) === isbn && (b.type === 'ebook') !== (type === 'ebook');
  });
  // 同 ISBN / 同名都不在这里拦：先查全字段预填表单，保存前统一弹查重窗
  // 让用户选「合并到已有书（只补缺项）/ 另一版本新增 / 取消」（见 renderForm）。
  // 老书大多没 ISBN，只比 ISBN 正是之前重复入库没拦住的原因。
  if (msgEl) msgEl.textContent = '查询书目数据库中（4 个源并行，每源最多 6 秒）…';
  lookupIsbn(isbn).then(function (r) {
    var b = blankBook(type);
    Object.assign(b, r.fields);
    b.isbn = isbn;
    b.pendingEnrichment = r.missing.length > 0;
    if (other && !b.title) { // 另一形态已有：书名作者等先借过来预填，仍标待补全核对
      ['title', 'author', 'translator', 'publisher', 'publishYear', 'pages'].forEach(function (k) {
        if (!b[k] && other[k]) b[k] = other[k];
      });
    }
    var found = b.title || dup ? findDuplicateCandidates(b, state.data.books)
                               : { sameType: [], otherType: [] };
    var info = r.notes.join('；') + '。' +
      (dup ? '注意：这个 ISBN 的' + (type === 'ebook' ? '电子书' : '实体书') +
        '书架上已有《' + (dup.title || '') + '》，保存时会弹窗让你选合并还是另入一本。' : '') +
      (!dup && found.sameType.length ? '注意：架上有 ' + found.sameType.length +
        ' 本同名/相似的' + (type === 'ebook' ? '电子书' : '实体书') + '（如《' +
        (found.sameType[0].book.title || '') + '》），保存时会弹窗确认，别重复入。' : '') +
      (other ? '注意：' + (other.type === 'ebook' ? '电子书' : '实体书') + '已有《' + (other.title || '') + '》。' : '') +
      (r.missing.length ? '还缺：' + r.missing.join('、') + '——已标「待 Muse 补全」。' +
          (!b.title ? '查不到书名也没关系：书名空着直接点「保存到 GitHub」即可，会先以「' +
             pendingIsbnTitle(isbn) + '」入库，Muse 事后补全书目并查重合并；保存前这里只按 ISBN 查重。'
           : '你也可以现在手填，填全后把那个勾去掉。')
                        : '主要字段齐了，核对一下再保存。');
    go({ name: 'form', book: b, isNew: true, info: info });
  });
}

/* ============================ 查重弹窗 ============================
 * 单本入库保存前：同类型候选可单选合并目标（多个都列，按可信度排序，
 * 卷次差异标红字说清），另一形态只提示不阻止、也不能合并过去。
 * 返回 Promise<{action:'merge'|'add'|'cancel', targetId?}>。 */
function dupBookMetaHtml(b) {
  var lines = [];
  lines.push(esc([b.author,
    b.translator && String(b.author || '').indexOf(b.translator) < 0 ? b.translator + ' 译' : ''
  ].filter(Boolean).join(' · ') || '作者未记'));
  lines.push(esc([b.publisher, b.publishYear].filter(Boolean).join(' · ') || '出版社/年份未记') +
    ' · ISBN ' + esc(b.isbn || '无') +
    (b.pages != null || b.pageCount != null ? ' · ' + esc(b.pages != null ? b.pages : b.pageCount) + ' 页' : ''));
  lines.push('来源：' + esc(b.source || '未记') +
    (b.purchaseDate ? ' · 购买 ' + esc(String(b.purchaseDate).slice(0, 10)) : '') +
    ' · ' + (b.type === 'ebook' ? '电子书' : '实体书'));
  return lines.join('<br>');
}
function showDuplicateDialog(cand, found) {
  return new Promise(function (resolve) {
    var same = found.sameType, other = found.otherType;
    function candHtml(entry, selectable, idx) {
      var b = entry.book, v = entry.volume;
      var vol = '';
      if (v.incoming || v.existing) {
        vol = '<div class="' + (v.different ? 'dup-vol-diff' : 'muted') + '">卷次：新书「' +
          esc(v.incoming || '未标卷次') + '」 · 已有「' + esc(v.existing || '未标卷次') + '」' +
          (v.different ? ' —— 卷次不同，多半是另一卷，选下面「另一版本新增」' : '') + '</div>';
      }
      var inner = coverHtml(b) +
        '<div class="dup-info"><div class="dup-t">' + esc(b.title || '（无书名）') +
        (entry.isbnMatch ? ' <span class="badge dup">ISBN 相同</span>' : '') +
        (v.different ? ' <span class="badge phys">卷次不同</span>' : '') + '</div>' +
        '<div class="muted small">' + dupBookMetaHtml(b) + '</div>' + vol +
        '<div class="small dup-why">为什么提示：' + esc(entry.reasons.join('；')) + '</div></div>';
      if (!selectable) return '<div class="dup-cand">' + inner + '</div>';
      return '<label class="dup-cand"><input type="radio" name="dup-target" value="' + esc(b.id) + '"' +
        (idx === 0 ? ' checked' : '') + '>' + inner + '</label>';
    }
    var h = '<div class="dup-dialog" role="dialog" aria-modal="true" aria-label="书架上可能已有这本书">' +
      '<div class="dup-body"><h2>' + (same.length ? '书架上可能已有这本书' : '另一形态已有同名书') + '</h2>' +
      '<div class="notice">新书：《<b>' + esc(cand.title || '') + '</b>》<br><span class="small">' +
      dupBookMetaHtml(cand) + '</span></div>';
    if (same.length) {
      h += '<p class="small">架上有 ' + same.length + ' 本同名/相似的' +
        (cand.type === 'ebook' ? '电子书' : '实体书') +
        '（宁多提示不漏，不同卷次、不同版本也会列出来）。点选一本可以合并；' +
        '合并<b>只补空字段</b>（ISBN/页数/出版社等），已有记录的书名、来源、购买日期、' +
        '备注、阅读状态、评分、笔记、已有封面全部原样保留。是另一卷/另一版本就选「另一版本新增」。</p>' +
        same.map(function (e, i) { return candHtml(e, true, i); }).join('');
    }
    if (other.length) {
      h += '<h3>' + (cand.type === 'ebook' ? '实体书' : '电子书') + '里也有同名/相似的（只提示，不阻止）</h3>' +
        '<p class="small muted">纸书和电子书各记各的，不会合并过去，确认后照常新增。</p>' +
        other.map(function (e) { return candHtml(e, false, 0); }).join('');
    }
    h += '</div><div class="dup-actions">' +
      (same.length
        ? '<button class="btn primary" id="dup-merge">合并到选中的已有书</button>' +
          '<button class="btn" id="dup-add">另一版本新增</button>'
        : '<button class="btn primary" id="dup-add">知道了，继续新增</button>') +
      '<button class="btn" id="dup-cancel">取消</button></div></div>';
    var overlay = document.createElement('div');
    overlay.className = 'dup-overlay';
    overlay.innerHTML = h;
    document.body.appendChild(overlay);
    function close(result) {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      resolve(result);
    }
    function onKey(e) { if (e.key === 'Escape') close({ action: 'cancel' }); }
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) close({ action: 'cancel' });
    });
    overlay.querySelector('#dup-cancel').onclick = function () { close({ action: 'cancel' }); };
    overlay.querySelector('#dup-add').onclick = function () { close({ action: 'add' }); };
    var mergeBtn = overlay.querySelector('#dup-merge');
    if (mergeBtn) mergeBtn.onclick = function () {
      var sel = overlay.querySelector('input[name="dup-target"]:checked');
      if (!sel) { toast('先点选一本已有书'); return; }
      close({ action: 'merge', targetId: +sel.value });
    };
    var first = overlay.querySelector('.dup-actions .btn');
    if (first) first.focus();
  });
}

function renderForm(v) {
  var b = v.book, ebook = b.type === 'ebook';
  function f(label, id, val, attrs) {
    return '<label class="f"><span>' + label + '</span><input type="text" id="f-' + id +
      '" value="' + esc(val == null ? '' : val) + '" ' + (attrs || '') + '></label>';
  }
  var h = '<button class="back" id="bk">‹ 返回</button><h1>' +
    (v.isNew ? '入库' : '编辑') + (ebook ? '电子书' : '实体书') + '</h1>';
  if (v.info) h += '<div class="notice">' + esc(v.info) + '</div>';
  h += '<div class="card">';
  if (b.cover || b.coverUrl) h += '<div style="width:96px;margin-bottom:8px">' + coverHtml(b) + '</div>';
  h += f('书名 *（有 ISBN 可留空，直接保存，Muse 事后补全）', 'title', b.title);
  h += '<div class="row">' + f('作者', 'author', b.author) + f('译者', 'translator', b.translator) + '</div>';
  h += '<div class="row">' + f('出版社', 'publisher', b.publisher) +
    f('出版年份', 'publishYear', b.publishYear, 'inputmode="numeric"') + '</div>';
  h += '<div class="row">' + f('ISBN', 'isbn', b.isbn, 'inputmode="numeric"') +
    f('页数', 'pages', b.pages != null ? b.pages : b.pageCount, 'inputmode="numeric"') + '</div>';
  h += '<div class="row">' + f('来源（如 多抓鱼/孔夫子/京东）', 'source', b.source) +
    '<label class="f"><span>购买日期</span><input type="date" id="f-purchaseDate" value="' +
    esc(/^\d{4}-\d{2}-\d{2}/.test(b.purchaseDate || '') ? b.purchaseDate.slice(0, 10) : '') + '"></label></div>';
  h += '<div class="row">' + f('价格（元）', 'purchasePriceYuan', b.purchasePriceYuan, 'inputmode="decimal"') +
    '<label class="f"><span>状态</span><select id="f-status">' +
    ['unread', 'reading', 'read', 'want', 'dropped'].map(function (s) {
      return '<option value="' + s + '"' + ((b.status === s || (s === 'read' && b.status === 'finished')) ? ' selected' : '') + '>' + STATUS[s] + '</option>';
    }).join('') + '</select></label>' +
    f('评分 0–5', 'rating', b.rating, 'inputmode="decimal"') + '</div>';
  if (ebook) {
    h += f('格式（如 EPUB / MOBI / PDF）', 'format', b.format);
    h += '<label class="f"><span>存放位置（一行一处，如：BOOX · /books/xx.epub）</span>' +
      '<textarea id="f-locations" rows="3">' + esc((b.locations || []).join('\n')) + '</textarea></label>';
  } else {
    h += f('位置（如 书房二层）', 'location', b.location);
  }
  h += f('封面 URL（仓库里没封面图时用）', 'coverUrl', b.coverUrl);
  h += f('仓库封面路径（如 covers/1.jpg，一般不用动）', 'cover', b.cover);
  function sel(label, id, options, val) {
    var opts = options.slice();
    if (val && opts.indexOf(val) < 0) opts.push(val);
    return '<label class="f"><span>' + label + '</span><select id="f-' + id + '">' +
      '<option value="">未标</option>' + opts.map(function (o) {
        return '<option value="' + esc(o) + '"' + (val === o ? ' selected' : '') + '>' + esc(o) + '</option>';
      }).join('') + '</select></label>';
  }
  h += '<h3>分类（可留空，未标进「待分类」）</h3>';
  h += '<div class="row">' + sel('类型', 'category', CLASS_CATEGORIES, b.category) +
    sel('作者国籍', 'nationality', CLASS_NATIONALITIES_MAJOR.concat(CLASS_NATIONALITIES_OTHER), b.nationality) + '</div>';
  h += sel('年代（按作品内容）', 'era', CLASS_ERAS, b.era);
  var tagOpts = CLASS_TAGS_COMMON.slice();
  (b.tags || []).forEach(function (t) { if (tagOpts.indexOf(t) < 0) tagOpts.push(t); });
  h += '<label class="f"><span>标签（点选）</span></label><div class="fchips tagpick" id="f-tags">' +
    tagOpts.map(function (t) {
      return '<button type="button" class="fchip' + ((b.tags || []).indexOf(t) >= 0 ? ' on' : '') +
        '" data-ftag="' + esc(t) + '">' + esc(t) + '</button>';
    }).join('') + '</div>';
  h += f('新标签（逗号分隔，可空）', 'newTags', '');
  h += '<div class="row">' + ['儿子可读', '女儿可读'].map(function (r) {
    return '<label class="check"><input type="checkbox" data-freader="' + r + '"' +
      ((b.readers || []).indexOf(r) >= 0 ? ' checked' : '') + '><span>' + r + '</span></label>';
  }).join('') + '</div>';
  h += '<label class="f"><span>备注</span><textarea id="f-remark" rows="3">' + esc(b.remark || '') + '</textarea></label>';
  h += '<label class="check"><input type="checkbox" id="f-pending"' + (b.pendingEnrichment ? ' checked' : '') +
    '><span>待 Muse 补全（字段没查全时勾上，之后让 Muse 服务端查豆瓣等补齐）</span></label>';
  h += '<label class="check"><input type="checkbox" id="f-edition"' + (b.editionConfirmed === false ? '' : ' checked') +
    '><span>版本已确认</span></label>';
  h += '<p class="small err" id="f-msg"></p></div>';
  h += '<div class="sticky-bottom"><button class="btn" id="f-cancel">取消</button>' +
    '<button class="btn primary" id="f-save">保存到 GitHub</button></div>';
  app.innerHTML = h;
  function back() { go(v.isNew ? { name: 'home' } : { name: 'detail', id: b.id }); }
  document.getElementById('bk').onclick = back;
  document.getElementById('f-cancel').onclick = back;
  app.querySelectorAll('[data-ftag]').forEach(function (el) {
    el.onclick = function () { el.classList.toggle('on'); };
  });
  document.getElementById('f-save').onclick = function () {
    var g = function (id) { var e = document.getElementById('f-' + id); return e ? e.value.trim() : ''; };
    var num = function (id) { var s = g(id); return s === '' ? null : (isNaN(+s) ? null : +s); };
    var msg = document.getElementById('f-msg');
    var isbnRaw = g('isbn'), isbn = isbnRaw ? cleanIsbn(isbnRaw) : '';
    if (isbnRaw && !isbn) { msg.textContent = 'ISBN 校验位不对，核对一下；没有 ISBN 就留空。'; return; }
    var titleInfo = titleForSave(g('title'), isbn);
    if (!titleInfo) { msg.textContent = '书名必填；扫码或填了 ISBN 的话，书名可以空着直接保存，Muse 事后补全。'; return; }
    var out = Object.assign({}, b, {
      title: titleInfo.title, author: g('author'), translator: g('translator'),
      publisher: g('publisher'), publishYear: num('publishYear'), isbn: isbn,
      pages: num('pages'), source: g('source'), purchaseDate: g('purchaseDate'),
      purchasePriceYuan: num('purchasePriceYuan'), status: g('status'),
      rating: num('rating'), coverUrl: g('coverUrl'), cover: g('cover'),
      remark: g('remark'),
      pendingEnrichment: titleInfo.placeholder || document.getElementById('f-pending').checked,
      editionConfirmed: document.getElementById('f-edition').checked,
      category: g('category'), nationality: g('nationality'), era: g('era'),
      tags: Array.prototype.slice.call(app.querySelectorAll('[data-ftag].on'))
        .map(function (el) { return el.dataset.ftag; })
        .concat(g('newTags').split(/[,，、]/).map(function (t) { return t.trim(); }).filter(Boolean))
        .filter(function (t, i, a) { return a.indexOf(t) === i; }),
      readers: (b.readers || []).filter(function (r) { return !/可读$/.test(r); })
        .concat(Array.prototype.slice.call(app.querySelectorAll('[data-freader]:checked'))
          .map(function (el) { return el.dataset.freader; })),
      notes: b.notes || [], updatedAt: nowIso()
    });
    if ('pageCount' in out) out.pageCount = out.pages;
    if (ebook) {
      out.format = g('format');
      out.locations = g('locations').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
      out.location = out.locations[0] || '';
    } else out.location = g('location');
    if (v.isNew) { out.id = nextId(state.data); out._isNew = true; out.createdAt = nowIso(); }
    var btn = document.getElementById('f-save');
    function doSave(decision) {
      btn.disabled = true; btn.textContent = '保存中…';
      var result = null;
      var message = 'bookshelf: ' + (!v.isNew ? 'edit '
        : decision && decision.action === 'merge' ? 'merge duplicate into #' + decision.targetId + ' '
        : 'add ') + out.title;
      commit(message, function (data) {
        if (v.isNew) result = applyDuplicateDecision(data.books, out, decision || { action: 'add' });
        else { upsertBook(data, out); result = { action: 'edit', id: out.id, filled: [] }; }
      }).then(function () {
        state.tab = out.type === 'ebook' ? 'ebook' : 'physical';
        go({ name: 'detail', id: result.id });
        if (result.action === 'merge') {
          toast('已保存并合并到已有书，没有新建重复记录。' +
            (result.filled.length ? '补了空字段：' + result.filled.join('、') + '。'
                                  : '已有记录没有空字段可补，字段未改动。') +
            '书名、来源、购买日期、备注、状态、评分、笔记、已有封面都保留原样。', 9000);
        }
      }).catch(function (e) {
        btn.disabled = false; btn.textContent = '保存到 GitHub';
        toast(e.message, 8000);
      });
    }
    if (!v.isNew) { doSave(null); return; } // 编辑已有书不查重，免得改个备注也弹窗
    // 扫码 / 输 ISBN / 手动添加都汇到这个表单，保存前统一查重：
    // ISBN 相同 + 同名/子串/相似（老书没 ISBN 也能拦），另一形态只提示。
    var found = findDuplicateCandidates(out, state.data.books);
    if (!found.sameType.length && !found.otherType.length) { doSave({ action: 'add' }); return; }
    showDuplicateDialog(out, found).then(function (decision) {
      if (decision.action === 'cancel') {
        toast('已取消保存，什么都没写。表单还在这儿，改完可以再保存。', 6000);
        return;
      }
      doSave(decision);
    });
  };
}

/* ============================ 扫条码 ============================
 * 照空间版修好后的规格：旧版扫不出是因为没向相机要分辨率（iPhone 给低清）
 * + 500ms 才解码一次。这里：ZXing 纯 JS、后置相机要 1920×1080 连续对焦、
 * 取景框裁剪约 10 次/秒解 EAN-13、闪光灯开关（支持才显示）、拍照兜底。
 * iOS Safari 没有 BarcodeDetector，完全不依赖它。 */
var scan = { stream: null, timer: null, track: null };
function stopScan() {
  if (scan.timer) { clearTimeout(scan.timer); scan.timer = null; }
  if (scan.stream) { scan.stream.getTracks().forEach(function (t) { t.stop(); }); scan.stream = null; }
  scan.track = null;
}
function luminanceFromCanvas(canvas) {
  var ctx = canvas.getContext('2d', { willReadFrequently: true });
  var d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  var lum = new Uint8ClampedArray(canvas.width * canvas.height);
  for (var i = 0, j = 0; i < lum.length; i++, j += 4) {
    lum[i] = (d[j] * 2 + d[j + 1] * 3 + d[j + 2]) / 6; // 近似亮度，够二值化用
  }
  return lum;
}
function loadBitmap(file) {
  if (window.createImageBitmap) {
    return createImageBitmap(file).catch(function () { return loadBitmapImg(file); });
  }
  return loadBitmapImg(file);
}
function loadBitmapImg(file) {
  return new Promise(function (res, rej) {
    var url = URL.createObjectURL(file), img = new Image();
    img.onload = function () { URL.revokeObjectURL(url); res(img); };
    img.onerror = function () { URL.revokeObjectURL(url); rej(new Error('图片打不开')); };
    img.src = url;
  });
}
/* 静态图：全图 + 中央裁剪 × 几个尺寸 × 四个方向 */
function decodeImageFile(file) {
  return loadBitmap(file).then(function (bmp) {
    var W = bmp.width, H = bmp.height, canvas = document.createElement('canvas');
    var regions = [
      { x: 0, y: 0, w: W, h: H },
      { x: W * 0.03, y: H * 0.22, w: W * 0.94, h: H * 0.56 },
      { x: W * 0.15, y: H * 0.05, w: W * 0.7, h: H * 0.9 }
    ];
    for (var r = 0; r < regions.length; r++) {
      var widths = [1600, 1000, 2400];
      for (var i = 0; i < widths.length; i++) {
        var g = regions[r], scale = Math.min(1, widths[i] / g.w);
        canvas.width = Math.max(1, Math.round(g.w * scale));
        canvas.height = Math.max(1, Math.round(g.h * scale));
        canvas.getContext('2d').drawImage(bmp, g.x, g.y, g.w, g.h, 0, 0, canvas.width, canvas.height);
        var code = decodeEan13Multi(root.ZXing, luminanceFromCanvas(canvas), canvas.width, canvas.height);
        if (code) return code;
      }
    }
    return null;
  });
}
function beep() {
  try {
    var C = window.AudioContext || window.webkitAudioContext; if (!C) return;
    var ctx = beep._c || (beep._c = new C());
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 1568; g.gain.value = 0.08;
    o.connect(g); g.connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.12);
  } catch (e) {}
}

function renderScan(v) {
  var type = v.type || 'physical', searching = v.purpose === 'search';
  app.innerHTML = '<button class="back" id="bk">‹ 返回</button><h1>' + (searching ? '扫码查找' : '扫 ISBN 条码') + '</h1>' +
  '<div class="scan-wrap"><video id="vid" playsinline muted autoplay></video>' +
  '<div class="reticle"></div></div>' +
  '<p class="small" id="s-msg">正在打开后置相机…把书背条码<b>横着</b>放进黄框、条码两边留一点白（贴边反而读不出），距离约 15–25 厘米，避开反光。</p>' +
  '<div class="actions"><button class="btn" id="s-torch" hidden>开闪光灯</button>' +
  '<label class="btn">扫不出？拍照识别<input type="file" id="s-photo" accept="image/*" capture="environment" hidden></label>' +
  '<button class="btn" id="s-manual">改手输 ISBN</button></div>' +
  '<p class="small muted" id="s-tech"></p>';
  var msg = document.getElementById('s-msg'), tech = document.getElementById('s-tech');
  var video = document.getElementById('vid');
  var scanBack = function () { stopScan(); go(searching ? { name: 'home' } : { name: 'add', type: type }); };
  document.getElementById('bk').onclick = scanBack;
  var manualBtn = document.getElementById('s-manual');
  if (searching) manualBtn.textContent = '回书架搜索';
  manualBtn.onclick = scanBack;
  document.getElementById('s-photo').onchange = function (e) {
    var f = e.target.files[0]; if (!f) return;
    stopScan(); msg.textContent = '识别照片中…';
    decodeImageFile(f).then(function (code) {
      if (code && isBookEan(code)) return found(code);
      msg.innerHTML = '<span class="err">' + (code ? '读到 ' + esc(code) + '，不是 978/979 图书 ISBN。'
        : '照片里没读出条码。') + '靠近、占满画面、别反光再试，或手输 ISBN。</span>';
    }).catch(function (err) { msg.textContent = '照片读取失败：' + err.message; });
  };
  var done = false;
  function found(code) {
    if (done) return; done = true;
    stopScan();
    if (navigator.vibrate) navigator.vibrate(120);
    beep();
    if (searching) {
      var hits = findBooksByIsbn(state.data.books, code);
      if (hits.length === 1) {
        state.tab = hits[0].type === 'ebook' ? 'ebook' : 'physical';
        go({ name: 'detail', id: hits[0].id });
        toast('架上有这本：' + (hits[0].title || code), 5000);
      } else go({ name: 'scan-result', isbn: code, type: type });
      return;
    }
    msg.innerHTML = '<span class="ok">读到 ISBN ' + esc(code) + '</span>，查询中…';
    startIsbnBook(code, type, msg);
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    msg.innerHTML = '<span class="err">这个浏览器/连接不给网页相机（要 HTTPS）。用上面的「拍照识别」或手输 ISBN。</span>';
    return;
  }
  var wanted = { audio: false, video: {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1920 }, height: { ideal: 1080 },
    advanced: [{ focusMode: 'continuous' }]
  } };
  navigator.mediaDevices.getUserMedia(wanted).catch(function () {
    // 个别机型不认 advanced focusMode，退一步但仍要高分辨率后置
    return navigator.mediaDevices.getUserMedia({ audio: false, video: {
      facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
  }).then(function (stream) {
    if (!document.getElementById('vid')) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
    scan.stream = stream;
    scan.track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    return video.play().catch(function () {});
  }).then(function () {
    if (!scan.track) return;
    var caps = {};
    try { caps = scan.track.getCapabilities ? scan.track.getCapabilities() : {}; } catch (e) {}
    if (caps.focusMode && caps.focusMode.indexOf('continuous') >= 0) {
      scan.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(function () {});
    }
    if (caps.torch) {
      var tb = document.getElementById('s-torch'), on = false;
      tb.hidden = false;
      tb.onclick = function () {
        on = !on;
        scan.track.applyConstraints({ advanced: [{ torch: on }] })
          .then(function () { tb.textContent = on ? '关闪光灯' : '开闪光灯'; })
          .catch(function () { on = !on; toast('这台设备不让网页开闪光灯'); });
      };
    }
    var canvas = document.createElement('canvas'), frames = 0, lastBad = '', t0 = Date.now();
    (function loop() {
      if (done || !scan.stream) return;
      var started = Date.now();
      try {
        if (video.videoWidth) {
          var W = video.videoWidth, H = video.videoHeight;
          // 取景框裁剪：中央横条（宽 98%、高 46%），缩到最宽 1280 保解码速度
          var cx = W * 0.01, cy = H * 0.27, cw = W * 0.98, ch = H * 0.46; // 横向几乎不裁：静区切掉就读不出
          var scale = Math.min(1, 1280 / cw);
          canvas.width = Math.round(cw * scale); canvas.height = Math.round(ch * scale);
          canvas.getContext('2d').drawImage(video, cx, cy, cw, ch, 0, 0, canvas.width, canvas.height);
          var lum = luminanceFromCanvas(canvas);
          var code = decodeEan13(root.ZXing, lum, canvas.width, canvas.height);
          frames++;
          if (!code && frames % 10 === 0) { // 偶尔补一帧竖条码
            var r = rotateLum(lum, canvas.width, canvas.height, 90);
            code = decodeEan13(root.ZXing, r.lum, r.w, r.h);
          }
          if (frames % 10 === 0) {
            tech.textContent = '相机 ' + W + '×' + H + ' · 已解码 ' + frames + ' 帧（约 ' +
              (frames / Math.max(1, (Date.now() - t0) / 1000)).toFixed(1) + ' 次/秒）· ZXing 纯 JS';
          }
          if (code) {
            if (isBookEan(code)) return found(code);
            if (code !== lastBad) {
              lastBad = code;
              msg.innerHTML = '<span class="warn">读到 ' + esc(code) +
                '，这不是 978/979 开头的图书 ISBN（可能是价格码）。继续对准 ISBN 条码…</span>';
            }
          }
        }
      } catch (e) { /* 单帧失败继续 */ }
      scan.timer = setTimeout(loop, Math.max(0, 100 - (Date.now() - started))); // 约 10 次/秒
    })();
  }).catch(function (e) {
    msg.innerHTML = '<span class="err">相机打不开（' + esc(e.name || e.message) +
      '）。检查浏览器相机权限；也可以用「拍照识别」或手输 ISBN。</span>';
  });
}

/* 扫码查找结果：多本同 ISBN 让用户点选；没找到说清老书没记 ISBN 的
* 可能性，并给带 ISBN 入库的入口（只读状态先去设置令牌）。 */
function renderScanResult(v) {
  var isbn = cleanIsbn(v.isbn), type = v.type || 'physical';
  var hits = findBooksByIsbn(state.data.books, isbn);
  var h = '<button class="back" id="bk">‹ 回书架</button><h1>扫码查找</h1>' +
    '<p class="small muted">ISBN ' + esc(isbn) + '</p>';
  if (hits.length) {
    h += '<div class="notice">架上有 ' + hits.length + ' 本这个 ISBN 的书，点一本看详情：</div>' +
      '<div class="grid">' + hits.map(function (b) {
        return '<button class="book" data-book="' + esc(b.id) + '">' + coverHtml(b) +
          '<div class="t">' + esc(b.title || '（无书名）') + '</div>' +
          '<div class="au">' + (b.type === 'ebook' ? '电子书' : '实体书') +
          (b.author ? ' · ' + esc(b.author) : '') + '</div></button>';
      }).join('') + '</div>';
  } else {
    h += '<div class="card"><h2>按 ISBN 没认出来</h2><div id="sr-lookup">' +
      '<p class="small muted">正在查书目数据库认这本书…</p></div>' +
      '<p class="small muted">按 ISBN 没找到。提醒一句：架上老书大多没记 ISBN，' +
      '扫不到不等于真没有——要是眼熟，先回书架搜书名确认；确定是新书再入库，' +
      '查不到书目也能空书名直接保存，Muse 事后补全并查重合并。</p>' +
      '<div class="actions">' + (canEdit()
        ? '<button class="btn primary" id="sr-bind">绑定到架上老书</button>' +
          '<button class="btn" id="sr-add">入库这本</button>'
        : '<button class="btn primary" id="sr-settings">去设置令牌后入库</button>') +
      '<button class="btn" id="sr-again">再扫一本</button></div>' +
      '<div id="sr-bind-panel" hidden>' +
      '<p class="small muted">搜书名，点架上那本老书，刚扫的 ISBN 就写到它身上' +
      '（无 ISBN 的排前面）；出版社、封面、页数 Muse 事后补，不会重复入库。</p>' +
      '<input type="search" id="sr-bind-q" placeholder="搜书名 / 作者，如：红楼梦">' +
      '<div id="sr-bind-list"></div></div>' +
      '<p class="small" id="sr-msg"></p></div>';
  }
  app.innerHTML = h;
  document.getElementById('bk').onclick = function () { go({ name: 'home' }); };
  app.querySelectorAll('[data-book]').forEach(function (el) {
    el.onclick = function () {
      var b = findBook(+el.dataset.book);
      if (b) state.tab = b.type === 'ebook' ? 'ebook' : 'physical';
      go({ name: 'detail', id: +el.dataset.book });
    };
  });
  var add = document.getElementById('sr-add'), set = document.getElementById('sr-settings'),
      again = document.getElementById('sr-again');
  if (add) add.onclick = function () { startIsbnBook(isbn, type, document.getElementById('sr-msg')); };
  var bindBtn = document.getElementById('sr-bind');
  if (bindBtn) bindBtn.onclick = function () {
    var panel = document.getElementById('sr-bind-panel');
    var q = document.getElementById('sr-bind-q'), list = document.getElementById('sr-bind-list');
    var msg = document.getElementById('sr-msg');
    panel.hidden = !panel.hidden;
    if (panel.hidden) return;
    function draw() {
      var rows = bindCandidates(state.data.books, q.value, 30);
      list.innerHTML = rows.length ? rows.map(function (b) {
        var code = cleanIsbn(b.isbn);
        return '<button class="btn bind-row" data-bind="' + esc(b.id) + '">' +
          '<span class="bind-t">' + esc(b.title || '（无书名）') + '</span>' +
          '<span class="small muted">' + (b.type === 'ebook' ? '电子书' : '实体书') +
          (b.author ? ' · ' + esc(b.author) : '') +
          (b.publisher ? ' · ' + esc(b.publisher) : '') + '</span>' +
          (code ? '<span class="badge">已有 ISBN ' + esc(code) + '</span>'
                : '<span class="badge pending">无 ISBN</span>') + '</button>';
      }).join('') : '<p class="small muted pad">没搜到。换个书名试试，或点「入库这本」。</p>';
      list.querySelectorAll('[data-bind]').forEach(function (el) {
        el.onclick = function () {
          var b = findBook(+el.dataset.bind);
          if (!b) return;
          var old = cleanIsbn(b.isbn);
          if (old && old !== isbn && !confirm('《' + (b.title || '') + '》已有 ISBN ' + old +
              '，确定换成刚扫的 ' + isbn + '？')) return;
          if (!confirm('把 ISBN ' + isbn + ' 绑定到《' + (b.title || '') + '》？')) return;
          msg.textContent = '保存中…';
          commit('bookshelf: bind ISBN ' + isbn + ' to ' + (b.title || b.id), function (data) {
            applyIsbnBinding(data, b.id, isbn, nowIso());
          }).then(function () {
            toast('已绑定到《' + (b.title || '') + '》，出版社封面页数 Muse 事后补。', 6000);
            go({ name: 'detail', id: +b.id });
          }).catch(function (e) { msg.textContent = ''; toast(e.message, 7000); });
        };
      });
    }
    q.oninput = draw;
    draw();
    q.focus();
  };
  if (set) set.onclick = function () { go({ name: 'settings' }); };
  if (again) again.onclick = function () { go({ name: 'scan', type: type, purpose: 'search' }); };
  // 架上 ISBN 没命中时自动查书目：认出书名就按书名对老书，认对了点一下
  // 就绑定（只写 ISBN，细节服务端补），不用用户自己搜书名。
  var lk = document.getElementById('sr-lookup');
  if (lk) lookupIsbn(isbn).then(function (r) {
    if (!document.body.contains(lk)) return;
    if (!r.fields.title) {
      lk.innerHTML = '<p class="small muted">浏览器能直连的书目库都没收录这个 ISBN' +
        '（中文书常见）。可以手动绑定老书，或直接入库，Muse 事后用豆瓣补全合并。</p>';
      return;
    }
    var cand = Object.assign(blankBook(type), r.fields, { isbn: isbn });
    var dup = findDuplicateCandidates(cand, state.data.books);
    var rows = dup.sameType.concat(dup.otherType);
    var html = '<p class="small">查到了：<b>《' + esc(r.fields.title) + '》</b>' +
      (r.fields.author ? ' · ' + esc(r.fields.author) : '') +
      (r.fields.publisher ? ' · ' + esc(r.fields.publisher) : '') + '</p>';
    if (rows.length) {
      html += '<p class="small muted">架上书名对得上的老书（多半就是它，没记 ISBN 而已）：</p>' +
        rows.map(function (e) {
          return '<button class="btn bind-row" data-auto-bind="' + esc(e.book.id) + '">' +
            '<span class="bind-t">就是这本：' + esc(e.book.title || '') + '</span>' +
            '<span class="small muted">' + esc(e.reasons.join('；')) + '</span></button>';
        }).join('');
    } else {
      html += '<p class="small muted">架上没有同名的，多半是新书——点「入库这本」书名封面会自动填好。</p>';
    }
    lk.innerHTML = html;
    lk.querySelectorAll('[data-auto-bind]').forEach(function (el) {
      el.onclick = function () {
        if (!canEdit()) { toast('绑定要写 GitHub，先去设置令牌。', 6000); return; }
        var b = findBook(+el.dataset.autoBind);
        if (!b || !confirm('把 ISBN ' + isbn + ' 绑定到《' + (b.title || '') + '》？')) return;
        commit('bookshelf: bind ISBN ' + isbn + ' to ' + (b.title || b.id), function (data) {
          applyIsbnBinding(data, b.id, isbn, nowIso());
        }).then(function () {
          toast('绑好了，以后再扫直接认出。出版社封面页数 Muse 事后补。', 6000);
          go({ name: 'detail', id: +b.id });
        }).catch(function (e) { toast(e.message, 7000); });
      };
    });
  }).catch(function () { if (document.body.contains(lk)) lk.innerHTML = ''; });
}

/* ============================ 导入电子书 ============================
 * 纯前端本地解析：EPUB 用 JSZip 读 OPF+封面，MOBI/AZW3 尽力读 PalmDB/EXTH，
 * PDF 用文件名。书文件本身绝不上传——上传的只有元数据和压缩后的封面小图。 */
var imp = null; // {rows, ignored, failed, locationLabel}
function renderImport() {
  imp = null;
  app.innerHTML = '<button class="back" id="bk">‹ 回书架</button><h1>导入电子书文件夹</h1>' +
  '<div class="notice"><b>书文件本身不会上传。</b>解析全在这台设备的浏览器本地做，' +
  '最后只把书名/作者/ISBN 等元数据和压缩过的封面小图（宽 ≤360）写进你的 GitHub 仓库。</div>' +
  '<div class="card"><h2>第一步：这些书放在哪</h2>' +
  '<label class="f"><span>来源位置</span><select id="i-loc">' +
  ['电脑', 'U盘', 'BOOX', 'Kindle', '百度网盘', '自定义'].map(function (s) {
    return '<option>' + s + '</option>'; }).join('') + '</select></label>' +
  '<label class="f" id="i-custom-wrap" hidden><span>自定义位置</span><input type="text" id="i-custom" placeholder="如：移动硬盘-书"></label>' +
  '<p class="small muted">位置会记到每本书上（如「BOOX · books/某某.epub」），同一本书多处有就合并成多处位置，不重复建书。</p>' +
  '<p class="small warn">百度网盘网页端不能这样扫：浏览器拿不到网盘里的文件。百度里的书先下载到电脑再从这里导入，或者把文件列表交给 Muse 处理。</p></div>' +
  '<div class="card"><h2>第二步：选文件</h2>' +
  '<p class="small muted">认 EPUB / MOBI / AZW3 / AZW / KFX / PDF，其余文件（含 Kindle 的 .sdr 附属文件夹）忽略并计数。EPUB 能读出书名作者 ISBN 和封面；MOBI/AZW3 尽力读；KFX 是 Kindle 加密格式，只认文件名里的书名和 ASIN、不读文件内容；PDF 先用文件名。KFX 和 PDF 都标「待 Muse 补全」。</p>' +
  '<div class="actions">' +
  '<label class="btn primary">选整个文件夹<input type="file" id="i-dir" webkitdirectory hidden></label>' +
  '<label class="btn">多选文件<input type="file" id="i-files" multiple accept=".epub,.mobi,.azw3,.azw,.kfx,.pdf" hidden></label></div>' +
  '<div id="i-prog"></div></div><div id="i-preview"></div>';
  document.getElementById('bk').onclick = function () { go({ name: 'home' }); };
  var sel = document.getElementById('i-loc');
  sel.onchange = function () {
    document.getElementById('i-custom-wrap').hidden = sel.value !== '自定义';
  };
  function locationLabel() {
    if (sel.value === '自定义') return document.getElementById('i-custom').value.trim();
    return sel.value;
  }
  function onPick(e) {
    var files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    var loc = locationLabel();
    if (!loc) { toast('先填自定义位置'); return; }
    parseImportFiles(files, loc);
  }
  document.getElementById('i-dir').onchange = onPick;
  document.getElementById('i-files').onchange = onPick;
}

function parseImportFiles(files, loc) {
  var prog = document.getElementById('i-prog');
  var books = files.filter(function (f) { return isImportableBookFile(f.name, f.webkitRelativePath || f.name); });
  var ignored = files.length - books.length;
  var cands = [], failed = [];
  var i = 0;
  function draw() {
    prog.innerHTML = '<p class="small">本地解析中 ' + i + ' / ' + books.length +
      '（忽略无关文件 ' + ignored + ' 个）…</p><progress value="' + i + '" max="' +
      Math.max(1, books.length) + '"></progress>';
  }
  draw();
  function one(file) {
    var ext = (file.name.match(/\.(\w+)$/) || [])[1].toUpperCase();
    var rel = file.webkitRelativePath || file.name;
    var base = blankBook('ebook');
    base.format = ext; base.source = '本地导入（' + loc + '）';
    base.locations = [loc + ' · ' + rel]; base.location = base.locations[0];
    base.title = titleFromFilename(file.name);
    base._files = 1;
    var p;
    if (ext === 'EPUB') {
      p = file.arrayBuffer().then(function (buf) { return parseEpubBuffer(buf, root.JSZip); })
        .then(function (m) {
          if (m.title) base.title = m.title;
          base.author = m.author; base.translator = m.translator;
          base.publisher = m.publisher; base.publishYear = m.publishYear;
          base.isbn = m.isbn;
          base.pendingEnrichment = !m.isbn || !m.author;
          base.editionConfirmed = !!m.isbn;
          if (m.coverBytes) { base._coverBytes = m.coverBytes; base._coverType = m.coverMediaType || 'image/jpeg'; }
          base._how = 'EPUB 元数据' + (m.isbn ? ' · ISBN ' + m.isbn : ' · 无 ISBN') + (m.coverBytes ? ' · 有封面' : ' · 无封面');
          return base;
        });
    } else if (ext === 'MOBI' || ext === 'AZW3' || ext === 'AZW') {
      p = file.slice(0, 4 * 1024 * 1024).arrayBuffer().then(function (buf) {
        var m = parseMobiBuffer(buf);
        if (m.mobi && m.title) base.title = m.title; // 无 MOBI 头时 PalmDB 名常被截断，宁用文件名
        base.author = m.author; base.publisher = m.publisher;
        base.publishYear = m.publishYear; base.isbn = m.isbn;
        base.pendingEnrichment = !(m.isbn && m.author);
        base.editionConfirmed = !!m.isbn;
        base._how = (m.mobi ? 'MOBI/EXTH 元数据' : 'PalmDB 名') + (m.isbn ? ' · ISBN ' + m.isbn : ' · 无 ISBN');
        return base;
      });
    } else if (ext === 'KFX') { // Kindle 加密容器：不读文件内容，只认文件名书名+ASIN
      var k = parseKfxFilename(file.name);
      if (k.title) base.title = k.title;
      if (k.asin) base.remark = mergeRemark(base.remark, 'Kindle ASIN：' + k.asin);
      base.pendingEnrichment = true; base.editionConfirmed = false;
      base._how = 'KFX 文件名' + (k.asin ? ' · ASIN ' + k.asin : ' · 无 ASIN') + ' · 无封面（待补全）';
      p = Promise.resolve(base);
    } else { // PDF：不读正文，文件名 + 待补全
      base.pendingEnrichment = true; base.editionConfirmed = false;
      base._how = 'PDF 文件名（待补全）';
      p = Promise.resolve(base);
    }
    return p.catch(function (e) {
      base.pendingEnrichment = true; base.editionConfirmed = false;
      base._how = ext + ' 解析失败，退回文件名（' + e.message + '）';
      failed.push(file.name + '：' + e.message);
      return base;
    });
  }
  (function next() {
    if (i >= books.length) {
      prog.innerHTML = '<p class="small ok">解析完：书文件 ' + books.length + ' 个，忽略无关文件 ' +
        ignored + ' 个' + (failed.length ? '，其中 ' + failed.length + ' 个解析失败已退回文件名' : '') + '。</p>';
      var merged = mergeBatch(cands);
      imp = { rows: classifyImport(merged, state.data.books), ignored: ignored,
              failed: failed, locationLabel: loc, fileCount: books.length };
      renderImportPreview();
      return;
    }
    one(books[i]).then(function (c) { cands.push(c); i++; draw(); next(); });
  })();
}

function renderImportPreview() {
  var box = document.getElementById('i-preview');
  if (!imp || !box) return;
  var nNew = imp.rows.filter(function (r) { return r.kind === 'new'; }).length;
  var nDup = imp.rows.length - nNew;
  var nPhys = imp.rows.filter(function (r) { return r.physicalMatch; }).length;
  var h = '<div class="card"><h2>第三步：预览确认（还没写进仓库）</h2>' +
    '<p class="small">去重后 ' + imp.rows.length + ' 本：<span class="badge new">新增 ' + nNew + '</span>' +
    '<span class="badge dup">电子书已有 ' + nDup + '</span>' +
    (nPhys ? '<span class="badge phys">实体书已有 ' + nPhys + '</span>' : '') + '<br>' +
    '「电子书已有」勾着 = 只把这次的位置合并进去，不建新书；「实体书已有」默认仍作为电子书新增（纸书和电子书各记各的），不想入就取消勾选。' +
    '无 ISBN 的按书名+作者去重，同名不同版可能误判，扫一眼再确认。</p>' +
    '<div class="actions"><button class="btn small" id="i-all">全勾</button>' +
    '<button class="btn small" id="i-none">全不勾</button>' +
    '<button class="btn small" id="i-newonly">只勾新增</button></div>';
  h += imp.rows.map(function (r, idx) {
    var c = r.cand;
    var cover = c._coverBytes
      ? '<div class="cover"><img alt="" src="' + esc(coverObjectUrl(c)) + '"></div>'
      : coverHtml(c);
    return '<div class="import-row"><input type="checkbox" data-row="' + idx + '"' +
      (r.checked ? ' checked' : '') + '>' + cover +
      '<div class="info"><div class="t">' + esc(c.title || '（无书名）') + '</div>' +
      (r.kind === 'new' ? '<span class="badge new">新增</span>' : '<span class="badge dup">电子书已有 · 合并位置</span>') +
      (r.physicalMatch ? '<span class="badge phys">实体书已有</span>' : '') +
      (c.pendingEnrichment ? '<span class="badge pending">待 Muse 补全</span>' : '') +
      '<span class="badge">' + esc(c.format) + '</span>' +
      '<div class="muted">' + esc([c.author, c.publisher, c.publishYear].filter(Boolean).join(' · ')) + '</div>' +
      '<div class="muted small">' + esc(c._how || '') +
      (c._files > 1 ? ' · 本批 ' + c._files + ' 个文件已合并' : '') + '<br>' +
      c.locations.map(esc).join('<br>') + '</div></div></div>';
  }).join('');
  if (imp.failed.length) {
    h += '<h3>解析失败、已退回文件名的</h3><ul class="tight small">' +
      imp.failed.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul>';
  }
  h += '<div id="i-write"></div>' +
    '<div class="sticky-bottom"><button class="btn" id="i-cancel">取消</button>' +
    '<button class="btn primary" id="i-go">确认导入勾选的</button></div></div>';
  box.innerHTML = h;
  box.querySelectorAll('[data-row]').forEach(function (el) {
    el.onchange = function () { imp.rows[+el.dataset.row].checked = el.checked; };
  });
  function setAll(fn) { imp.rows.forEach(function (r) { r.checked = fn(r); }); renderImportPreview(); }
  document.getElementById('i-all').onclick = function () { setAll(function () { return true; }); };
  document.getElementById('i-none').onclick = function () { setAll(function () { return false; }); };
  document.getElementById('i-newonly').onclick = function () { setAll(function (r) { return r.kind === 'new'; }); };
  document.getElementById('i-cancel').onclick = function () { go({ name: 'home' }); };
  document.getElementById('i-go').onclick = doImport;
  if (box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth' });
}
function coverObjectUrl(c) {
  if (!c._coverUrl) {
    c._coverUrl = URL.createObjectURL(new Blob([c._coverBytes], { type: c._coverType || 'image/jpeg' }));
  }
  return c._coverUrl;
}

/* 封面 canvas 压缩到宽 ≤360 JPEG */
function compressCover(bytes, type) {
  return loadBitmap(new Blob([bytes], { type: type || 'image/jpeg' })).then(function (bmp) {
    var scale = Math.min(1, 360 / bmp.width);
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return new Promise(function (res, rej) {
      canvas.toBlob(function (b) { b ? res(b) : rej(new Error('封面压缩失败')); }, 'image/jpeg', 0.82);
    });
  });
}
function putCoverFile(path, blob) {
  return fetchT(API_BASE + '/contents/' + path + '?ref=' + CONFIG.branch,
    { headers: ghHeaders(), cache: 'no-store' }).then(function (r) {
    if (r.ok) path = path.replace(/\.jpg$/, '-' + uid() + '.jpg'); // 不覆盖已有封面
    return blob.arrayBuffer();
  }).then(function (buf) {
    return fetchT(API_BASE + '/contents/' + path, {
      method: 'PUT',
      headers: Object.assign({ 'content-type': 'application/json' }, ghHeaders()),
      body: JSON.stringify({ message: 'bookshelf: cover ' + path, branch: CONFIG.branch,
        content: b64encodeBytes(new Uint8Array(buf)) })
    }, 30000);
  }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return path;
  });
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function doImport() {
  var rows = imp.rows.filter(function (r) { return r.checked; });
  var box = document.getElementById('i-write');
  var btn = document.getElementById('i-go');
  if (!rows.length) { toast('一本都没勾'); return; }
  btn.disabled = true;
  // 先分配新书 id（冲突重试时 upsertBook 会在占用时换 id，封面路径不变）
  var id = nextId(state.data);
  rows.forEach(function (r) {
    if (r.kind === 'new') { r.cand.id = id++; r.cand._isNew = true; r.cand.createdAt = nowIso(); }
    r.cand.updatedAt = nowIso();
  });
  var coverJobs = rows.filter(function (r) {
    return r.cand._coverBytes && (r.kind === 'new' || !(r.dupEbook && r.dupEbook.cover));
  });
  var failures = [], done = 0;
  function draw(text) {
    box.innerHTML = '<p class="small">' + esc(text) + '</p><progress value="' + done +
      '" max="' + Math.max(1, coverJobs.length) + '"></progress>' +
      '<p class="small muted">封面逐张串行上传（每张一次 GitHub 提交，旧部署会被新部署取消），失败的跳过继续，最后只写一次 data.json。别关页面。</p>';
  }
  draw('上传封面 0 / ' + coverJobs.length + '…');
  var chain = Promise.resolve();
  coverJobs.forEach(function (r) {
    chain = chain.then(function () {
      var targetId = r.kind === 'new' ? r.cand.id : r.dupEbook.id;
      return compressCover(r.cand._coverBytes, r.cand._coverType).then(function (blob) {
        return putCoverFile('covers/ebook-' + targetId + '.jpg', blob).then(function (path) {
          r._coverPath = path;
          state.coverBlobs[path] = URL.createObjectURL(blob); // Pages 没部署完也能看
        });
      }).catch(function (e) {
        failures.push((r.cand.title || '') + ' 封面没传上（' + e.message + '），书照常入');
      }).then(function () {
        done++; draw('上传封面 ' + done + ' / ' + coverJobs.length + '…');
        return sleep(300); // 串行 + 间隔，避开 GitHub 次级限流
      });
    });
  });
  chain.then(function () {
    draw('封面处理完，写 data.json…');
    return commit('bookshelf: import ' + rows.length + ' ebooks (' + imp.locationLabel + ')', function (data) {
      rows.forEach(function (r) {
        if (r.kind === 'new') {
          var b = {};
          Object.keys(r.cand).forEach(function (k) {
            if (k.charAt(0) !== '_') b[k] = clone(r.cand[k]);
          });
          b._isNew = true;
          if (r._coverPath) b.cover = r._coverPath;
          r.cand.id = upsertBook(data, b);
        } else {
          var x = data.books.find(function (y) { return +y.id === +r.dupEbook.id; });
          if (!x) return;
          x.locations = x.locations || (x.location ? [x.location] : []);
          r.cand.locations.forEach(function (l) {
            if (x.locations.indexOf(l) < 0) x.locations.push(l);
          });
          var fmts = (x.format || '').split('/').filter(Boolean);
          (r.cand.format || '').split('/').filter(Boolean).forEach(function (f) {
            if (fmts.indexOf(f) < 0) fmts.push(f);
          });
          x.format = fmts.join('/');
          if (!x.cover && r._coverPath) x.cover = r._coverPath;
          if (!x.isbn && r.cand.isbn) x.isbn = r.cand.isbn;
          x.remark = mergeRemark(x.remark, r.cand.remark); // KFX 撞上已有电子书，ASIN 也记进去
          x.updatedAt = nowIso();
        }
      });
    });
  }).then(function () {
    var nNew = rows.filter(function (r) { return r.kind === 'new'; }).length;
    state.tab = 'ebook';
    go({ name: 'home' });
    toast('导入完成：新增 ' + nNew + ' 本，合并位置 ' + (rows.length - nNew) + ' 本' +
      (failures.length ? '；' + failures.length + ' 张封面没传上（' + failures[0] + '…）' : '') +
      '。网站约几分钟更新，当前页面已是最新。', 9000);
  }).catch(function (e) {
    btn.disabled = false;
    box.innerHTML = '<p class="small err">写回失败：' + esc(e.message) +
      '。已上传的封面留在仓库里不碍事；预览还在，修好网络/令牌后再点确认（封面会换名重传，不覆盖）。</p>';
  });
}

/* ============================ 启动 ============================ */
document.getElementById('brand').onclick = function () { go({ name: 'home' }); };
document.getElementById('btn-notes').onclick = function () { if (state.data) go({ name: 'notes' }); };
document.getElementById('btn-settings').onclick = function () { if (state.data) go({ name: 'settings' }); };
loadData().then(render).catch(function (e) {
  app.innerHTML = '<div class="card"><h1>书架加载失败</h1><p>' + esc(e.message) + '</p>' +
    '<p class="small muted">刚部署时 data.json 可能还没到；等几分钟刷新。国内网络打开 github.io 偶尔慢，重试一次。</p>' +
    '<button class="btn primary" onclick="location.reload()">刷新重试</button></div>';
});
})(typeof window !== 'undefined' ? window : globalThis);
