// The add dialog's Prefer and Block, sent with the add (#531). Same rules as
// the Sources & translations sheet: preferring unblocks, blocking un-ranks,
// since a group in both lists is blocked (the server takes the union).
import { hasGroup, normGroup, withoutGroup } from './scanlators';

export { hasGroup };

export interface AddGroupPrefs { priority: string[]; blocked: string[] }
export const NO_GROUP_PREFS: AddGroupPrefs = { priority: [], blocked: [] };

/** A name prefsSchema takes (1 to 80 chars); another would 400 the whole add. */
export const fitsPrefs = (name: string): boolean => { const n = name.trim().length; return n > 0 && n <= 80; };

/** The group's place in the ranking, -1 when unranked. */
export const rankOf = (p: AddGroupPrefs, name: string): number => {
  const k = normGroup(name);
  return p.priority.findIndex((g) => normGroup(g) === k);
};

/** Prefer a group, after the ones already preferred; again drops it from the ranking. */
export const togglePrefer = (p: AddGroupPrefs, name: string): AddGroupPrefs => rankOf(p, name) >= 0
  ? { ...p, priority: withoutGroup(p.priority, name) }
  : { priority: [...p.priority, name], blocked: withoutGroup(p.blocked, name) };

/** Block a group, or unblock it. */
export const toggleBlock = (p: AddGroupPrefs, name: string): AddGroupPrefs => hasGroup(p.blocked, name)
  ? { ...p, blocked: withoutGroup(p.blocked, name) }
  : { blocked: [...p.blocked, name], priority: withoutGroup(p.priority, name) };

/** What rides on POST /api/sources/add: nothing for no choice, so the series inherits the server's. */
export const addPrefsBody = (p: AddGroupPrefs) => p.priority.length || p.blocked.length
  ? { scanlatorPrefs: { priority: p.priority, blocked: p.blocked, patienceDays: null } } : {};
