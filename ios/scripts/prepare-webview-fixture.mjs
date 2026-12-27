// Exercise the production download store and queue in WebKit. Test resources only.
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
const require = createRequire(new URL('../../web/package.json', import.meta.url));
const { build } = require('esbuild');
const directory = new URL('../build/WebViewFixtures/', import.meta.url);
await mkdir(directory, { recursive: true });
const result = await build({
  stdin: {
    contents: `import * as downloads from './lib/downloads';
      import { setCurrentUser } from './lib/api';
      import { queueOfflineChapters } from './lib/offlineJobs';
      import { openDB } from 'idb';
      async function queueTransfer(owner, series, title, book) {
        setCurrentUser(owner);
        await queueOfflineChapters(owner, series, title, [book]);
        const db = await openDB('uchiyomi-offline-jobs');
        try {
          const [job] = await db.getAllFromIndex('jobs', 'owner', owner);
          return job?.foreground === false ? job.chapters[0].handle : null;
        } finally { db.close(); }
      }
      window.uchiyomiDownloadFixture = { ...downloads, setCurrentUser, queueTransfer };`,
    resolveDir: new URL('../../web/', import.meta.url).pathname,
  },
  bundle: true, write: false, platform: 'browser', format: 'iife', target: 'safari17',
});
await writeFile(new URL('downloads.js', directory), result.outputFiles[0].contents);
