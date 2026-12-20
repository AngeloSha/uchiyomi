import { api, getCurrentUser } from './api';
import { downloadChapter, isDownloaded, listDownloads } from './downloads';
import { reservedOfflineBookIds } from './offlineJobs';
import { serverReachableHint } from './desktop';

let running = false;

/** Keep the latest N unread chapters of favorites downloaded. Runs foreground/online. */
export async function runSmartOffline(perSeries: number, onProgress?: (done: number, total: number) => void): Promise<number> {
  const actor = getCurrentUser();
  if (!actor) return 0;
  if (running || typeof navigator === 'undefined' || !serverReachableHint()) return 0;
  running = true;
  try {
    const plan = await api<{ content: { bookId: string; seriesId: string }[] }>('/api/offline/plan?perSeries=' + perSeries, { expectedOwnerId: actor });
    if (getCurrentUser() !== actor) return 0;
    // The queue's own database failing (private browsing, a blocked upgrade) means nothing can be queued in it, so
    // nothing is reserved; it must not stop the favourites' sync, which used to run without it.
    const reservations = () => reservedOfflineBookIds(actor).catch((): ReadonlySet<string> => new Set());
    const reserved = await reservations();
    const have = new Set((await listDownloads(actor)).map((c) => c.bookId));
    if (getCurrentUser() !== actor) return 0;
    const todo = plan.content.filter(p => !have.has(p.bookId) && !reserved.has(p.bookId));
    let done = 0, total = todo.length;
    for (const p of todo) {
      try {
        // A manual batch can start or finish while earlier chapters in the plan are saving.
        if (await isDownloaded(p.bookId, actor) || (await reservations()).has(p.bookId)) {
          total--;
        } else {
          await downloadChapter(p.bookId, undefined, actor, { ifMissing: true });
          if (getCurrentUser() !== actor) break;
          done++;
        }
        onProgress?.(done, total);
      } catch {
        break; // quota or network — stop quietly
      }
    }
    return done;
  } catch {
    return 0;
  } finally {
    running = false;
  }
}
