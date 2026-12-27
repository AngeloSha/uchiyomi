// The two names a downloaded chapter can have (lib/chapterFile.ts, #492): which are ours, and what turns into what.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chapterFileNames, isOwnChapterFile, ownFileTitle, padNumber, renamedTo } from '../src/lib/chapterFile';
import { chapterFromName } from '../src/lib/naming';

test('the number is padded to four digits, and nothing else about it changes', () => {
  const cases: Array<[string, string]> = [['0', '0000'], ['5', '0005'], ['84.3', '0084.3'], ['84.29999999999998', '0084.29999999999998'],
    ['999', '0999'], ['1000', '1000'], ['12345', '12345'], ['-1', '-1']];
  for (const [n, out] of cases) assert.equal(padNumber(n), out);
});

test('both names are ours whatever the switch says, and no other', () => {
  assert.deepEqual(chapterFileNames('Src/T', 5), ['Src/T/Chapter 5.cbz', 'Src/T/Chapter 0005.cbz']);
  for (const f of ['Src/T/Chapter 5.cbz', 'Src/T/Chapter 0005.cbz']) assert.ok(isOwnChapterFile(f, 'Src/T', 5), f);
  for (const f of ['Src/T/Chapter 005.cbz', 'Src/T/Chapter 5.cbr', 'Src/T/Ch 5.cbz', 'Src/U/Chapter 5.cbz', 'Src/T/Chapter 0050.cbz']) {
    assert.ok(!isOwnChapterFile(f, 'Src/T', 5), f);
  }
});

test('names sort by their letters once padded, and read back as the same number', () => {
  const nums = [0, 1, 2, 9, 9.5, 10, 11, 84.3, 100, 999, 1000, 3843];
  const names = nums.map((n) => renamedTo(`Chapter ${n}.cbz`, true) ?? `Chapter ${n}.cbz`);
  const stems = names.map((f) => f.replace(/\.cbz$/, ''));
  assert.deepEqual([...stems].sort(), stems);
  names.forEach((f, i) => assert.equal(chapterFromName(f).number, nums[i], f));
});

test('off puts back exactly what on took away', () => {
  for (const f of ['Chapter 0.cbz', 'Chapter 5.cbz', 'Chapter 84.3.cbz', 'Chapter 999.cbz']) {
    const on = renamedTo(f, true)!;
    assert.notEqual(on, f);
    assert.equal(renamedTo(on, true), null);
    assert.equal(renamedTo(on, false), f);
    assert.equal(renamedTo(f, false), null);
  }
  // Not the downloader's: left alone both ways.
  for (const f of ['Chapter 1000.cbz', 'Chapter -1.cbz', 'Chapter 005.cbz', 'Chapter 5 (2).cbz', 'Chapter 5.cbr', 'Ch. 5.cbz', 'Chapter 5 - Name.cbz']) {
    assert.equal(renamedTo(f, true), null, f);
    assert.equal(renamedTo(f, false), null, f);
  }
});

test('readers go on seeing Chapter 5', () => {
  assert.equal(ownFileTitle('Chapter 0005'), 'Chapter 5');
  assert.equal(ownFileTitle('Chapter 0084.3'), 'Chapter 84.3');
  for (const t of ['Chapter 5', 'Chapter 1000', 'Chapter 005', 'Chapter 0005 - Name']) assert.equal(ownFileTitle(t), t);
});
