'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

process.env.BILIDOWN_DATA_DIR = process.env.BILIDOWN_DATA_DIR || path.join(__dirname, '..', 'data');

const { Library, parseName, cleanTitle, idOf, isInside } = require('../src/main/library');
const { isTopOf } = require('../src/main/bilibili');

test('parseName 识别稿件 ID 与标题', () => {
  assert.deepEqual(parseName('7585769948145290536_你好世界.mp4'), { id: '7585769948145290536', title: '你好世界' });
  assert.deepEqual(parseName('7585769948145290536.mp4'), { id: '7585769948145290536', title: '' });
  assert.deepEqual(parseName('随手拍.mp4'), { id: '', title: '随手拍' });
});

test('cleanTitle 去掉纯数字前缀', () => {
  assert.equal(cleanTitle('7585769948145290536_标题'), '标题');
  assert.equal(cleanTitle('7585769948145290536'), '7585769948145290536');
});

test('isTopOf 兼容多种置顶字段', () => {
  assert.equal(isTopOf({ is_top: 1 }), 1);
  assert.equal(isTopOf({ is_top: '1' }), 1);
  assert.equal(isTopOf({ is_top_aweme: true }), 1);
  assert.equal(isTopOf({ isTop: 1 }), 1);
  assert.equal(isTopOf({ label_text: '置顶' }), 1);
  assert.equal(isTopOf({ is_top: 0 }), 0);
  assert.equal(isTopOf(null), 0);
});

test('idOf 稳定且 16 位', () => {
  assert.equal(idOf('author:abc'), idOf('author:abc'));
  assert.equal(idOf('author:abc').length, 16);
});

test('isInside 防越界', () => {
  assert.equal(isInside('F:\\root', 'F:\\root\\a\\b.mp4'), true);
  assert.equal(isInside('F:\\root', 'F:\\other\\b.mp4'), false);
});

test('标题中的控制字符不能进入文件名', () => {
  const title = '好不容易逛个超市，跳个舞吧！\bRing Ring Ring 听到你说嗨！';
  const base = Library.fileBase({ desc: title, createTime: 0 }, 'BV1fv411A7FR', { descLen: 88 });
  const safe = Library.safeName(title);
  assert.equal(/[\x00-\x1f\x7f]/.test(base), false);
  assert.equal(/[\x00-\x1f\x7f]/.test(safe), false);
  assert.equal(base, 'BV1fv411A7FR_好不容易逛个超市，跳个舞吧！ Ring Ring Ring 听到你说嗨！');
});
