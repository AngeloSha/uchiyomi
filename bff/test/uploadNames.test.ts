import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ||= 'test-secret-at-least-16-chars';

test('long release names retain their archive extension when shortened for storage', async () => {
  const { uploadName } = await import('../src/routes/upload');
  for (const ext of ['zip', 'ZIP', 'cbz', 'cbr', 'rar', 'pdf', 'epub']) {
    const raw = `[Group] ${'Title '.repeat(28)}(English) [Digital].${ext}`;
    const name = uploadName(raw);
    assert.ok(name, raw);
    assert.ok(name.endsWith(`.${ext}`), name);
    assert.ok(name.length <= 150, name);
  }
  assert.equal(uploadName('Chapter.zip.exe'), null);
  assert.equal(uploadName('../../Chapter (1) [Group].zip'), '_.._Chapter (1) [Group].zip');
});

test('ZIP uploads read literal punctuation in archive, series and image names', async () => {
  const { uploadName } = await import('../src/routes/upload');
  const { cbzPages, cbzEntry } = await import('../src/lib/library');
  const AdmZip = (await import('adm-zip')).default;
  const sharp = (await import('sharp')).default;
  const page = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#fff' } }).png().toBuffer();
  const entry = '[Group] (English)/001 [彩色] (page).png';
  const zip = new AdmZip();
  zip.addFile(entry, page);
  const root = await mkdtemp(join(tmpdir(), 'upload-names-'));
  try {
    const folder = join(root, 'Series [Group] (English)');
    await mkdir(folder);
    for (const raw of ['[Group] Chapter 1 (English).zip', "Chapter 2 [彩色] (100%) # & + '!.ZIP",
      `[Group] ${'Title '.repeat(28)}(English) [Digital].zip`]) {
      const name = uploadName(raw);
      assert.ok(name, raw);
      if (raw.length <= 150) assert.equal(name, raw);
      // Uploads validate a temporary path using the eventual filename for format detection.
      const path = join(folder, name + '.tmp.012345');
      await writeFile(path, zip.toBuffer());
      assert.deepEqual(await cbzPages(path, name), [entry]);
      assert.deepEqual(await cbzEntry(path, entry, name), page);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
