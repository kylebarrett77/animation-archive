#!/usr/bin/env node
/**
 * Tell IndexNow search engines (Bing, Yandex, Seznam, Naver; Bing also feeds
 * DuckDuckGo, Yahoo and AI search) which pages exist or changed, so new films
 * are crawled within days instead of weeks. Google does not use IndexNow:
 * it reads sitemap.xml once the site is added to Google Search Console.
 *
 *   node scripts/indexnow.js              every URL in the live sitemap
 *   node scripts/indexnow.js --dry        list what would be sent
 *
 * The key file /<key>.txt is written by build-site.js; this only works
 * after a deploy that includes it.
 */
const SITE = 'https://animationarchive.netlify.app';
const KEY = 'c6a2b272388336cdb1e443b6bb691637';
const DRY = process.argv.includes('--dry');

const keyRes = await fetch(`${SITE}/${KEY}.txt`);
if (!keyRes.ok || (await keyRes.text()).trim() !== KEY) {
  console.log(`IndexNow key file not live yet at ${SITE}/${KEY}.txt; skipping.`);
  process.exit(0);
}
const xml = await (await fetch(`${SITE}/sitemap.xml`)).text();
const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
console.log(`${urls.length} URLs in the sitemap.`);
if (DRY) { console.log(urls.slice(0, 5).join('\n')); process.exit(0); }
for (let i = 0; i < urls.length; i += 10000) {
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: new URL(SITE).host, key: KEY, keyLocation: `${SITE}/${KEY}.txt`, urlList: urls.slice(i, i + 10000) }),
  });
  console.log(`IndexNow batch ${i / 10000 + 1}: HTTP ${res.status}`);
}
