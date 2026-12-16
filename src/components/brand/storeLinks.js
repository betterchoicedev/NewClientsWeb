export const IOS_URL = 'https://apps.apple.com/il/app/betterchoice-ai-co/id6770512379';
export const ANDROID_URL = 'https://play.google.com/store/apps/details?id=live.betterchoice.betterchoiceai';

/**
 * Our account's id in App Store campaign links (App Store Connect > Analytics > Campaigns).
 * Not a secret: it shows in every campaign link. Apple counts a source only when it is set.
 * The same value lives in public/index.html and public/get/index.html.
 */
export const IOS_PROVIDER_TOKEN = '';

const SOURCE_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'];
const clean = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);

/** The utm_… words of a marketing link, in order; empty when there are none. */
export function sourceFrom(search = '') {
  const params = new URLSearchParams(search);
  return SOURCE_KEYS.map((key) => [key, clean(params.get(key))]).filter(([, value]) => value);
}

/** The store links with the marketing source kept, so both stores can report it. */
export function storeUrlsFor(source, providerToken = IOS_PROVIDER_TOKEN) {
  if (!source.length) return { ios: IOS_URL, android: ANDROID_URL };
  // Apple takes one name, up to 30 characters.
  const name = source.map(([, value]) => value).join('-').slice(0, 30);
  // Play Console reads the words from the link; the app itself can only read `referrer`.
  const words = source.map((pair) => pair.join('=')).join('&');
  return {
    ios: providerToken ? `${IOS_URL}?pt=${providerToken}&ct=${name}&mt=8` : `${IOS_URL}?ct=${name}&mt=8`,
    android: `${ANDROID_URL}&${words}&referrer=${encodeURIComponent(words)}`,
  };
}

// Read once, when the site opens: the words leave the address bar on the first in-site link.
const arrivedFrom = typeof window === 'undefined' ? [] : sourceFrom(window.location.search);

export function storeUrls() {
  return storeUrlsFor(arrivedFrom);
}

/** 'ios' | 'android' | null. iPadOS reports as Mac, so check touch points too. */
export function detectMobilePlatform() {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return 'ios';
  if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return 'ios';
  if (/android/i.test(ua)) return 'android';
  return null;
}

/** The store for this device, or null on desktop (where we show both badges instead). */
export function getDirectStoreUrl() {
  const platform = detectMobilePlatform();
  return platform ? storeUrls()[platform] : null;
}
