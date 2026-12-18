import fs from 'fs';
import path from 'path';
import { ANDROID_URL, IOS_PROVIDER_TOKEN, IOS_URL, sourceFrom, storeUrlsFor } from './storeLinks';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36';
const LINK = '?utm_source=Instagram&utm_medium=bio&utm_campaign=jan-launch';

/** Runs the redirect script of a static page and returns where it sent the phone (or null). */
function redirect(page, userAgent, search = '', pathname = '/') {
  const html = fs.readFileSync(path.join(__dirname, '../../../public', page), 'utf8');
  const script = html.match(/<script>([\s\S]*?location\.replace\(store\)[\s\S]*?)<\/script>/)[1];
  let sentTo = null;
  const location = { search, pathname, replace: (url) => { sentTo = url; } };
  // eslint-disable-next-line no-new-func
  new Function('location', 'navigator', 'document', script)(location, { userAgent }, { documentElement: { style: {} } });
  return sentTo;
}

test('a link with no source gives the plain store links', () => {
  expect(storeUrlsFor(sourceFrom(''))).toEqual({ ios: IOS_URL, android: ANDROID_URL });
  expect(redirect('get/index.html', IPHONE)).toBe(IOS_URL);
  expect(redirect('get/index.html', ANDROID)).toBe(ANDROID_URL);
});

test('the source reaches both stores', () => {
  const { ios, android } = storeUrlsFor(sourceFrom(LINK), '123');
  expect(ios).toBe(`${IOS_URL}?pt=123&ct=instagram-bio-jan-launch&mt=8`);
  expect(new URL(android).searchParams.get('referrer')).toBe('utm_source=instagram&utm_medium=bio&utm_campaign=jan-launch');
  expect(new URL(android).searchParams.get('utm_source')).toBe('instagram');
  expect(new URL(android).searchParams.get('utm_campaign')).toBe('jan-launch');
  expect(new URL(android).searchParams.get('id')).toBe('live.betterchoice.betterchoiceai');
});

test('the redirect pages build the same links as the site, with the same provider token', () => {
  const site = storeUrlsFor(sourceFrom(LINK));
  expect(redirect('get/index.html', IPHONE, LINK)).toBe(site.ios);
  expect(redirect('get/index.html', ANDROID, LINK)).toBe(site.android);
  expect(redirect('index.html', `${IPHONE} Instagram 300.0`, LINK)).toBe(site.ios);
  expect(redirect('index.html', `${ANDROID} FBAV/400`, LINK)).toBe(site.android);
  for (const page of ['index.html', 'get/index.html']) {
    const html = fs.readFileSync(path.join(__dirname, '../../../public', page), 'utf8');
    expect(html).toContain(`var provider = '${IOS_PROVIDER_TOKEN}';`);
  }
});

test('a plain link opened inside a social app is counted under that app', () => {
  expect(redirect('index.html', `${IPHONE} Instagram 300.0`)).toBe(`${IOS_URL}?ct=instagram&mt=8`);
  expect(redirect('index.html', `${ANDROID} TikTok 30`)).toContain('utm_source%3Dtiktok');
  expect(redirect('index.html', `${ANDROID} FBAN/x`)).toContain('utm_source%3Dfacebook');
});

test('a normal browser stays on the home page', () => {
  expect(redirect('index.html', IPHONE, LINK)).toBeNull();
});

test('odd input is cleaned and kept to 30 letters for Apple', () => {
  const { ios, android } = storeUrlsFor(sourceFrom(`?utm_source=<script>&utm_campaign=${'a'.repeat(80)}`));
  expect(new URL(ios).searchParams.get('ct')).toHaveLength(30);
  expect(android).not.toMatch(/[<>]/);
});
