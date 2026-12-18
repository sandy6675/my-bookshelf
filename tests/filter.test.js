'use strict';
/* 分类筛选自测： node --test tests/filter.test.js
 * 计数按 2026-12-18 classification-draft.json 灌入的 166 本真实数据核；
 * 书架以后增书，真实计数那几条要跟着改，逻辑条目用 fixtures 不受影响。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../app.js');
const books = require('../data.json').books;
const F = patch => Object.assign(C.emptyFilters(), patch || {});
const n = f => C.filterBooks(books, f).length;

test('真实数据：166 本全有分类，维度计数对草稿', () => {
  assert.equal(books.length, 166);
  assert.ok(books.every(b => b.category && b.nationality && b.era && Array.isArray(b.tags) && Array.isArray(b.readers)));
  assert.equal(C.facetCounts(books, F(), 'nationality')['法国'], 19);
  assert.equal(C.facetCounts(books, F(), 'nationality')['中国'], 49);
  assert.equal(C.facetCounts(books, F(), 'era')['19世纪'], 45);
  assert.equal(C.facetCounts(books, F(), 'category')['外国文学'], 85);
  assert.equal(C.facetCounts(books, F(), 'tags')['小说'], 73);
});

test('真实组合：法国+19世纪+小说=11，俄国+19世纪=13', () => {
  assert.equal(n(F({ nationality: ['法国'], era: ['19世纪'], tags: ['小说'] })), 11);
  assert.equal(n(F({ nationality: ['俄国'], era: ['19世纪'] })), 13);
  // 同维度或、跨维度与
  assert.equal(n(F({ nationality: ['法国', '俄国'], era: ['19世纪'] })),
    n(F({ nationality: ['法国'], era: ['19世纪'] })) + 13);
});

test('预设与中国/外国', () => {
  assert.equal(n(F({ preset: 'son' })), 22);
  assert.equal(n(F({ preset: 'daughter' })), 30);
  assert.equal(n(F({ preset: 'dk' })), 5);
  assert.equal(n(F({ preset: 'jianshang' })), 10);
  assert.equal(n(F({ preset: 'toscan' })), 12); // 版本待确认 11 + 红楼梦无封面
  assert.equal(n(F({ origin: '中国' })), 49);
  assert.equal(n(F({ origin: '外国' })), 117);
});

test('计数随已选重算：选了法国，年代面板只剩法国分布且无空标签可点', () => {
  const counts = C.facetCounts(books, F({ nationality: ['法国'] }), 'era');
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), 19);
  assert.ok(Object.values(counts).every(c => c > 0));
  // 本维度计数除本维度：法国已选时俄国计数还在，可多选
  assert.equal(C.facetCounts(books, F({ nationality: ['法国'] }), 'nationality')['俄国'], 18);
});

test('排序与分组：年代古→今古代在前、今→古 21世纪在前，国籍中国在前', () => {
  const asc = C.groupBooks(C.sortBooks(books, 'eraAsc'), 'eraAsc');
  assert.equal(asc[0].label, '古代（1500前）');
  assert.equal(asc[asc.length - 1].label, '跨年代选本');
  assert.equal(asc.reduce((s, g) => s + g.books.length, 0), 166);
  const desc = C.groupBooks(C.sortBooks(books, 'eraDesc'), 'eraDesc');
  assert.equal(desc[0].label, '21世纪');
  const nat = C.groupBooks(C.sortBooks(books, 'nationality'), 'nationality');
  assert.equal(nat[0].label, '中国');
  assert.equal(nat[0].books.length, 49);
  assert.equal(C.groupBooks(books, 'recent'), null);
  const recent = C.sortBooks(books, 'recent');
  assert.ok(recent[0].purchaseDate >= recent[recent.length - 1].purchaseDate);
});

test('未标新书进待分类/未标，待扫码认无封面', () => {
  const fresh = [{ id: 999, title: '新书', type: 'physical', cover: '', coverUrl: '' }];
  assert.equal(C.filterBooks(fresh, F({ category: ['待分类'] })).length, 1);
  assert.equal(C.filterBooks(fresh, F({ nationality: ['未标'] })).length, 1);
  assert.equal(C.filterBooks(fresh, F({ preset: 'toscan' })).length, 1);
  assert.equal(C.filterBooks(fresh, F({ origin: '外国' })).length, 0);
});
