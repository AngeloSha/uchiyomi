/**
 * Admin → Art's picker, after a change it made (app/admin/page.tsx ArtReview).
 *
 * The gallery shows one chip's series a page at a time (#471), so a change can take the series out of what is on screen:
 * a banner chosen under Missing banner, or Use the first page under Missing cover. The gallery then has no row for it,
 * and the picker fell back to the row as it was when it opened -- no Reset for the art just set, Use the first page
 * still offered after it was used. What each change sets is known without asking, the way PUT
 * /api/admin/series/:id/art stores it (series_overrides): this is that, for the row the picker holds.
 */
export type ArtChange = 'banner' | 'cover' | 'first_page' | 'reset_banner' | 'reset_cover';

interface ArtFlags { override_banner: boolean; override_cover: boolean; first_page?: boolean }

export function afterArtChange<R extends ArtFlags>(row: R, change: ArtChange): R {
  switch (change) {
    case 'banner': return { ...row, override_banner: true };
    case 'reset_banner': return { ...row, override_banner: false };
    // A link chosen as the cover replaces the first page, if that was the cover.
    case 'cover': return { ...row, override_cover: true, first_page: false };
    case 'first_page': return { ...row, override_cover: true, first_page: true };
    case 'reset_cover': return { ...row, override_cover: false, first_page: false };
  }
}
