'use client';
// A source's own settings (#116): for an extension, the preference screen Mihon shows; for a source pack, the
// declarations the pack ships (bff lib/sources/preferences.ts). The body is a section of an extension source's sheet
// in Admin → Sources (v0.54.0; the extension's sheet in Admin → Extensions in v0.53.0), which the deep link
// `?tab=Sources&settings=<source id>` opens on its settings -- the add dialog, the series page and Health use it -- and
// a sheet of its own for a source that link names and the sources list does not hold. A pack's body is a section of
// its own source sheet (components/SourceSheet.tsx): a pack has no engine, so its values are the server's
// (`source_settings`), and one left unset falls back to the pack's environment or `.uchi.env`.
//
// Issue #116 is why it exists: the Webtoons extension numbers posts by the episode in their titles, so Istrevelia's
// 226 posts land on 13 numbers, and its own "Use sequential chapter numbering" switch -- the fix the reporter
// needed -- had no way in from Uchiyomi.
//
// ⚠️ A NUMBERING SETTING RENAMES A LIBRARY. Changing it moves the source's numbers under every series that uses
// them, so each of those series is queued for a renumbering an admin reviews on its series page. The sheet says so
// in the setting's own row, and asks again before sending when there is a series to renumber. The second word is
// asked INSIDE the sheet, not with ConfirmDialog: a Modal is z-50 and a Sheet z-60 in the same stacking context,
// so a confirm opened over this sheet would paint underneath its backdrop and could not be tapped.
//
// Every write names the setting's key, never a position (lib/sourcePrefs.ts): the server finds the position again
// at the moment of writing, because an extension update can move it.
//
// ⚠️ PORTALLED TO <body>. A `.card` blurs its backdrop, and a `backdrop-filter` makes an element the containing block
// of its `fixed` descendants: a Sheet rendered inside one covered the card instead of the screen -- the admin header
// and tabs showed through above it, undimmed, at 390 px.
//
// ⚠️ "WHICH LANGUAGE" IS NOT "WHICH LANGUAGES ARE ON". An extension with several sources keeps settings per source, so
// the sheet asks which language's settings to show -- and a select labelled "Source" beside an extension's languages
// read as choosing the language it reads in (#121). It says "Settings for" now, names the languages, and says that
// each keeps its own settings; switching languages on and off is the extension sheet's Languages section.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { t as tr } from '@/lib/i18n';
import { Sheet } from '@/components/ui';
import { Switch } from '@/components/Switch';
import { useToast } from '@/components/Toast';
import { errorNoticeOf } from '@/components/ConfirmDialog';
import {
  needsRenumberConfirm, prefControl, prefErrorText, prefWords, toggleChoice,
  type PrefsKind, type PrefValue, type PrefWriteAnswer, type SourcePref, type SourcePrefsAnswer,
} from '@/lib/sourcePrefs';
import { joinSentences, sentenceGap } from '@/lib/jobs';
import { extSourceOptionLabel, sourcesAreSites } from '@/lib/extensions';

/** What the sheet opens on: one source (the deep link), or one extension, whose first source it picks. */
export type SettingsTarget = { sourceId: string; name?: string } | { pkgName: string; name?: string };

/** A change waiting for its second word: the numbering setting, the value, and how many series it renumbers. */
interface Pending { pref: SourcePref; value: PrefValue }

/** Where a kind's settings live: an extension's under its engine, a pack's under its source id. */
const prefsBase = (kind: PrefsKind) => (kind === 'pack' ? '/api/admin/sources' : '/api/admin/extensions/sources');

/** One source's settings, as both the sheet below and an extension's sheet read them. */
function useSourcePrefs(sourceId: string | null, kind: PrefsKind) {
  const base = prefsBase(kind);
  return useQuery({
    queryKey: ['source-prefs', kind, sourceId] as const,
    queryFn: () => api<SourcePrefsAnswer>(`${base}/${encodeURIComponent(sourceId!)}/preferences`),
    enabled: !!sourceId,
    retry: false,
  });
}

/**
 * The sheet a deep link opens: one source's settings, or an extension's (its first source switched on, else its
 * first), under the extension's name.
 */
export function ExtensionSettings({ target, onClose }: { target: SettingsTarget; onClose: () => void }) {
  const [sourceId, setSourceId] = useState<string | null>('sourceId' in target ? target.sourceId : null);

  // From a catalogue row the sheet knows the package, not a source: its sources, one per language.
  const pkg = 'pkgName' in target ? target.pkgName : null;
  const { data: pkgSources, isError: pkgFailed } = useQuery({
    queryKey: ['ext-pkg-sources', pkg],
    queryFn: () => api<{ content: Array<{ id: string; name: string; lang: string | null; enabled: boolean }> }>(
      `/api/admin/extensions/sources?pkg=${encodeURIComponent(pkg!)}`),
    enabled: !!pkg && !sourceId,
  });
  useEffect(() => {
    // The first source switched on, else the first listed: the one a person most likely reads.
    if (!sourceId && pkgSources?.content.length) setSourceId((pkgSources.content.find((s) => s.enabled) ?? pkgSources.content[0]).id);
  }, [pkgSources, sourceId]);
  const { data } = useSourcePrefs(sourceId, 'extension');
  const name = data?.source.extensionName || target.name || data?.source.name || tr('Extension');

  if (typeof document === 'undefined') return null;
  return createPortal(
    <Sheet title={tr('{name} settings', { name })} onClose={onClose} overBottomNav
      footer={
        <p className="pb-1 text-[11px] leading-relaxed text-fog-500" data-ext-settings-footer>
          {tr('These are the extension’s own settings, the same ones Mihon shows; they apply to every series from this source.')}
        </p>
      }>
      {/* Waiting for the package's sources to pick one from -- not once those came back empty ("This extension
          provides no source", below), which read "Loading…" beside it for good. */}
      {!sourceId && !pkgFailed && !pkgSources && <p className="py-4 text-sm text-fog-500">{tr('Loading…')}</p>}
      {pkgFailed && (
        <p role="alert" className="py-4 text-sm text-amber-300">{tr('The extension engine did not answer. Try again in a moment.')}</p>
      )}
      {pkgSources && !pkgSources.content.length && (
        <p className="py-4 text-sm text-fog-500">{tr('This extension provides no source.')}</p>
      )}
      {sourceId && <ExtensionSettingsBody key={sourceId} sourceId={sourceId} onSourceId={setSourceId} />}
    </Sheet>,
    document.body,
  );
}

/**
 * One source's settings, with the language picker when its extension has several (each keeps its own settings).
 * `note` adds the sentence the deep-link sheet keeps in its footer, for a body inside another sheet.
 */
export function ExtensionSettingsBody({ sourceId, onSourceId, note = false, kind = 'extension' }: {
  sourceId: string;
  onSourceId: (id: string) => void;
  note?: boolean;
  /** Whose settings these are: an extension's engine screen, or a pack's server-stored values. */
  kind?: PrefsKind;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [pending, setPending] = useState<Pending | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const base = prefsBase(kind);
  const key = ['source-prefs', kind, sourceId] as const;
  const { data, isError, error, isLoading } = useSourcePrefs(sourceId, kind);

  const send = async (pref: SourcePref, value: PrefValue) => {
    setPending(null);
    setSaving(pref.key);
    try {
      const r = await api<PrefWriteAnswer>(`${base}/${encodeURIComponent(sourceId)}/preferences`, { json: { key: pref.key, value } });
      qc.setQueryData(key, (old: SourcePrefsAnswer | undefined) => (old ? { ...old, preferences: r.preferences, usedBy: r.usedBy, renumbers: r.renumbers } : old));
      // A renamed library shows up on the series pages and in the add dialog's counts.
      if (r.remap) qc.invalidateQueries({ queryKey: ['series-listing'] });
      qc.removeQueries({ queryKey: ['src-detail'] });
      if (!r.applied) toast(tr('The extension did not take the change.'), 'error');
      else if (r.remap) toast(r.remap === 1 ? tr('Saved. 1 series is waiting for you to review the renumbering.') : tr('Saved. {n} series are waiting for you to review the renumbering.', { n: r.remap }), 'success');
      else if (r.changed) toast(tr('Saved'), 'success');
      if (pref.type === 'text') setTexts((t) => { const { [pref.key]: _gone, ...rest } = t; return rest; });
    } catch (e) {
      toast(...errorNoticeOf(e, prefErrorText(e, tr('Could not change that setting'))));
    }
    setSaving(null);
  };
  /** Drop the stored layer: the pack falls back to its own environment or `.uchi.env` again. */
  const reset = async (pref: SourcePref) => {
    setSaving(pref.key);
    try {
      const r = await api<PrefWriteAnswer>(`${base}/${encodeURIComponent(sourceId)}/preferences/${encodeURIComponent(pref.key)}`, { method: 'DELETE' });
      qc.setQueryData(key, (old: SourcePrefsAnswer | undefined) => (old ? { ...old, preferences: r.preferences, usedBy: r.usedBy, renumbers: r.renumbers } : old));
      if (r.remap) qc.invalidateQueries({ queryKey: ['series-listing'] });
      qc.removeQueries({ queryKey: ['src-detail'] });
      if (r.changed) toast(tr('Reset'), 'success');
      if (pref.type === 'text') setTexts((t) => { const { [pref.key]: _gone, ...rest } = t; return rest; });
    } catch (e) {
      toast(...errorNoticeOf(e, prefErrorText(e, tr('Could not change that setting'))));
    }
    setSaving(null);
  };
  /** A change from a control: straight through, or held for its second word when it renumbers a library. */
  const change = (pref: SourcePref, value: PrefValue) => {
    if (needsRenumberConfirm(pref, data?.renumbers ?? 0)) setPending({ pref, value });
    else void send(pref, value);
  };

  const prefs = (data?.preferences ?? []).filter((p) => prefControl(p) !== 'hidden');
  const siblings = data?.siblings ?? [];
  const sites = sourcesAreSites({ sources: siblings });

  return (
    <div data-ext-settings-body={sourceId}>
      {/* One extension, several sources: whose settings these are is chosen first -- and said to be only that. */}
      {siblings.length > 1 && (
        <label className="mb-3 block">
          <span className="mb-1 block text-[12px] text-fog-400">{tr('Settings for')}</span>
          <select value={sourceId} onChange={(e) => { setPending(null); onSourceId(e.target.value); }} disabled={!!saving || !!pending} className="field w-full min-w-0" data-ext-settings-for>
            {siblings.map((s) => <option key={s.id} value={s.id}>{extSourceOptionLabel(s, sites)}</option>)}
          </select>
          <span className="mt-1 block text-[11px] leading-relaxed text-fog-500">{sites ? tr('Each source keeps its own settings.') : tr('Each language keeps its own settings.')}</span>
        </label>
      )}

      {isLoading && <p className="py-4 text-sm text-fog-500">{tr('Loading…')}</p>}
      {isError && (
        <p role="alert" className="py-4 text-sm text-amber-300">
          {prefErrorText(error, kind === 'pack' ? tr('Could not load these settings.') : tr('The extension engine did not answer. Try again in a moment.'))}
        </p>
      )}
      {data && !prefs.length && (
        <p className="py-4 text-sm text-fog-500">{kind === 'pack' ? tr('This source has no settings.') : tr('This extension has no settings.')}</p>
      )}

      <div className="divide-y divide-ink-800/70" data-ext-settings>
        {prefs.map((p) => {
          const control = prefControl(p);
          // A pack's Auto Update is the server's switch, worded here in the reader's language (lib/sourcePrefs.ts).
          const { title, summary } = prefWords(p, kind);
          const busy = saving === p.key;
          const off = !p.enabled || busy || !!pending;
          return (
            <div key={p.key} className="py-3" data-pref={p.key}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-fog-100">{title}</p>
                  {summary && <p className="mt-0.5 text-[11px] leading-relaxed text-fog-500">{summary}</p>}
                  {!p.enabled && <p className="mt-0.5 text-[11px] text-fog-600">{tr('Not available in this version of the extension.')}</p>}
                  {p.set && kind === 'pack' && (
                    <button type="button" onClick={() => void reset(p)} disabled={off}
                      className="mt-1 text-[11px] text-fog-400 underline-offset-2 hover:text-fog-200 hover:underline" data-pref-reset>
                      {tr('Reset')}
                    </button>
                  )}
                </div>
                {control === 'switch' && (
                  <Switch on={p.value === true} disabled={off} label={title} onChange={(v) => change(p, v)} />
                )}
              </div>
              {control === 'select' && (
                <select value={typeof p.value === 'string' ? p.value : ''} disabled={off} aria-label={title}
                  onChange={(e) => change(p, e.target.value)} className="field mt-2">
                  {typeof p.value !== 'string' && <option value="" disabled>{tr('Not set')}</option>}
                  {(p.entryValues ?? []).map((v, i) => <option key={v} value={v}>{p.entries?.[i] ?? v}</option>)}
                </select>
              )}
              {control === 'checks' && (
                <fieldset className="mt-2 space-y-1.5" disabled={off}>
                  <legend className="sr-only">{p.dialogTitle || title}</legend>
                  {(p.entryValues ?? []).map((v, i) => (
                    <label key={v} className="flex items-center gap-2 text-xs text-fog-200">
                      <input type="checkbox" className="h-4 w-4 accent-[rgb(var(--accent))]"
                        checked={Array.isArray(p.value) && p.value.includes(v)}
                        onChange={(e) => change(p, toggleChoice(p, v, e.target.checked))} />
                      {p.entries?.[i] ?? v}
                    </label>
                  ))}
                </fieldset>
              )}
              {control === 'text' && (() => {
                const draft = texts[p.key] ?? (typeof p.value === 'string' ? p.value : '');
                const dirty = draft !== (typeof p.value === 'string' ? p.value : '');
                return (
                  <div className="mt-2">
                    {p.dialogMessage && <p className="mb-1 text-[11px] text-fog-500">{p.dialogMessage}</p>}
                    <div className="flex gap-2">
                      <input value={draft} disabled={off} aria-label={p.dialogTitle || title}
                        maxLength={kind === 'pack' ? 4096 : 2000}
                        type={p.secret ? 'password' : 'text'}
                        placeholder={p.unreadable ? tr('The stored value could not be read. Enter it again.')
                          : p.set && kind === 'pack' ? tr('Stored. Enter a new value to replace it.') : undefined}
                        onChange={(e) => setTexts((t) => ({ ...t, [p.key]: e.target.value }))}
                        onKeyDown={(e) => { if (e.key === 'Enter' && dirty && !off) change(p, draft); }}
                        autoCapitalize="none" autoCorrect="off" spellCheck={false}
                        className="min-w-0 flex-1 rounded-lg border border-ink-700 bg-ink-850 px-2.5 py-1.5 text-xs text-fog-100 outline-hidden focus:border-accent" />
                      <button type="button" onClick={() => change(p, draft)} disabled={off || !dirty} className="btn-key btn-key-primary">
                        {busy ? tr('Saving…') : tr('Save')}
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* The warning sits in the row it is about, before anyone touches the control: a text block with an
                  amber start-edge rule, not a badge. */}
              {p.numbering && (
                <div className="mt-2 border-s-2 border-amber-400/70 bg-amber-500/10 py-1.5 pe-2 ps-2.5 text-[11px] leading-relaxed text-amber-100" data-renumber-warning>
                  {(() => {
                    // "This source", not {source}: the sheet is about one, and a name the engine did not send read
                    // "from  that uses". "Its numbers" read as posting order's too (i18n pass 2). One string with
                    // sentenceGap between the sentences: a plain space after a CJK full stop is a stray gap.
                    const warn = data!.renumbers > 0
                      ? joinSentences(tr('Changing this renumbers every series that uses this source’s own numbers ({count}).', {
                        count: data!.renumbers === 1 ? tr('1 series in your library') : tr('{n} series in your library', { n: data!.renumbers }),
                      }), tr('Each waits on its series page until you review its renumbering: files are renamed, reading progress stays.'))
                      : tr('Changing this changes the chapter numbers this source gives. No series in your library uses them yet.');
                    return <>{warn}{sentenceGap(warn)}</>;
                  })()}
                  <span className="text-amber-200/70">{tr('Series numbered by posting order are not affected.')}</span>
                </div>
              )}

              {/* The second word, asked here rather than in a dialog the sheet would cover (see the top). */}
              {pending?.pref.key === p.key && (
                <div role="alertdialog" aria-label={tr('Renumber these series?')} className="mt-2 border-s-2 border-amber-400 bg-ink-850/80 py-2 pe-2 ps-2.5" data-renumber-confirm>
                  <p className="text-xs text-fog-100">
                    {data!.renumbers === 1 ? tr('Renumber 1 series?') : tr('Renumber {n} series?', { n: data!.renumbers })}
                  </p>
                  <p className="mt-0.5 text-[11px] text-fog-400">{tr('Nothing is renamed until you confirm each one on its series page.')}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button type="button" onClick={() => void send(p, pending.value)} className="btn-key btn-key-primary">{tr('Change it')}</button>
                    <button type="button" onClick={() => setPending(null)} className="btn-key">{tr('Cancel')}</button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {note && data && (
        <p className="pt-2 text-[11px] leading-relaxed text-fog-500" data-ext-settings-footer>
          {kind === 'pack'
            ? tr('These settings belong to this source. A setting left unset falls back to the pack’s own configuration.')
            : tr('These are the extension’s own settings, the same ones Mihon shows; they apply to every series from this source.')}
        </p>
      )}
    </div>
  );
}
