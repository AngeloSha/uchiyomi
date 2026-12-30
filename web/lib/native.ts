/** Shared reader protocol. Each optional feature has its own version. */
interface ReaderCapabilities {
  protocolVersion: 2;
  serverOrigin: string;
  passkeyEnrollment?: { version: 1 };
  passkeyManagement?: { version: 1 };
}
type ReaderBridge = NativeHost | (ReaderCapabilities & { platform: 'android' });

/** The iOS shell owns its local UI cache. Ordinary browsers keep their service worker. */
export interface NativeHost extends ReaderCapabilities {
  platform: 'ios';
  ready?: () => void;
  serverSignIn?: { version: 1; hostedOnly?: boolean };
  appActions?: { version: 1; request: (action: NativeAppAction | 'controls-ready' | 'controls-unavailable') => void };
}

export type NativeAppAction = 'servers' | 'reload';

/** Optional controls: an older protocol-2 wrapper keeps working without showing unusable buttons. */
export function hasNativeAppActions(): boolean {
  const controls = nativeHost()?.appActions;
  return controls?.version === 1 && typeof controls.request === 'function';
}

export function requestNativeAppAction(action: NativeAppAction): boolean {
  if ((action !== 'servers' && action !== 'reload') || !hasNativeAppActions()) return false;
  try { nativeHost()!.appActions!.request(action); return true; }
  catch { return false; }
}

/** Acknowledges this frontend's Profile/login controls; older saved UIs retain native fallback access. */
export function acknowledgeNativeAppControls(available = true): boolean {
  if (!hasNativeAppActions()) return false;
  try { nativeHost()!.appActions!.request(available ? 'controls-ready' : 'controls-unavailable'); return true; }
  catch { return false; }
}

export function readerBridge(): ReaderBridge | null {
  if (typeof window === 'undefined') return null;
  const host = (window as unknown as { uchiyomiNative?: ReaderBridge }).uchiyomiNative;
  return host?.protocolVersion === 2 && (host.platform === 'ios' || host.platform === 'android') ? host : null;
}

export function nativeHost(): NativeHost | null {
  const host = readerBridge();
  // Protocol 2 requires the v0.107 account fence and private-response contract. Older shells/UI
  // must not silently become the fallback for a server whose content can now be private.
  // Supporting a shared feature doesn't transfer cache ownership to another wrapper.
  return host?.platform === 'ios' ? host : null;
}

/** New wrappers present their own signed-out screen, including while the server is unreachable. */
export function hasNativeSignInLanding(): boolean {
  const signIn = nativeHost()?.serverSignIn;
  return signIn?.version === 1 && signIn.hostedOnly === true;
}

/** A server advertises this separately from the regular app action bridge. */
export function nativeSignInHost(enabled?: boolean): string | null {
  const host = nativeHost();
  if (enabled !== true || host?.serverSignIn?.version !== 1) return null;
  try {
    const url = new URL(host.serverOrigin);
    return url.protocol === 'https:' && url.origin === host.serverOrigin ? url.host : null;
  } catch { return null; }
}

export function usesNativeCache(): boolean {
  return nativeHost() !== null;
}

/** Copy/share links must leave the phone with the public server origin. */
export function publicServerURL(href: string, base: string): string {
  const url = new URL(href, base);
  const host = nativeHost();
  if (!host || url.origin !== new URL(base).origin) return url.toString();
  return new URL(url.pathname + url.search + url.hash, host.serverOrigin).toString();
}
