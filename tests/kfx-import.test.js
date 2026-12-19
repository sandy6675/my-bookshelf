'use strict';
/* Kindle KFX 导入自测： node --test tests/kfx-import.test.js
 * KFX 是加密容器，只认文件名（书名+ASIN），不读不解密内容。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../app.js');

test('真实文件名：书名连丛书括号保留，ASIN 拆出来', () => {
  assert.deepEqual(
    C.parseKfxFilename('八十天环游地球(译文名著精选)_B0099MTWJK.kfx'),
    { title: '八十天环游地球(译文名著精选)', asin: 'B0099MTWJK' });
  assert.deepEqual(C.parseKfxFilename('三体_B00AA4WK9E.KFX'),
    { title: '三体', asin: 'B00AA4WK9E' });
  // 老书 ASIN 可能是 ISBN-10 式
  assert.deepEqual(C.parseKfxFilename('某书_751421975X.kfx'),
    { title: '某书', asin: '751421975X' });
});

test('认不出 ASIN 时整名当书名，不误拆标题里的数字', () => {
  assert.deepEqual(C.parseKfxFilename('我自己转的书.kfx'), { title: '我自己转的书', asin: '' });
  assert.equal(C.parseKfxFilename('1984.kfx').asin, '');
  assert.equal(C.parseKfxFilename('2001太空漫游.kfx').title, '2001太空漫游');
});

test('.sdr 附属忽略，KFX 本体认', () => {
  assert.ok(C.isImportableBookFile('八十天环游地球(译文名著精选)_B0099MTWJK.kfx',
    'documents/八十天环游地球(译文名著精选)_B0099MTWJK.kfx'));
  assert.ok(!C.isImportableBookFile('八十天环游地球(译文名著精选)_B0099MTWJK.sdr',
    'documents/八十天环游地球(译文名著精选)_B0099MTWJK.sdr'));
  // .sdr 文件夹内部的东西一律不算书，哪怕扩展名像书
  assert.ok(!C.isImportableBookFile('x.kfx', 'documents/某书_B0099MTWJK.sdr/x.kfx'));
  assert.ok(!C.isImportableBookFile('EndActions.data', 'documents/某书.sdr/EndActions.data'));
  assert.ok(C.isImportableBookFile('a.epub', 'books/a.epub'));
  assert.ok(!C.isImportableBookFile('a.kfx-journal', 'documents/a.kfx-journal'));
});

test('去重按书名：KFX 撞同批 EPUB 合并，ASIN 备注不丢', () => {
  const merged = C.mergeBatch([
    { type: 'ebook', title: '八十天环游地球(译文名著精选)', author: '', format: 'KFX',
      locations: ['Kindle · documents/x.kfx'], remark: 'Kindle ASIN：B0099MTWJK',
      pendingEnrichment: true, _files: 1 },
    { type: 'ebook', title: '八十天环游地球(译文名著精选)', author: '儒勒·凡尔纳', format: 'EPUB',
      locations: ['电脑 · x.epub'], remark: '', isbn: '', pendingEnrichment: true, _files: 1 }
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].format, 'KFX/EPUB');
  assert.equal(merged[0].remark, 'Kindle ASIN：B0099MTWJK');
  assert.equal(merged[0].author, '儒勒·凡尔纳');
  // 架上已有电子书（无作者的 KFX 按纯书名命中）
  const rows = C.classifyImport(
    [{ type: 'ebook', title: '八十天环游地球(译文名著精选)', author: '', format: 'KFX' }],
    [{ id: 9, type: 'ebook', title: '八十天环游地球(译文名著精选)', author: '儒勒·凡尔纳' }]);
  assert.equal(rows[0].kind, 'dup-ebook');
});

test('备注合并不重复', () => {
  assert.equal(C.mergeRemark('', 'Kindle ASIN：B0099MTWJK'), 'Kindle ASIN：B0099MTWJK');
  assert.equal(C.mergeRemark('Kindle ASIN：B0099MTWJK', 'Kindle ASIN：B0099MTWJK'), 'Kindle ASIN：B0099MTWJK');
  assert.equal(C.mergeRemark('旧备注', 'Kindle ASIN：B0099MTWJK'), '旧备注；Kindle ASIN：B0099MTWJK');
});
