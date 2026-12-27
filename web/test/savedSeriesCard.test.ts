import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeviceCover } from '../components/DeviceCover';
import { img } from '../lib/api';
import { SavedSeriesCard } from '../components/cards';
import { deviceSeries } from '../lib/deviceLibrary';
import { deviceLibraryHref } from '../lib/libraryView';
import { LIBRARY_LAYOUTS } from '../lib/libraryLayout';

(globalThis as { React?: unknown }).React = React;

test('saved series use Library progress and badges without an online menu or cover request', () => {
  const [series] = deviceSeries([1, 2].map(n => ({
    key: 'reader:' + n, userId: 'reader', bookId: String(n), seriesId: 'local', seriesTitle: 'Walk Tale',
    title: 'Chapter ' + n, number: String(n), pageCount: 1, totalBytes: 80, savedAt: 1,
    pages: [{ number: 1, width: 200, height: 300 }], lastCompleted: n === 1,
  })), 'reader', true);

  for (const layout of LIBRARY_LAYOUTS) {
    // No auth or query provider. A server menu would require both.
    const html = renderToStaticMarkup(React.createElement(SavedSeriesCard, {
      series, layout, href: deviceLibraryHref(series.id), note: '2 chapters',
      cover: React.createElement('img', { src: 'blob:local-cover', alt: '' }),
    }));
    assert.match(html, /data-device-series="local"[^>]*><a [^>]*href="\/series\/?\?id=local&amp;device=1"/);
    assert.match(html, /src="blob:local-cover"/);
    assert.doesNotMatch(html, /data-card-more|\/img\/series\/|\/api\/series\//);
    assert.match(html, />Walk Tale</);
    assert.match(html, />2 chapters</);
    assert.match(html, /data-unread="1"/);
    if (layout === 'list') assert.match(html, /data-row-progress[^>]*>1 \/ 2</);
    else assert.match(html, /data-read-progress="50"/);
  }
});

test('online device cards use the same thumbnail as Library even with a damaged saved cover', () => {
  const chapter = { key: 'reader:1', userId: 'reader', bookId: '1', seriesId: 'local', seriesTitle: 'Series',
    title: 'Chapter 1', number: '1', pageCount: 1, totalBytes: 80, savedAt: 1, pages: [],
    cover: new Blob(['damaged'], { type: 'image/jpeg' }) };
  const render = (online: boolean) => renderToStaticMarkup(React.createElement(DeviceCover,
    { chapter, online, eager: true, className: 'h-full w-full' }));
  const html = render(true);
  assert.ok(html.includes('src="' + img.seriesThumb(chapter.seriesId) + '"'));
  assert.match(html, /loading="eager"/);
  assert.doesNotMatch(render(false), /\/img\/series\//);
});
