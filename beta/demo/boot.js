/* Demo only. Loaded before the page's own code:
   1. keeps the demo's saved data apart from the real site's (same web address),
   2. answers every "server" call from the fake backend in this browser,
   3. marks the page as a trial copy. */
(function () {
  'use strict';
  const PREFIX = 'hcbeta|';
  const S = Storage.prototype, get = S.getItem, set = S.setItem, del = S.removeItem;
  S.getItem = function (k) { return get.call(this, PREFIX + k); };
  S.setItem = function (k, v) { return set.call(this, PREFIX + k, v); };
  S.removeItem = function (k) { return del.call(this, PREFIX + k); };

  const realFetch = window.fetch.bind(window);
  const demo = window.HCDemo;
  const backend = window.HCBackend(demo.env);
  const ask = params => JSON.parse(backend.doGet({ parameter: params }).getContent());

  function seed() {
    demo.reset();
    window.HCSeed(demo, ask);
    demo.save();
    localStorage.setItem('seededAt', Date.now());
  }
  // the pretend collection stays open 5 days, so start over before it runs out
  function ready() {
    const old = Date.now() - Number(localStorage.getItem('seededAt') || 0) > 4 * 864e5;
    if (!demo.load() || old) seed();
  }
  ready();
  window.HCDemo.restart = () => {
    Object.keys(localStorage).filter(k => k.startsWith(PREFIX)).forEach(k => del.call(localStorage, k));
    Object.keys(sessionStorage).filter(k => k.startsWith(PREFIX)).forEach(k => del.call(sessionStorage, k));
    seed();
  };

  window.fetch = function (input, init) {
    const url = String((input && input.url) || input);
    if (url.indexOf('demo.invalid') < 0 && url.indexOf('script.google') < 0) return realFetch(input, init);
    let params = {};
    if (init && init.method === 'POST') { try { params = JSON.parse(init.body); } catch (_) {} }
    else new URL(url).searchParams.forEach((v, k) => { params[k] = v; });
    return new Promise(resolve => setTimeout(() => {
      ready();                       // another tab (customer ⇄ admin) may have changed things
      let text;
      try { text = backend.doGet({ parameter: params }).getContent(); }
      catch (e) { text = JSON.stringify({ success: false, message: 'demo: ' + e.message }); console.error(e); }
      demo.save();
      resolve(new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }, 250));
  };

  document.addEventListener('DOMContentLoaded', () => {
    const ribbon = document.createElement('a');
    ribbon.href = 'index.html';
    ribbon.textContent = '🧪 نسخة تجريبية — مفيش حاجة بتتسجل فعلياً · اضغط للتعليمات';
    ribbon.style.cssText = 'display:block;position:relative;z-index:20;background:#7c3aed;color:#fff;text-align:center;' +
      'font:700 13px Cairo,sans-serif;padding:7px 10px;text-decoration:none;direction:rtl';
    document.body.prepend(ribbon);
  });
})();
