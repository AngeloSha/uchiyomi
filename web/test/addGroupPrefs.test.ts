// Prefer and Block in the add dialog (#531): the rules, and that the choice
// rides on the add for an admin only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { addPrefsBody, fitsPrefs, NO_GROUP_PREFS, rankOf, toggleBlock, togglePrefer } from '../lib/addGroupPrefs';

test('preferring ranks groups in tap order, and a second tap drops one', () => {
  let p = togglePrefer(NO_GROUP_PREFS, 'Beta');
  p = togglePrefer(p, 'Alpha');
  assert.deepEqual(p.priority, ['Beta', 'Alpha']);
  assert.equal(rankOf(p, 'alpha'), 1, 'matched as the server matches, case folded');
  assert.deepEqual(togglePrefer(p, 'Beta').priority, ['Alpha']);
});

test('a group is never both preferred and blocked', () => {
  const blocked = toggleBlock(togglePrefer(NO_GROUP_PREFS, 'Alpha'), 'Alpha');
  assert.deepEqual(blocked, { priority: [], blocked: ['Alpha'] }, 'blocking un-ranks');
  assert.deepEqual(togglePrefer(blocked, 'Alpha'), { priority: ['Alpha'], blocked: [] }, 'preferring unblocks');
  assert.deepEqual(toggleBlock(blocked, 'Alpha'), NO_GROUP_PREFS, 'a second tap unblocks');
});

test('no choice sends nothing, so the series inherits the server\'s', () => {
  assert.deepEqual(addPrefsBody(NO_GROUP_PREFS), {});
  assert.deepEqual(addPrefsBody({ priority: ['Beta'], blocked: ['Alpha'] }),
    { scanlatorPrefs: { priority: ['Beta'], blocked: ['Alpha'], patienceDays: null } });
});

test('a name the server would refuse gets no chips, so it cannot fail the add', () => {
  assert.equal(fitsPrefs('Beta'), true);
  assert.equal(fitsPrefs('x'.repeat(80)), true);
  assert.equal(fitsPrefs('x'.repeat(81)), false, 'prefsSchema caps a group name at 80');
  assert.equal(fitsPrefs('   '), false);
});

test('the dialog shows the controls and sends the choice only for an admin', () => {
  const src = readFileSync(join(__dirname, '..', 'components', 'AddSeriesDialog.tsx'), 'utf8');
  assert.match(src, /const prefsBody = mayFollow \? addPrefsBody\(groupPrefs\) : \{\};/, 'only an admin sends a choice');
  assert.match(src, /json: \{[\s\S]*?\.\.\.prefsBody,[\s\S]*?\}/, 'the add body carries the choice');
  assert.match(src, /\{mayFollow && fitsPrefs\(g\.name\) && \(\s*<span[^>]*data-add-group-prefs/, 'the chips are an admin\'s');
  assert.match(src, /groupPrefsFor\?\.key === pickKey/, 'held per pick, so Change starts from none');
});

test('a server-wide block reads as the series page reads it, and cannot be preferred', () => {
  const src = readFileSync(join(__dirname, '..', 'components', 'AddSeriesDialog.tsx'), 'utf8');
  assert.match(src, /const serverBlocked = hasGroup\(detail\.blockedOnServer \?\? \[\], g\.name\);/);
  assert.match(src, /disabled=\{adding \|\| serverBlocked\}/, 'Prefer is off for a group blocked on the server');
  assert.match(src, /\{serverBlocked\s*\? <span[^>]*>\{tr\('blocked on server'\)\}/, 'said, in place of Block');
});

test('an add that found the series already here says its preferences stay where they are', () => {
  const src = readFileSync(join(__dirname, '..', 'components', 'AddSeriesDialog.tsx'), 'utf8');
  assert.match(src, /\{sentPrefs && !fresh && done\.chapters === 0 && \(\s*<p[^>]*data-prefs-kept/);
});
