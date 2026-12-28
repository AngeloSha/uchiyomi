// What Home shows, by query key: the rails (/api/home) and the four that ask for themselves (app/page.tsx) -- the banner
// at the top, For you, the household's top 10 and Because you read. Those four are kept for five to ten minutes, so a
// change to WHICH series may be shown has to name them too. Naming ['home'] alone took a series just rated 18+ off every
// rail and left it in the banner until the ten minutes were up (discussion #542, Kedryn); a series removed, moved to
// another library or made private stayed there the same way.
export const HOME_KEYS = [['home'], ['featured'], ['foryou'], ['trending'], ['because']];
