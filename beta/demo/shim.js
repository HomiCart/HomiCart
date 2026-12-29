/* Demo only: just enough of Google Apps Script for the HomiCart backend to run
   inside the browser on made-up data. Nothing here talks to Google. */
(function () {
  'use strict';
  const books = {};          // id -> { name -> rows[][] }
  let props = {};
  const cache = {};
  const mails = [];

  const isEmpty = v => v === '' || v === null || v === undefined;
  function noop(target) {    // any formatting method → does nothing, stays chainable
    const p = new Proxy(target, {
      get(t, k) {
        if (k in t) return t[k];
        if (typeof k !== 'string' || k === 'then' || k === 'toJSON') return undefined;
        return () => p;
      }
    });
    return p;
  }
  function colNo(letters) { let n = 0; for (const ch of letters.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n; }
  function parseA1(a1) {
    const [a, b] = String(a1).split(':');
    const m = s => /^([A-Za-z]*)(\d*)$/.exec(s);
    const x = m(a), y = m(b || a);
    const r1 = x[2] ? +x[2] : 1, c1 = x[1] ? colNo(x[1]) : 1;
    const r2 = y[2] ? +y[2] : 1000, c2 = y[1] ? colNo(y[1]) : 26;
    return [r1, c1, r2 - r1 + 1, c2 - c1 + 1];
  }

  function Sheet(book, name) {
    const rows = () => books[book][name];
    const get = (r, c) => { const v = (rows()[r - 1] || [])[c - 1]; return v === undefined || v === null ? '' : v; };
    const put = (r, c, v) => {
      const d = rows();
      while (d.length < r) d.push([]);
      const row = d[r - 1];
      while (row.length < c - 1) row.push('');
      row[c - 1] = v === undefined || v === null ? '' : v;
    };
    const lastRow = () => { const d = rows(); for (let i = d.length; i > 0; i--) if (d[i - 1].some(v => !isEmpty(v))) return i; return 0; };
    const lastCol = () => rows().reduce((m, row) => { for (let i = row.length; i > m; i--) if (!isEmpty(row[i - 1])) return i; return m; }, 0);

    function Range(r, c, nr, nc) {
      const grid = f => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => f(r + i, c + j, i, j)));
      const show = v => v instanceof Date ? v.toISOString().slice(0, 16).replace('T', ' ') : String(v);
      let self;
      self = noop({
        getValue: () => get(r, c),
        getValues: () => grid(get),
        getDisplayValue: () => show(get(r, c)),
        getDisplayValues: () => grid((a, b) => show(get(a, b))),
        setValue: v => { grid((a, b) => put(a, b, v)); return self; },
        setValues: vals => { vals.forEach((row, i) => row.forEach((v, j) => put(r + i, c + j, v))); return self; },
        setFormula: f => { put(r, c, f); return self; },
        setFormulas: f => self.setValues(f),
        getFormula: () => '', getFormulas: () => grid(() => ''),
        getBackgrounds: () => grid(() => '#ffffff'),
        getRichTextValue: () => ({ getLinkUrl: () => null }),
        clearContent: () => { grid((a, b) => { if (get(a, b) !== '') put(a, b, ''); }); return self; },
        clear: () => self.clearContent(),
        copyTo: dest => { const vals = grid(get); dest.setValues(vals); return self; },
        getRow: () => r, getColumn: () => c, getNumRows: () => nr, getNumColumns: () => nc,
        getSheet: () => sheet,
        offset: (dr, dc, h, w) => Range(r + dr, c + dc, h || nr, w || nc),
      });
      return self;
    }

    let sheet;
    sheet = noop({
      getName: () => name,
      getSheetId: () => Object.keys(books[book]).indexOf(name) + 1,
      getRange: (a, b, c, d) => typeof a === 'string' ? Range(...parseA1(a)) : Range(a, b, c || 1, d || 1),
      getDataRange: () => Range(1, 1, Math.max(1, lastRow()), Math.max(1, lastCol())),
      getLastRow: lastRow,
      getLastColumn: lastCol,
      getMaxRows: () => Math.max(1000, rows().length),
      getMaxColumns: () => Math.max(26, lastCol()),
      getFrozenRows: () => 1,
      appendRow: vals => { const n = lastRow() + 1; vals.forEach((v, j) => put(n, j + 1, v)); return sheet; },
      deleteRow: n => { rows().splice(n - 1, 1); },
      deleteRows: (n, k) => { rows().splice(n - 1, k); },
      insertRowsAfter: (n, k) => { rows().splice(n, 0, ...Array.from({ length: k }, () => [])); return sheet; },
      clear: () => { books[book][name] = []; return sheet; },
      clearContents: () => { books[book][name] = []; return sheet; },
    });
    return sheet;
  }

  function Book(id) {
    if (!books[id]) books[id] = {};
    return noop({
      getId: () => id,
      getName: () => 'demo',
      getSheetByName: n => books[id][n] ? Sheet(id, n) : null,
      insertSheet: n => { books[id][n] = []; return Sheet(id, n); },
      deleteSheet: s => { delete books[id][s.getName()]; },
      getSheets: () => Object.keys(books[id]).map(n => Sheet(id, n)),
    });
  }

  function formatDate(date, tz, fmt) {
    const parts = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(date).forEach(p => { parts[p.type] = p.value; });
    const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday];
    const H = +parts.hour;
    const map = { yyyy: parts.year, MM: parts.month, dd: parts.day, HH: parts.hour, mm: parts.minute, ss: parts.second,
      d: String(+parts.day), M: String(+parts.month), h: String(H % 12 || 12), a: H < 12 ? 'AM' : 'PM', u: String(dow) };
    return String(fmt).replace(/yyyy|MM|dd|HH|mm|ss|d|M|h|a|u/g, t => map[t]);
  }

  // demo stand-in for HMAC: enough to tell one key from another, not real security
  function fakeHmac(value, key) {
    const out = [];
    for (let k = 0; k < 8; k++) {
      let h = 2166136261 ^ k;
      for (const ch of key + '|' + value + '|' + k) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
      out.push(h & 255, (h >>> 8) & 255, (h >>> 16) & 255, (h >>> 24) & 255);
    }
    return out;
  }
  const b64 = bytes => btoa(String.fromCharCode(...bytes.map(b => b & 255)));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'u' + Math.random().toString(16).slice(2) + Date.now().toString(16));
  const chain = () => noop({ create: () => ({}) });
  const reply = () => ({ getResponseCode: () => 404, getContentText: () => '{}', getAllHeaders: () => ({}), getHeaders: () => ({}) });
  const mail = a => { mails.push(a); console.log('[demo] e-mail that would be sent:', a && a.subject); };

  const env = {
    SpreadsheetApp: {
      openById: Book,
      getActiveSpreadsheet: () => Book('DEMO_SHEET'),
      getUi: () => { throw new Error('no UI in the demo'); },
      flush: () => {},
      CopyPasteType: { PASTE_FORMAT: 1 },
    },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = String(v); },
      deleteProperty: k => { delete props[k]; },
      getProperties: () => Object.assign({}, props),
      setProperties: o => Object.assign(props, o),
    }) },
    CacheService: { getScriptCache: () => ({
      get: k => (cache[k] === undefined ? null : cache[k]),
      put: (k, v) => { cache[k] = v; },
      remove: k => { delete cache[k]; },
    }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, tryLock: () => true, releaseLock: () => {} }) },
    Utilities: { formatDate, getUuid: uuid, sleep: () => {}, computeHmacSha256Signature: fakeHmac,
      base64Encode: b => Array.isArray(b) ? b64(b) : btoa(unescape(encodeURIComponent(b))),
      base64EncodeWebSafe: b => (Array.isArray(b) ? b64(b) : btoa(b)).replace(/\+/g, '-').replace(/\//g, '_') },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ content: s, setMimeType() { return this; }, getContent() { return s; } }) },
    HtmlService: { createHtmlOutput: h => noop({ getContent: () => h }) },
    MailApp: { sendEmail: mail },
    GmailApp: { sendEmail: (to, subject) => mail({ to, subject }) },
    UrlFetchApp: { fetch: reply },
    ScriptApp: { getProjectTriggers: () => [], deleteTrigger: () => {}, newTrigger: () => chain() },
    DriveApp: { getFolderById: () => { throw new Error('no Drive in the demo'); } },
    Session: { getScriptTimeZone: () => 'Asia/Dubai' },
    Logger: { log: () => {} },
  };

  // ── the whole fake world lives in this browser only ──
  const DB = 'db';
  function save() {
    localStorage.setItem(DB, JSON.stringify({ v: window.HC_SEED_VERSION, books, props, cache }, function (k, v) {
      return this[k] instanceof Date ? { __date: this[k].toISOString() } : v;
    }));
  }
  function load() {
    let data = null;
    try { data = JSON.parse(localStorage.getItem(DB) || 'null', (k, v) => (v && v.__date ? new Date(v.__date) : v)); } catch (_) {}
    if (!data || data.v !== window.HC_SEED_VERSION) return false;
    for (const o of [books, cache]) Object.keys(o).forEach(k => delete o[k]);
    Object.assign(books, data.books); Object.assign(cache, data.cache || {}); props = data.props || {};
    return true;
  }
  function reset() {
    Object.keys(books).forEach(k => delete books[k]);
    Object.keys(cache).forEach(k => delete cache[k]);
    props = {};
    localStorage.removeItem(DB);
  }
  window.HCDemo = { env, save, load, reset, mails, books, setProp: (k, v) => { props[k] = String(v); } };
})();
