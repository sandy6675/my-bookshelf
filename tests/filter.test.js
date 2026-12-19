'use strict';
/* 分类筛选自测： node --test tests/filter.test.js
 * 计数按 2026-12-18 classification-draft.json 灌入的 166 本真实数据核；
 * 书架以后增书，真实计数那几条要跟着改，逻辑条目用 fixtures 不受影响。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../app.js');
const books = require('../data.json').books.filter(b => b.type === 'physical'); // 真实计数按实体书166本，电子书另有条目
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

test('作者归一：去标记/译者、异写合并、合著拆开、不误合并', () => {
  const a = s => C.normalizedAuthors({ author: s });
  assert.deepEqual(a('[法] 巴尔扎克 著，傅雷 译'), ['巴尔扎克']);
  assert.deepEqual(a('查尔斯·狄更斯 著，宋兆霖 译'), ['狄更斯']);
  assert.deepEqual(a('托尔斯泰列夫'), ['托尔斯泰']);
  assert.deepEqual(a('列夫·尼古拉耶维奇·托尔斯泰 著，臧仲伦 / 张耳 / 靳戈 译'), ['托尔斯泰']);
  assert.deepEqual(a('Gerald Durrell 著，唐嘉慧 译'), ['杰拉尔德·达雷尔']);
  assert.deepEqual(a('英国DK公司 编；王敏洁 / 朱坤 译'), ['DK']);
  assert.deepEqual(a('[英]DK出版社 著；康婧 译'), ['DK']);
  assert.deepEqual(a('（清）吴敬梓'), ['吴敬梓']);
  assert.deepEqual(a('拜伦/雪莱/济慈 著，穆旦 译'), ['拜伦', '雪莱', '济慈']);
  assert.deepEqual(a('施耐庵、罗贯中'), ['施耐庵', '罗贯中']);
  assert.deepEqual(a('小仲马'), ['小仲马']);          // 不并进大仲马
  assert.deepEqual(a('村上龙'), ['村上龙']);          // 不并进村上春树
  assert.deepEqual(a('夏洛蒂·勃朗特'), ['夏洛蒂·勃朗特']);
  assert.deepEqual(a('Franz Kafka, 卡夫卡'), ['卡夫卡']); // 中英双写同一人，只算一次
  assert.deepEqual(a('伍绮诗, Celeste Ng'), ['伍绮诗']);
  assert.equal(a('Tolstoy, Leo').length, 1);           // 纯拉丁姓,名不拆成两人
  assert.deepEqual(a('Adkins'), ['Adkins']);           // 含 dk 字母不是 DK
  assert.deepEqual(a(''), []);
  assert.deepEqual(C.normalizedAuthors({ author: '上海图书馆', authorKey: '拉封丹' }), ['拉封丹']);
});

test('真实数据：2 本及以上作者名单与计数（166 本口径）', () => {
  const list = C.authorsAtLeast(books, 2);
  const by = Object.fromEntries(list.map(x => [x.name, x.count]));
  assert.equal(list.length, 26);
  assert.equal(by['村上春树'], 7);
  assert.equal(by['王小波'], 6);
  assert.equal(by['狄更斯'], 4);
  assert.equal(by['陀思妥耶夫斯基'], 4);
  assert.equal(by['DK'], 4); // DK科学历史作者是罗伯特·温斯顿，不算 DK
  assert.equal(by['屠格涅夫'], 3);
  assert.equal(by['刘慈欣'], 3);
  assert.equal(by['黑柳彻子'], 3);
  assert.equal(by['奥尔罕·帕慕克'], 3);
  assert.equal(by['罗贯中'], 2); // 水浒合著 + 三国
  assert.equal(by['杰拉尔德·达雷尔'], 2);
  assert.ok(list.every(x => x.count >= 2));
  // 译者不进名单；傅雷只有自著 1 本
  for (const t of ['穆旦', '林少华', '施小炜', '丰子恺', '傅雷', '巴金']) assert.ok(!(t in by), t);
});

test('作者筛选可组合：同维度或、跨维度与、计数随其他条件重算', () => {
  assert.equal(n(F({ author: ['村上春树'] })), 7);
  assert.equal(n(F({ author: ['村上春树', '王小波'] })), 13);
  assert.equal(n(F({ author: ['狄更斯'], era: ['19世纪'] })), 4);
  assert.equal(n(F({ author: ['莫泊桑'], nationality: ['法国'] })), 2);
  assert.equal(C.facetCounts(books, F({ nationality: ['法国'] }), 'author')['狄更斯'] || 0, 0);
  assert.equal(C.facetCounts(books, F({ author: ['村上春树'] }), 'author')['王小波'], 6); // 除本维度，可多选
  assert.ok(C.filtersActive(F({ author: ['王小波'] })));
});

test('电子书同样支持作者归一与 2 本门槛', () => {
  const ebooks = [
    { id: 1, type: 'ebook', title: 'A', author: 'Ken Follett' },
    { id: 2, type: 'ebook', title: 'B', author: '肯·福莱特 著，某人 译' },
    { id: 3, type: 'ebook', title: 'C', author: '只此一本' }
  ];
  assert.deepEqual(C.authorsAtLeast(ebooks, 2), [{ name: '肯·福莱特', count: 2 }]);
  assert.equal(C.filterBooks(ebooks, F({ author: ['肯·福莱特'] })).length, 2);
});
