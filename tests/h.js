// Shared harness: launches Chrome as a phone, logs in through the real form.
const { chromium } = require('playwright-core');
const APP = process.env.APP || 'http://localhost:8080/';
const JF = 'http://localhost:8096';
async function launch(opts={}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true,
    args: ['--autoplay-policy=no-user-gesture-required','--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' });
  const page = await ctx.newPage();
  page.errors = []; page.logs = [];
  page.on('pageerror', e => page.errors.push(String(e)));
  page.on('console', m => { if (m.type()==='error'||m.type()==='warning') page.logs.push(m.type()+': '+m.text()); });
  page.on('dialog', d => d.accept());
  await page.goto(APP);
  if (opts.login !== false) {
    await page.fill('#l-url', JF); await page.fill('#l-user', opts.user||'tester'); await page.fill('#l-pass', 'pw');
    await page.click('#l-btn');
    await page.waitForFunction(() => window.S && S.token && document.querySelector('#login')?.offsetParent===null || !document.querySelector('#login-screen:not(.hidden)'), null, {timeout: 15000}).catch(()=>{});
    await page.waitForTimeout(2500);
  }
  return { browser, ctx, page };
}
const jf = async (p, o={}) => (await fetch(JF+p, o)).json();
module.exports = { launch, jf, JF, APP };
