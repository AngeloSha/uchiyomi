import { NATIVE_LAYOUT_ATTRIBUTE, NATIVE_LAYOUT_REVISION_ATTRIBUTE } from '../nativeLayout';
import type { NavigationTransport, WebNavigationMessage } from './controller';

interface IOSNavigationCapability {
  offlineHome?: boolean;
  version: 2;
  offlineLibrary?: boolean;
  send: (message: WebNavigationMessage) => void;
  subscribe: (receive: (message: unknown) => void) => () => void;
}

// Earlier wrappers publish just the side placement. A new toolbar has a fresh
// revision even when WebKit missed the intermediate switch to web controls.
function toolbarRevision(root?: HTMLElement): string | null {
  const layout = root?.getAttribute(NATIVE_LAYOUT_ATTRIBUTE);
  const revision = root?.getAttribute(NATIVE_LAYOUT_REVISION_ATTRIBUTE);
  if (layout === 'side') return revision ?? '';
  return layout === 'top' && revision ? revision : null;
}

/** Discovery is isolated here. A future Android adapter implements NavigationTransport too. */
export function iosNavigationTransport(scope: unknown, root: HTMLElement | undefined = typeof document === 'undefined' ? undefined : document.documentElement): NavigationTransport | null {
  const marker = (scope as { uchiyomiNative?: { platform?: unknown; protocolVersion?: unknown; navigation?: IOSNavigationCapability } } | null)?.uchiyomiNative;
  const capability = marker?.navigation;
  if (marker?.platform !== 'ios' || marker.protocolVersion !== 2 || capability?.version !== 2 ||
      typeof capability.send !== 'function' || typeof capability.subscribe !== 'function') return null;
  return {
    offlineLibrary: capability.offlineLibrary === true,
    offlineHome: capability.offlineHome === true,
    // Reuse the wrapper's existing live layout hint. Width is not a device/rail detector.
    available: () => toolbarRevision(root) !== null,
    observeAvailability: changed => {
      if (!root || typeof MutationObserver === 'undefined') return () => {};
      let previous = toolbarRevision(root);
      const observer = new MutationObserver(() => {
        const current = toolbarRevision(root);
        if (previous === current) return;
        previous = current;
        changed();
      });
      observer.observe(root, { attributes: true, attributeFilter: [NATIVE_LAYOUT_ATTRIBUTE, NATIVE_LAYOUT_REVISION_ATTRIBUTE] });
      return () => observer.disconnect();
    },
    send: message => capability.send(message), subscribe: receive => capability.subscribe(receive),
  };
}

export function navigationTransport(): NavigationTransport | null {
  return typeof window === 'undefined' ? null : iosNavigationTransport(window);
}
