/* Demo only: the v2 server code, run in the browser on made-up data. */
window.HCBackend = function (env) {
const { SpreadsheetApp, PropertiesService, CacheService, LockService, Utilities, ContentService, HtmlService, MailApp, GmailApp, UrlFetchApp, ScriptApp, DriveApp, Session, Logger } = env;


const SPREADSHEET_ID = 'DEMO_SHEET';

const SHEET_ORDERS  = 'AlRoknAlMasry';
const SHEET_FAYOUMI = 'AlFayoumi';
const SHEET_SETTINGS = 'Settings';

const COL_ID       = 1;
const COL_NAME     = 2;
const COL_PHONE    = 3;
const COL_WHATSAPP = 4;
const COL_AREA     = 5;
const COL_ADDRESS  = 6;
const COL_LOCATION = 7;
const COL_CREATED  = 8;
const COL_UPDATED  = 9;
const COL_LAT      = 15;
const COL_LNG      = 16;
const COL_AREA_MATCH = 18; // TRUE/FALSE/'' — does the pin fall inside the area the customer typed? (see _checkLocationAreaMatch)
const COL_AREA_REVIEWED = 19; // "area|lat|lng" signature the admin confirmed as correct — keeps the customer out of the red list until area/pin change
const COL_AREA_DETECTED = 20; // area names the map reported for the pin (" | " separated) — shown in the red-location review
const LEARNED_AREAS_PROP = 'LEARNED_AREA_PAIRS'; // admin-confirmed "typed name ⇄ detected name" pairs (Script Properties, JSON)

const LOCATIONIQ_KEY_PROP = 'LOCATIONIQ_API_KEY';

function setupLocationIqKey() {
  PropertiesService.getScriptProperties().setProperty(LOCATIONIQ_KEY_PROP, 'demo');
  return 'Done — LocationIQ key stored.';
}

const ORD_ID         = 1;   // OrderID
const ORD_CUSTOMER   = 2;   // CustomerID
const ORD_ITEMS      = 3;   // Items
const ORD_NAME       = 4;   // Customer Name
const ORD_PHONE      = 5;   // Phone
const ORD_DATE       = 6;   // OrderDate
const ORD_STATUS     = 7;   // Status: New | Preparing | Delivered | Cancelled
const ORD_UPDATED    = 8;   // UpdatedAt
const ORD_NOTES      = 9;   // Notes
const ORD_LOCATION   = 10;  // Location URL
const ORD_VENDOR     = 11;  // Vendor / Store Name
const ORD_BATCH      = 12;  // BatchID ← persistent per operational cycle
const ORD_DELIVERY   = 13;  // Delivery Option chosen by customer (M)
const ORD_DELIVERY_NO = 14; // Route delivery number (N) — set once order is routed
const ORD_PAYMENT    = 15;  // Payment method chosen by customer (O)
const ORD_INVOICE    = 16;  // Invoice total (items + delivery fee) computed at order time (P)
const ORD_INVOICE_TEXT = 17; // Itemized invoice breakdown text (same lines shown on-screen) (Q)
const ORD_ITEMS_STRUCTURED = 18; // JSON [{id,qty,note}] keyed by each menu item's stable id — used to

var PUBLIC_ACTIONS = ['', 'ping', 'test', 'adminLogin', 'shipDone',
  'getStoresList', 'getStoreVisibility', 'getStoreOrderWindow', 'getOrderWindow',
  'getMenuItems', 'getDeliveryOptions', 'getStoreNote', 'getAdminNote', 'getDeliveryNotices',
  'getDriveImages', 'getImageBase64',
  'getCustomer', 'createOrUpdateCustomer', 'checkAreaMatch',
  'submitOrder', 'getOrdersByPhone', 'updateOrderWithNewId', 'cancelOrderByCustomer',
  'logClosedVisit', 'submitFeedback'];

function _jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function _secret() {
  var pr = PropertiesService.getScriptProperties();
  var s = pr.getProperty('HC_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); pr.setProperty('HC_SECRET', s); }
  return s;
}
function _sign(text) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(String(text), _secret()));
}
function _adminPassword() {
  return String(PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD') || '');
}
function _adminToken(exp) { return exp + '.' + _sign('admin|' + exp + '|' + _adminPassword()); }
function _isAdmin(p) {
  var t = String((p && p.adminToken) || '');
  var exp = parseInt(t.split('.')[0], 10);
  if (!exp || exp < Date.now() || !_adminPassword()) return false;
  return t === _adminToken(exp);      // changing the password signs every device out
}
function adminLogin(p) {
  var pass = _adminPassword();
  if (!pass) return { success: false, message: 'لسه مفيش باسورد متسجل في إعدادات السكريبت (ADMIN_PASSWORD)' };
  var cache = CacheService.getScriptCache();
  var fails = parseInt(cache.get('ADMIN_FAILS') || '0', 10);
  if (fails >= 10) return { success: false, message: 'محاولات غلط كتير — استنى ربع ساعة وجرّب تاني' };
  if (String(p.password || '') !== pass) {
    cache.put('ADMIN_FAILS', String(fails + 1), 900);
    return { success: false, message: 'الباسورد غلط' };
  }
  return { success: true, token: _adminToken(Date.now() + 30 * 86400000) };
}
function _authGate(e) {
  var p = (e && e.parameter) || {};
  var action = String(p.action || '');
  if (action === 'adminLogin') return _jsonOut(adminLogin(p));
  if (PUBLIC_ACTIONS.indexOf(action) >= 0 || _isAdmin(p)) return null;
  return _jsonOut({ success: false, authRequired: true, message: 'لازم تسجيل دخول الإدارة' });
}

function _custKey(id) { return _sign('cust|' + id); }
function _knowsCustomer(p, c) {
  if (_isAdmin(p)) return true;
  if (p.custKey && String(p.custKey) === _custKey(c.id)) return true;
  var lat = parseFloat(p.knownLat), lng = parseFloat(p.knownLng);
  var sLat = parseFloat(c.latitude), sLng = parseFloat(c.longitude);
  return !isNaN(lat) && !isNaN(lng) && !isNaN(sLat) && !isNaN(sLng)
      && !_isDefaultPin(sLat, sLng)
      && Math.abs(lat - sLat) < 0.00002 && Math.abs(lng - sLng) < 0.00002;
}
function _maskCustomer(c, phone) {
  var first = String(c.name || '').trim().split(/\s+/)[0] || '';
  var parts = String(c.area || '').split(' - ');
  return {
    id: c.id, masked: true, phone: phone,
    name: first ? first + ' •••' : '',
    area: parts.length > 1 ? parts[0] + ' - •••' : '•••',
    address: '••• (محفوظ عندنا)',
    whatsapp: '', location: '', latitude: '', longitude: '',
    hasLocation: !!(c.latitude && c.longitude) || !!c.location
  };
}
function getCustomerPublic(p) {
  var res = getCustomer(p.phone);
  if (!res.success || !res.customer) return res;
  if (_knowsCustomer(p, res.customer)) {
    res.customer.custKey = _custKey(res.customer.id);
    return res;
  }
  return { success: true, customer: _maskCustomer(res.customer, String(p.phone || '').trim()) };
}
function createOrUpdateCustomerPublic(p) {
  var before = p.phone ? getCustomer(p.phone) : null;
  var old = before && before.success ? before.customer : null;
  var known = old ? _knowsCustomer(p, old) : true;
  var res = createOrUpdateCustomer(p);
  if (!res.success) return res;
  if (known) res.custKey = _custKey(res.customerId);
  else if (res.locationLocked) { res.location = ''; res.latitude = ''; res.longitude = ''; }
  return res;
}

function doGet(e) {
  var blocked = _authGate(e); if (blocked) return blocked;   // admin actions need the password
  var rr = tryRoutingAction(e); if (rr) return rr;  // ← السطر الجديد فقط
  console.log('=== GET REQUEST ===');
  const p = e.parameter || {};
  const action = p.action;
  let result;
  if (action === 'shipDone') return _shipDonePage(p);   // opened from the e-mail button → returns a small HTML page
  try {
    if (!action) {
      result = { success: true, message: 'HomiCart API v17.0' };
    }
    else if (action === 'getOrderWindow')   { result = getOrderWindow(); }
    else if (action === 'setOrderWindow')   { result = setOrderWindow(p); }
    else if (action === 'closeOrderWindow') { result = closeOrderWindow(); }
    else if (action === 'submitOrder')      { result = submitOrder(p); }
    else if (action === 'updateOrderItems')     { result = updateOrderItems(p); }
    else if (action === 'updateOrderWithNewId') { result = updateOrderWithNewId(p); }
    else if (action === 'getOrdersByPhone')         { result = getOrdersByPhone(p); }
    else if (action === 'cancelOrderByCustomer')    { result = cancelOrderByCustomer(p); }
    else if (action === 'updateOrder')      { result = updateOrder(p); }
    else if (action === 'getOrderByCustomer') { result = getOrderByCustomer(p.customerId, p.sheet || SHEET_ORDERS); }
    else if (action === 'getLatestOrderByPhone') { result = getLatestOrderByPhone(p.phone); }
    else if (action === 'getOrders')        { result = getOrders(p.phone); }
    else if (action === 'getCustomer')      { result = getCustomerPublic(p); }
    else if (action === 'getCustomerById')  { result = getCustomerById(p.customerId); }
    else if (action === 'createOrUpdateCustomer') { result = createOrUpdateCustomerPublic(p); }
    else if (action === 'getCustomerAndLatestOrder') { result = getCustomerAndLatestOrder(p.phone); }
    else if (action === 'updateCustomerLocation') { result = updateCustomerLocation(p.customerId, p.latitude, p.longitude); }
    else if (action === 'getCustomerLocation') { result = getCustomerLocation(p.customerId); }
    else if (action === 'getDriveImages')   { result = getDriveImages(p.folderId); }
    else if (action === 'ping' || action === 'test')      { result = { success: true, message: 'pong', ts: new Date().toISOString() }; }
    else if (action === 'getAdminStats')          { result = getAdminStats(); }
    else if (action === 'getStoreOrders')         { result = getStoreOrders(p); }
    else if (action === 'getStoreOrderWindow')    { result = getStoreOrderWindow(p); }
    else if (action === 'setStoreOrderWindow')    { result = setStoreOrderWindow(p); }
    else if (action === 'setNextBatchDate')       { result = setNextBatchDate(p); }
    else if (action === 'bulkUpdateStatus')       { result = bulkUpdateStatus(p); }
    else if (action === 'bulkMarkDelivered')      { result = bulkMarkDelivered(p); }
    else if (action === 'markDeliveredByRouteNos') { result = markDeliveredByRouteNos(p); }
    else if (action === 'markDeliveredByPhones')   { result = markDeliveredByPhones(p); }
    else if (action === 'getRedLocationCustomers') { result = getRedLocationCustomers(p); }
    else if (action === 'reviewLocationOk')        { result = reviewLocationOk(p); }
    else if (action === 'getVendorInvoices')       { result = getVendorInvoices(p); }
    else if (action === 'getOrderMessages')        { result = getOrderMessages(p); }
    else if (action === 'checkAreaMatch')          { result = checkAreaMatch(p); }
    else if (action === 'submitFeedback')          { result = submitFeedback(p); }
    else if (action === 'getFeedback')             { result = getFeedback(p); }
    else if (action === 'updateFeedbackStatus')    { result = updateFeedbackStatus(p); }
    else if (action === 'getLearnedAreaPairs')     { result = getLearnedAreaPairs(); }
    else if (action === 'removeLearnedAreaPair')   { result = removeLearnedAreaPair(p); }
    else if (action === 'adminUpdateOrderStatus') { result = adminUpdateOrderStatus(p); }
    else if (action === 'getActiveBatch')  { result = getActiveBatch(p); }
    else if (action === 'startNewBatch')   { result = startNewBatch(p); }
    else if (action === 'closeBatch')      { result = closeBatch(p); }
    else if (action === 'logClosedVisit')  { result = logClosedVisit(p); }
    else if (action === 'getClosedVisits') { result = getClosedVisits(); }
    else if (action === 'getBatchOrders')   { result = getBatchOrders(p); }
    else if (action === 'reactivateBatch') { result = reactivateBatch(p); }
    else if (action === 'extendBatch')        { result = extendBatch(p); }
    else if (action === 'getPreviousBatches') { result = getPreviousBatches(p); }
    else if (action === 'getStoreVisibility')  { result = getStoreVisibility(); }
    else if (action === 'setStoreVisibility')  { result = setStoreVisibility(p); }
    else if (action === 'getStoresList')   { result = getStoresList(); }
    else if (action === 'saveStore')       { result = saveStore(p); }
    else if (action === 'deleteStore')     { result = deleteStore(p); }
    else if (action === 'setGitHubToken')  { result = setGitHubToken(p.token); }
    else if (action === 'hasGitHubToken')  { result = hasGitHubToken(); }
    else if (action === 'getStoreNote')   { result = getStoreNote(p); }
    else if (action === 'setStoreNote')   { result = setStoreNote(p); }
    else if (action === 'getAdminNote')   { result = getAdminNote(p); }
    else if (action === 'setAdminNote')   { result = setAdminNote(p); }
    else if (action === 'getDeliveryOptions') { result = getDeliveryOptions(p); }
    else if (action === 'setDeliveryOptions') { result = setDeliveryOptions(p); }
    else if (action === 'getDeliveryNotices') { result = getDeliveryNotices(); }
    else if (action === 'setDeliveryNotices') { result = setDeliveryNotices(p); }
    else if (action === 'sendShipTestMail')   { result = sendShipTestMail(); }
    else if (action === 'getInvoiceOrders')   { result = getInvoiceOrders(p); }
    else if (action === 'saveInvoiceEdit')    { result = saveInvoiceEdit(p); }
    else if (action === 'getArchiveList')     { result = getArchiveList(); }
    else if (action === 'archiveDelivered')   { result = archiveDelivered(p); }
    else if (action === 'recordReceipts')     { result = recordReceipts(p); }
    else if (action === 'assignShipNo')       { result = assignShipNo(p); }
    else if (action === 'previewShipCollections') { result = previewShipCollections(p); }
    else if (action === 'saveShipCollections')    { result = saveShipCollections(p); }
    else if (action === 'getMenuItems')       { result = getMenuItems(p); }
    else if (action === 'setMenuItems')       { result = setMenuItems(p); }
    else { result = { success: false, message: 'Unknown action: ' + action }; }
  } catch(err) {
    result = { success: false, message: 'Server error: ' + err.toString() };
  }
  return ContentService.createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const p = {};
    if (e.postData) {
      try { Object.assign(p, JSON.parse(e.postData.contents)); }
      catch(_) { Object.assign(p, e.parameter || {}); }
    } else {
      Object.assign(p, e.parameter || {});
    }
    const fakeE = { parameter: p };
    return doGet(fakeE);
  } catch(err) {
    return ContentService.createTextOutput(JSON.stringify({ success: false, message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function getOrderWindow() {
  try {
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) return { success: true, isOpen: false, phase: 'no_settings', message: 'Order window not configured' };

    const rows = sheet.getDataRange().getValues();
    const cfg  = {};
    rows.forEach(r => { if (r[0]) cfg[r[0].toString().trim()] = r[1]; });

    const start = cfg['window_start'] ? new Date(cfg['window_start']) : null;
    const end   = cfg['window_end']   ? new Date(cfg['window_end'])   : null;

    if (!start || !end) return { success: true, isOpen: false, phase: 'no_settings', message: 'Window not set' };

    const now = new Date();
    let phase, isOpen;
    if (now < start) { phase = 'before_open'; isOpen = false; }
    else if (now <= end) { phase = 'open'; isOpen = true; }
    else { phase = 'closed'; isOpen = false; }

    return {
      success: true,
      isOpen,
      phase,
      start: start.toISOString(),
      end  : end.toISOString(),
      now  : now.toISOString(),
      message: isOpen ? 'Orders are open' : (phase === 'before_open' ? 'Not open yet' : 'Orders closed'),
    };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function setOrderWindow(p) {
  try {
    if (!p.start || !p.end) return { success: false, message: 'start and end required' };
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    let sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) {
      sheet = ss.insertSheet(SHEET_SETTINGS);
      sheet.appendRow(['Key', 'Value', 'Description']);
      sheet.getRange(1,1,1,3).setFontWeight('bold');
    }
    _upsertSetting(sheet, 'window_start', p.start);
    _upsertSetting(sheet, 'window_end',   p.end);
    _upsertSetting(sheet, 'window_status','open');
    return { success: true, message: 'Order window set', start: p.start, end: p.end };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function closeOrderWindow() {
  try {
    const ss      = SpreadsheetApp.openById(SPREADSHEET_ID);
    const ts      = _timestamp('Asia/Dubai');
    let   updated = 0;

    _getAllStoreKeys().forEach(name => {
      const sheet = ss.getSheetByName(name);
      if (!sheet) return;
      const last = sheet.getLastRow();
      for (let i = 2; i <= last; i++) {
        if (sheet.getRange(i, ORD_STATUS).getValue() === 'New') {
          sheet.getRange(i, ORD_STATUS).setValue('Preparing');
          sheet.getRange(i, ORD_UPDATED).setValue(ts);
          updated++;
        }
      }
    });

    const settings = ss.getSheetByName(SHEET_SETTINGS);
    if (settings) _upsertSetting(settings, 'window_status', 'closed');

    return { success: true, updated, message: `${updated} orders moved to Preparing` };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function submitOrder(p) {
  try {
    if (!p.phone)     return { success: false, message: 'Phone required' };
    if (!p.orderText) return { success: false, message: 'Order text required' };

    const ss         = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheetName  = _validSheet(p.store || p.sheet) || SHEET_ORDERS;
    let   sheet      = ss.getSheetByName(sheetName);
    if (!sheet) sheet = _setupOrderSheet(ss, sheetName);

    const custResult = getCustomer(p.phone.trim());
    let   customerId = '';
    let   storedLocation = '';
    if (custResult.success && custResult.customer) {
      customerId = custResult.customer.id;
      if (!p.name) p.name = String(custResult.customer.name || '');
      const rawLoc = custResult.customer.location || '';
      storedLocation = /maps\?q=(-?\d+\.?\d*),(-?\d+\.?\d*)/.test(rawLoc) ? rawLoc : '';
      if (!storedLocation) {
        storedLocation = _buildLocationUrl(custResult.customer.latitude, custResult.customer.longitude, '');
      }
      if (!_hasSavedLocation(custResult.customer.latitude, custResult.customer.longitude, rawLoc)) storedLocation = '';   // only the default map point → not a real pin
      if (!storedLocation && /^https?:/i.test(String(rawLoc).trim())) storedLocation = String(rawLoc).trim();
    } else {
      const r = createOrUpdateCustomer({
        phone: p.phone, name: p.name || 'Customer',
        area: p.area || 'غير محدد', address: p.address || 'غير محدد',
        whatsapp: p.whatsapp || p.phone, userTimezone: p.userTimezone || 'Asia/Dubai',
      });
      if (r.success) customerId = r.customerId;
    }

    let batchId = '';
    try {
      const batchResult = getActiveBatch({ store: sheetName });
      if (batchResult.batchId && batchResult.isActive) {
        batchId = batchResult.batchId;
      } else if (!batchResult.batchId) {
        const nb = startNewBatch({ store: sheetName });
        batchId = nb.batchId || '';
      }
      if (!batchId && batchResult.batchId) batchId = batchResult.batchId;
    } catch(_) {}

    const lock = LockService.getScriptLock();
    let mailJob = null;   // shipping alert e-mail, sent right after the lock is released
    try { lock.waitLock(20000); }
    catch (e) { return { success: false, message: 'السيرفر مشغول لحظات — دوس "تسجيل الطلب" تاني (اختياراتك لسه موجودة)' }; }
    try {

    if (customerId) {
      const dupWindowMs = 60000;
      const nowMs       = Date.now();
      const lastRowChk  = sheet.getLastRow();
      if (lastRowChk >= 2) {
        const chkIds   = sheet.getRange(2, ORD_ID, lastRowChk - 1, 1).getValues();
        const chkCust  = sheet.getRange(2, ORD_CUSTOMER, lastRowChk - 1, 1).getValues();
        const chkItems = sheet.getRange(2, ORD_ITEMS, lastRowChk - 1, 1).getValues();
        for (let ci = 0; ci < chkIds.length; ci++) {
          const rId = String(chkIds[ci][0] || '').trim();
          if (String(chkCust[ci][0] || '').trim() !== customerId.toString().trim()) continue;
          if (String(chkItems[ci][0] || '').trim() !== p.orderText.trim()) continue;
          const rTs = parseInt(rId.replace(/^O/, ''), 10);
          if (!isNaN(rTs) && (nowMs - rTs) < dupWindowMs) {
            return { success: true, orderId: rId, customerId, duplicate: true, sheet: sheetName, status: 'New', message: 'تم استلام هذا الطلب بالفعل' };
          }
        }
      }
    }

    const orderId    = 'O' + Date.now();
    const ts         = _timestamp(p.userTimezone || 'Asia/Dubai');
    const locationUrl = storedLocation || _buildLocationUrl(p.latitude, p.longitude, p.location);   // saved pin first, never the device's current position
    const newRow     = sheet.getLastRow() + 1;

    sheet.getRange(newRow, ORD_ID).setValue(orderId);
    sheet.getRange(newRow, ORD_CUSTOMER).setValue(customerId);
    sheet.getRange(newRow, ORD_ITEMS).setValue(p.orderText.trim());
    sheet.getRange(newRow, ORD_NAME).setValue(p.name || '');
    sheet.getRange(newRow, ORD_PHONE).setValue(p.phone.trim());
    sheet.getRange(newRow, ORD_DATE).setValue(ts);
    sheet.getRange(newRow, ORD_STATUS).setValue('New');
    sheet.getRange(newRow, ORD_UPDATED).setValue(ts);
    if (p.notes)          sheet.getRange(newRow, ORD_NOTES).setValue(p.notes);
    if (locationUrl)      sheet.getRange(newRow, ORD_LOCATION).setValue(locationUrl);
    if (p.vendor)         sheet.getRange(newRow, ORD_VENDOR).setValue(p.vendor);
    if (batchId)          sheet.getRange(newRow, ORD_BATCH).setValue(batchId);
    if (p.deliveryOption) sheet.getRange(newRow, ORD_DELIVERY).setValue(p.deliveryOption);
    if (p.paymentMethod)  sheet.getRange(newRow, ORD_PAYMENT).setValue('طريقة الدفع: ' + p.paymentMethod);
    if (p.invoiceTotal !== undefined && p.invoiceTotal !== '') sheet.getRange(newRow, ORD_INVOICE).setValue(Number(p.invoiceTotal) || 0);
    if (p.invoiceBreakdown) sheet.getRange(newRow, ORD_INVOICE_TEXT).setValue(String(p.invoiceBreakdown));
    if (p.itemsStructured)  sheet.getRange(newRow, ORD_ITEMS_STRUCTURED).setValue(String(p.itemsStructured));
    try { _flagPaintRow(ss, sheet, newRow, p.phone); } catch (_) {}

    SpreadsheetApp.flush();
    let present = String(sheet.getRange(newRow, ORD_ID).getValue() || '').trim() === orderId;
    if (!present) {
      const lastNow = sheet.getLastRow();
      if (lastNow >= 2) {
        present = sheet.getRange(2, ORD_ID, lastNow - 1, 1).getValues()
          .some(function(r) { return String(r[0] || '').trim() === orderId; });
      }
    }
    if (!present) return { success: false, message: 'الطلب ما اتسجلش في الشيت — دوس "تسجيل الطلب" تاني (اختياراتك لسه موجودة)' };

    if (_isShippingOption(p.deliveryOption)) {
      mailJob = { kind: 'new', sheet: sheetName, orderId: orderId, name: p.name || '', phone: p.phone.trim(),
                  details: String(p.invoiceBreakdown || p.orderText).trim(), total: p.invoiceTotal,
                  location: locationUrl, option: p.deliveryOption };
    }
    return { success: true, orderId, customerId, batchId, timestamp: ts, sheet: sheetName, status: 'New', verified: true };
    } finally {
      lock.releaseLock();
      if (mailJob) { try { _sendShipMail(mailJob); } catch (mailErr) { _shipMailFail(mailErr); } }
    }
  } catch(err) {
    return { success: false, message: 'submitOrder error: ' + err.toString() };
  }
}

function updateOrderItems(p) {
  try {
    if (!p.orderId) return { success: false, message: 'orderId required' };
    if (!p.items)   return { success: false, message: 'items required' };

    const ss        = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheetName = _validSheet(p.sheet) || SHEET_ORDERS;
    const sheet     = ss.getSheetByName(sheetName);
    if (!sheet) return { success: false, message: 'Sheet not found: ' + sheetName };

    const lastRow = sheet.getLastRow();
    for (let i = 2; i <= lastRow; i++) {
      const rowId = sheet.getRange(i, ORD_ID).getValue();
      if (rowId && rowId.toString().trim() === p.orderId.toString().trim()) {
        const status = sheet.getRange(i, ORD_STATUS).getValue();
        if (status !== 'New') {
          return { success: false, message: 'Cannot edit — order status is: ' + status };
        }
        const ts = _timestamp('Asia/Dubai');
        sheet.getRange(i, ORD_ITEMS).setValue(p.items.trim());
        sheet.getRange(i, ORD_UPDATED).setValue(ts);
        return { success: true, orderId: p.orderId, status, timestamp: ts, message: 'Order updated' };
      }
    }
    return { success: false, message: 'Order not found: ' + p.orderId };
  } catch(err) {
    return { success: false, message: 'updateOrderItems error: ' + err.toString() };
  }
}

function updateOrderWithNewId(p) {
  try {
    if (!p.orderId) return { success: false, message: 'orderId required' };
    if (!p.items)   return { success: false, message: 'items required' };

    const ss        = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheetName = _validSheet(p.sheet) || SHEET_ORDERS;
    const sheet     = ss.getSheetByName(sheetName);
    if (!sheet) return { success: false, message: 'Sheet not found: ' + sheetName };

    const lastRow = sheet.getLastRow();
    for (let i = 2; i <= lastRow; i++) {
      const rowId = (sheet.getRange(i, ORD_ID).getValue() || '').toString().trim();
      if (rowId === p.orderId.toString().trim()) {
        const status = sheet.getRange(i, ORD_STATUS).getValue();
        if (status !== 'New') {
          return { success: false, message: 'Cannot edit — order status is: ' + status };
        }
        const newOrderId = 'O' + Date.now();
        const ts         = _timestamp('Asia/Dubai');
        const oldOpt     = String(sheet.getRange(i, ORD_DELIVERY).getValue() || '');
        const oldDetails = String(sheet.getRange(i, ORD_INVOICE_TEXT).getValue() || '') || String(sheet.getRange(i, ORD_ITEMS).getValue() || '');
        sheet.getRange(i, ORD_ID).setValue(newOrderId);       // New OrderID
        sheet.getRange(i, ORD_ITEMS).setValue(p.items.trim()); // Updated items
        sheet.getRange(i, ORD_DATE).setValue(ts);              // Updated OrderDate
        sheet.getRange(i, ORD_UPDATED).setValue(ts);           // UpdatedAt
        if (p.notes !== undefined)          sheet.getRange(i, ORD_NOTES).setValue(p.notes);    // Updated Notes
        if (p.deliveryOption !== undefined) sheet.getRange(i, ORD_DELIVERY).setValue(p.deliveryOption); // Updated delivery choice
        if (p.paymentMethod !== undefined)  sheet.getRange(i, ORD_PAYMENT).setValue(p.paymentMethod ? ('طريقة الدفع: ' + p.paymentMethod) : '');   // Updated payment method
        if (p.invoiceTotal !== undefined)   sheet.getRange(i, ORD_INVOICE).setValue(Number(p.invoiceTotal) || 0); // Updated invoice total
        if (p.invoiceBreakdown !== undefined) sheet.getRange(i, ORD_INVOICE_TEXT).setValue(String(p.invoiceBreakdown || '')); // Updated invoice breakdown
        if (p.itemsStructured !== undefined) sheet.getRange(i, ORD_ITEMS_STRUCTURED).setValue(String(p.itemsStructured || '')); // Updated structured items (stable-id based)
        try {
          const newOpt = (p.deliveryOption !== undefined) ? String(p.deliveryOption || '') : oldOpt;
          const wasShip = _isShippingOption(oldOpt), isShip = _isShippingOption(newOpt);
          if (wasShip || isShip) {
            _sendShipMail({
              kind: (wasShip && isShip) ? 'edit' : (isShip ? 'new' : 'unship'),
              sheet: sheetName, orderId: newOrderId,
              name: String(sheet.getRange(i, ORD_NAME).getValue() || ''), phone: String(sheet.getRange(i, ORD_PHONE).getValue() || ''),
              details: String(sheet.getRange(i, ORD_INVOICE_TEXT).getValue() || '') || String(p.items).trim(),
              oldDetails: oldDetails, total: sheet.getRange(i, ORD_INVOICE).getValue(),
              location: String(sheet.getRange(i, ORD_LOCATION).getValue() || ''), option: newOpt,
            });
          }
        } catch (mailErr) { _shipMailFail(mailErr); }
        return {
          success: true,
          oldOrderId: p.orderId,
          newOrderId,
          status,
          timestamp: ts,
          message: 'Order updated with new ID'
        };
      }
    }
    return { success: false, message: 'Order not found: ' + p.orderId };
  } catch(err) {
    return { success: false, message: 'updateOrderWithNewId error: ' + err.toString() };
  }
}

function getOrdersByPhone(p) {
  try {
    if (!p.phone) return { success: false, message: 'Phone required' };

    const ss        = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheetName = _validSheet(p.sheet) || SHEET_ORDERS;
    const sheet     = ss.getSheetByName(sheetName);
    if (!sheet) return { success: true, orders: [] };

    const custResult = getCustomer(p.phone.trim());
    if (!custResult.success || !custResult.customer) {
      return { success: true, orders: [] };
    }
    const customerId = custResult.customer.id;

    const lastRow = sheet.getLastRow();
    const orders  = [];
    const width = Math.min(ORD_ITEMS_STRUCTURED, sheet.getMaxColumns());
    const all = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, width).getValues() : [];
    for (let i = 0; i < all.length; i++) {
      const row  = all[i];
      const cell = function(col) { return row[col - 1] === undefined ? '' : row[col - 1]; };
      const cid = (cell(ORD_CUSTOMER) || '').toString().trim();
      if (cid === customerId.toString().trim()) {
        const status = cell(ORD_STATUS) || 'New';
        const paymentRaw = (cell(ORD_PAYMENT) || '').toString();
        orders.push({
          id    : cell(ORD_ID)    || '',
          items : cell(ORD_ITEMS) || '',
          itemsStructured: cell(ORD_ITEMS_STRUCTURED) || '',
          date  : cell(ORD_DATE)  || '',
          status,
          deliveryOption  : cell(ORD_DELIVERY)     || '',
          paymentMethod   : paymentRaw.replace(/^طريقة الدفع:\s*/, ''),
          invoiceBreakdown: cell(ORD_INVOICE_TEXT) || '',
          invoiceTotal    : cell(ORD_INVOICE)      || 0,
        });
      }
    }
    return { success: true, orders, count: orders.length };
  } catch(err) {
    return { success: false, message: 'getOrdersByPhone error: ' + err.toString() };
  }
}

function cancelOrderByCustomer(p) {
  try {
    if (!p.orderId) return { success: false, message: 'orderId required' };

    const ss        = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheetName = _validSheet(p.sheet) || SHEET_ORDERS;
    const sheet     = ss.getSheetByName(sheetName);
    if (!sheet) return { success: false, message: 'Sheet not found: ' + sheetName };

    const lastRow = sheet.getLastRow();
    for (let i = 2; i <= lastRow; i++) {
      const rowId = (sheet.getRange(i, ORD_ID).getValue() || '').toString().trim();
      if (rowId === p.orderId.toString().trim()) {
        const status = sheet.getRange(i, ORD_STATUS).getValue();
        if (status !== 'New') {
          return { success: false, message: 'لا يمكن إلغاء الطلب — الحالة الحالية: ' + status };
        }
        var cancelJob = null;
        if (_isShippingOption(sheet.getRange(i, ORD_DELIVERY).getValue())) {
          cancelJob = {
            kind: 'cancel', sheet: sheetName, orderId: p.orderId,
            name: String(sheet.getRange(i, ORD_NAME).getValue() || ''), phone: String(sheet.getRange(i, ORD_PHONE).getValue() || ''),
            details: String(sheet.getRange(i, ORD_INVOICE_TEXT).getValue() || '') || String(sheet.getRange(i, ORD_ITEMS).getValue() || ''),
            total: sheet.getRange(i, ORD_INVOICE).getValue(), option: String(sheet.getRange(i, ORD_DELIVERY).getValue() || ''),
          };
        }
        sheet.deleteRow(i); // ← permanently remove from sheet
        if (cancelJob) { try { _sendShipMail(cancelJob); } catch (mailErr) { _shipMailFail(mailErr); } }
        return { success: true, orderId: p.orderId, message: 'Order cancelled and removed' };
      }
    }
    return { success: false, message: 'Order not found: ' + p.orderId };
  } catch(err) {
    return { success: false, message: 'cancelOrderByCustomer error: ' + err.toString() };
  }
}

function updateOrder(p) {
  try {
    if (!p.orderId)   return { success: false, message: 'orderId required' };
    if (!p.orderText) return { success: false, message: 'orderText required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(_validSheet(p.sheet) || SHEET_ORDERS);
    if (!sheet) return { success: false, message: 'Sheet not found' };
    const last = sheet.getLastRow();
    for (let i = 2; i <= last; i++) {
      if (sheet.getRange(i, ORD_ID).getValue().toString().trim() === p.orderId) {
        const ts = _timestamp('Asia/Dubai');
        sheet.getRange(i, ORD_ITEMS).setValue(p.orderText.trim());
        sheet.getRange(i, ORD_STATUS).setValue(p.status || 'New');
        sheet.getRange(i, ORD_UPDATED).setValue(ts);
        return { success: true, orderId: p.orderId, timestamp: ts };
      }
    }
    return { success: false, message: 'Order not found' };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

const AREA_ALIASES = [
  ['الدانة', 'الدانه', 'danah', 'al danah', 'al dana', 'dana'],
  ['الخالدية', 'الخالديه', 'khalidiya', 'al khalidiya', 'المنهل', 'al manhal', 'manhal'],
  ['جزيرة الريم', 'ريم', 'reem island', 'al reem island', 'reem', 'al reem'],
  ['خليفة', 'مدينة خليفة', 'khalifa', 'khalifa city', 'خليفة أ', 'خليفة ا', 'خليفة ب'],
  ['الروضة', 'الروضه', 'rawdah', 'al rawdah', 'الروضات', 'rawdat'],
  ['مدينة شخبوط', 'شخبوط', 'shakhbout', 'shakhbout city'],
  ['بني ياس', 'baniyas', 'bani yas', 'baniyas east', 'baniyas west'],
  ['الشامخة', 'shamkha', 'al shamkha', 'shamka'],
  ['ربدان', 'rabdan'],
  ['مسفح', 'مصفح', 'musaffah', 'mussafah', 'musafah'],
  ['الكورنيش', 'corniche', 'al corniche'],
  ['جزيرة ياس', 'yas island', 'yas'],
  ['السعديات', 'saadiyat', 'saadiyat island'],
  ['البطين', 'al bateen', 'bateen'],
  ['المشرف', 'al mushrif', 'mushrif'],
  ['المنطقة السياحية', 'tourist club area', 'tca'],
  ['محمد بن زايد', 'mohammed bin zayed', 'mbz', 'mohamed bin zayed'],
  ['الريف', 'al reef', 'reef'],
  ['الراحة', 'al raha', 'raha'],
];

function _normalizeAreaText(s) {
  return String(s || '')
    .trim().toLowerCase()
    .replace(/[إأآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .replace(/^ال/, '')
    .replace(/^al /, '');
}

function _textsOverlap(a, b) {
  if (!a || !b) return false;
  return a.indexOf(b) !== -1 || b.indexOf(a) !== -1;
}

function _stripEmiratePrefix(area) {
  var parts = String(area || '').split(' - ');
  return parts[parts.length - 1].trim();
}

function _areaMatches(customerArea, candidateNames) {
  var ca = _normalizeAreaText(_stripEmiratePrefix(customerArea));
  var candidates = (candidateNames || []).filter(Boolean).map(_normalizeAreaText);
  if (!ca || !candidates.length) return null; // nothing usable to compare

  for (var i = 0; i < candidates.length; i++) {
    if (_textsOverlap(ca, candidates[i])) return true;
  }
  for (var g = 0; g < AREA_ALIASES.length; g++) {
    var group = AREA_ALIASES[g].map(_normalizeAreaText);
    var caInGroup = group.some(function(a) { return _textsOverlap(a, ca); });
    if (!caInGroup) continue;
    for (var j = 0; j < candidates.length; j++) {
      if (group.some(function(a) { return _textsOverlap(a, candidates[j]); })) return true;
    }
  }
  var learned = _loadLearnedAreaPairs();
  for (var l = 0; l < learned.length; l++) {
    if (!_textsOverlap(ca, learned[l].typed)) continue;
    for (var k = 0; k < candidates.length; k++) {
      if ((learned[l].detected || []).some(function(d) { return _textsOverlap(d, candidates[k]); })) return true;
    }
  }
  return false;
}

function _reverseGeocodeSuburb(lat, lng) {
  try {
    var key = PropertiesService.getScriptProperties().getProperty(LOCATIONIQ_KEY_PROP);
    if (!key) return null;
    var url = 'https://us1.locationiq.com/v1/reverse?key=' + encodeURIComponent(key)
      + '&lat=' + encodeURIComponent(lat) + '&lon=' + encodeURIComponent(lng)
      + '&format=json&accept-language=ar,en&normalizeaddress=1';
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    var addr = (JSON.parse(res.getContentText()) || {}).address || {};
    return [addr.suburb, addr.neighbourhood, addr.city_district];
  } catch(e) {
    console.warn('_reverseGeocodeSuburb error:', e.toString());
    return null;
  }
}

function checkAreaMatch(p) {
  try {
    var lat = parseFloat(p && p.lat), lng = parseFloat(p && p.lng), area = String((p && p.area) || '');
    if (isNaN(lat) || isNaN(lng) || !area) return { success: true, match: null };
    var cands = _reverseGeocodeSuburb(lat, lng);
    if (!cands) return { success: true, match: null };
    var m = _areaMatches(area, cands);
    var det = cands.filter(Boolean);
    return { success: true, match: m, typed: _stripEmiratePrefix(area), detected: det[0] || '', detectedAll: det };
  } catch (e) {
    return { success: true, match: null };
  }
}

function _checkLocationAreaMatch(area, lat, lng) {
  if (!area || !lat || !lng) return '';
  var candidates = _reverseGeocodeSuburb(lat, lng);
  if (!candidates) return '';
  var result = _areaMatches(area, candidates);
  return result === null ? '' : (result ? 'TRUE' : 'FALSE');
}

function _areaFlag(v) {
  if (v === true) return 'TRUE';
  if (v === false) return 'FALSE';
  var t = String(v == null ? '' : v).trim().toUpperCase();
  return (t === 'TRUE' || t === 'FALSE') ? t : '';
}

var __learnedAreaCache = null;

function _loadLearnedAreaPairs() {
  if (__learnedAreaCache) return __learnedAreaCache;
  var list = [];
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(LEARNED_AREAS_PROP);
    var a = raw ? JSON.parse(raw) : [];
    if (Array.isArray(a)) list = a;
  } catch(e) {}
  __learnedAreaCache = list;
  return list;
}

function _saveLearnedAreaPairs(list) {
  __learnedAreaCache = list;
  PropertiesService.getScriptProperties().setProperty(LEARNED_AREAS_PROP, JSON.stringify(list));
}

function _locationSig(area, lat, lng) {
  var la = parseFloat(lat), ln = parseFloat(lng);
  return _normalizeAreaText(_stripEmiratePrefix(area)) + '|' + (isNaN(la) ? '' : la.toFixed(5)) + '|' + (isNaN(ln) ? '' : ln.toFixed(5));
}

function _saveAreaMatch(sheet, row, area, lat, lng) {
  var result = '';
  try {
    var cands = _reverseGeocodeSuburb(lat, lng);
    if (cands) {
      var m = _areaMatches(area, cands);
      result = m === null ? '' : (m ? 'TRUE' : 'FALSE');
      sheet.getRange(row, COL_AREA_DETECTED).setValue(cands.filter(Boolean).join(' | '));
    }
    if (result !== 'TRUE' && String(sheet.getRange(row, COL_AREA_REVIEWED).getValue() || '') === _locationSig(area, lat, lng)) {
      result = 'TRUE'; // admin already confirmed this exact area + pin
    }
  } catch(e) {
    console.warn('_saveAreaMatch error:', e.toString());
  }
  sheet.getRange(row, COL_AREA_MATCH).setValue(result);
  return result;
}

function _parseLatLngFromLink(url) {
  var s = String(url == null ? '' : url).trim();
  if (!s) return null;
  try { s = decodeURIComponent(s); } catch (_) {}
  var m = /[?&](?:q|query|ll|destination|daddr)=(?:loc:)?\s*(-?\d{1,3}(?:\.\d+)?)\s*,[\s+]*(-?\d{1,3}(?:\.\d+)?)/i.exec(s)
       || /!3d(-?\d{1,3}(?:\.\d+)?)!4d(-?\d{1,3}(?:\.\d+)?)/.exec(s)       // the pin itself
       || /\/(?:search|place)\/(-?\d{1,3}\.\d+)\s*,[\s+]*(-?\d{1,3}\.\d+)/.exec(s)
       || (s.indexOf('/maps/dir/') < 0 && /@(-?\d{1,3}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)/.exec(s))  // "@" = map centre
       || /^\s*(-?\d{1,3}\.\d+)\s*[,\s]\s*(-?\d{1,3}\.\d+)\s*$/.exec(s);
  if (m) return _validLatLng(parseFloat(m[1]), parseFloat(m[2]));
  var d = /(\d{1,3})\s*°\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:\.\d+)?)\s*(?:["″”]|'')\s*([NS])[\s+,]*(\d{1,3})\s*°\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:\.\d+)?)\s*(?:["″”]|'')\s*([EW])/i.exec(s);
  if (!d) return null;
  var deg = function (a, b, c, hemi) {
    var v = Number(a) + Number(b) / 60 + Number(c) / 3600;
    return Number((/[SW]/i.test(hemi) ? -v : v).toFixed(7));
  };
  return _validLatLng(deg(d[1], d[2], d[3], d[4]), deg(d[5], d[6], d[7], d[8]));
}

function _validLatLng(lat, lng) {
  if (isNaN(lat) || isNaN(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat: lat, lng: lng };
}

function _shortMapUrl(text) {
  var m = /(?:https?:\/\/)?(?:maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/maps)\/[A-Za-z0-9_\-]+(?:\?[^\s]*)?/i.exec(String(text || ''));
  if (!m) return '';
  return /^https?:/i.test(m[0]) ? m[0] : 'https://' + m[0];
}

function _expandShortMapLink(url) {
  try {
    for (var hop = 0; hop < 5; hop++) {
      var res = UrlFetchApp.fetch(url, { followRedirects: false, muteHttpExceptions: true });
      var headers = res.getHeaders();
      var next = String(headers['Location'] || headers['location'] || '');
      if (!next) return null;
      var cont = /^https:\/\/(?:consent\.google\.[^\/]+|[^\/]*google\.[^\/]+\/sorry)[^?]*\?(?:.*&)?continue=([^&]+)/i.exec(next);
      if (cont) next = decodeURIComponent(cont[1]);
      var ll = _parseLatLngFromLink(next);
      if (ll) return ll;
      if (!/^https:\/\/(?:[a-z0-9\-]+\.)*(?:google\.[a-z.]+|goo\.gl)\//i.test(next)) return null;
      url = next;
    }
  } catch (e) {
    console.warn('_expandShortMapLink: ' + e);
  }
  return null;
}

function _effectiveLatLng(loc, lat, lng) {
  var ll = _parseLatLngFromLink(loc);
  if (ll) return ll;
  var a = parseFloat(lat), b = parseFloat(lng);
  return (!isNaN(a) && !isNaN(b) && (a !== 0 || b !== 0)) ? { lat: a, lng: b } : null;
}

function _syncLocationCells(sheet, maxRecheck) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var data = sheet.getRange(2, 1, last - 1, COL_AREA_DETECTED).getValues();
  var fixed = 0, rechecked = 0;
  data.forEach(function(r, i) {
    var ll = _parseLatLngFromLink(r[COL_LOCATION - 1]);
    if (!ll) return;
    var la = parseFloat(r[COL_LAT - 1]), ln = parseFloat(r[COL_LNG - 1]);
    if (isNaN(la) || isNaN(ln)) return;                                   // nothing stale to correct
    if (Math.abs(la - ll.lat) < 1e-5 && Math.abs(ln - ll.lng) < 1e-5) return;
    var row = i + 2;
    sheet.getRange(row, COL_LAT).setValue(ll.lat);
    sheet.getRange(row, COL_LNG).setValue(ll.lng);
    fixed++;
    var area = String(r[COL_AREA - 1] || '');
    if (area && rechecked < (maxRecheck || 0)) { rechecked++; _saveAreaMatch(sheet, row, area, ll.lat, ll.lng); }
    else { sheet.getRange(row, COL_AREA_MATCH).setValue(''); sheet.getRange(row, COL_AREA_DETECTED).setValue(''); }
  });
  return fixed;
}

var LOCATION_WARNING = '⚠️ السيستم مش عارف يقرا اللوكيشن ده';

function _locationCellTexts(cell) {
  var raw = String(cell.getValue() || '').trim(), link = '';
  try { link = String(cell.getRichTextValue().getLinkUrl() || ''); } catch (_) {}
  return { raw: raw, link: link };
}

function _applyLocationRow(sheet, row, allowFetch) {
  var cell = sheet.getRange(row, COL_LOCATION);
  var t = _locationCellTexts(cell);
  var ll = _parseLatLngFromLink(t.raw) || _parseLatLngFromLink(t.link);
  var shortUrl = ll ? '' : (_shortMapUrl(t.raw) || _shortMapUrl(t.link));
  if (shortUrl) {
    if (!allowFetch) return;                        // onLocationEdit opens it
    ll = _expandShortMapLink(shortUrl);
  }
  var warned = String(cell.getNote() || '').indexOf(LOCATION_WARNING) === 0;
  if (ll) {
    var canonical = 'https://www.google.com/maps?q=' + ll.lat + ',' + ll.lng;
    var kept = /^https:\/\/www\.google\.com\/maps\?q=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(t.raw);
    if (!kept) cell.setValue(canonical);
    sheet.getRange(row, COL_LAT).setValue(ll.lat);
    sheet.getRange(row, COL_LNG).setValue(ll.lng);
    sheet.getRange(row, COL_AREA_DETECTED).setValue('');
    sheet.getRange(row, COL_AREA_MATCH).setValue('');
  }
  if (!ll && t.raw) {
    cell.setNote(LOCATION_WARNING + '\nابعتي للعميلة تبعت اللوكيشن تاني، أو انسخي الإحداثيات من الخريطة والزقيها هنا.\nلحد ما تتصلح، ترتيب التوصيل بيستخدم المكان القديم لو موجود.');
    cell.setBackground('#f4cccc');
  } else if (warned) {
    cell.setNote('');
    cell.setBackground(null);
  }
}

function _editedLocationRows(e) {
  var sh = e && e.range && e.range.getSheet();
  if (!sh || sh.getName() !== 'DataBase') return null;
  if (COL_LOCATION < e.range.getColumn() || COL_LOCATION > e.range.getLastColumn()) return null;
  var rows = [], r1 = Math.max(2, e.range.getRow()), r2 = Math.min(e.range.getLastRow(), r1 + 199);
  for (var row = r1; row <= r2; row++) rows.push(row);
  return { sheet: sh, rows: rows };
}

function onEdit(e) {
  try {
    var sh = e && e.range && e.range.getSheet();
    if (sh && sh.getName() === WA_SHEET) {
      if (e.range.getRow() >= WA_RULE_FIRST && e.range.getLastRow() < WA_RULE_FIRST + WA_RULE_ROWS && e.range.getColumn() <= 3) buildWhatsappMessages();
      return;
    }
    if (sh && sh.getName() === FLAG_SHEET) { flagRefreshOrders(); return; }
    var hit = _editedLocationRows(e);
    if (hit) hit.rows.forEach(function (row) { _applyLocationRow(hit.sheet, row, false); });
  } catch (err) { /* never block an edit */ }
}

function onLocationEdit(e) {
  try {
    var hit = _editedLocationRows(e), opened = 0;
    if (!hit) return;
    hit.rows.forEach(function (row) {
      var t = _locationCellTexts(hit.sheet.getRange(row, COL_LOCATION));
      if (_parseLatLngFromLink(t.raw) || _parseLatLngFromLink(t.link)) return;
      if (!(_shortMapUrl(t.raw) || _shortMapUrl(t.link)) || ++opened > 30) return;
      _applyLocationRow(hit.sheet, row, true);
    });
  } catch (err) { console.warn('onLocationEdit: ' + err); }
}

function _ensureLocationTrigger() {
  try {
    var exists = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'onLocationEdit'; });
    if (!exists) ScriptApp.newTrigger('onLocationEdit').forSpreadsheet(SPREADSHEET_ID).onEdit().create();
  } catch (e) { console.warn('_ensureLocationTrigger: ' + e); }
}

function _activeCustomerKeys(ss) {
  var ids = {}, phones = {};
  _getAllStoreKeys().forEach(function(store) {
    var sh = ss.getSheetByName(store);
    if (!sh || sh.getLastRow() < 2) return;
    var data = sh.getRange(2, 1, sh.getLastRow() - 1, Math.max(ORD_PHONE, ORD_STATUS)).getValues();
    data.forEach(function(r) {
      var st = String(r[ORD_STATUS - 1] || '').trim();
      if (st !== 'New' && st !== 'Preparing') return;
      var id = String(r[ORD_CUSTOMER - 1] || '').trim();
      if (id) ids[id] = true;
      var pk = _phoneKey(_cleanPhone(r[ORD_PHONE - 1]));
      if (pk) phones[pk] = true;
    });
  });
  return { ids: ids, phones: phones };
}

function _reevaluateRedRows(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var data = sheet.getRange(2, 1, last - 1, COL_AREA_DETECTED).getValues();
  var cleared = 0;
  data.forEach(function(r, i) {
    if (_areaFlag(r[COL_AREA_MATCH - 1]) !== 'FALSE') return;
    var detected = String(r[COL_AREA_DETECTED - 1] || '').split(' | ').filter(Boolean);
    if (detected.length && _areaMatches(String(r[COL_AREA - 1] || ''), detected) === true) {
      sheet.getRange(i + 2, COL_AREA_MATCH).setValue('TRUE');
      cleared++;
    }
  });
  return cleared;
}

function getRedLocationCustomers(p) {
  try {
    var ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    var sheet = ss.getSheetByName('DataBase');
    if (!sheet || sheet.getLastRow() < 2) return { success: true, customers: [], cleared: 0, pending: 0 };
    var all     = String((p && p.all) || '') === '1';
    var active  = all ? null : _activeCustomerKeys(ss);
    _syncLocationCells(sheet, 15);                 // pins the admin corrected via the Location link
    var cleared = _reevaluateRedRows(sheet);

    var last = sheet.getLastRow();
    var data = sheet.getRange(2, 1, last - 1, COL_AREA_DETECTED).getValues();
    var out = [], lookups = 0, pending = 0, MAX_LOOKUPS = 20;
    data.forEach(function(r, i) {
      if (_areaFlag(r[COL_AREA_MATCH - 1]) !== 'FALSE') return;
      var id = String(r[COL_ID - 1] || '').trim();
      if (active && !(active.ids[id] || active.phones[_phoneKey(_cleanPhone(r[COL_PHONE - 1]))])) return;
      var row = i + 2, lat = r[COL_LAT - 1], lng = r[COL_LNG - 1];
      var detected = String(r[COL_AREA_DETECTED - 1] || '').split(' | ').filter(Boolean);
      if (!detected.length && lat && lng) {
        if (lookups >= MAX_LOOKUPS) { pending++; }
        else {
          lookups++;
          var c = _reverseGeocodeSuburb(lat, lng);
          if (c) { detected = c.filter(Boolean); sheet.getRange(row, COL_AREA_DETECTED).setValue(detected.join(' | ')); }
        }
      }
      out.push({
        id: id, name: String(r[COL_NAME - 1] || ''), phone: String(r[COL_PHONE - 1] || ''),
        area: String(r[COL_AREA - 1] || ''), address: String(r[COL_ADDRESS - 1] || ''),
        lat: lat, lng: lng, detected: detected
      });
    });
    return { success: true, customers: out, cleared: cleared, pending: pending, activeOnly: !all };
  } catch(err) {
    return { success: false, message: 'getRedLocationCustomers error: ' + err.toString() };
  }
}

function getOrderMessages(p) {
  try {
    var vendors = String((p && p.vendors) || '').split(',').map(function(v) { return v.trim(); }).filter(Boolean);
    if (!vendors.length) return { success: false, message: 'vendors مطلوب' };
    var ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    var names = _vendorDisplayNames();

    var byId = {}, byPhone = {};
    var db = ss.getSheetByName('DataBase');
    if (db && db.getLastRow() >= 2) {
      db.getRange(2, 1, db.getLastRow() - 1, COL_LNG).getValues().forEach(function(r) {
        var ll   = _effectiveLatLng(r[COL_LOCATION - 1], r[COL_LAT - 1], r[COL_LNG - 1]);
        var link = ll ? 'https://www.google.com/maps?q=' + ll.lat + ',' + ll.lng : String(r[COL_LOCATION - 1] || '').trim();
        var obj  = { name: String(r[COL_NAME - 1] || ''), location: link };
        var id = String(r[COL_ID - 1] || '').trim();
        if (id) byId[id] = obj;
        var pk = _phoneKey(_cleanPhone(r[COL_PHONE - 1]));
        if (pk) byPhone[pk] = obj;
      });
    }

    var out = [];
    vendors.forEach(function(v) {
      var sh = ss.getSheetByName(v);
      if (!sh || sh.getLastRow() < 2) return;
      var batchId = '';
      try { var b = getActiveBatch({ store: v }); if (b && b.batchId) batchId = String(b.batchId).trim(); } catch (_) {}
      var width = Math.max(ORD_ID, ORD_CUSTOMER, ORD_ITEMS, ORD_NAME, ORD_PHONE, ORD_STATUS, ORD_LOCATION, ORD_BATCH);
      sh.getRange(2, 1, sh.getLastRow() - 1, width).getValues().forEach(function(r) {
        var st = String(r[ORD_STATUS - 1] || '').trim();
        if (st !== 'New' && st !== 'Preparing') return;                              // not cancelled / delivered
        var rb = String(r[ORD_BATCH - 1] || '').trim();
        if (batchId && rb && rb !== batchId) return;                                  // this collection only
        var items = String(r[ORD_ITEMS - 1] || '').trim();
        if (!items) return;
        var phone = _cleanPhone(r[ORD_PHONE - 1]);
        var cust  = byId[String(r[ORD_CUSTOMER - 1] || '').trim()] || byPhone[_phoneKey(phone)] || null;
        out.push({
          vendor: v, vendorName: names[v] || v, orderId: String(r[ORD_ID - 1] || ''),
          name: String(r[ORD_NAME - 1] || (cust && cust.name) || ''), phone: phone, items: items,
          location: (cust && cust.location) || String(r[ORD_LOCATION - 1] || '').trim()
        });
      });
    });
    return { success: true, orders: out };
  } catch (err) {
    return { success: false, message: 'getOrderMessages error: ' + err.toString() };
  }
}

function getVendorInvoices(p) {
  try {
    var vendors = String((p && p.vendors) || '').split(',').map(function(v) { return v.trim(); }).filter(Boolean);
    if (!vendors.length) return { success: false, message: 'vendors مطلوب' };
    var ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    var names = _vendorDisplayNames();
    var out   = [];
    vendors.forEach(function(v) {
      var sh = ss.getSheetByName(('تصدير_' + v).substring(0, 95));
      if (!sh || sh.getLastRow() < 2) return;
      sh.getRange(2, 1, sh.getLastRow() - 1, 12).getValues().forEach(function(r) {
        var inv = String(r[11] || '').trim();
        if (!inv) return;
        out.push({
          vendor: v, vendorName: names[v] || v, no: String(r[0]), name: String(r[1] || ''),
          phone: String(r[2] || '').replace(/^'/, ''), invoice: inv
        });
      });
    });
    return { success: true, invoices: out };
  } catch(err) {
    return { success: false, message: 'getVendorInvoices error: ' + err.toString() };
  }
}

const FB_SHEET = 'Feedback';
const FB_HEAD  = ['ID', 'التاريخ', 'المصدر', 'الهاتف', 'أقل تقييم لمتجر', 'تقييم المتاجر',
                  'تقييم التنظيم', 'تقييم التعامل مع المسئولة', 'تقييم التصميم', 'التحديث', 'ملاحظات',
                  'الحالة', 'ملاحظة الأدمن', 'stores_json', 'التحديثات المطلوبة', 'متاجر/سلع مطلوبة'];
const FB_STATUS_LABEL = { new: 'جديد', contacted: 'تم التواصل', resolved: 'تم الحل' };
const FB_PROBLEM_LABEL = { none: 'مفيش مشاكل', solved: 'مشكلة واتحلت', unsolved: 'مشكلة ولسه ماتحلتش' };

function _fbSheet(ss) {
  var sh = ss.getSheetByName(FB_SHEET);
  if (!sh) {
    sh = ss.insertSheet(FB_SHEET);
    sh.getRange(1, 1, 1, FB_HEAD.length).setValues([FB_HEAD]).setFontWeight('bold').setBackground('#e8f4fb');
    sh.setFrozenRows(1);
    sh.getRange('D:D').setNumberFormat('@');   // keep the leading 0 of phone numbers
    sh.getRange('B:B').setNumberFormat('@');
  } else {
    if (sh.getMaxColumns() < FB_HEAD.length) sh.insertColumnsAfter(sh.getMaxColumns(), FB_HEAD.length - sh.getMaxColumns());
    if (String(sh.getRange(1, FB_HEAD.length).getValue() || '') !== FB_HEAD[FB_HEAD.length - 1]) {
      sh.getRange(1, 1, 1, FB_HEAD.length).setValues([FB_HEAD]).setFontWeight('bold').setBackground('#e8f4fb');
    }
  }
  return sh;
}

function _fbClip(v, n) { return String(v == null ? '' : v).replace(/\s+$/, '').slice(0, n); }
function _fbRating(v)  { var n = parseInt(v, 10); return (n >= 1 && n <= 5) ? n : ''; }

var FB_UPDATES_LABEL = { enough: 'كافي ومرضي', more: 'محتاج تحديثات أكتر', unaware: 'مش متابع' };
var FB_LEGACY_STARS = { none: 5, solved: 3, unsolved: 1 };

function _fbStoreLine(s) {
  var head = s.stars ? (s.stars + '/5') : (FB_PROBLEM_LABEL[s.status] || '');
  return s.name + ': ' + head + (s.text ? ' — ' + s.text : '');
}
function _fbStoreStars(s) { return s.stars ? +s.stars : (FB_LEGACY_STARS[s.status] || 0); }

function submitFeedback(p) {
  try {
    p = p || {};
    if (String(p.website || '').trim()) return { success: true };   // honeypot: bots fill the hidden field

    var stores = [];
    try { stores = JSON.parse(p.stores || '[]'); } catch (_) { stores = []; }
    if (!Array.isArray(stores)) stores = [];
    var clean = [], minStars = 0;
    stores.slice(0, 12).forEach(function(s) {
      if (!s || s.never) return;                    // "didn't order from them" — nothing to record
      var entry = { key: _fbClip(s.key, 60), name: _fbClip(s.name, 80), text: _fbClip(s.text, 1500) };
      var stars = _fbRating(s.stars), st = String(s.status || '');
      if (stars) entry.stars = stars;
      else if (FB_PROBLEM_LABEL[st]) entry.status = st;
      else return;
      clean.push(entry);
      var eq = _fbStoreStars(entry);
      if (eq && (!minStars || eq < minStars)) minStars = eq;
    });

    var ratings = [_fbRating(p.r_org), _fbRating(p.r_people), _fbRating(p.r_design)];
    var updates = FB_UPDATES_LABEL[String(p.updates || '')] || '';
    var updatesText = _fbClip(p.updates_text, 1500);
    var wishes = _fbClip(p.wishes, 2000);
    var notes = String(p.v || '') === '2' ? '' : _fbClip(p.notes, 2000);
    if (!clean.length && !updates && !updatesText && !wishes && !notes && ratings.every(function(r) { return r === ''; })) {
      return { success: false, message: 'الرد فاضي' };
    }

    var phone = '';
    var key = _phoneKey(p.phone);
    if (/^5[024568]\d{7}$/.test(key)) phone = '0' + key;   // a valid UAE mobile only — anything else is dropped

    var src = ({ order: 'بعد الطلب', home: 'الصفحة الرئيسية', group: 'الجروب' })[String(p.src || '')] || _fbClip(p.src, 30);

    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
      var sh = _fbSheet(ss);
      var storesJson = JSON.stringify(clean);

      var last = sh.getLastRow();
      if (last >= 2) {
        var from = Math.max(2, last - 14);
        var recent = sh.getRange(from, 1, last - from + 1, FB_HEAD.length).getValues();
        var nowMs = Date.now();
        for (var i = recent.length - 1; i >= 0; i--) {
          var ms = parseInt(String(recent[i][0]).replace(/^F/, ''), 10);
          if (isNaN(ms) || nowMs - ms > 120000) continue;
          if (_phoneKey(recent[i][3]) === _phoneKey(phone) && String(recent[i][10]) === notes && String(recent[i][13]) === storesJson &&
              String(recent[i][14]) === updatesText && String(recent[i][15]) === wishes) {
            return { success: true, id: String(recent[i][0]), duplicate: true };
          }
        }
      }

      var id = 'F' + Date.now() + '-' + Math.floor(100 + Math.random() * 900);   // unique even within the same millisecond
      var summary = clean.map(_fbStoreLine).join('\n');
      sh.appendRow([id, _timestamp('Asia/Dubai'), src, phone, minStars || '', summary,
                    ratings[0], ratings[1], ratings[2], updates, notes, FB_STATUS_LABEL.new, '', storesJson,
                    updatesText, wishes]);
      return { success: true, id: id };
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return { success: false, message: 'submitFeedback error: ' + err.toString() };
  }
}

function getFeedback(p) {
  try {
    var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    var sh = ss.getSheetByName(FB_SHEET);
    if (!sh || sh.getLastRow() < 2) return { success: true, items: [], total: 0 };
    var cols = Math.min(FB_HEAD.length, sh.getMaxColumns());
    var rows = sh.getRange(2, 1, sh.getLastRow() - 1, cols).getValues();

    var names = {};
    var db = ss.getSheetByName('DataBase');
    if (db && db.getLastRow() >= 2) {
      db.getRange(2, 1, db.getLastRow() - 1, COL_PHONE).getValues().forEach(function(r) {
        var k = _phoneKey(r[COL_PHONE - 1]);
        if (k) names[k] = String(r[COL_NAME - 1] || '');
      });
    }

    var items = [];
    rows.forEach(function(r) {
      if (!r[0]) return;
      var stores = [];
      try { stores = JSON.parse(r[13] || '[]'); } catch (_) {}
      var minStars = 0;
      stores.forEach(function(s) { var e = _fbStoreStars(s); if (e && (!minStars || e < minStars)) minStars = e; });
      var worst = !minStars ? '' : (minStars <= 2 ? 'low' : (minStars === 3 ? 'mid' : 'good'));
      var date = r[1] instanceof Date ? Utilities.formatDate(r[1], 'Asia/Dubai', 'yyyy-MM-dd HH:mm') : String(r[1] || '').slice(0, 16);
      var phone = _cleanPhone(r[3]);
      items.push({
        id: String(r[0]), date: date, src: String(r[2] || ''),
        phone: phone, customerName: phone ? (names[_phoneKey(phone)] || '') : '',
        worst: worst, minStars: minStars, stores: stores,
        rOrg: r[6] || '', rPeople: r[7] || '', rDesign: r[8] || '',
        updates: String(r[9] || ''), notes: String(r[10] || ''),
        updatesText: String(r[14] || ''), wishes: String(r[15] || ''),
        status: String(r[11] || FB_STATUS_LABEL.new), adminNote: String(r[12] || '')
      });
    });
    items.reverse();
    return { success: true, items: items, total: items.length };
  } catch (err) {
    return { success: false, message: 'getFeedback error: ' + err.toString() };
  }
}

function updateFeedbackStatus(p) {
  try {
    var id = String((p && p.id) || '').trim();
    var label = FB_STATUS_LABEL[String((p && p.status) || '')];
    if (!id || !label) return { success: false, message: 'id/status مطلوبين' };
    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      var sh = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(FB_SHEET);
      if (!sh || sh.getLastRow() < 2) return { success: false, message: 'مفيش ردود' };
      var ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) {
        if (String(ids[i][0]) === id) {
          sh.getRange(i + 2, 12).setValue(label);
          if (p.note !== undefined) sh.getRange(i + 2, 13).setValue(_fbClip(p.note, 1000));
          return { success: true };
        }
      }
      return { success: false, message: 'الرد مش موجود' };
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return { success: false, message: 'updateFeedbackStatus error: ' + err.toString() };
  }
}

function reviewLocationOk(p) {
  try {
    var id = String((p && p.id) || '').trim();
    if (!id) return { success: false, message: 'id مطلوب' };
    var ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    var sheet = ss.getSheetByName('DataBase');
    if (!sheet || sheet.getLastRow() < 2) return { success: false, message: 'DataBase مش موجود' };
    var last = sheet.getLastRow();
    var data = sheet.getRange(2, 1, last - 1, COL_AREA_DETECTED).getValues();
    var row = -1;
    for (var i = 0; i < data.length; i++) {
      if (String(data[i][COL_ID - 1]).trim() === id) { row = i; break; }
    }
    if (row < 0) return { success: false, message: 'العميل مش موجود' };
    var r = data[row], sheetRow = row + 2;
    var area = String(r[COL_AREA - 1] || '');
    var ll = _effectiveLatLng(r[COL_LOCATION - 1], r[COL_LAT - 1], r[COL_LNG - 1]);
    var lat = ll ? ll.lat : '', lng = ll ? ll.lng : '';
    if (!lat || !lng) return { success: false, message: 'العميل ملوش لوكيشن' };

    sheet.getRange(sheetRow, COL_AREA_REVIEWED).setValue(_locationSig(area, lat, lng));
    sheet.getRange(sheetRow, COL_AREA_MATCH).setValue('TRUE');

    var learned = false, clearedOthers = 0;
    if (String(p.learn || '') === '1') {
      var typed    = _normalizeAreaText(_stripEmiratePrefix(area));
      var detected = String(r[COL_AREA_DETECTED - 1] || '').split(' | ').filter(Boolean);
      var detNorm  = detected.map(_normalizeAreaText).filter(function(d) { return d.length >= 2; });
      if (typed.length >= 2 && detNorm.length) {
        var list = _loadLearnedAreaPairs().slice();
        var existing = list.filter(function(x) { return x.typed === typed; })[0];
        if (existing) {
          detNorm.forEach(function(d) { if (existing.detected.indexOf(d) === -1) existing.detected.push(d); });
          existing.detectedLabel = (existing.detectedLabel ? existing.detectedLabel + ' | ' : '') + detected.join(' | ');
        } else {
          list.push({ typed: typed, typedLabel: _stripEmiratePrefix(area), detected: detNorm, detectedLabel: detected.join(' | ') });
        }
        _saveLearnedAreaPairs(list);
        learned = true;
        clearedOthers = _reevaluateRedRows(sheet);
      }
    }
    return { success: true, learned: learned, clearedOthers: clearedOthers };
  } catch(err) {
    return { success: false, message: 'reviewLocationOk error: ' + err.toString() };
  }
}

function getLearnedAreaPairs() {
  try {
    return { success: true, pairs: _loadLearnedAreaPairs().map(function(x) {
      return { typed: x.typed, typedLabel: x.typedLabel || x.typed, detectedLabel: x.detectedLabel || (x.detected || []).join(' | ') };
    }) };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function removeLearnedAreaPair(p) {
  try {
    var typed = String((p && p.typed) || '');
    var list = _loadLearnedAreaPairs().filter(function(x) { return x.typed !== typed; });
    _saveLearnedAreaPairs(list);
    return { success: true, remaining: list.length };
  } catch(err) { return { success: false, message: err.toString() }; }
}

var DEFAULT_PIN = [24.4539, 54.3773];
function _isDefaultPin(lat, lng) {
  var a = parseFloat(lat), b = parseFloat(lng);
  return !isNaN(a) && !isNaN(b) && Math.abs(a - DEFAULT_PIN[0]) < 0.0008 && Math.abs(b - DEFAULT_PIN[1]) < 0.0008;
}
function _hasSavedLocation(lat, lng, loc) {
  var ll = _parseLatLngFromLink(loc);                       // the link wins over the lat/lng cells
  if (ll) return !_isDefaultPin(ll.lat, ll.lng);
  var a = parseFloat(lat), b = parseFloat(lng);
  if (!isNaN(a) && !isNaN(b) && (a !== 0 || b !== 0)) return !_isDefaultPin(a, b);
  return String(loc == null ? '' : loc).trim().length > 0;
}

function _fillLatLng(c) {
  try {
    var ll = _parseLatLngFromLink(c.location);      // the Location link wins over the Latitude/Longitude cells
    if (ll) { c.latitude = ll.lat; c.longitude = ll.lng; }
  } catch (_) {}
  return c;
}

function createOrUpdateCustomer(data) {
  try {
    if (!data.phone || !data.phone.trim()) return { success: false, message: 'Phone required' };
    if (!data.name  || !data.name.trim())  return { success: false, message: 'Name required' };
    if (!data.area  || !data.area.trim())  return { success: false, message: 'Area required' };
    if (!data.address || !data.address.trim()) return { success: false, message: 'Address required' };

    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    let   sheet = ss.getSheetByName('DataBase');
    if (!sheet) sheet = _setupDataBase(ss);

    const ts           = _timestamp(data.userTimezone || 'Asia/Dubai', data.userTimestamp);
    const phoneToStore = data.phone.trim();
    const waToStore    = (data.whatsapp || data.phone).trim();
    const locationUrl  = _buildLocationUrl(data.latitude, data.longitude, data.location);

    const lock = LockService.getScriptLock();
    try { lock.waitLock(20000); }
    catch (e) { return { success: false, message: 'السيرفر مشغول لحظات — حاول مرة تانية' }; }
    try {

    let customerId = '', customerRow = -1;
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      const phones = sheet.getRange(2, COL_PHONE, lastRow - 1, 1).getValues();
      for (let i = 0; i < phones.length; i++) {
        if (_phoneMatch(phones[i][0], phoneToStore)) {
          customerRow = i + 2;
          customerId  = sheet.getRange(customerRow, COL_ID).getValue();
          break;
        }
      }
    }

    let locationLocked = false, outLat = data.latitude, outLng = data.longitude, outLoc = locationUrl;
    if (customerRow > 0) {
      const stLat = sheet.getRange(customerRow, COL_LAT).getValue();
      const stLng = sheet.getRange(customerRow, COL_LNG).getValue();
      const stLoc = sheet.getRange(customerRow, COL_LOCATION).getValue();
      const wantsNewPin = String(data.changeLocation || '') === '1' && !!(data.latitude && data.longitude)
                          && !_isDefaultPin(data.latitude, data.longitude);
      locationLocked = _hasSavedLocation(stLat, stLng, stLoc) && !wantsNewPin;

      sheet.getRange(customerRow, COL_NAME).setValue(data.name.trim());
      sheet.getRange(customerRow, COL_WHATSAPP).setValue(waToStore);
      sheet.getRange(customerRow, COL_AREA).setValue(data.area.trim());
      sheet.getRange(customerRow, COL_ADDRESS).setValue(data.address.trim());
      sheet.getRange(customerRow, COL_UPDATED).setValue(ts);
      if (locationLocked) {
        const c = _fillLatLng({ latitude: stLat, longitude: stLng, location: stLoc });
        outLat = c.latitude; outLng = c.longitude; outLoc = String(stLoc || '') || _buildLocationUrl(c.latitude, c.longitude, '');
        if (c.latitude && c.longitude) _saveAreaMatch(sheet, customerRow, data.area.trim(), c.latitude, c.longitude);
      } else {
        if (locationUrl) sheet.getRange(customerRow, COL_LOCATION).setValue(locationUrl);
        if (data.latitude && data.longitude) {
          sheet.getRange(customerRow, COL_LAT).setValue(parseFloat(data.latitude));
          sheet.getRange(customerRow, COL_LNG).setValue(parseFloat(data.longitude));
          _saveAreaMatch(sheet, customerRow, data.area.trim(), data.latitude, data.longitude);
        }
      }
    } else {
      customerId = 'C' + Date.now();
      const row  = sheet.getLastRow() + 1;
      sheet.getRange(row, COL_ID).setValue(customerId);
      sheet.getRange(row, COL_NAME).setValue(data.name.trim());
      sheet.getRange(row, COL_PHONE).setValue(phoneToStore);
      sheet.getRange(row, COL_WHATSAPP).setValue(waToStore);
      sheet.getRange(row, COL_AREA).setValue(data.area.trim());
      sheet.getRange(row, COL_ADDRESS).setValue(data.address.trim());
      sheet.getRange(row, COL_LOCATION).setValue(locationUrl || '');
      sheet.getRange(row, COL_CREATED).setValue(ts);
      sheet.getRange(row, COL_UPDATED).setValue(ts);
      if (data.latitude && data.longitude) {
        sheet.getRange(row, COL_LAT).setValue(parseFloat(data.latitude));
        sheet.getRange(row, COL_LNG).setValue(parseFloat(data.longitude));
        _saveAreaMatch(sheet, row, data.area.trim(), data.latitude, data.longitude);
      }
    }

    return { success: true, customerId, timestamp: ts, location: outLoc,
             latitude: outLat, longitude: outLng, locationLocked: locationLocked,
             message: customerRow > 0 ? 'Customer updated' : 'Customer created' };
    } finally { lock.releaseLock(); }
  } catch(err) {
    return { success: false, message: 'createOrUpdateCustomer error: ' + err.toString() };
  }
}

function getCustomer(phone) {
  try {
    if (!phone) return { success: false, message: 'Phone required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName('DataBase');
    if (!sheet) return { success: true, customer: null };
    const last = sheet.getLastRow();
    if (last < 2) return { success: true, customer: null };
    const rows = sheet.getRange(2, 1, last - 1, Math.min(COL_LNG, sheet.getMaxColumns())).getValues();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (_phoneMatch(r[COL_PHONE - 1], phone.trim())) {
        return { success: true, customer: _fillLatLng({
          id       : r[COL_ID - 1]       || '',
          name     : r[COL_NAME - 1]     || '',
          phone    : _cleanPhone(r[COL_PHONE - 1]),
          whatsapp : r[COL_WHATSAPP - 1] || '',
          area     : r[COL_AREA - 1]     || '',
          address  : r[COL_ADDRESS - 1]  || '',
          location : r[COL_LOCATION - 1] || '',
          latitude : r[COL_LAT - 1]      || '',
          longitude: r[COL_LNG - 1]      || '',
        })};
      }
    }
    return { success: true, customer: null };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function getCustomerById(customerId) {
  try {
    if (!customerId) return { success: false, message: 'customerId required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName('DataBase');
    if (!sheet) return { success: true, customer: null };
    const last = sheet.getLastRow();
    for (let i = 2; i <= last; i++) {
      if ((sheet.getRange(i, COL_ID).getValue() || '').toString().trim() === customerId.toString().trim()) {
        return { success: true, customer: {
          id       : sheet.getRange(i, COL_ID).getValue()       || '',
          name     : sheet.getRange(i, COL_NAME).getValue()      || '',
          phone    : _cleanPhone(sheet.getRange(i, COL_PHONE).getValue()),
          whatsapp : sheet.getRange(i, COL_WHATSAPP).getValue()  || '',
          area     : sheet.getRange(i, COL_AREA).getValue()      || '',
          address  : sheet.getRange(i, COL_ADDRESS).getValue()   || '',
          location : sheet.getRange(i, COL_LOCATION).getValue()  || '',
          latitude : sheet.getRange(i, COL_LAT).getValue()       || '',
          longitude: sheet.getRange(i, COL_LNG).getValue()       || '',
        }};
      }
    }
    return { success: true, customer: null };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function getCustomerAndLatestOrder(phone) {
  try {
    if (!phone) return { success: false, message: 'Phone required' };
    const cr = getCustomer(phone);
    if (!cr.success || !cr.customer) return { success: true, customer: null, latestOrder: null };
    const or = getOrderByCustomer(cr.customer.id, SHEET_ORDERS);
    return { success: true, customer: cr.customer, latestOrder: or.order || null };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function updateCustomerLocation(customerId, latitude, longitude) {
  try {
    if (!customerId || !latitude || !longitude) return { success: false, message: 'Missing params' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName('DataBase');
    if (!sheet) return { success: false, message: 'DataBase not found' };
    const loc = `https://www.google.com/maps?q=${latitude},${longitude}`;
    const last = sheet.getLastRow();
    for (let i = 2; i <= last; i++) {
      if ((sheet.getRange(i, COL_ID).getValue() || '').toString().trim() === customerId) {
        sheet.getRange(i, COL_LOCATION).setValue(loc);
        sheet.getRange(i, COL_LAT).setValue(parseFloat(latitude));
        sheet.getRange(i, COL_LNG).setValue(parseFloat(longitude));
        sheet.getRange(i, COL_UPDATED).setValue(_timestamp('Asia/Dubai'));
        return { success: true, customerId, location: loc };
      }
    }
    return { success: false, message: 'Customer not found' };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function getCustomerLocation(customerId) {
  try {
    const r = getCustomerById(customerId);
    if (!r.success || !r.customer) return { success: false, message: 'Customer not found' };
    return { success: true, customerId, latitude: r.customer.latitude, longitude: r.customer.longitude, location: r.customer.location };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function getOrders(phone) {
  try {
    if (!phone) return { success: false, message: 'Phone required' };
    const cr = getCustomer(phone);
    if (!cr.success || !cr.customer) return { success: true, orders: [] };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(SHEET_ORDERS);
    if (!sheet) return { success: true, orders: [] };
    const last = sheet.getLastRow(), orders = [];
    for (let i = 2; i <= last; i++) {
      if ((sheet.getRange(i, ORD_CUSTOMER).getValue() || '').toString().trim() === cr.customer.id) {
        orders.push({
          id      : sheet.getRange(i, ORD_ID).getValue(),
          items   : sheet.getRange(i, ORD_ITEMS).getValue(),
          date    : sheet.getRange(i, ORD_DATE).getValue(),
          status  : sheet.getRange(i, ORD_STATUS).getValue() || 'New',
          location: sheet.getRange(i, ORD_LOCATION).getValue() || '',
        });
      }
    }
    return { success: true, orders };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function getOrderByCustomer(customerId, sheetName) {
  try {
    if (!customerId) return { success: false, message: 'customerId required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(sheetName || SHEET_ORDERS);
    if (!sheet) return { success: true, order: null };
    const last = sheet.getLastRow();
    let latest = null, latestDate = null;
    for (let i = 2; i <= last; i++) {
      if ((sheet.getRange(i, ORD_CUSTOMER).getValue() || '').toString().trim() === customerId.toString().trim()) {
        const d = sheet.getRange(i, ORD_DATE).getValue();
        if (!latest || (d && d > latestDate)) {
          latestDate = d;
          latest = {
            id        : sheet.getRange(i, ORD_ID).getValue(),
            customerId: customerId,
            items     : sheet.getRange(i, ORD_ITEMS).getValue(),
            date      : d,
            status    : sheet.getRange(i, ORD_STATUS).getValue() || 'New',
            location  : sheet.getRange(i, ORD_LOCATION).getValue() || '',
            vendor    : sheet.getRange(i, ORD_VENDOR).getValue()   || '',
            sheet     : sheetName,
          };
        }
      }
    }
    return { success: true, order: latest };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function getLatestOrderByPhone(phone) {
  try {
    if (!phone) return { success: false, message: 'Phone required' };
    const cr = getCustomer(phone);
    if (!cr.success || !cr.customer) return { success: true, order: null };
    return getOrderByCustomer(cr.customer.id, SHEET_ORDERS);
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function getDriveImages(folderId) {
  if (!folderId) return { success: false, files: [], message: 'folderId required' };
  try {
    const folder = DriveApp.getFolderById(folderId.trim());
    const iter   = folder.getFiles();
    const files  = [];
    while (iter.hasNext()) {
      const f = iter.next();
      if (!f.getMimeType().startsWith('image/')) continue;
      const id = f.getId();
      files.push({ name: f.getName(), id, url: 'https://drive.google.com/uc?export=view&id=' + id, fullUrl: 'https://drive.google.com/uc?export=view&id=' + id });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    return { success: true, files, count: files.length };
  } catch(err) {
    return { success: false, files: [], message: 'Drive error: ' + err.toString() };
  }
}

function getActiveBatch(p) {
  try {
    const store = p.store;
    if (!store) return { success: false, message: 'store required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) return { success: true, batchId: null, status: 'no_batch', isActive: false };
    const rows = sheet.getDataRange().getValues();
    const cfg  = {};
    rows.forEach(r => { if (r[0]) cfg[r[0].toString().trim()] = r[1]; });
    const batchId = cfg[store + '_batch_id']     || null;
    const status  = (cfg[store + '_batch_status'] || 'closed').toString().trim();
    return { success: true, batchId, status, isActive: status === 'active' };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function startNewBatch(p) {
  try {
    const store = p.store;
    if (!store) return { success: false, message: 'store required' };

    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    let   sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) sheet = _setupSettingsSheet(ss);

    const prevBatch = getActiveBatch({ store });
    let autoClosedCount = 0;

    if (prevBatch.batchId) {
      autoClosedCount = _closeBatchOrders(store, prevBatch.batchId);
      _upsertSetting(sheet, store + '_batch_status', 'closed');
      console.log('Auto-closed previous batch: ' + prevBatch.batchId + ' — ' + autoClosedCount + ' orders moved to Preparing');
    }

    const newBatchId = 'BATCH-' + store.replace(/\s/g,'') + '-' + Date.now();
    _upsertSetting(sheet, store + '_batch_id',     newBatchId);
    _upsertSetting(sheet, store + '_batch_status', 'active');

    return {
      success          : true,
      newBatchId,
      previousBatchId  : prevBatch.batchId || null,
      autoClosedOrders : autoClosedCount,
      store,
      message          : 'New batch started. ' + autoClosedCount + ' previous orders moved to Preparing.'
    };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _closeBatchOrders(store, batchId) {
  try {
    const sheetName = _validSheet(store) || SHEET_ORDERS;
    const ss        = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet     = ss.getSheetByName(sheetName);
    if (!sheet || !batchId) return 0;
    const last = sheet.getLastRow();
    if (last < 2) return 0;
    const ts  = _timestamp('Asia/Dubai');
    const bid = batchId.toString().trim();
    const data    = sheet.getRange(2, 1, last - 1, 12).getValues();
    let   updated = 0;
    data.forEach((row, idx) => {
      const rowBatch  = (row[ORD_BATCH-1]  || '').toString().trim();
      const rowStatus = (row[ORD_STATUS-1] || '').toString().trim();
      if (rowBatch === bid && rowStatus === 'New') {
        const rowNum = idx + 2;
        sheet.getRange(rowNum, ORD_STATUS).setValue('Preparing');
        sheet.getRange(rowNum, ORD_UPDATED).setValue(ts);
        updated++;
      }
    });
    return updated;
  } catch(e) {
    console.warn('_closeBatchOrders error:', e.toString());
    return 0;
  }
}

function _storeEndTime(store) {
  const sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(SHEET_SETTINGS);
  if (!sheet) return null;
  const rows = sheet.getDataRange().getValues();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() !== store + '_end') continue;
    const d = new Date(String(rows[i][1] || '').trim());
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function closeBatch(p) {
  try {
    const store = p.store;
    if (!store) return { success: false, message: 'store required' };

    if (String(p.manual || '') !== '1') {
      const end = _storeEndTime(store);
      if (!end || new Date() < end) {
        return { success: false, message: 'ميعاد قفل الدورة لسه ما جاش — لو بتقفليها من لوحة التحكم حدّثي الصفحة وجربي تاني' };
      }
    }

    const batch   = getActiveBatch({ store });
    let   updated = 0;

    if (batch.batchId) {
      updated = _closeBatchOrders(store, batch.batchId);
    } else {
      const r = bulkUpdateStatus({ sheet: _validSheet(store) || SHEET_ORDERS, fromStatus: 'New', toStatus: 'Preparing' });
      updated = r.updated || 0;
    }

    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    let   sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) sheet = _setupSettingsSheet(ss);
    _upsertSetting(sheet, store + '_batch_status', 'closed');

    return {
      success      : true,
      store,
      batchId      : batch.batchId || null,
      ordersUpdated: updated,
      message      : 'Batch closed — ' + updated + ' orders moved to Preparing'
    };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function getPreviousBatches(p) {
  try {
    const store = p.store;
    if (!store) return { success: false, message: 'store required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(_validSheet(store) || SHEET_ORDERS);
    if (!sheet) return { success: true, batches: [] };
    const last = sheet.getLastRow();
    if (last < 2) return { success: true, batches: [] };

    const data = sheet.getRange(2, 1, last - 1, 12).getValues();
    const batchMap = {};

    data.forEach(row => {
      const batchId = (row[ORD_BATCH-1]  || '').toString().trim();
      const date    =  row[ORD_DATE-1];
      const status  = (row[ORD_STATUS-1] || '').toString().trim();
      if (!batchId) return;

      if (!batchMap[batchId]) {
        batchMap[batchId] = { batchId, firstOrder: date, lastOrder: date, total: 0, new: 0, preparing: 0, delivered: 0 };
      }
      const b = batchMap[batchId];
      b.total++;
      if (status === 'New')       b.new++;
      if (status === 'Preparing') b.preparing++;
      if (status === 'Delivered') b.delivered++;
      if (date && (!b.firstOrder || date < b.firstOrder)) b.firstOrder = date;
      if (date && (!b.lastOrder  || date > b.lastOrder))  b.lastOrder  = date;
    });

    const activeBatch = getActiveBatch({ store });
    const activeBatchId = activeBatch.batchId || '';

    const batches = Object.values(batchMap).map(b => ({
      batchId    : b.batchId,
      isActive   : b.batchId === activeBatchId,
      total      : b.total,
      new        : b.new,
      preparing  : b.preparing,
      delivered  : b.delivered,
      firstOrder : _valToStr(b.firstOrder),
      lastOrder  : _valToStr(b.lastOrder),
    }));

    batches.sort((a, b) => (b.firstOrder || '') > (a.firstOrder || '') ? 1 : -1);
    return { success: true, batches };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function extendBatch(p) {
  try {
    const { store, newEnd } = p;
    if (!store)  return { success: false, message: 'store required' };
    if (!newEnd) return { success: false, message: 'newEnd required (YYYY-MM-DD HH:MM:SS)' };

    const specificBatchId = p.batchId || null;
    let   targetBatchId   = specificBatchId;
    if (!targetBatchId) {
      const current = getActiveBatch({ store });
      if (!current.batchId) return { success: false, message: 'No batch found — start a new batch first' };
      targetBatchId = current.batchId;
    }

    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    let   sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) sheet = _setupSettingsSheet(ss);
    _upsertSetting(sheet, store + '_end',          newEnd);
    _upsertSetting(sheet, store + '_batch_id',     targetBatchId);  // activate selected batch
    _upsertSetting(sheet, store + '_batch_status', 'active');

    const batch = { batchId: targetBatchId };

    const sheetName   = _validSheet(store) || SHEET_ORDERS;
    const ordersSheet = ss.getSheetByName(sheetName);
    let   revertedCount = 0;

    if (ordersSheet) {
      const last = ordersSheet.getLastRow();
      if (last >= 2) {
        const data = ordersSheet.getRange(2, 1, last - 1, 12).getValues();
        const ts   = _timestamp('Asia/Dubai');
        const bid  = batch.batchId.toString().trim();
        data.forEach((row, idx) => {
          const rowBatch  = (row[ORD_BATCH-1]  || '').toString().trim();
          const rowStatus = (row[ORD_STATUS-1] || '').toString().trim();
          if (rowBatch !== bid)    return;
          if (rowStatus !== 'Preparing') return;
          const rowNum = idx + 2;
          ordersSheet.getRange(rowNum, ORD_STATUS).setValue('New');
          ordersSheet.getRange(rowNum, ORD_UPDATED).setValue(ts);
          revertedCount++;
        });
      }
    }

    return {
      success        : true,
      batchId        : batch.batchId,
      store,
      newEnd,
      revertedOrders : revertedCount,
      message        : `Batch extended to ${newEnd}. ${revertedCount} orders reverted to New.`
    };
  } catch(err) { return { success: false, message: 'extendBatch error: ' + err.toString() }; }
}

function reactivateBatch(p) {
  try {
    const store   = p.store;
    const batchId = p.batchId; // optional: specific batch to activate
    if (!store) return { success: false, message: 'store required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    let   sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) sheet = _setupSettingsSheet(ss);
    const targetId = batchId || getActiveBatch({ store }).batchId;
    if (!targetId) return { success: false, message: 'No batch found — use startNewBatch' };
    _upsertSetting(sheet, store + '_batch_id',     targetId);
    _upsertSetting(sheet, store + '_batch_status', 'active');
    return { success: true, batchId: targetId, store, message: 'Batch reactivated' };
  } catch(err) { return { success: false, message: err.toString() }; }
}

const VISIT_SHEET = 'دخول_والدورة_مقفولة';
const VISIT_HEAD  = ['آخر دخول', 'المتجر', 'الاسم', 'رقم الموبايل', 'عدد المرات', 'حاولت تطلب', 'أول دخول', 'مفتاح المتجر', 'الدورة'];

function _storeDisplayName(key) {
  try {
    const list = JSON.parse(PropertiesService.getScriptProperties().getProperty('STORES_LIST') || '[]');
    const s = list.filter(x => x.key === key)[0];
    if (s && s.name) return s.name;
  } catch (_) {}
  return key;
}

function logClosedVisit(p) {
  try {
    const phone = String(p.phone || '').replace(/\D/g, '');
    const store = String(p.store || '').trim();
    if (!/^05\d{8}$/.test(phone)) return { success: false, message: 'bad phone' };
    if (_getAllStoreKeys().indexOf(store) < 0) return { success: false, message: 'unknown store' };
    const win = getStoreOrderWindow({ store });
    if (win.phase === 'open') return { success: true, logged: false };

    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    let name = '';
    const db = ss.getSheetByName('DataBase');
    if (db && db.getLastRow() >= 2) {
      const rows = db.getRange(2, 1, db.getLastRow() - 1, COL_PHONE).getValues();
      const want = _phoneKey(phone);
      for (let i = 0; i < rows.length; i++) {
        if (_phoneKey(rows[i][COL_PHONE - 1]) === want) { name = String(rows[i][COL_NAME - 1] || ''); break; }
      }
    }
    if (/^[=+\-@]/.test(name)) name = "'" + name;   // never let a name run as a formula

    const batch = String(getActiveBatch({ store }).batchId || '');
    const now   = _timestamp('Asia/Dubai');
    const tried = String(p.tried || '') === '1';

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    let alert = false;   // first try of this number in this closed period → e-mail
    try {
      let sh = ss.getSheetByName(VISIT_SHEET);
      if (!sh) {
        sh = ss.insertSheet(VISIT_SHEET);
        sh.getRange(1, 1, 1, VISIT_HEAD.length).setValues([VISIT_HEAD]).setFontWeight('bold').setBackground('#e8f4fb');
        sh.setFrozenRows(1);
        sh.setRightToLeft(true);
      }
      const last = sh.getLastRow();
      let _visitFound = false;
      if (last >= 2) {
        const data = sh.getRange(2, 1, last - 1, VISIT_HEAD.length).getDisplayValues();
        for (let i = data.length - 1; i >= 0; i--) {
          const r = data[i];
          if (_phoneKey(r[3]) !== _phoneKey(phone) || r[7] !== store || r[8] !== batch) continue;
          _visitFound = true;
          sh.getRange(i + 2, 1).setValue(now);
          if (!tried) sh.getRange(i + 2, 5).setValue((Number(r[4]) || 0) + 1);
          if (tried && r[5] !== 'نعم') { sh.getRange(i + 2, 6).setValue('نعم'); alert = true; }
          break;
        }
      }
      if (!_visitFound) {
        const row = sh.getRange(last + 1, 1, 1, VISIT_HEAD.length);
        row.setNumberFormat('@');
        row.setValues([[now, _storeDisplayName(store), name, phone, '1', tried ? 'نعم' : '', now, store, batch]]);
        alert = tried;
      }
    } finally { lock.releaseLock(); }
    if (alert) { try { _sendClosedTryMail(name, phone, _storeDisplayName(store), now); } catch (mailErr) { console.error('closed-try mail failed: ' + mailErr); } }
    return { success: true, logged: true };
  } catch (err) { return { success: false, message: err.toString() }; }
}

const CLOSED_TRY_MAIL_MAX = 30;

function _sendClosedTryMail(name, phone, storeName, when) {
  const props = PropertiesService.getScriptProperties();
  const day   = when.slice(0, 10);
  const saved = String(props.getProperty('CLOSED_TRY_MAILS') || '').split('|');
  const sent  = saved[0] === day ? Number(saved[1]) || 0 : 0;
  if (sent >= CLOSED_TRY_MAIL_MAX) return;

  const who = String(name || '').replace(/^'/, '') || 'رقم مش متسجل';
  const wa  = 'https://api.whatsapp.com/send?phone=971' + phone.replace(/^0/, '');
  const html = '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:15px;line-height:2">' +
    '<b>حاولت تطلب والطلب مقفول</b><br>' +
    'المتجر: ' + _htmlEsc(storeName) + '<br>' +
    'الاسم: ' + _htmlEsc(who) + '<br>' +
    'الموبايل: <span dir="ltr">' + _htmlEsc(phone) + '</span><br>' +
    'الوقت: <span dir="ltr">' + _htmlEsc(when) + '</span><br>' +
    '<a href="' + wa + '" style="display:inline-block;margin-top:10px;background:#25d366;color:#fff;padding:10px 22px;border-radius:8px;text-decoration:none;font-weight:bold">واتساب</a></div>';
  MailApp.sendEmail({
    to: SHIP_ALERT_EMAIL,
    subject: 'HomiCart محاولة طلب — ' + who + ' — ' + storeName,
    body: 'حاولت تطلب والطلب مقفول\nالمتجر: ' + storeName + '\nالاسم: ' + who + '\nالموبايل: ' + phone + '\nالوقت: ' + when + '\n' + wa,
    htmlBody: html,
    name: 'HomiCart',
  });
  props.setProperty('CLOSED_TRY_MAILS', day + '|' + (sent + 1));
}

function getClosedVisits() {
  try {
    const sh = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(VISIT_SHEET);
    if (!sh || sh.getLastRow() < 2) return { success: true, visits: [] };
    const visits = sh.getRange(2, 1, sh.getLastRow() - 1, VISIT_HEAD.length).getDisplayValues()
      .filter(r => r[3])
      .map(r => ({ last: r[0], store: r[1], name: r[2], phone: r[3], count: Number(r[4]) || 1, tried: r[5] === 'نعم' }))
      .sort((a, b) => (b.last > a.last ? 1 : -1));
    return { success: true, total: visits.length, visits: visits.slice(0, 100) };
  } catch (err) { return { success: false, message: err.toString() }; }
}

function getBatchOrders(p) {
  try {
    if (!p.batchId) return { success: false, message: 'batchId required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(_validSheet(p.sheet) || SHEET_ORDERS);
    if (!sheet) return { success: true, orders: [] };
    const last = sheet.getLastRow(), orders = [];
    for (let i = 2; i <= last; i++) {
      const bid = (sheet.getRange(i, ORD_BATCH).getValue() || '').toString().trim();
      if (bid === p.batchId.toString().trim()) {
        orders.push({
          id     : sheet.getRange(i, ORD_ID).getValue()      || '',
          custId : sheet.getRange(i, ORD_CUSTOMER).getValue() || '',
          items  : sheet.getRange(i, ORD_ITEMS).getValue()   || '',
          name   : sheet.getRange(i, ORD_NAME).getValue()    || '',
          phone  : sheet.getRange(i, ORD_PHONE).getValue()   || '',
          date   : sheet.getRange(i, ORD_DATE).getValue()    || '',
          status : sheet.getRange(i, ORD_STATUS).getValue()  || 'New',
          updated: sheet.getRange(i, ORD_UPDATED).getValue() || '',
          batchId: bid,
        });
      }
    }
    return { success: true, orders, count: orders.length };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _getAllStoreKeys() {
  var raw = PropertiesService.getScriptProperties().getProperty('STORES_LIST');
  if (raw) {
    try {
      var list = JSON.parse(raw);
      if (Array.isArray(list) && list.length) return list.map(function(s){ return s.key; });
    } catch(e) {}
  }
  return [SHEET_ORDERS, SHEET_FAYOUMI];
}

function _ensureAutoCloseTrigger() {
  try {
    var exists = ScriptApp.getProjectTriggers().some(function(t) {
      return t.getHandlerFunction() === 'checkAndCloseExpiredBatches';
    });
    if (!exists) {
      ScriptApp.newTrigger('checkAndCloseExpiredBatches').timeBased().everyMinutes(1).create();
      console.log('[AutoClose] Trigger was missing — re-registered');
    }
  } catch(e) {
    console.warn('_ensureAutoCloseTrigger error:', e.toString());
  }
}

function getAdminStats() {
  try {
    _ensureAutoCloseTrigger();
    _ensureLocationTrigger();
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const stats = { total:0, new:0, preparing:0, delivered:0, cancelled:0, perStore:{} };
    _getAllStoreKeys().forEach(name => {
      const sheet = ss.getSheetByName(name);
      stats.perStore[name] = 0;
      if (!sheet) return;
      const last = sheet.getLastRow();
      if (last < 2) return;
      const values = sheet.getRange(2, ORD_STATUS, last - 1, 1).getValues();
      stats.perStore[name] = values.length;
      values.forEach(row => {
        const status = (row[0] || 'New').toString().trim();
        stats.total++;
        if      (status === 'New')       stats.new++;
        else if (status === 'Preparing') stats.preparing++;
        else if (status === 'Delivered') stats.delivered++;
        else if (status === 'Cancelled') stats.cancelled++;
      });
    });
    return { success: true, stats };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function getStoreOrders(p) {
  try {
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(_validSheet(p.sheet) || SHEET_ORDERS);
    if (!sheet) return { success: true, orders: [] };
    const last = sheet.getLastRow();
    if (last < 2) return { success: true, orders: [] };
    const rows   = sheet.getRange(2, 1, last - 1, 12).getValues();
    const orders = rows.map(r => ({
      id     : r[ORD_ID-1]       || '',
      custId : r[ORD_CUSTOMER-1] || '',
      items  : r[ORD_ITEMS-1]    || '',
      name   : r[ORD_NAME-1]     || '',
      phone  : r[ORD_PHONE-1]    || '',
      date   : r[ORD_DATE-1]     || '',
      status : r[ORD_STATUS-1]   || 'New',
      updated: r[ORD_UPDATED-1]  || '',
      batchId: r[ORD_BATCH-1]    || '',
    })).filter(o => o.id); // skip empty rows
    try {
      const fl = _flaggedPhones(ss);
      orders.forEach(o => { if (fl[_phoneKey(o.phone)]) o.flag = true; });
    } catch (_) {}
    return { success: true, orders };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function getStoreOrderWindow(p) {
  try {
    const store = p.store;
    if (!store) return { success: false, message: 'store required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) return { success: true, start: null, end: null, isActive: false, phase: 'no_settings' };

    const rows = sheet.getDataRange().getValues();
    const cfg  = {};
    rows.forEach(r => { if (r[0]) cfg[r[0].toString().trim()] = _valToStr(r[1]); });

    const start         = cfg[store + '_start']            || null;
    const end           = cfg[store + '_end']              || null;
    const batchStatus   = cfg[store + '_batch_status']     || 'closed';
    const nextBatchDate = cfg[store + '_next_batch_date']  || null;

    let isActive = false, phase = 'no_settings';
    if (start && end) {
      const now = new Date();
      const s   = new Date(start);
      const e   = new Date(end);
      if      (now < s)  { phase = 'before_open'; isActive = false; }
      else if (now <= e) { phase = 'open';         isActive = batchStatus === 'active'; }
      else               { phase = 'closed';       isActive = false; }
    }
    if (phase === 'open' && batchStatus !== 'active') phase = 'closed';

    return { success: true, store, start, end, isActive, phase, batchStatus, nextBatchDate };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _valToStr(val) {
  if (!val) return null;
  if (val instanceof Date) {
    return Utilities.formatDate(val, 'Asia/Dubai', 'yyyy-MM-dd HH:mm:ss');
  }
  return String(val).trim() || null;
}

function setStoreOrderWindow(p) {
  try {
    const { store, start, end } = p;
    if (!store || !start || !end) return { success: false, message: 'store, start and end required' };
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    let sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) sheet = _setupSettingsSheet(ss);
    _upsertSetting(sheet, store + '_start', start);
    _upsertSetting(sheet, store + '_end',   end);
    return { success: true, store, start, end };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function setNextBatchDate(p) {
  try {
    const store = p.store;
    if (!store) return { success: false, message: 'store required' };
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    let sheet = ss.getSheetByName(SHEET_SETTINGS);
    if (!sheet) sheet = _setupSettingsSheet(ss);
    _upsertSetting(sheet, store + '_next_batch_date', p.value || '');
    return { success: true, store, value: p.value || '' };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function bulkUpdateStatus(p) {
  try {
    const { sheet: sheetName, fromStatus, toStatus } = p;
    if (!fromStatus || !toStatus) return { success: false, message: 'fromStatus and toStatus required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(_validSheet(sheetName) || SHEET_ORDERS);
    if (!sheet) return { success: false, message: 'Sheet not found' };
    const ts = _timestamp('Asia/Dubai');
    let updated = 0;
    const last = sheet.getLastRow();
    for (let i = 2; i <= last; i++) {
      const cur = (sheet.getRange(i, ORD_STATUS).getValue() || '').toString().trim();
      if (cur === fromStatus) {
        sheet.getRange(i, ORD_STATUS).setValue(toStatus);
        sheet.getRange(i, ORD_UPDATED).setValue(ts);
        updated++;
      }
    }
    return { success: true, updated, fromStatus, toStatus };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function bulkMarkDelivered(p) {
  try {
    const sheetName = p.sheet;
    const batchId   = p.batchId ? String(p.batchId).trim() : '';
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(_validSheet(sheetName) || SHEET_ORDERS);
    if (!sheet) return { success: false, message: 'Sheet not found' };
    const last = sheet.getLastRow();
    if (last < 2) return { success: true, updated: 0 };

    const ts   = _timestamp('Asia/Dubai');
    const data = sheet.getRange(2, 1, last - 1, ORD_BATCH).getValues();
    let updated = 0;

    data.forEach(function(r, i) {
      const status  = String(r[ORD_STATUS-1] || '').trim();
      const batch   = String(r[ORD_BATCH-1]  || '').trim();
      const batchOk = !batchId || batch === batchId;
      if (status === 'Preparing' && batchOk) {
        const row = i + 2;
        sheet.getRange(row, ORD_STATUS).setValue('Delivered');
        sheet.getRange(row, ORD_UPDATED).setValue(ts);
        updated++;
      }
    });

    return { success: true, updated };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _parseRouteNos(text) {
  var s = String(text || '')
    .replace(/[٠-٩]/g, function(d) { return String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)); })
    .replace(/[–—−]/g, '-');
  var parts = s.split(/[,،\s]+/).filter(function(x) { return x; });
  if (!parts.length) return null;
  var seen = {};
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var m = parts[i].match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return null;
    var a = parseInt(m[1], 10);
    var b = m[2] !== undefined ? parseInt(m[2], 10) : a;
    if (b < a || b - a > 500) return null;
    for (var n = a; n <= b; n++) { if (!seen[n]) { seen[n] = true; out.push(n); } }
  }
  return out.sort(function(x, y) { return x - y; });
}

function markDeliveredByRouteNos(p) {
  try {
    var nos = _parseRouteNos(p.routeNos);
    if (!nos) return { success: false, message: 'صيغة الأرقام غير صحيحة — اكتبي مثل 1-21 أو 1-12, 15, 18' };
    var wanted = {};
    nos.forEach(function(n) { wanted[n] = true; });

    var dryRun = String(p.dryRun || '') === '1';
    var ss     = SpreadsheetApp.openById(SPREADSHEET_ID);
    var ts     = _timestamp('Asia/Dubai');
    var total  = 0;
    var perStore = {};
    var matchedNos = {};

    _getAllStoreKeys().forEach(function(store) {
      var sheet = ss.getSheetByName(store);
      if (!sheet) return;
      var last = sheet.getLastRow();
      if (last < 2) return;
      var width = Math.max(ORD_DELIVERY_NO, ORD_UPDATED);
      var data  = sheet.getRange(2, 1, last - 1, width).getValues();
      var count = 0;
      data.forEach(function(r, i) {
        var status = String(r[ORD_STATUS - 1] || '').trim();
        if (status !== 'Preparing') return;
        var no = parseInt(String(r[ORD_DELIVERY_NO - 1] || ''), 10);
        if (!no || !wanted[no]) return;
        matchedNos[no] = true;
        count++;
        if (!dryRun) {
          sheet.getRange(i + 2, ORD_STATUS).setValue('Delivered');
          sheet.getRange(i + 2, ORD_UPDATED).setValue(ts);
        }
      });
      if (count) perStore[store] = count;
      total += count;
    });

    var unmatched = nos.filter(function(n) { return !matchedNos[n]; });
    return { success: true, dryRun: dryRun, updated: total, perStore: perStore, unmatched: unmatched, requested: nos.length };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _phoneKey(raw) {
  var d = String(raw == null ? '' : raw)
    .replace(/[٠-٩]/g, function(x) { return String('٠١٢٣٤٥٦٧٨٩'.indexOf(x)); })
    .replace(/\D/g, '');
  return d.length > 9 ? d.slice(-9) : d.replace(/^0+/, '');
}

function markDeliveredByPhones(p) {
  try {
    var tokens = String(p.phones || '').split(/[\n\r,،;\t]+/)
      .map(function(t) { return t.trim().replace(/^'/, ''); })
      .filter(function(t) { return t; });
    var wanted = {}, invalid = [];
    tokens.forEach(function(t) {
      var k = _phoneKey(t);
      if (k.length < 7) invalid.push(t); else wanted[k] = wanted[k] || t;
    });
    if (!Object.keys(wanted).length)
      return { success: false, message: 'مفيش أرقام موبايل صالحة في اللي اتلصق' + (invalid.length ? ' — مرفوض: ' + invalid.slice(0, 5).join(' | ') : '') };

    var dryRun = String(p.dryRun || '') === '1';
    var ss     = SpreadsheetApp.openById(SPREADSHEET_ID);
    var ts     = _timestamp('Asia/Dubai');
    var total  = 0, perStore = {}, hits = {}, multiKeys = {};

    _getAllStoreKeys().forEach(function(store) {
      var sheet = ss.getSheetByName(store);
      if (!sheet) return;
      var last = sheet.getLastRow();
      if (last < 2) return;
      var data  = sheet.getRange(2, 1, last - 1, Math.max(ORD_PHONE, ORD_UPDATED)).getValues();
      var count = 0, inStore = {};
      data.forEach(function(r, i) {
        if (String(r[ORD_STATUS - 1] || '').trim() !== 'Preparing') return;
        var k = _phoneKey(_cleanPhone(r[ORD_PHONE - 1]));
        if (!wanted[k]) return;
        hits[k] = (hits[k] || 0) + 1;
        inStore[k] = (inStore[k] || 0) + 1;
        if (inStore[k] > 1) multiKeys[k] = inStore[k]; // 2+ orders in the SAME store
        count++;
        if (!dryRun) {
          sheet.getRange(i + 2, ORD_STATUS).setValue('Delivered');
          sheet.getRange(i + 2, ORD_UPDATED).setValue(ts);
        }
      });
      if (count) perStore[store] = count;
      total += count;
    });

    var unmatched = Object.keys(wanted).filter(function(k) { return !hits[k]; }).map(function(k) { return wanted[k]; });
    var multi = Object.keys(multiKeys).map(function(k) { return { phone: wanted[k], orders: multiKeys[k] }; });
    return { success: true, dryRun: dryRun, updated: total, perStore: perStore, unmatched: unmatched, multi: multi, invalid: invalid, requested: Object.keys(wanted).length };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function migrateAwayFromInterimStatus() {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var stores = _getAllStoreKeys();
  var fixedCount = 0;

  stores.forEach(function(store) {
    var sheet = ss.getSheetByName(store);
    if (!sheet || sheet.getLastRow() < 2) return;
    var last = sheet.getLastRow();
    var statusCol = sheet.getRange(2, ORD_STATUS, last - 1, 1).getValues();
    statusCol.forEach(function(r, i) {
      if (String(r[0] || '').trim() === 'جاري التحضير') {
        sheet.getRange(i + 2, ORD_STATUS).setValue('Preparing');
        fixedCount++;
      }
    });
  });

  return { success: true, message: 'تم تصحيح ' + fixedCount + ' صف' };
}

function adminUpdateOrderStatus(p) {
  try {
    const { orderId, status, sheet: sheetName } = p;
    if (!orderId || !status) return { success: false, message: 'orderId and status required' };
    const ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    const sheet = ss.getSheetByName(_validSheet(sheetName) || SHEET_ORDERS);
    if (!sheet) return { success: false, message: 'Sheet not found' };
    const ts = _timestamp('Asia/Dubai');
    const last = sheet.getLastRow();
    for (let i = 2; i <= last; i++) {
      if ((sheet.getRange(i, ORD_ID).getValue() || '').toString().trim() === orderId.toString().trim()) {
        sheet.getRange(i, ORD_STATUS).setValue(status);
        sheet.getRange(i, ORD_UPDATED).setValue(ts);
        return { success: true, orderId, status, timestamp: ts };
      }
    }
    return { success: false, message: 'Order not found' };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function setupSheets() {
  try {
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    _setupDataBase(ss);
    _setupOrderSheet(ss, SHEET_ORDERS);
    _setupOrderSheet(ss, SHEET_FAYOUMI);
    _setupSettingsSheet(ss);
    return { success: true, message: 'All sheets ready' };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function _setupDataBase(ss) {
  let s = ss.getSheetByName('DataBase');
  if (!s) {
    s = ss.insertSheet('DataBase');
    const h = ['CustomerID','Name','Phone','WhatsApp','Area','Address','Location','CreatedAt','UpdatedAt','Latitude','Longitude'];
    s.getRange(1,1,1,h.length).setValues([h]).setFontWeight('bold');
    s.setFrozenRows(1);
  }
  return s;
}

function _setupOrderSheet(ss, name) {
  let s = ss.getSheetByName(name);
  if (!s) {
    s = ss.insertSheet(name);
    const h = ['OrderID','CustomerID','Items','CustomerName','Phone','OrderDate','Status','UpdatedAt','Notes','Location','Vendor','BatchID'];
    s.getRange(1,1,1,h.length).setValues([h]).setFontWeight('bold');
    s.setFrozenRows(1);
  }
  return s;
}

function _setupSettingsSheet(ss) {
  let s = ss.getSheetByName(SHEET_SETTINGS);
  if (!s) {
    s = ss.insertSheet(SHEET_SETTINGS);
    s.getRange(1,1,1,3).setValues([['Key','Value','Description']]).setFontWeight('bold');
    s.appendRow(['window_start', '', 'Order window open time (YYYY-MM-DD HH:MM:SS)']);
    s.appendRow(['window_end',   '', 'Order window close time (YYYY-MM-DD HH:MM:SS)']);
    s.appendRow(['window_status','closed','open | closed']);
    s.setFrozenRows(1);
  }
  return s;
}

var FLAG_SHEET = 'أرقام_للحظر_من_الطلب';
var FLAG_FIRST = 3;                 // first data row
var FLAG_COLOR = '#d500f9';
var FLAG_FONT  = '#ffffff';
var FLAG_COLS  = 18;                // paint columns A..R of an order row

function _flagSetupSheet(ss) {
  var sh = ss.getSheetByName(FLAG_SHEET);
  if (sh) return sh;
  sh = ss.insertSheet(FLAG_SHEET);
  sh.getRange(1, 1).setValue('🚫 أرقام للحظر من الطلب — أي طلب من هذه الأرقام يتلوّن بالبنفسجي في شيت الطلبات وفي لوحة الأدمن').setFontWeight('bold');
  sh.getRange(2, 1, 1, 2).setValues([['رقم الهاتف', 'ملاحظة (لكِ أنتِ فقط)']]).setFontWeight('bold').setBackground(FLAG_COLOR).setFontColor(FLAG_FONT);
  sh.getRange(FLAG_FIRST, 1, 500, 1).setNumberFormat('@');
  sh.setColumnWidth(1, 170); sh.setColumnWidth(2, 320);
  sh.setFrozenRows(2);
  return sh;
}

function _flaggedPhones(ss) {
  var map = {};
  var sh = ss.getSheetByName(FLAG_SHEET);
  if (!sh) return map;
  var last = sh.getLastRow();
  if (last < FLAG_FIRST) return map;
  sh.getRange(FLAG_FIRST, 1, last - FLAG_FIRST + 1, 1).getValues().forEach(function(r) {
    var k = _phoneKey(r[0]);
    if (k && k.length >= 7) map[k] = true;
  });
  return map;
}

function _flagPaintRow(ss, sheet, row, phone) {
  var k = _phoneKey(phone);
  if (!k || !_flaggedPhones(ss)[k]) return false;
  sheet.getRange(row, 1, 1, FLAG_COLS).setBackground(FLAG_COLOR).setFontColor(FLAG_FONT).setFontWeight('bold');
  return true;
}

function flagRefreshOrders() {
  var ss = null;
  try { ss = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) {}
  if (!ss) ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var flagged = _flaggedPhones(ss), painted = 0, cleared = 0;
  _getAllStoreKeys().forEach(function(store) {
    var sh = ss.getSheetByName(store);
    if (!sh || sh.getLastRow() < 2) return;
    var n = sh.getLastRow() - 1;
    var phones = sh.getRange(2, ORD_PHONE, n, 1).getValues();
    var bgs    = sh.getRange(2, 1, n, 1).getBackgrounds();
    for (var i = 0; i < n; i++) {
      var want = !!flagged[_phoneKey(phones[i][0])];
      var has  = String(bgs[i][0]).toLowerCase() === FLAG_COLOR;
      if (want && !has) {
        sh.getRange(i + 2, 1, 1, FLAG_COLS).setBackground(FLAG_COLOR).setFontColor(FLAG_FONT).setFontWeight('bold'); painted++;
      } else if (!want && has) {
        sh.getRange(i + 2, 1, 1, FLAG_COLS).setBackground(null).setFontColor(null).setFontWeight('normal'); cleared++;
      }
    }
  });
  return { success: true, painted: painted, cleared: cleared };
}

function flagOpenSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = _flagSetupSheet(ss);
  ss.setActiveSheet(sh);
}

function onOpen() {
  try { setupSheets(); } catch (e) { console.warn('setupSheets in onOpen: ' + e); }
  try {
    SpreadsheetApp.getUi().createMenu('📲 رسائل الواتساب')
      .addItem('تجهيز / تحديث رسائل العملاء', 'buildWhatsappMessages')
      .addToUi();
    SpreadsheetApp.getUi().createMenu('🚫 أرقام للحظر من الطلب')
      .addItem('فتح قائمة الأرقام', 'flagOpenSheet')
      .addItem('تلوين الطلبات الحالية الآن', 'flagRefreshOrders')
      .addToUi();
  } catch (e) { /* no UI (e.g. run from a trigger) */ }
}

function setupAutoCloseTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'checkAndCloseExpiredBatches') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('checkAndCloseExpiredBatches')
    .timeBased()
    .everyMinutes(1)
    .create();
  console.log('✅ Auto-close trigger set up — runs every 1 minute');
  return { success: true, message: 'Auto-close trigger registered ✅' };
}

function checkAndCloseExpiredBatches() {
  try {
    var ss       = SpreadsheetApp.openById(SPREADSHEET_ID);
    var settings = ss.getSheetByName(SHEET_SETTINGS);
    if (!settings) return;

    var rows = settings.getDataRange().getValues();
    var cfg  = {};
    rows.forEach(function(r) { if (r[0]) cfg[r[0].toString().trim()] = r[1]; });

    var now    = new Date();
    var stores = _getAllStoreKeys(); // all stores, including any added later (e.g. AlFalaki)

    stores.forEach(function(store) {
      var scheduledRaw = cfg[store + '_next_batch_date'];
      if (scheduledRaw) {
        var scheduled = new Date(scheduledRaw.toString().trim());
        var status    = (cfg[store + '_batch_status'] || 'closed').toString().trim();
        if (!isNaN(scheduled.getTime()) && now >= scheduled && status !== 'active') {
          var weekLater = new Date(scheduled.getTime() + 7 * 24 * 60 * 60 * 1000);
          var newStartStr = Utilities.formatDate(scheduled,  'Asia/Dubai', 'yyyy-MM-dd HH:mm:ss');
          var newEndStr   = Utilities.formatDate(weekLater, 'Asia/Dubai', 'yyyy-MM-dd HH:mm:ss');
          _upsertSetting(settings, store + '_start', newStartStr);
          _upsertSetting(settings, store + '_end',   newEndStr);
          _upsertSetting(settings, store + '_next_batch_date', ''); // one-shot — clear after firing
          cfg[store + '_start']        = newStartStr;
          cfg[store + '_end']          = newEndStr;
          cfg[store + '_batch_status'] = 'active';
          var opened = startNewBatch({ store: store });
          console.log('[AutoOpen] ' + store + ' — new batch started automatically: ' + opened.newBatchId);
        }
      }

      var endStr = cfg[store + '_end'] || null;
      if (!endStr) return;

      var endTime = new Date(endStr.toString().trim());
      if (isNaN(endTime.getTime())) return;
      if (now < endTime) return;

      var result = closeBatch({ store: store });
      if (result.ordersUpdated) {
        console.log('[AutoClose] ' + store + ' — moved ' + result.ordersUpdated + ' order(s) New -> Preparing');
      }
    });
  } catch(err) {
    console.error('[AutoClose] Error:', err.toString());
  }
}

function _timestamp(tz, userTs) {
  if (userTs && userTs.toString().trim()) return userTs.toString().trim();
  return Utilities.formatDate(new Date(), tz || 'Asia/Dubai', 'yyyy-MM-dd HH:mm:ss');
}

function _cleanPhone(raw) {
  if (!raw) return '';
  const s = raw.toString().trim();
  return s.startsWith("'") ? s.substring(1) : s;
}

function _phoneMatch(rowPhone, input) {
  const cp = _cleanPhone(rowPhone);
  return cp === input ||
    (input.startsWith('0') && cp === input.substring(1)) ||
    (!input.startsWith('0') && cp === '0' + input);
}

function _buildLocationUrl(lat, lng, fallback) {
  const latNum = parseFloat(lat);
  const lngNum = parseFloat(lng);
  if (!isNaN(latNum) && !isNaN(lngNum) && isFinite(latNum) && isFinite(lngNum)) {
    return 'https://www.google.com/maps?q=' + latNum + ',' + lngNum;
  }
  const fb = (fallback || '').toString().trim();
  if (fb && /maps\?q=(-?\d+\.?\d*),(-?\d+\.?\d*)/.test(fb)) return fb;
  if (fb && !fb.includes('maps')) return fb;
  return '';
}

function _validSheet(name) {
  if (!name || typeof name !== 'string' || name.trim() === '') return null;
  return name.trim();
}

function _upsertSetting(sheet, key, value) {
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] && data[i][0].toString().trim() === key) {
      const cell = sheet.getRange(i + 1, 2);
      cell.setNumberFormat('@');   // force text — prevent Sheets auto-converting dates
      cell.setValue(String(value));
      return;
    }
  }
  const newRow = sheet.getLastRow() + 1;
  sheet.getRange(newRow, 1).setValue(key);
  const valCell = sheet.getRange(newRow, 2);
  valCell.setNumberFormat('@');
  valCell.setValue(String(value));
}

function _getPipelineRouteLinks() {
  try {
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName('RouteLinks');
    if (!sheet || sheet.getLastRow() < 2) return [];
    return sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues()
      .filter(function(r) { return r[2]; })
      .map(function(r) {
        return {
          route : r[0],
          stops : r[1],
          url   : String(r[2]).replace(/=HYPERLINK\("([^"]+)".*/, '$1'),
          notes : r[3]
        };
      });
  } catch(e) { return []; }
}

function getStoreVisibility() {
  var props = PropertiesService.getScriptProperties();
  var raw   = props.getProperty('STORE_VISIBILITY');
  var config = raw ? JSON.parse(raw) : {};
  return { success: true, visibility: config };
}

function setStoreVisibility(p) {
  if (!p.store) return { success: false, message: 'Missing store key' };
  var props  = PropertiesService.getScriptProperties();
  var raw    = props.getProperty('STORE_VISIBILITY');
  var config = raw ? JSON.parse(raw) : {};
  config[p.store] = (p.visible === 'true' || p.visible === true);
  props.setProperty('STORE_VISIBILITY', JSON.stringify(config));
  return { success: true, store: p.store, visible: config[p.store] };
}

function getStoresList() {
  var props = PropertiesService.getScriptProperties();
  var raw   = props.getProperty('STORES_LIST');
  if (!raw) {
    var defaults = [
      { key:'AlRoknAlMasry', name:'الركن المصري', color:'#ef4444',
        folder:'Al Rokn AL masry', tag:'لحوم طازجة', icon:'🥩', city:'عجمان، الإمارات',
        githubFolder:'frontend/assets/Menu/Al Rokn AL masry', itemLabel:'لحم',
        bgFile:'WhatsApp Image 2026-05-15 at 11.35.26 AM.jpeg' },
      { key:'AlFayoumi', name:'الفيومي', color:'#f59e0b',
        folder:'Al Fayoumy', tag:'دواجن طازجة', icon:'🍗', city:'عجمان، الإمارات',
        githubFolder:'frontend/assets/Menu/Al Fayoumy', itemLabel:'دجاج',
        bgFile:'WhatsApp Image 2026-04-17 at 3.25.36 PM (1).jpeg' }
    ];
    props.setProperty('STORES_LIST', JSON.stringify(defaults));
    return { success: true, stores: defaults };
  }
  var stores = JSON.parse(raw);
  stores = stores.map(function(s) {
    if (!s.sheet)     s.sheet     = s.key;
    if (!s.workspace) s.workspace = s.key + 'Workspace';
    return s;
  });
  return { success: true, stores: stores };
}

function saveStore(p) {
  if (!p.key || !p.name) return { success: false, message: 'key و name مطلوبان' };
  var props  = PropertiesService.getScriptProperties();
  var raw    = props.getProperty('STORES_LIST');
  var stores = raw ? JSON.parse(raw) : [];
  var idx    = stores.findIndex(function(s){ return s.key === p.key; });
  var isNew  = (idx < 0);
  var existingBgFile = (idx >= 0 && stores[idx].bgFile) || '';
  var store  = {
    key:          p.key,
    name:         p.name,
    color:        p.color        || '#18bfef',
    folder:       p.key,
    tag:          p.tag          || '',
    icon:         p.icon         || '🛒',
    city:         p.city         || 'الإمارات',
    githubFolder: 'frontend/assets/Menu/' + p.key,
    itemLabel:    p.itemLabel    || 'منتج',
    bgFile:       p.bgFile !== undefined ? p.bgFile : existingBgFile,
    sheet:        p.key,
    workspace:    p.key + 'Workspace'
  };
  if (idx >= 0) { stores[idx] = store; }
  else          { stores.push(store); }
  props.setProperty('STORES_LIST', JSON.stringify(stores));

  var sheetResult  = 'skipped';
  var githubResult = 'skipped';

  if (isNew) {
    try {
      var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
      if (!ss.getSheetByName(p.key)) {
        var ns = ss.insertSheet(p.key);
        ns.getRange(1,1,1,12).setValues([[
          'OrderID','CustomerID','Items','Name','Phone',
          'OrderDate','Status','UpdatedAt','Notes','Location','Vendor','BatchID'
        ]]);
        ns.getRange(1,1,1,12).setFontWeight('bold').setBackground('#1a6fa8').setFontColor('#ffffff');
        ns.setFrozenRows(1);
        sheetResult = 'created';
      } else {
        sheetResult = 'exists';
      }
      var wsName = p.key + 'Workspace';
      if (!ss.getSheetByName(wsName)) {
        var ws = ss.insertSheet(wsName);
        ws.getRange(1,1,1,12).setValues([['Index','','OrderID','CustomerID','RouteNo','Name','Phone','Area','Address','Location','Latitude','Longitude']]);
        ws.getRange(1,1,1,12).setFontWeight('bold').setBackground('#1a3a5c').setFontColor('#ffffff');
        ws.setFrozenRows(1);
      }
    } catch(e) { sheetResult = 'error: ' + e.toString(); }

    var ghToken = props.getProperty('GITHUB_TOKEN');
    var ghRepo  = props.getProperty('GITHUB_REPO') || 'HomiCart/HomiCart';
    if (ghToken) {
      var basePath = 'frontend/assets/Menu/' + p.key;
      var r1 = _createGitHubFile(basePath + '/.gitkeep',   ghToken, ghRepo, 'Add ' + p.key + ' menu folder');
      var r2 = _createGitHubFile(basePath + '/discounts/.gitkeep', ghToken, ghRepo, 'Add ' + p.key + ' discounts folder');
      githubResult = 'menu:' + r1 + ' discounts:' + r2;
    } else {
      githubResult = 'no_token';
    }
  }

  return { success: true, store: store, sheetResult: sheetResult, githubResult: githubResult };
}

function _createGitHubFile(filePath, token, repo, message) {
  try {
    var url = 'https://api.github.com/repos/' + repo + '/contents/'
            + filePath.split('/').map(encodeURIComponent).join('/');
    var resp = UrlFetchApp.fetch(url, {
      method: 'PUT',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                 'Accept': 'application/vnd.github.v3+json' },
      payload: JSON.stringify({ message: message, content: '' }),
      muteHttpExceptions: true
    });
    var code = resp.getResponseCode();
    return (code === 201) ? 'ok' : ('http_' + code);
  } catch(e) { return 'err'; }
}

function setGitHubToken(token) {
  PropertiesService.getScriptProperties().setProperty('GITHUB_TOKEN', token);
  return { success: true };
}

function deleteStore(p) {
  var k = p.key || p.store;
  if (!k) return { success: false, message: 'Missing key' };

  var props  = PropertiesService.getScriptProperties();
  var raw    = props.getProperty('STORES_LIST');
  var stores = raw ? JSON.parse(raw) : [];

  var storeInfo = stores.filter(function(s){ return s.key === k; })[0];
  stores = stores.filter(function(s){ return s.key !== k; });
  props.setProperty('STORES_LIST', JSON.stringify(stores));

  var sheetResult  = 'skipped';
  var githubResult = 'skipped';

  try {
    var ss    = SpreadsheetApp.openById(SPREADSHEET_ID);
    var sheet = ss.getSheetByName(k);
    if (sheet) { ss.deleteSheet(sheet); sheetResult = 'deleted'; }
    else        { sheetResult = 'not_found'; }
  } catch(e)  { sheetResult = 'error: ' + e.toString(); }

  var ghToken = props.getProperty('GITHUB_TOKEN');
  var ghRepo  = props.getProperty('GITHUB_REPO') || 'HomiCart/HomiCart';
  if (ghToken) {
    var folderPath = (storeInfo && storeInfo.githubFolder)
                   || ('frontend/assets/Menu/' + k);
    githubResult = _deleteGitHubFolder(folderPath, ghToken, ghRepo, k);
  } else {
    githubResult = 'no_token';
  }

  return { success: true, sheetResult: sheetResult, githubResult: githubResult };
}

function _deleteGitHubFolder(folderPath, token, repo, storeName) {
  try {
    var headers = { 'Authorization': 'Bearer ' + token,
                    'Accept': 'application/vnd.github.v3+json' };

    var branchResp = UrlFetchApp.fetch(
      'https://api.github.com/repos/' + repo + '/branches/main',
      { headers: headers, muteHttpExceptions: true }
    );
    if (branchResp.getResponseCode() !== 200) return 'branch_error';
    var treeSha = JSON.parse(branchResp.getContentText()).commit.commit.tree.sha;

    var treeResp = UrlFetchApp.fetch(
      'https://api.github.com/repos/' + repo + '/git/trees/' + treeSha + '?recursive=1',
      { headers: headers, muteHttpExceptions: true }
    );
    if (treeResp.getResponseCode() !== 200) return 'tree_error';
    var allFiles = JSON.parse(treeResp.getContentText()).tree;

    var filesToDelete = allFiles.filter(function(item) {
      return item.type === 'blob' && item.path.indexOf(folderPath + '/') === 0;
    });
    if (filesToDelete.length === 0) return 'no_files';

    var deleted = 0, errors = 0;
    filesToDelete.forEach(function(file) {
      try {
        var fileUrl = 'https://api.github.com/repos/' + repo + '/contents/'
                    + file.path.split('/').map(encodeURIComponent).join('/');
        var delResp = UrlFetchApp.fetch(fileUrl, {
          method: 'DELETE',
          headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
          payload: JSON.stringify({ message: 'Remove ' + storeName + ' store', sha: file.sha }),
          muteHttpExceptions: true
        });
        delResp.getResponseCode() === 200 ? deleted++ : errors++;
      } catch(e) { errors++; }
    });
    return 'deleted:' + deleted + (errors ? ' errors:' + errors : '');
  } catch(e) { return 'exception: ' + e.toString(); }
}

function hasGitHubToken() {
  var t = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  return { success: true, hasToken: !!(t && t.length > 0) };
}

function getStoreNote(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var note = PropertiesService.getScriptProperties().getProperty('STORE_NOTE_' + store) || '';
  return { success: true, note: note };
}

function setStoreNote(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var text = p.note !== undefined ? p.note : (p.text || '');
  PropertiesService.getScriptProperties().setProperty('STORE_NOTE_' + store, text);
  return { success: true };
}

function getAdminNote(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var raw    = PropertiesService.getScriptProperties().getProperty('ADMIN_NOTE_' + store);
  var config = raw ? JSON.parse(raw) : { enabled: false, title: 'ملاحظة من الأدمن', text: '' };
  return { success: true, config: config };
}

function setAdminNote(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var config = {
    enabled: (p.enabled === true || p.enabled === 'true'),
    title:   p.title || 'ملاحظة من الأدمن',
    text:    p.text !== undefined ? p.text : ''
  };
  PropertiesService.getScriptProperties().setProperty('ADMIN_NOTE_' + store, JSON.stringify(config));
  return { success: true };
}

function getMenuItems(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var raw   = PropertiesService.getScriptProperties().getProperty('MENU_ITEMS_' + store);
  var items = raw ? JSON.parse(raw) : [];
  return { success: true, items: items };
}

function setMenuItems(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var items = p.items;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch(e) { items = []; }
  }
  PropertiesService.getScriptProperties().setProperty('MENU_ITEMS_' + store, JSON.stringify(items || []));
  return { success: true };
}

function getDeliveryOptions(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var raw = PropertiesService.getScriptProperties().getProperty('DELIVERY_OPTIONS_' + store);
  var config = raw ? JSON.parse(raw) : { enabled: false, title: 'هل تفضل التوصيل مع', options: [] };
  return { success: true, config: config };
}

function setDeliveryOptions(p) {
  var store = p.store || p.key;
  if (!store) return { success: false, message: 'Missing store' };
  var options = p.options;
  if (typeof options === 'string') {
    try { options = JSON.parse(options); } catch(e) { options = []; }
  }
  var config = {
    enabled: (p.enabled === true || p.enabled === 'true'),
    title:   p.title || 'هل تفضل التوصيل مع',
    showPaymentMethod: !(p.showPaymentMethod === false || p.showPaymentMethod === 'false'),
    options: options || []
  };
  PropertiesService.getScriptProperties().setProperty('DELIVERY_OPTIONS_' + store, JSON.stringify(config));
  return { success: true };
}

const SHIP_ALERT_EMAIL = 'demo@example.com';
const WEBAPP_EXEC_URL  = 'https://demo.invalid/exec';

function _isShippingOption(opt) { return /شحن/.test(String(opt || '')); }

function getDeliveryNotices() {
  var n = {};
  try { var raw = PropertiesService.getScriptProperties().getProperty('DELIVERY_NOTICES'); n = raw ? JSON.parse(raw) : {}; } catch (_) {}
  return { success: true, meat: String(n.meat || ''), ship: String(n.ship || '') };
}

function setDeliveryNotices(p) {
  var n = { meat: String(p.meat || '').trim(), ship: String(p.ship || '').trim() };
  PropertiesService.getScriptProperties().setProperty('DELIVERY_NOTICES', JSON.stringify(n));
  return { success: true };
}

function _shipToken(orderId) {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('SHIP_SECRET');
  if (!secret) { secret = Utilities.getUuid() + Utilities.getUuid(); props.setProperty('SHIP_SECRET', secret); }
  var sig = Utilities.computeHmacSha256Signature(String(orderId), secret);
  return sig.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('').substring(0, 24);
}

function _shipMailFail(err) {
  try { console.error('shipping mail failed: ' + err); } catch (_) {}
  try { PropertiesService.getScriptProperties().setProperty('SHIP_MAIL_LAST_ERR', new Date().toISOString() + ' ' + String(err)); } catch (_) {}
}

function _htmlEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '<br>');
}

function _sendShipMail(job) {
  var cust = {};
  try { var cr = getCustomer(job.phone); if (cr.success && cr.customer) cust = cr.customer; } catch (_) {}
  var storeLabel = job.sheet === 'AlFalaki' ? 'الفلكي' : (job.sheet || '');
  var addr = [cust.area, cust.address].filter(function (x) { x = String(x || '').trim(); return x && x !== 'غير محدد'; }).join(' - ');
  var loc = String(job.location || '').trim() || _buildLocationUrl(cust.latitude, cust.longitude, cust.location);
  var total = (job.total !== undefined && job.total !== null && String(job.total) !== '') ? (job.total + ' درهم') : '';
  var heads = { 'new': '🚚 أوردر شحن جديد', 'edit': '✏️ تعديل على أوردر شحن', 'cancel': '❌ العميل لغى أوردر الشحن', 'unship': '↩️ العميل غيّر التوصيل (مبقاش شحن)' };
  var head = heads[job.kind] || heads['new'];
  var who = (job.name || '') + ' ' + job.phone;
  var subject = (job.test ? '[HomiCart شحن] تجربة — ' : '[HomiCart شحن] ' + head + ' — ' + storeLabel + ' — ') + who;

  var lines = [
    '👤 الاسم: ' + (job.name || '—'),
    '📞 التليفون: ' + job.phone,
    '📍 العنوان: ' + (addr || '—'),
    loc ? '🗺️ الموقع: ' + loc : '🗺️ الموقع: (مفيش لوكيشن متسجل)',
    '🛒 الطلب:',
    String(job.details || '').trim(),
  ];
  if (total) lines.push('💰 الإجمالي: ' + total);
  var waText = '🚚 أوردر شحن — ' + storeLabel + '\n' + lines.join('\n');

  var sendable = (job.kind === 'new' || job.kind === 'edit');
  var shipUrl = WEBAPP_EXEC_URL + '?action=shipDone&sheet=' + encodeURIComponent(job.sheet || '') +
                '&orderId=' + encodeURIComponent(job.orderId) + '&t=' + _shipToken(job.orderId);
  var waUrl = 'https://api.whatsapp.com/send?text=' + encodeURIComponent(waText);

  var plain = head + ' — ' + storeLabel + '\n\n' + lines.join('\n');
  if (job.kind === 'edit' && job.oldDetails) plain += '\n\n— قبل التعديل —\n' + job.oldDetails;
  if (sendable) plain += '\n\nابعتي لشركة الشحن: ' + waUrl + '\n\nاتبعت للشحن (يقفل الأوردر): ' + shipUrl;

  var btn = function (href, bg, label) {
    return '<a href="' + _htmlEsc(href) + '" style="display:block;margin:10px 0;padding:14px 10px;border-radius:10px;background:' + bg +
           ';color:#fff;text-decoration:none;font-weight:bold;font-size:16px;text-align:center">' + label + '</a>';
  };
  var html = '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;max-width:460px;margin:auto;line-height:1.8;color:#222">' +
    '<h2 style="margin:0 0 6px">' + head + '</h2><div style="color:#777;margin-bottom:10px">' + _htmlEsc(storeLabel) + (job.test ? ' — إيميل تجربة' : '') + '</div>' +
    '<div style="background:#f4f6f8;border-radius:10px;padding:12px 14px">' + lines.map(_htmlEsc).join('<br>') + '</div>';
  if (job.kind === 'edit' && job.oldDetails) {
    html += '<div style="margin-top:10px;color:#a33"><b>قبل التعديل:</b><br>' + _htmlEsc(job.oldDetails) + '</div>' +
            '<div style="margin-top:8px;color:#a33">⚠️ لو كنتي بعتي النسخة القديمة لشركة الشحن، ابعتي لهم التعديل.</div>';
  }
  if (job.kind === 'cancel') html += '<div style="margin-top:10px;color:#a33">⚠️ لو كنتي بعتيه لشركة الشحن بلّغيهم بالإلغاء.</div>';
  if (job.kind === 'unship') html += '<div style="margin-top:10px;color:#a33">⚠️ الأوردر مبقاش شحن — يدخل التجميع العادي. لو كنتي بعتيه للشحن بلّغيهم بالإلغاء.</div>';
  if (sendable) {
    html += btn(waUrl, '#25a244', '📲 ابعت لشركة الشحن (واتساب)') +
            btn(shipUrl, '#1d6fd1', '✅ اتبعت للشحن — اقفل الأوردر') +
            '<div style="color:#888;font-size:12px">زرار الواتساب بيفتح الواتساب والرسالة جاهزة — اختاري الجروب وابعتي. بعد الإرسال دوسي «اتبعت للشحن» علشان العميل ميقدرش يعدّل.</div>';
  }
  html += '</div>';

  MailApp.sendEmail({ to: SHIP_ALERT_EMAIL, subject: subject, body: plain, htmlBody: html, name: 'HomiCart' });
}

function _shipDonePage(p) {
  var page = function (icon, title, msg) {
    return HtmlService.createHtmlOutput('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
      '<body style="font-family:Tahoma,Arial,sans-serif;text-align:center;padding:36px 14px;background:#f4f6f8"><div style="max-width:420px;margin:auto;background:#fff;border-radius:16px;padding:28px 18px;box-shadow:0 2px 10px rgba(0,0,0,.08)">' +
      '<div style="font-size:54px">' + icon + '</div><h2 style="margin:10px 0">' + title + '</h2><div style="color:#555;line-height:1.9">' + msg + '</div></div></body></html>')
      .setTitle('HomiCart');
  };
  try {
    var orderId = String(p.orderId || '').trim();
    if (!orderId || String(p.t || '') !== _shipToken(orderId)) return page('⛔', 'الرابط مش صحيح', 'افتحي الرابط من الإيميل مباشرة.');
    var sheetName = _validSheet(p.sheet) || 'AlFalaki';
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(sheetName);
    if (!sheet) return page('⚠️', 'الشيت مش موجود', _htmlEsc(sheetName));
    var lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      var last = sheet.getLastRow();
      for (var i = 2; i <= last; i++) {
        if (String(sheet.getRange(i, ORD_ID).getValue() || '').trim() !== orderId) continue;
        var st = String(sheet.getRange(i, ORD_STATUS).getValue() || '').trim();
        var who = _htmlEsc(sheet.getRange(i, ORD_NAME).getValue()) + ' — ' + _htmlEsc(sheet.getRange(i, ORD_PHONE).getValue());
        if (st === 'Shipped') return page('✅', 'اتسجل قبل كده', who + '<br>الأوردر متعلّم «اتبعت للشحن» من قبل.');
        if (st !== 'New' && st !== 'Preparing') return page('⚠️', 'الأوردر حالته: ' + _htmlEsc(st), who);
        sheet.getRange(i, ORD_STATUS).setValue('Shipped');
        sheet.getRange(i, ORD_UPDATED).setValue(_timestamp('Asia/Dubai'));
        SpreadsheetApp.flush();
        return page('✅', 'تم — الأوردر اتقفل', who + '<br>اتعلّم «اتبعت للشحن»، والعميل مبقاش يقدر يعدّله أو يلغيه.');
      }
      return page('⚠️', 'الأوردر مش موجود', 'غالباً العميل عدّله أو لغاه — افتحي آخر إيميل وصلك.');
    } finally { lock.releaseLock(); }
  } catch (err) {
    return page('⚠️', 'حصل خطأ', _htmlEsc(String(err)));
  }
}

function authorizeMailTest() {
  _sendShipMail({ kind: 'new', sheet: 'AlFalaki', orderId: 'TEST', name: 'عميل تجربة', phone: '0500000000',
                  details: '2 — فراخ كاملة\n1 — صدور فراخ', total: 123, location: '', option: 'توصيل مع شركة شحن — 40 درهم', test: true });
  return 'تم إرسال إيميل تجربة إلى ' + SHIP_ALERT_EMAIL;
}

function sendShipTestMail() {
  try { authorizeMailTest(); return { success: true, message: 'تم إرسال إيميل تجربة إلى ' + SHIP_ALERT_EMAIL }; }
  catch (err) { return { success: false, message: String(err) }; }
}

var INV_ACTIVE = { 'New': 1, 'Preparing': 1, 'Shipped': 1 };

function _invPrice(s) {
  var raw = String(s == null ? '' : s);
  var m = raw.match(/^\s*([\d.]+)\s*درهم\s*$/);
  return m ? parseFloat(m[1]) : raw.trim();
}
function _invPriceStr(p) { return (typeof p === 'number') ? (p + ' درهم') : String(p == null ? '' : p); }

function _invParseRows(text) {
  var rows = [];
  String(text || '').split('\n').forEach(function (raw) {
    var line = raw.replace(/\s+$/, '');
    if (!line.trim()) return;
    var t = line.trim(), m;
    if (/^—\s.+\s—$/.test(t)) { rows.push({ kind: 'head', name: t.replace(/^—\s*/, '').replace(/\s*—$/, '') }); return; }
    if (/^رسوم التوصيل/.test(t)) {
      m = t.match(/^(.+?)\s*—\s*(.+)$/);
      rows.push({ kind: 'fee', name: m ? m[1].trim() : 'رسوم التوصيل', price: m ? _invPrice(m[2]) : 0 });
      return;
    }
    m = t.match(/^(.+?)\s*×\s*([\d.]+)\s*([^—]*?)\s*—\s*(.+)$/);
    if (m) { rows.push({ kind: 'item', name: m[1].trim(), qty: parseFloat(m[2]), unit: m[3].trim() || 'كيلو', price: _invPrice(m[4]) }); return; }
    rows.push({ kind: 'text', name: t });
  });
  return rows;
}

function _invBuildText(rows) {
  return rows.map(function (r) {
    if (r.kind === 'head') return '— ' + r.name + ' —';
    if (r.kind === 'item') return r.name + ' × ' + r.qty + ' ' + r.unit + ' — ' + _invPriceStr(r.price);
    if (r.kind === 'fee')  return r.name + ' — ' + _invPriceStr(r.price);
    return r.name;
  }).join('\n');
}

function _invTotal(rows) {
  var s = 0;
  rows.forEach(function (r) { if ((r.kind === 'item' || r.kind === 'fee') && typeof r.price === 'number') s += r.price; });
  return Math.round(s * 100) / 100;
}

function _invBase(name) { return String(name || '').replace(/\s*\([^)]*\)\s*$/, '').trim(); }
function _invQtyText(qty, unit) { return (unit === 'كيلو' && Math.abs(qty - 0.5) < 0.01) ? 'نصف كيلو' : (qty + ' ' + unit); }

function _invPatchItems(itemsText, oldRows, newRows) {
  var lines = String(itemsText || '').split('\n');
  var used = {}, map = {};
  oldRows.forEach(function (r, ri) {
    if (r.kind !== 'item') return;
    var base = _invBase(r.name);
    if (!base) return;
    for (var li = 0; li < lines.length; li++) {
      if (used[li] || !/^عدد\s/.test(lines[li])) continue;
      if (lines[li].indexOf(base) < 0) continue;
      used[li] = true; map[ri] = li; break;
    }
  });
  var newByOrig = {};
  newRows.forEach(function (r) { if (r.kind === 'item' && r.orig !== undefined && r.orig !== null && r.orig >= 0) newByOrig[r.orig] = r; });
  var del = {};
  oldRows.forEach(function (r, ri) {
    if (r.kind !== 'item' || map[ri] === undefined) return;
    var li = map[ri], nr = newByOrig[ri];
    if (!nr) { del[li] = true; return; }
    var line = lines[li];
    if (nr.qty !== r.qty || nr.unit !== r.unit) line = line.replace(/^عدد\s+[^—]*?\s*—/, 'عدد ' + _invQtyText(nr.qty, nr.unit) + ' —');
    var ob = _invBase(r.name), nb = _invBase(nr.name);
    if (nb && ob !== nb) line = line.replace(ob, nb);
    lines[li] = line;
  });
  var adds = [];   // { label, line }
  var label = null;
  newRows.forEach(function (r) {
    if (r.kind === 'head') { label = r.name; return; }
    if (r.kind === 'item' && (r.orig === undefined || r.orig === null || r.orig < 0)) {
      adds.push({ label: label, line: 'عدد ' + _invQtyText(r.qty, r.unit) + ' — ' + r.name });
    }
  });
  var keep = [];
  lines.forEach(function (l, i) { if (!del[i]) keep.push(l); });
  adds.forEach(function (a) {
    var at = keep.length;
    if (a.label) {
      var h = -1;
      keep.forEach(function (l, i) { if (h < 0 && l.trim() === '— ' + a.label + ' —') h = i; });
      if (h >= 0) {
        at = keep.length;
        for (var j = h + 1; j < keep.length; j++) { if (/^—\s.+\s—$/.test(keep[j].trim())) { at = j; break; } }
        while (at > h + 1 && !keep[at - 1].trim()) at--;
      }
    } else {
      while (at > 0 && !keep[at - 1].trim()) at--;
    }
    keep.splice(at, 0, a.line);
  });
  return keep.join('\n');
}

function _invRefreshExportRow(ss, store, phone, batchId, sheet) {
  var ex = ss.getSheetByName(('تصدير_' + store).substring(0, 95));
  if (!ex || ex.getLastRow() < 2) return false;
  var vals = ex.getRange(2, 1, ex.getLastRow() - 1, 13).getValues();
  var idx = -1;
  for (var i = 0; i < vals.length; i++) {
    if (_phoneMatch(vals[i][2], String(phone))) { idx = i; break; }
  }
  if (idx < 0) return false;
  var r = vals[idx];
  var ll = String(r[5] || '').match(/q=(-?[\d.]+),(-?[\d.]+)/);
  var c = { deliveryNo: r[0], name: r[1], phone: _cleanPhone(r[2]), area: r[3], address: r[4], lat: ll ? ll[1] : '', lng: ll ? ll[2] : '' };
  var vOrders = [];
  sheet.getRange(2, 1, sheet.getLastRow() - 1, ORD_ITEMS_STRUCTURED).getValues().forEach(function (o) {
    var st = String(o[ORD_STATUS - 1] || '').trim();
    if (!o[ORD_ID - 1] || !INV_ACTIVE[st]) return;
    if (!_phoneMatch(o[ORD_PHONE - 1], String(phone))) return;
    var b = String(o[ORD_BATCH - 1] || '').trim();
    if (batchId && b && b !== batchId) return;
    vOrders.push({ items: String(o[ORD_ITEMS - 1] || '').trim(), invoice: Number(o[ORD_INVOICE - 1]) || 0,
                   invoiceText: String(o[ORD_INVOICE_TEXT - 1] || '').trim(), deliveryOption: String(o[ORD_DELIVERY - 1] || '').trim() });
  });
  if (!vOrders.length) return false;
  var out = _vendorExportRow(c, store, vOrders);
  var note = '➕ إضافة على الأوردر السابق\n';
  if (String(r[8] || '').indexOf(note) === 0) { out[8] = note + out[8]; out[9] = note + out[9]; }   // keep the "addition" flag of late orders
  ex.getRange(idx + 2, 8, 1, 6).setValues([out.slice(7, 13)]);
  return true;
}

function getInvoiceOrders(p) {
  try {
    var store = _validSheet(p && p.store) || SHEET_ORDERS;
    var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    var sh = ss.getSheetByName(store);
    if (!sh || sh.getLastRow() < 2) return { success: true, orders: [] };
    var byId = {}, byPhone = {};
    var db = ss.getSheetByName('DataBase');
    if (db && db.getLastRow() >= 2) {
      db.getRange(2, 1, db.getLastRow() - 1, COL_LNG).getValues().forEach(function (r) {
        var ll = _effectiveLatLng(r[COL_LOCATION - 1], r[COL_LAT - 1], r[COL_LNG - 1]);
        var obj = { area: String(r[COL_AREA - 1] || ''), address: String(r[COL_ADDRESS - 1] || ''),
                    location: ll ? 'https://www.google.com/maps?q=' + ll.lat + ',' + ll.lng : String(r[COL_LOCATION - 1] || '').trim() };
        var id = String(r[COL_ID - 1] || '').trim();
        if (id) byId[id] = obj;
        var pk = _phoneKey(_cleanPhone(r[COL_PHONE - 1]));
        if (pk) byPhone[pk] = obj;
      });
    }
    var out = [];
    sh.getRange(2, 1, sh.getLastRow() - 1, ORD_ITEMS_STRUCTURED).getValues().forEach(function (r) {
      var st = String(r[ORD_STATUS - 1] || '').trim();
      if (!r[ORD_ID - 1] || !INV_ACTIVE[st]) return;
      var phone = _cleanPhone(r[ORD_PHONE - 1]);
      var c = byId[String(r[ORD_CUSTOMER - 1] || '').trim()] || byPhone[_phoneKey(phone)] || {};
      var text = _stripInvoiceNotes(String(r[ORD_INVOICE_TEXT - 1] || ''));
      var opt = String(r[ORD_DELIVERY - 1] || '').trim();
      var rows = _invParseRows(text);
      rows.forEach(function (x, i) { x.orig = i; });
      out.push({
        orderId: String(r[ORD_ID - 1]), name: String(r[ORD_NAME - 1] || ''), phone: phone, status: st,
        deliveryNo: String(r[ORD_DELIVERY_NO - 1] || '').trim(), deliveryOption: opt, isShipping: _isShippingOption(opt),
        batchId: String(r[ORD_BATCH - 1] || '').trim(), date: String(r[ORD_DATE - 1] || ''),
        area: c.area || '', address: c.address || '', location: c.location || String(r[ORD_LOCATION - 1] || '').trim(),
        items: String(r[ORD_ITEMS - 1] || ''), invoiceText: text, invoiceTotal: Number(r[ORD_INVOICE - 1]) || 0, rows: rows
      });
    });
    return { success: true, store: store, orders: out };
  } catch (err) {
    return { success: false, message: 'getInvoiceOrders error: ' + err.toString() };
  }
}

function saveInvoiceEdit(p) {
  try {
    if (!p || !p.orderId) return { success: false, message: 'orderId required' };
    var rows = p.rows;
    if (typeof rows === 'string') { try { rows = JSON.parse(rows); } catch (_) { rows = null; } }
    if (!Array.isArray(rows)) return { success: false, message: 'rows required' };
    var clean = [];
    for (var k = 0; k < rows.length; k++) {
      var r = rows[k] || {}, kind = String(r.kind || '');
      var name = String(r.name == null ? '' : r.name).replace(/\s*\n+\s*/g, ' ').trim();
      if (!name) continue;
      if (kind === 'item') {
        var qty = parseFloat(r.qty), unit = String(r.unit || 'كيلو').replace(/[—×\n]/g, ' ').trim() || 'كيلو';
        if (!(qty > 0)) return { success: false, message: 'الكمية لازم تكون أكبر من صفر: ' + name };
        var price = (typeof r.price === 'number') ? r.price : (/^\s*[\d.]+\s*$/.test(String(r.price)) ? parseFloat(r.price) : String(r.price == null ? '' : r.price).trim());
        clean.push({ kind: 'item', name: name.replace(/[—×]/g, '-'), qty: qty, unit: unit, price: price, orig: (r.orig === undefined || r.orig === null || r.orig === '') ? -1 : Number(r.orig) });
      } else if (kind === 'fee') {
        var fee = parseFloat(r.price);
        clean.push({ kind: 'fee', name: name, price: isNaN(fee) ? 0 : fee });
      } else if (kind === 'head') { clean.push({ kind: 'head', name: name });
      } else { clean.push({ kind: 'text', name: name }); }
    }
    var store = _validSheet(p.store) || SHEET_ORDERS;
    var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    var sh = ss.getSheetByName(store);
    if (!sh) return { success: false, message: 'Sheet not found: ' + store };

    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      var last = sh.getLastRow();
      for (var i = 2; i <= last; i++) {
        if (String(sh.getRange(i, ORD_ID).getValue() || '').trim() !== String(p.orderId).trim()) continue;
        var st = String(sh.getRange(i, ORD_STATUS).getValue() || '').trim();
        if (!INV_ACTIVE[st]) return { success: false, message: 'الأوردر حالته ' + st + ' — مينفعش يتعدّل' };
        var oldText = _stripInvoiceNotes(String(sh.getRange(i, ORD_INVOICE_TEXT).getValue() || ''));
        var oldRows = _invParseRows(oldText);
        var newText = _invBuildText(clean), total = _invTotal(clean);
        var newItems = _invPatchItems(String(sh.getRange(i, ORD_ITEMS).getValue() || ''), oldRows, clean);
        var ts = _timestamp('Asia/Dubai');
        sh.getRange(i, ORD_INVOICE_TEXT).setValue(newText);
        sh.getRange(i, ORD_INVOICE).setValue(total);
        sh.getRange(i, ORD_ITEMS).setValue(newItems);
        sh.getRange(i, ORD_UPDATED).setValue(ts);
        SpreadsheetApp.flush();
        var phone = _cleanPhone(sh.getRange(i, ORD_PHONE).getValue());
        var batch = String(sh.getRange(i, ORD_BATCH).getValue() || '').trim();
        var exported = false;
        try { exported = _invRefreshExportRow(ss, store, phone, batch, sh); } catch (e2) { console.error('invoice export refresh: ' + e2); }
        var outRows = _invParseRows(newText);
        outRows.forEach(function (x, ix) { x.orig = ix; });
        return { success: true, orderId: p.orderId, total: total, invoiceText: newText, items: newItems, rows: outRows, exportUpdated: exported, timestamp: ts };
      }
      return { success: false, message: 'Order not found: ' + p.orderId };
    } finally { lock.releaseLock(); }
  } catch (err) {
    return { success: false, message: 'saveInvoiceEdit error: ' + err.toString() };
  }
}

function assignShipNo(p) {
  try {
    if (!p || !p.orderId) return { success: false, message: 'orderId required' };
    var sh = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(_validSheet(p.store) || 'AlFalaki');
    if (!sh) return { success: false, message: 'Sheet not found' };
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      var last = sh.getLastRow();
      for (var i = 2; i <= last; i++) {
        if (String(sh.getRange(i, ORD_ID).getValue() || '').trim() !== String(p.orderId).trim()) continue;
        var st = String(sh.getRange(i, ORD_STATUS).getValue() || '').trim();
        if (!INV_ACTIVE[st]) return { success: false, message: 'الأوردر حالته ' + st };
        if (!_isShippingOption(sh.getRange(i, ORD_DELIVERY).getValue())) return { success: false, message: 'الأوردر ده مش شحن' };
        var cur = String(sh.getRange(i, ORD_DELIVERY_NO).getValue() || '').trim();
        if (cur) return { success: true, no: cur };
        var props = PropertiesService.getScriptProperties();
        var no = Math.max(100, Number(props.getProperty('SOLO_SHIP_NO')) || 0) + 1;
        sh.getRange(i, ORD_DELIVERY_NO).setValue(no);
        sh.getRange(i, ORD_UPDATED).setValue(_timestamp('Asia/Dubai'));
        props.setProperty('SOLO_SHIP_NO', String(no));
        return { success: true, no: String(no) };
      }
      return { success: false, message: 'Order not found' };
    } finally { lock.releaseLock(); }
  } catch (err) {
    return { success: false, message: 'assignShipNo error: ' + err.toString() };
  }
}

var RECEIPTS_SPREADSHEET_ID = 'DEMO_RECEIPTS';
var RECEIPTS_FALAKI_GID = 600230072;
var ARCHIVE_SHEET = 'packup';
var ARCHIVE_FROM = { 'Preparing': 1, 'Shipped': 1, 'Delivered': 1 };
var ARCHIVE_DONE_PROP = 'RECEIPTS_DONE_IDS';   // orders already written to Receipts (guards a retry)

function _archiveStores(ss) {
  var keys = ['AlRoknAlMasry', 'AlFalaki'];
  try {
    (getStoresList().stores || []).forEach(function (s) { if (s && s.key && keys.indexOf(s.key) < 0) keys.push(s.key); });
  } catch (e) { console.error('archive stores: ' + e); }
  return keys.filter(function (k) { return !!ss.getSheetByName(k); });
}

function _archiveFee(invoiceText) {
  var fee = 0;
  _invParseRows(_stripInvoiceNotes(String(invoiceText || ''))).forEach(function (r) {
    if (r.kind === 'fee' && typeof r.price === 'number') fee += r.price;
  });
  return Math.round(fee * 100) / 100;
}

function _archiveRows(ss) {
  var out = [];
  _archiveStores(ss).forEach(function (store) {
    var sh = ss.getSheetByName(store);
    if (sh.getLastRow() < 2) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, ORD_INVOICE_TEXT).getValues().forEach(function (r, i) {
      var st = String(r[ORD_STATUS - 1] || '').trim(), id = String(r[ORD_ID - 1] || '').trim();
      if (!id || !ARCHIVE_FROM[st]) return;
      out.push({
        store: store, orderId: id, row: i + 2, status: st,
        name: String(r[ORD_NAME - 1] || ''), phone: _cleanPhone(r[ORD_PHONE - 1]),
        no: String(r[ORD_DELIVERY_NO - 1] || '').trim(),
        total: Number(r[ORD_INVOICE - 1]) || 0,
        fee: _archiveFee(r[ORD_INVOICE_TEXT - 1]),
        ship: store === 'AlFalaki' && _isShippingOption(r[ORD_DELIVERY - 1])
      });
    });
  });
  var shipStop = {};
  var stopKey = function (o) { return o.no ? (o.no + '|' + o.phone) : o.orderId; };
  out.forEach(function (o) { if (o.ship) shipStop[stopKey(o)] = 1; });
  out.forEach(function (o) { if (o.store === 'AlFalaki' && shipStop[stopKey(o)]) o.ship = true; });
  return out;
}

function getArchiveList() {
  try {
    var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    var orders = _archiveRows(ss);
    var done = _archiveDone();
    orders.forEach(function (o) { delete o.row; o.recorded = done.indexOf(o.orderId) >= 0; });
    return { success: true, orders: orders, today: Utilities.formatDate(new Date(), 'Asia/Dubai', 'yyyy-MM-dd') };
  } catch (err) {
    return { success: false, message: 'getArchiveList error: ' + err.toString() };
  }
}

function _archiveMergeByNo(list) {
  var map = {}, out = [];
  list.forEach(function (o) {
    var k = o.no ? (o.no + '|' + o.phone) : o.orderId;
    if (!map[k]) { map[k] = { no: o.no, total: 0, fee: 0 }; out.push(map[k]); }
    map[k].total = Math.round((map[k].total + o.total) * 100) / 100;
    map[k].fee = Math.round((map[k].fee + o.fee) * 100) / 100;
  });
  out.sort(function (a, b) { return (parseFloat(a.no) || 1e9) - (parseFloat(b.no) || 1e9); });
  return out;
}

function _archiveAppendReceipts(tab, rows, y, m, d) {
  var last = tab.getLastRow();
  var col = last ? tab.getRange(1, 3, last, 1).getDisplayValues() : [];
  var header = 0;
  for (var i = col.length - 1; i >= 0; i--) {
    if (String(col[i][0]).indexOf('رقم الفاتورة') >= 0) { header = i + 1; break; }
  }
  var lastData = header;
  while (header && lastData < last && /^\s*\d/.test(String(col[lastData][0]))) lastData++;

  var start = last + 3;
  var need = start + 2 + rows.length + 2;
  if (need > tab.getMaxRows()) tab.insertRowsAfter(tab.getMaxRows(), need - tab.getMaxRows());
  var fmt = function (fromRow, toRow) {
    tab.getRange(fromRow, 2, 1, 5).copyTo(tab.getRange(toRow, 2, 1, 5), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  };
  var first = start + 2;

  if (header > 1) {
    tab.getRange(header - 1, 2, 2, 5).copyTo(tab.getRange(start, 2, 2, 5));   // title + column headers
  } else {
    tab.getRange(start, 2).setValue('الفلكي');
    tab.getRange(start + 1, 2, 1, 5).setValues([['التاريخ', 'رقم الفاتورة', 'اجمالي الفاتورة', 'الإجمالي بدون التوصيل', 'التوصيل']]);
  }

  rows.forEach(function (r, k) {
    var row = first + k;
    if (lastData > header) fmt(header + 1, row);
    var no = /^\d+$/.test(r.no) ? Number(r.no) : r.no;
    tab.getRange(row, 2).setFormula('=DATE(' + y + ',' + m + ',' + d + ')').setNumberFormat('dd/mm/yyyy');
    tab.getRange(row, 3, 1, 4).setValues([[no, r.total, Math.round((r.total - r.fee) * 100) / 100, r.fee]]);
  });

  var sumRow = first + rows.length, pctRow = sumRow + 1;
  if (lastData > header) { fmt(lastData + 1, sumRow); fmt(lastData + 2, pctRow); }
  tab.getRange(sumRow, 5).setFormula('=SUM(E' + first + ':E' + (sumRow - 1) + ')');
  tab.getRange(pctRow, 4).setValue('نسبه مستحقه');
  tab.getRange(pctRow, 5).setFormula('=E' + sumRow + '*0.1');
  return { from: start, to: pctRow };
}

function _archiveDone() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty(ARCHIVE_DONE_PROP) || '[]');
}

function _archiveWriteFalaki(rows, dm) {
  var done = _archiveDone();
  var falaki = rows.filter(function (o) { return o.store === 'AlFalaki' && !o.ship && done.indexOf(o.orderId) < 0; });
  var receipts = _archiveMergeByNo(falaki);
  if (receipts.length) {
    var tab = SpreadsheetApp.openById(RECEIPTS_SPREADSHEET_ID).getSheets()
      .filter(function (s) { return s.getSheetId() === RECEIPTS_FALAKI_GID; })[0];
    if (!tab) throw new Error('مش لاقي تاب الفلكي في شيت Receipts');
    _archiveAppendReceipts(tab, receipts, Number(dm[1]), Number(dm[2]), Number(dm[3]));
    SpreadsheetApp.flush();
    PropertiesService.getScriptProperties().setProperty(ARCHIVE_DONE_PROP,
      JSON.stringify(done.concat(falaki.map(function (o) { return o.orderId; })).slice(-400)));
  }
  return receipts.length;
}

function _archiveWanted(ss, items) {
  var want = {};
  items.forEach(function (x) { want[x.store + '|' + x.orderId] = x; });
  var rows = _archiveRows(ss).filter(function (o) { return !!want[o.store + '|' + o.orderId]; });
  rows.forEach(function (o) {
    var w = want[o.store + '|' + o.orderId];
    if (w.no !== undefined && w.no !== null && String(w.no).trim()) o.no = String(w.no).trim();
  });
  return rows;
}

function recordReceipts(p) {
  try {
    var items = p && p.items;
    if (typeof items === 'string') { try { items = JSON.parse(items); } catch (_) { items = null; } }
    if (!Array.isArray(items) || !items.length) return { success: false, message: 'مفيش أوردرات متعلّم عليها' };
    var dm = String((p && p.date) || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!dm) return { success: false, message: 'اختاري التاريخ' };

    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var written = _archiveWriteFalaki(_archiveWanted(SpreadsheetApp.openById(SPREADSHEET_ID), items), dm);
      if (!written) return { success: false, message: 'مفيش فواتير فلكي جديدة تتسجل' };
      return { success: true, receipts: written, date: p.date };
    } finally { lock.releaseLock(); }
  } catch (err) {
    return { success: false, message: 'recordReceipts error: ' + err.toString() };
  }
}

function archiveDelivered(p) {
  try {
    var items = p && p.items;
    if (typeof items === 'string') { try { items = JSON.parse(items); } catch (_) { items = null; } }
    if (!Array.isArray(items) || !items.length) return { success: false, message: 'مفيش أوردرات متعلّم عليها' };
    var dm = String((p && p.date) || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!dm) return { success: false, message: 'اختاري التاريخ' };

    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
      var pack = ss.getSheetByName(ARCHIVE_SHEET);
      if (!pack) return { success: false, message: 'مفيش تاب اسمه ' + ARCHIVE_SHEET };

      var rows = _archiveWanted(ss, items);
      if (!rows.length) return { success: false, message: 'الأوردرات دي اترحّلت قبل كده' };

      var written = _archiveWriteFalaki(rows, dm);

      var inPack = {};
      if (pack.getLastRow() > 1) {
        pack.getRange(2, ORD_ID, pack.getLastRow() - 1, 1).getValues().forEach(function (r) { inPack[String(r[0]).trim()] = 1; });
      }
      var ts = _timestamp('Asia/Dubai');
      var perStore = {}, moved = 0;
      _archiveStores(ss).forEach(function (store) {
        var list = rows.filter(function (o) { return o.store === store; });
        if (!list.length) return;
        var sh = ss.getSheetByName(store);
        var width = sh.getLastColumn();
        if (pack.getMaxColumns() < width) pack.insertColumnsAfter(pack.getMaxColumns(), width - pack.getMaxColumns());
        list.forEach(function (o) {
          sh.getRange(o.row, ORD_STATUS).setValue('Delivered');
          sh.getRange(o.row, ORD_UPDATED).setValue(ts);
          if (inPack[o.orderId]) return;
          var n = pack.getLastRow() + 1;
          if (n > pack.getMaxRows()) pack.insertRowsAfter(pack.getMaxRows(), 1);
          sh.getRange(o.row, 1, 1, width).copyTo(pack.getRange(n, 1));
        });
        SpreadsheetApp.flush();
        if (sh.getMaxRows() - list.length <= Math.max(sh.getFrozenRows(), 1)) sh.insertRowsAfter(sh.getMaxRows(), 1);
        list.sort(function (a, b) { return b.row - a.row; }).forEach(function (o) { sh.deleteRow(o.row); });
        perStore[store] = list.length;
        moved += list.length;
      });
      return { success: true, moved: moved, perStore: perStore, receipts: written, date: p.date };
    } finally { lock.releaseLock(); }
  } catch (err) {
    return { success: false, message: 'archiveDelivered error: ' + err.toString() };
  }
}

var SHIPCOL_TAB = 'تحصيلات الشحن';
var SHIPCOL_HEADER = ['تاريخ التقرير', 'رقم التقرير', 'رقم التتبع', 'رقم الفاتورة', 'العميلة', 'الموبايل', 'الحالة',
                      'إجمالي الفاتورة', 'المحصّل', 'الفرق', 'الشحن', 'الصافي', 'OrderIds'];

function _shipPhoneKey(x) { return String(x || '').replace(/\D/g, '').slice(-9); }
function _shipMoney(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function _shipText(x) { return String(x === null || x === undefined ? '' : x).replace(/^[\s=+\-@]+/, '').trim(); }
function _shipDay(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Dubai', 'yyyy-MM-dd');
  return String(v || '').slice(0, 10);
}
function _shipDayGap(a, b) {   // days from a to b
  var x = Date.parse(a), y = Date.parse(b);
  return (isNaN(x) || isNaN(y)) ? 0 : Math.round((y - x) / 86400000);
}

function _shipColStops(ss) {
  var map = {}, seen = {};
  ['AlFalaki', ARCHIVE_SHEET].forEach(function (tabName) {
    var sh = ss.getSheetByName(tabName);
    if (!sh || sh.getLastRow() < 2) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, ORD_INVOICE_TEXT).getValues().forEach(function (r) {
      var id = String(r[ORD_ID - 1] || '').trim();
      if (!id || seen[id] || String(r[ORD_STATUS - 1]).trim() === 'Cancelled') return;
      var ship = _isShippingOption(r[ORD_DELIVERY - 1]);
      if (tabName === ARCHIVE_SHEET && !ship && !/falaki|فلك/i.test(String(r[ORD_VENDOR - 1] || ''))) return;
      seen[id] = 1;
      var phone = _shipPhoneKey(r[ORD_PHONE - 1]);
      var no = String(r[ORD_DELIVERY_NO - 1] || '').trim();
      var key = no ? (phone + '|' + String(r[ORD_BATCH - 1] || '').trim() + '|' + no) : id;
      var g = map[key];
      if (!g) g = map[key] = { ids: [], phone: phone, no: no, name: '', total: 0, ship: false, day: '' };
      g.ids.push(id);
      g.total = _shipMoney(g.total + (Number(r[ORD_INVOICE - 1]) || 0));
      if (ship) g.ship = true;
      g.name = g.name || String(r[ORD_NAME - 1] || '');
      var day = _shipDay(r[ORD_DATE - 1]);
      if (day > g.day) g.day = day;
    });
  });
  return Object.keys(map).map(function (k) { return map[k]; }).filter(function (g) { return g.ship; });
}

function _shipColTab() { return SpreadsheetApp.openById(RECEIPTS_SPREADSHEET_ID).getSheetByName(SHIPCOL_TAB); }

function _shipColSaved(tab) {
  var tracks = {}, ids = {};
  if (tab && tab.getLastRow() > 1) {
    tab.getRange(2, 1, tab.getLastRow() - 1, SHIPCOL_HEADER.length).getDisplayValues().forEach(function (r) {
      if (r[2]) tracks[String(r[2]).trim()] = 1;
      String(r[12] || '').split(',').forEach(function (id) { if (id.trim()) ids[id.trim()] = 1; });
    });
  }
  return { tracks: tracks, ids: ids };
}

function _shipColLines(report) {
  var rows = report && report.rows;
  if (typeof rows === 'string') { try { rows = JSON.parse(rows); } catch (_) { rows = null; } }
  if (!Array.isArray(rows) || !rows.length) throw new Error('مفيش سطور في التقرير');

  var stops = _shipColStops(SpreadsheetApp.openById(SPREADSHEET_ID));
  var saved = _shipColSaved(_shipColTab());
  var counted = {};
  JSON.parse(PropertiesService.getScriptProperties().getProperty(ARCHIVE_DONE_PROP) || '[]')
    .forEach(function (id) { counted[id] = 1; });

  var used = {}, seenTrack = {};
  return rows.map(function (x) {
    var line = {
      track: _shipText(x.track), ref: _shipText(x.ref), phone: _shipText(x.phone), name: _shipText(x.name),
      status: _shipText(x.status), cod: _shipMoney(x.cod), sc: _shipMoney(x.sc), delivered: String(x.delivered || '').slice(0, 10),
      no: '', total: null, diff: null, ids: [], found: false, dup: false, old: false
    };
    line.net = _shipMoney(line.cod - line.sc);
    line.ok = /^delivered$/i.test(line.status) && line.cod > 0;
    if (!line.track || saved.tracks[line.track] || seenTrack[line.track]) { line.dup = true; return line; }
    seenTrack[line.track] = 1;

    var phone = _shipPhoneKey(line.phone);
    var free = stops.filter(function (g) {
      if (g.ids.some(function (id) { return saved.ids[id] || used[id]; })) return false;
      if (!line.delivered || !g.day) return true;
      var gap = _shipDayGap(g.day, line.delivered);
      return gap >= -1 && gap <= 45;
    });
    var cands = free.filter(function (g) { return g.phone === phone; });
    if (!cands.length && Number(line.ref) > 100) cands = free.filter(function (g) { return g.no === line.ref; });
    if (!cands.length) return line;
    cands.sort(function (a, b) {
      return ((b.no === line.ref) - (a.no === line.ref)) || (a.day < b.day ? 1 : a.day > b.day ? -1 : 0);
    });
    var g = cands[0];
    g.ids.forEach(function (id) { used[id] = 1; });
    line.found = true;
    line.ids = g.ids;
    line.no = g.no;
    line.name = _shipText(g.name) || line.name;
    line.total = g.total;
    line.diff = _shipMoney(line.cod - g.total);
    line.old = g.ids.some(function (id) { return counted[id]; });
    return line;
  });
}

function _shipColTotals(lines) {
  var net = 0;
  lines.forEach(function (l) { if (l.ok && !l.dup && !l.old) net = _shipMoney(net + l.net); });
  return { net: net, pct: _shipMoney(net * 0.1) };
}

function _shipColMakeTab(book) {
  var cols = SHIPCOL_HEADER.length;
  var tab = book.insertSheet(SHIPCOL_TAB, book.getNumSheets());
  tab.setRightToLeft(true);
  tab.getRange(1, 1, 1, cols).setValues([SHIPCOL_HEADER])
    .setFontWeight('bold').setBackground('#1f9d4e').setFontColor('#ffffff').setHorizontalAlignment('center');
  tab.setFrozenRows(1);
  tab.hideColumns(cols);   // OrderIds: only used to avoid counting an order twice
  return tab;
}

function setupShipCollectionsTab() {
  var book = SpreadsheetApp.openById(RECEIPTS_SPREADSHEET_ID);
  var had = !!book.getSheetByName(SHIPCOL_TAB);
  if (!had) _shipColMakeTab(book);
  console.log(had ? 'tab already there' : 'tab created');
}

function previewShipCollections(p) {
  try {
    var lines = _shipColLines(p && p.report);
    var t = _shipColTotals(lines);
    return { success: true, lines: lines, net: t.net, pct: t.pct };
  } catch (err) {
    return { success: false, message: 'previewShipCollections error: ' + err.toString() };
  }
}

function saveShipCollections(p) {
  try {
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var report = p && p.report;
      var lines = _shipColLines(report);
      var fresh = lines.filter(function (l) { return !l.dup; });
      if (!fresh.length) return { success: false, message: 'التقرير ده اتسجل قبل كده' };

      var book = SpreadsheetApp.openById(RECEIPTS_SPREADSHEET_ID);
      var tab = book.getSheetByName(SHIPCOL_TAB);
      var cols = SHIPCOL_HEADER.length;
      if (!tab) tab = _shipColMakeTab(book);
      var start = tab.getLastRow() < 2 ? 2 : tab.getLastRow() + 2;
      var end = start + fresh.length - 1, sumRow = end + 1, pctRow = end + 2;
      if (pctRow > tab.getMaxRows()) tab.insertRowsAfter(tab.getMaxRows(), pctRow - tab.getMaxRows());

      tab.getRange(start, 1, fresh.length, 7).setNumberFormat('@');   // long numbers and phones stay as typed
      tab.getRange(start, 13, fresh.length, 1).setNumberFormat('@');
      tab.getRange(start, 1, fresh.length, cols).setValues(fresh.map(function (l) {
        var note = l.old ? ' — اتحسبت قبل كده في تاب الفلكي' : (!l.found ? ' — مش لاقي الأوردر' : '');
        return [_shipText(report.date), _shipText(report.reportNo), l.track, l.no || l.ref, l.name, l.phone, l.status + note,
                l.total === null ? '' : l.total, l.cod, l.diff === null ? '' : l.diff, l.sc,
                (l.ok && !l.old) ? l.net : '', l.ids.join(',')];
      }));
      tab.getRange(start, 8, fresh.length + 2, 5).setNumberFormat('0.00');
      fresh.forEach(function (l, i) {
        if (l.diff !== null && l.diff < -0.009) tab.getRange(start + i, 10).setBackground('#f4cccc');
      });
      tab.getRange(sumRow, 11).setValue('مجموع الصافي');
      tab.getRange(sumRow, 12).setFormula('=SUM(L' + start + ':L' + end + ')');
      tab.getRange(pctRow, 11).setValue('نسبه مستحقه');
      tab.getRange(pctRow, 12).setFormula('=L' + sumRow + '*0.1');
      tab.getRange(sumRow, 11, 2, 2).setFontWeight('bold').setBackground('#fff2cc');
      SpreadsheetApp.flush();

      var t = _shipColTotals(lines);
      return { success: true, saved: fresh.length, lines: lines, net: t.net, pct: t.pct };
    } finally { lock.releaseLock(); }
  } catch (err) {
    return { success: false, message: 'saveShipCollections error: ' + err.toString() };
  }
}

function _respond(result) {
  return ContentService
    .createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}

function tryRoutingAction(e) {
  var action = (e && e.parameter) ? e.parameter.action : null;
  var result = null;

  if      (action === 'setStartPoint')        result = _setStartPoint(e.parameter.lat, e.parameter.lng);
  else if (action === 'runRouteOptimization') result = _runRouteOptimization();
  else if (action === 'generateRouteLinks')   result = _generateRouteLinks();
  else if (action === 'runFullRoutePipeline') result = _runFullRoutePipeline();
  else if (action === 'getRouteLinks')        result = { success: true, links: _getRouteLinksData() };
  else if (action === 'getVendorOrders')      result = getVendorOrders(e.parameter.sheet);
  else if (action === 'routeVendorOrders')    result = routeVendorOrders(e.parameter.sheet, parseFloat(e.parameter.lat), parseFloat(e.parameter.lng));
  else if (action === 'processVendorFull')      result = processVendorFull(e.parameter.sheet, e.parameter.workspace, parseFloat(e.parameter.lat), parseFloat(e.parameter.lng), e.parameter.batchId || '');
  else if (action === 'getWorkspaceExport')     result = getWorkspaceExport(e.parameter.workspace);
  else if (action === 'processMultiVendorFull') result = processMultiVendorFull(e.parameter.vendors, parseFloat(e.parameter.lat), parseFloat(e.parameter.lng), parseInt(e.parameter.startNo, 10));
  else if (action === 'insertLateOrders')       result = insertLateOrders(e.parameter.vendors);

  if (result === null) return null;
  return _respond(result);
}

function _setStartPoint(lat, lng) {
  try {
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName('Routes');
    if (!sheet) return { success: false, message: 'شيت Routes مش موجود' };
    sheet.getRange('H1').setValue(parseFloat(lat) || 0);
    sheet.getRange('I1').setValue(parseFloat(lng) || 0);
    return { success: true, message: 'تم حفظ نقطة البداية: ' + lat + ', ' + lng };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _runRouteOptimization() {
  try {
    nearestNeighborOrder();
    return { success: true, message: 'تم ترتيب المسار بنجاح ✅' };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _generateRouteLinks() {
  try {
    GenerateRoutesFromColumnA();
    return { success: true, message: 'تم توليد الروابط ✅', links: _getRouteLinksData() };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _runFullRoutePipeline() {
  try {
    nearestNeighborOrder();
    GenerateRoutesFromColumnA();
    return { success: true, message: 'اكتمل الترتيب وتوليد الروابط ✅', links: _getRouteLinksData() };
  } catch(err) { return { success: false, message: err.toString() }; }
}

function _getRouteLinksData() {
  try {
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName('RouteLinks');
    if (!sheet || sheet.getLastRow() < 2) return [];

    var lastDataRow = sheet.getLastRow() - 1;
    var values   = sheet.getRange(2, 1, lastDataRow, 4).getValues();
    var formulas = sheet.getRange(2, 3, lastDataRow, 1).getFormulas();

    return values
      .filter(function(r) { return r[0]; })
      .map(function(r, i) {
        var formula = (formulas[i] && formulas[i][0]) ? formulas[i][0] : '';
        var match = formula.match(/HYPERLINK\("([^"]+)"/i);
        var url   = match ? match[1] : String(r[2] || '');
        return { route: r[0], stops: r[1], url: url, notes: r[3] };
      });
  } catch(err) {
    console.log('_getRouteLinksData error:', err.toString());
    return [];
  }
}

function getVendorOrders(sheetName) {
  try {
    var sheet = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(sheetName || SHEET_ORDERS);
    if (!sheet || sheet.getLastRow() < 2) return { success: true, orders: [] };

    var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 12).getValues();
    var orders = data
      .filter(function(r) { return r[0]; })
      .map(function(r) {
        return {
          orderId    : r[0],   // OrderID
          clientId   : r[1],   // CustomerID
          items      : r[2],   // Items
          name       : r[3],   // CustomerName
          phone      : r[4],   // Phone
          date       : r[5] ? String(r[5]).substring(0, 10) : '',
          status     : r[6],   // Status: New | Preparing | Delivered | Cancelled
          notes      : r[8],   // Notes
          location   : r[9],   // Location URL (maps link stored at order time)
          hasLocation: !!(r[9]) // has a location URL
        };
      });
    return { success: true, orders: orders };
  } catch(err) {
    return { success: false, message: err.toString(), orders: [] };
  }
}

function routeVendorOrders(sheetName, startLat, startLng) {
  try {
    var ss          = SpreadsheetApp.openById(SPREADSHEET_ID);
    var ordersSheet = ss.getSheetByName(sheetName || 'Orders');
    if (!ordersSheet) return { success: false, message: 'شيت ' + sheetName + ' مش موجود' };

    var lastRow = ordersSheet.getLastRow();
    if (lastRow < 2) return { success: false, message: 'لا توجد طلبات' };

    var data = ordersSheet.getRange(2, 1, lastRow - 1, 12).getValues();

    var dbSheet = ss.getSheetByName('DataBase');
    var byId = {};
    if (dbSheet && dbSheet.getLastRow() >= 2) {
      dbSheet.getRange(2, 1, dbSheet.getLastRow()-1, COL_LNG).getValues().forEach(function(r) {
        var id = String(r[0]).trim();
        if (id) byId[id] = _dbRowLatLng(r);
      });
    }

    var confirmed = data.filter(function(r) {
      var st  = String(r[6]).trim();
      var cId = String(r[1]).trim();
      var c   = byId[cId] || {};
      return r[0] && st === 'Preparing' && c.lat && c.lng;
    });

    if (confirmed.length === 0)
      return { success: false, message: 'لا توجد طلبات Preparing مع موقع محدد في DataBase' };

    var routesSheet = ss.getSheetByName('Routes');
    if (!routesSheet) routesSheet = ss.insertSheet('Routes');
    routesSheet.clearContents();
    routesSheet.getRange('H1').setValue(startLat || 0);
    routesSheet.getRange('I1').setValue(startLng || 0);

    var routeRows = confirmed.map(function(r) {
      var cId = String(r[1]).trim();
      var c   = byId[cId] || {};
      var url = 'https://www.google.com/maps?q=' + c.lat + ',' + c.lng;
      return [url, '', '', c.lat, c.lng, '', ''];
    });
    routesSheet.getRange(2, 1, routeRows.length, 7).setValues(routeRows);

    nearestNeighborOrder();
    GenerateRoutesFromColumnA();

    return {
      success     : true,
      message     : 'تم ترتيب ' + confirmed.length + ' طلب',
      ordersCount : confirmed.length,
      links       : _getRouteLinksData()
    };
  } catch(err) {
    return { success: false, message: err.toString() };
  }
}

function processVendorFull(sheetName, workspaceTab, startLat, startLng, batchIdParam) {
  try {
    var batchId     = batchIdParam ? String(batchIdParam).trim() : '';
    if (!sheetName || sheetName === 'undefined')   sheetName    = '';
    if (!workspaceTab || workspaceTab === 'undefined') workspaceTab = sheetName + 'Workspace';
    var ss          = SpreadsheetApp.openById(SPREADSHEET_ID);
    var ordersSheet = sheetName ? ss.getSheetByName(sheetName) : null;
    var dbSheet     = ss.getSheetByName('DataBase');
    var wsSheet     = ss.getSheetByName(workspaceTab);

    if (!ordersSheet) return { success: false, message: 'شيت ' + sheetName + ' مش موجود' };
    if (!dbSheet)     return { success: false, message: 'شيت DataBase مش موجود' };
    if (!wsSheet) {
      wsSheet = ss.insertSheet(workspaceTab);
      wsSheet.getRange(1,1,1,17).setValues([['Index','','OrderID','CustomerID','RouteNo','Name','Phone','Area','Address','Location','Latitude','Longitude','For-Store','بيانات العميل','الفاتورة','الرسالة الجاهزة + الفاتورة','رقم التوصيل + الفاتورة']]);
      wsSheet.getRange(1,1,1,17).setFontWeight('bold').setBackground('#1a3a5c').setFontColor('#ffffff');
      wsSheet.setFrozenRows(1);
    }
    if (String(wsSheet.getRange(1, 13).getValue() || '').trim() === '') {
      wsSheet.getRange(1, 13, 1, 2).setValues([['For-Store', 'بيانات العميل']]);
      wsSheet.getRange(1, 13, 1, 2).setFontWeight('bold').setBackground('#1a3a5c').setFontColor('#ffffff');
    }
    if (String(wsSheet.getRange(1, 15).getValue() || '').trim() === '') {
      wsSheet.getRange(1, 15, 1, 3).setValues([['الفاتورة', 'الرسالة الجاهزة + الفاتورة', 'رقم التوصيل + الفاتورة']]);
      wsSheet.getRange(1, 15, 1, 3).setFontWeight('bold').setBackground('#1a3a5c').setFontColor('#ffffff');
    }

    var oLast = ordersSheet.getLastRow();
    if (oLast < 2) return { success: false, message: 'لا توجد طلبات' };

    var allOrders = ordersSheet.getRange(2, 1, oLast - 1, 16).getValues();
    var confirmed = allOrders.filter(function(r) {
      var st      = String(r[6]).trim();
      var batchOk = !batchId || String(r[11]).trim() === batchId;
      if (sheetName === 'AlFalaki' && !/شحن/.test(String(r[12] || '').trim())) return false;
      return r[0] && st === 'Preparing' && batchOk;
    });
    if (confirmed.length === 0) {
      return {
        success: false,
        message: sheetName === 'AlFalaki'
          ? 'لا توجد أوردرات Preparing بخيار "توصيل مع شركة شحن" في AlFalaki'
          : (batchId
            ? 'لا توجد أوردرات Preparing في الدورة: ' + batchId
            : 'لا توجد أوردرات Preparing في ' + sheetName)
      };
    }

    if (confirmed.length === 0)
      return { success: false, message: 'لا توجد طلبات بحالة Preparing في ' + sheetName };

    var dbLast = dbSheet.getLastRow();
    var dbData = dbLast >= 2 ? dbSheet.getRange(2, 1, dbLast - 1, COL_LNG).getValues() : [];

    var byId    = {};
    var byPhone = {};
    dbData.forEach(function(r) {
      var id = String(r[0]).trim();
      var ph = _cleanPhone ? _cleanPhone(String(r[2]||'')) : String(r[2]||'').replace(/[\s\-\(\)]/g,'').replace(/^\+?971/,'0').replace(/^00971/,'0');
      var obj = { name: r[1]||'', phone: r[2]||'', area: r[4]||'', address: r[5]||'',
                  location: r[6]||'', lat: _dbRowLatLng(r).lat, lng: _dbRowLatLng(r).lng };
      if (id) byId[id]    = obj;
      if (ph) byPhone[ph] = obj;
    });

    var wsRows        = [];
    var routeEntries  = [];
    var paymentMethods = [];
    var invoices        = []; // ORD_INVOICE (col 16, index 15) — items + delivery total at order time

    confirmed.forEach(function(order, idx) {
      var orderId  = order[0];
      var clientId = String(order[1]).trim();
      var items    = String(order[2] || '').trim();
      var paymentMethod = String(order[14] || '').trim();
      var invoiceTotal   = Number(order[15]) || 0;
      var rawPh    = String(order[4] || '').replace(/[\s\-\(\)]/g,'').replace(/^\+?971/,'0').replace(/^00971/,'0');
      var c   = byId[clientId] || byPhone[rawPh] || {};

      var lat = String(c.lat || '').trim();
      var lng = String(c.lng || '').trim();

      if ((!lat || !lng) && c.location) {
        var locStr = String(c.location);
        var locMatch = locStr.match(/[?&]q=(-?\d+\.?\d*),\s*(-?\d+\.?\d*)/i)
                    || locStr.match(/@(-?\d+\.?\d*),\s*(-?\d+\.?\d*)/i);
        if (locMatch) { lat = locMatch[1]; lng = locMatch[2]; }
      }

      var mapsUrl = (lat && lng)
        ? 'https://www.google.com/maps?q=' + lat + ',' + lng
        : '';

      wsRows.push([
        idx + 1, '',         // A: index, B: empty
        orderId, clientId,   // C: OrderID, D: CustomerID
        '',                  // E: Route Number (filled after routing)
        c.phone   || order[4] || '',  // F: Mobile
        c.name    || order[3] || '',  // G: Name
        c.area    || '',              // H: Area
        c.address || '',              // I: Address
        mapsUrl,                      // J: Maps link (?q=lat,lng format)
        items,                        // K: Order items (Sep-Text Order)
        ''                            // L: Combined Data (formula below)
      ]);

      routeEntries.push({ wsIdx: idx, lat: lat, lng: lng, maps: mapsUrl, hasCoords: !!(lat && lng) });
      paymentMethods.push(paymentMethod);
      invoices.push(invoiceTotal);
    });

    if (wsSheet.getLastRow() > 1)
      wsSheet.getRange(2, 1, wsSheet.getLastRow() - 1, 17).clearContent();

    if (wsRows.length > 0) {
      wsSheet.getRange(2, 1, wsRows.length, 12).setValues(wsRows);

      wsSheet.getRange(2, 15, invoices.length, 1).setValues(invoices.map(function(v){ return [v]; }));

      for (var fi = 0; fi < wsRows.length; fi++) {
        var fr = fi + 2;
        wsSheet.getRange(fr, 12).setFormula(
          '="🧾 رقم "&E'+fr+'&CHAR(10)'+
          '&"📞 "&F'+fr+'&CHAR(10)'+
          '&"👤 "&G'+fr+'&CHAR(10)'+
          '&"📍 "&H'+fr+'&" - "&I'+fr+'&CHAR(10)'+
          '&"🗺️ "&J'+fr+'&CHAR(10)'+
          '&"🛒 الاوردر 👇"&CHAR(10)&K'+fr+'&CHAR(10)'+
          '&"---------------------------"'
        );
        wsSheet.getRange(fr, 13).setFormula(
          '="🧾 رقم "&E'+fr+'&CHAR(10)'+
          '&"🛒 الاوردر 👇"&CHAR(10)&K'+fr+'&CHAR(10)'+
          '&"---------------------------"'
        );
        var paymentLine = paymentMethods[fi]
          ? ('&"💳 ' + paymentMethods[fi] + '"&CHAR(10)')
          : '';
        wsSheet.getRange(fr, 14).setFormula(
          '="🧾 رقم "&E'+fr+'&CHAR(10)'+
          '&"📞 "&F'+fr+'&CHAR(10)'+
          '&"👤 "&G'+fr+'&CHAR(10)'+
          '&"📍 "&H'+fr+'&" - "&I'+fr+'&CHAR(10)'+
          '&"🗺️ "&J'+fr+'&CHAR(10)'+
          paymentLine +
          '&"---------------------------"'
        );
        wsSheet.getRange(fr, 16).setFormula(
          '="🧾 رقم "&E'+fr+'&CHAR(10)'+
          '&"📞 "&F'+fr+'&CHAR(10)'+
          '&"👤 "&G'+fr+'&CHAR(10)'+
          '&"📍 "&H'+fr+'&" - "&I'+fr+'&CHAR(10)'+
          '&"🗺️ "&J'+fr+'&CHAR(10)'+
          '&"🛒 الاوردر 👇"&CHAR(10)&K'+fr+'&CHAR(10)'+
          '&"💰 الإجمالي: "&O'+fr+'&" درهم"&CHAR(10)'+
          '&"---------------------------"'
        );
        wsSheet.getRange(fr, 17).setFormula(
          '="🧾 رقم "&E'+fr+'&CHAR(10)'+
          '&"💰 الإجمالي: "&O'+fr+'&" درهم"'
        );
      }
    }

    var routesSheet  = ss.getSheetByName('Routes');
    if (!routesSheet) routesSheet = ss.insertSheet('Routes');
    routesSheet.clearContents();
    routesSheet.getRange('H1').setValue(parseFloat(startLat) || 0);
    routesSheet.getRange('I1').setValue(parseFloat(startLng) || 0);

    var routeLinksSheet = ss.getSheetByName('RouteLinks');
    if (routeLinksSheet) routeLinksSheet.clearContents();

    var validEntries = routeEntries.filter(function(e) { return e.hasCoords; });

    if (validEntries.length === 0) {
      return {
        success     : false,
        message     : 'لا يوجد موقع محدد لأي عميل في DataBase. تأكد من تسجيل lat/lng للعملاء أو أن عمود Location يحتوي على رابط Google Maps.',
        ordersCount : confirmed.length,
        routedCount : 0,
        noCoords    : confirmed.length,
        links       : [],
        whatsappText: ''
      };
    }

    var routeRows = validEntries.map(function(e) {
      return [e.maps, '', '', e.lat, e.lng, '', ''];
    });
    routesSheet.getRange(2, 1, routeRows.length, 7).setValues(routeRows);

    nearestNeighborOrder();

    var deliveryNoOffset = 0;
    if (sheetName === 'AlFalaki') {
      deliveryNoOffset = 100; // first shipping order becomes 101
    }

    var deliveryNoByOrderId = {};

    if (validEntries.length > 0) {
      var routeNums = routesSheet.getRange(2, 7, validEntries.length, 1).getValues();
      validEntries.forEach(function(entry, ri) {
        var wsRow = entry.wsIdx + 2;
        var rNum  = routeNums[ri] ? routeNums[ri][0] : '';
        if (rNum) {
          var deliveryNo = deliveryNoOffset + Number(rNum);
          wsSheet.getRange(wsRow, 5).setValue(deliveryNo);
          deliveryNoByOrderId[String(confirmed[entry.wsIdx][0])] = deliveryNo;
        }
      });
    }

    var wsLast = wsSheet.getLastRow();
    if (wsLast > 2)
      wsSheet.getRange(2, 1, wsLast - 1, 17).sort({ column: 5, ascending: true });

    if (validEntries.length > 0) GenerateRoutesFromColumnA();

    var confirmedIds = {};
    confirmed.forEach(function(r) { confirmedIds[String(r[0])] = true; });
    var now = Utilities.formatDate(new Date(), 'Asia/Dubai', 'yyyy-MM-dd HH:mm:ss');

    var updatedArr = allOrders.map(function(r) { return [confirmedIds[String(r[0])] ? now : r[7]]; });
    ordersSheet.getRange(2, 8, updatedArr.length, 1).setValues(updatedArr);

    if (ordersSheet.getMaxColumns() < 14) ordersSheet.insertColumnsAfter(ordersSheet.getMaxColumns(), 14 - ordersSheet.getMaxColumns());
    var deliveryArr = allOrders.map(function(r) {
      var assigned = deliveryNoByOrderId[String(r[0])];
      return [assigned != null ? assigned : (r[13] || '')];
    });
    ordersSheet.getRange(2, 14, deliveryArr.length, 1).setValues(deliveryArr);

    var waText = _getWorkspaceExportText(wsSheet);
    var links  = _getRouteLinksData();

    var noCoords = confirmed.length - validEntries.length;
    var msg = 'تم ترتيب مسار ' + validEntries.length + ' أوردر من أصل ' + confirmed.length + ' Preparing';
    if (noCoords > 0) msg += ' — ' + noCoords + ' بدون موقع في DataBase';

    return {
      success      : true,
      message      : msg,
      ordersCount  : confirmed.length,    // total Preparing orders in sheet
      routedCount  : validEntries.length, // orders that had location and got routed
      noCoords     : noCoords,            // orders skipped (no lat/lng in DataBase)
      links        : links,
      whatsappText : waText
    };

  } catch(err) {
    return { success: false, message: 'خطأ: ' + err.toString() };
  }
}

function _getWorkspaceExportText(wsSheet) {
  try {
    var last = wsSheet.getLastRow();
    if (last < 2) return '';
    var vals = wsSheet.getRange(2, 12, last - 1, 1).getValues();
    return vals
      .map(function(r) { return String(r[0] || '').trim(); })
      .filter(function(t) { return t; })
      .join('\n\n');
  } catch(e) { return ''; }
}

function getWorkspaceExport(workspaceTab) {
  try {
    var ws = SpreadsheetApp.openById(SPREADSHEET_ID).getSheetByName(workspaceTab);
    if (!ws) return { success: false, message: workspaceTab + ' not found' };
    return { success: true, text: _getWorkspaceExportText(ws) };
  } catch(e) {
    return { success: false, message: e.toString() };
  }
}

function _carryOverStuckOrders(sheet, store) {
  var carried = 0;
  try {
    var last = sheet.getLastRow();
    if (last < 2) return 0;
    var ab = getActiveBatch({ store: store });
    if (!ab || !ab.success) return 0; // can't tell which batch is open → touch nothing
    var openBatch = (ab.status === 'active') ? String(ab.batchId || '').trim() : '';
    var data = sheet.getRange(2, 1, last - 1, 12).getValues();
    var ts = _timestamp('Asia/Dubai');
    data.forEach(function(r, i) {
      var bid = String(r[ORD_BATCH - 1] || '').trim();
      if (r[0] && String(r[ORD_STATUS - 1]).trim() === 'New' && bid && bid !== openBatch) {
        sheet.getRange(i + 2, ORD_STATUS).setValue('Preparing');
        sheet.getRange(i + 2, ORD_UPDATED).setValue(ts);
        carried++;
      }
    });
  } catch (e) { console.warn('[_carryOverStuckOrders] ' + store + ': ' + e.toString()); }
  return carried;
}

function processMultiVendorFull(vendorsParam, startLat, startLng, startNo) {
  try {
    var firstNo = parseInt(startNo, 10);
    if (isNaN(firstNo) || firstNo < 1) firstNo = 1;
    var noOffset = firstNo - 1;
    var vendors = String(vendorsParam || '').split(',').map(function(v){ return v.trim(); }).filter(function(v){ return v; });
    if (vendors.length === 0) return { success: false, message: 'لم يتم اختيار أي تاجر' };

    var ss      = SpreadsheetApp.openById(SPREADSHEET_ID);
    var dbSheet = ss.getSheetByName('DataBase');
    if (!dbSheet) return { success: false, message: 'شيت DataBase مش موجود' };

    var allOrders = [];
    var carriedOver = 0;
    vendors.forEach(function(sheetName) {
      var sheet = ss.getSheetByName(sheetName);
      if (!sheet || sheet.getLastRow() < 2) return;
      carriedOver += _carryOverStuckOrders(sheet, sheetName); // old-cycle orders left as "New" join this run
      var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 17).getValues();
      data.forEach(function(r, ri) {
        var st = String(r[6]).trim();
        if (r[0] && st === 'Preparing') {
          allOrders.push({
            vendor        : sheetName,
            rowIndex      : ri + 2,
            orderId       : String(r[0]),
            clientId      : String(r[1]).trim(),
            items         : String(r[2] || '').trim(),
            name          : String(r[3] || ''),
            phone         : String(r[4] || '').replace(/[\s\-\(\)]/g,'').replace(/^\+?971/,'0').replace(/^00971/,'0'),
            deliveryOption: String(r[12] || '').trim(),
            invoice       : Number(r[15]) || 0,       // ORD_INVOICE (col 16) — items + delivery total at order time
            invoiceText   : String(r[16] || '').trim() // ORD_INVOICE_TEXT (col 17) — itemized breakdown lines
          });
        }
      });
    });

    if (allOrders.length === 0)
      return { success: false, message: 'لا توجد أوردرات Preparing في التجار المختارين' };

    var mainOrders = allOrders;

    var dbLast = dbSheet.getLastRow();
    var dbData = dbLast >= 2 ? dbSheet.getRange(2, 1, dbLast - 1, 18).getValues() : [];
    var byId = {}, byPhone = {};
    dbData.forEach(function(r, ri) {
      var id  = String(r[0]).trim();
      var ph  = String(r[2] || '').replace(/[\s\-\(\)]/g,'').replace(/^\+?971/,'0').replace(/^00971/,'0');
      var obj = {
        name    : r[1] || '', phone   : r[2] || '',
        area    : r[4] || '', address : r[5] || '',
        location: String(r[6] || ''),       // col 7 = Location URL (contains correct coords)
        lat     : _dbRowLatLng(r).lat,        // Location link first, then the Latitude cell (see _dbRowLatLng)
        lng     : _dbRowLatLng(r).lng,
        areaMatch: _areaFlag(r[17]), // col 18 = TRUE/FALSE/'' (see _checkLocationAreaMatch)
        dbRow   : ri + 2 // DataBase sheet row — used to cache a lazily-computed areaMatch back
      };
      if (id) byId[id]    = obj;
      if (ph) byPhone[ph] = obj;
    });

    function _buildCustomerMap(orders) {
      var map = {};
      orders.forEach(function(order) {
        var c   = byId[order.clientId] || byPhone[order.phone] || {};
        var key = order.clientId || order.phone;
        if (!map[key]) {
          var lat = '', lng = '';
          if (c.location) {
            var m = c.location.match(/[?&]q=(-?\d+\.?\d*),\s*(-?\d+\.?\d*)/i)
                 || c.location.match(/@(-?\d+\.?\d*),\s*(-?\d+\.?\d*)/i);
            if (m) { lat = m[1]; lng = m[2]; }
          }
          if ((!lat || !lng) && c.lat && c.lng) { lat = c.lat; lng = c.lng; }
          map[key] = {
            clientId  : order.clientId,
            phone     : c.phone    || order.phone,
            name      : c.name     || order.name,
            area      : c.area     || '',
            address   : c.address  || '',
            lat       : lat,
            lng       : lng,
            areaMatch : c.areaMatch || '', // 'TRUE' / 'FALSE' / '' — see _checkLocationAreaMatch (RouteOrder.gs)
            dbRow     : c.dbRow || null,   // DataBase row — to cache a lazily-computed areaMatch back
            deliveryNo: '',
            orders    : []
          };
        }
        map[key].orders.push(order);
      });
      return map;
    }

    var customerMap = _buildCustomerMap(mainOrders);
    var customers   = Object.values(customerMap);

    customers.forEach(function(c) {
      if (c.areaMatch || !c.area || !c.lat || !c.lng || !c.dbRow) return;
      try {
        var result = _saveAreaMatch(dbSheet, c.dbRow, c.area, c.lat, c.lng);
        if (result) c.areaMatch = result;
      } catch(e) {
        console.warn('[processMultiVendorFull] areaMatch backfill failed for row ' + c.dbRow + ': ' + e.toString());
      }
    });

    var routesSheet = ss.getSheetByName('Routes');
    if (!routesSheet) routesSheet = ss.insertSheet('Routes');
    routesSheet.clearContents();
    routesSheet.getRange('H1').setValue(parseFloat(startLat) || 0);
    routesSheet.getRange('I1').setValue(parseFloat(startLng) || 0);

    var rlSheet = ss.getSheetByName('RouteLinks');
    if (rlSheet) rlSheet.clearContents();

    var routable = customers.filter(function(c) { return c.lat && c.lng; });

    if (routable.length > 0) {
      var routeRows = routable.map(function(c) {
        return ['https://www.google.com/maps?q=' + c.lat + ',' + c.lng, '', '', c.lat, c.lng, '', ''];
      });
      routesSheet.getRange(2, 1, routeRows.length, 7).setValues(routeRows);

      nearestNeighborOrder();

      var routeNums = routesSheet.getRange(2, 7, routable.length, 1).getValues();
      routable.forEach(function(c, i) {
        var visit = Number(routeNums[i][0]);
        c.deliveryNo = visit ? visit + noOffset : '';   // 1,2,3… shifted so the sequence starts at firstNo
      });

      GenerateRoutesFromColumnA();

      customers.sort(function(a, b) {
        return (parseInt(a.deliveryNo) || 999) - (parseInt(b.deliveryNo) || 999);
      });
    }

    var now = Utilities.formatDate(new Date(), 'Asia/Dubai', 'yyyy-MM-dd HH:mm:ss');
    var step7Errors = [];
    vendors.forEach(function(sheetName) {
      try {
        var sheet = ss.getSheetByName(sheetName);
        if (!sheet || sheet.getLastRow() < 2) return;
        if (sheet.getMaxColumns() < 14) sheet.insertColumnsAfter(sheet.getMaxColumns(), 14 - sheet.getMaxColumns());

        var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 14).getValues();
        var updatedArr = [], deliveryArr = [];
        data.forEach(function(r) {
          var rowSt = String(r[6]).trim();
          if (r[0] && rowSt === 'Preparing') {
            var key  = String(r[1]).trim() || String(r[4]||'').replace(/[\s\-\(\)]/g,'').replace(/^\+?971/,'0').replace(/^00971/,'0');
            var cust = customerMap[key];
            deliveryArr.push([cust ? (cust.deliveryNo || '') : '']);
            updatedArr.push([now]);
          } else {
            deliveryArr.push([r[13] || '']);
            updatedArr.push([r[7]]);
          }
        });
        sheet.getRange(2, 8,  updatedArr.length,  1).setValues(updatedArr);
        sheet.getRange(2, 14, deliveryArr.length, 1).setValues(deliveryArr);
      } catch(e) {
        console.error('[processMultiVendorFull] step7 failed for ' + sheetName + ': ' + e.toString());
        step7Errors.push(sheetName + ': ' + e.toString());
      }
    });

    var combinedText = '';
    customers.forEach(function(cust) {
      if (!cust.deliveryNo) return;
      var mapsUrl = (cust.lat && cust.lng) ? 'https://www.google.com/maps?q=' + cust.lat + ',' + cust.lng : '';
      combinedText += '🧾 رقم ' + cust.deliveryNo + '\n';
      combinedText += '📞 ' + cust.phone + '\n';
      combinedText += '👤 ' + cust.name  + '\n';
      combinedText += '📍 ' + cust.area + '\n';
      if (cust.address) combinedText += cust.address + '\n';
      if (mapsUrl) combinedText += '🗺️ ' + mapsUrl + '\n';
      combinedText += '🛒 الاوردر 👇\n';
      var byVendor = {};
      cust.orders.forEach(function(o) {
        if (!byVendor[o.vendor]) byVendor[o.vendor] = [];
        byVendor[o.vendor].push(o.items);
      });
      Object.keys(byVendor).forEach(function(v) {
        combinedText += '[' + v + ']: ' + byVendor[v].join(' | ') + '\n';
      });
      combinedText += '---------------------------\n\n';
    });

    var vendorTexts = {};
    vendors.forEach(function(sheetName) {
      var text = '';
      customers.forEach(function(cust) {
        if (!cust.deliveryNo) return;
        var vOrders = cust.orders.filter(function(o) { return o.vendor === sheetName; });
        if (!vOrders.length) return;
        var mapsUrl = (cust.lat && cust.lng) ? 'https://www.google.com/maps?q=' + cust.lat + ',' + cust.lng : '';
        text += '🧾 رقم ' + cust.deliveryNo + '\n';
        text += '📞 ' + cust.phone + '\n';
        text += '👤 ' + cust.name  + '\n';
        text += '📍 ' + cust.area + '\n';
        if (cust.address) text += cust.address + '\n';
        if (mapsUrl) text += '🗺️ ' + mapsUrl + '\n';
        text += '🛒 الاوردر 👇\n';
        vOrders.forEach(function(o) { text += o.items + '\n'; });
        text += '---------------------------\n\n';
      });
      vendorTexts[sheetName] = text;
    });

    _writeMultiVendorExportSheets(ss, customers, vendors);

    var routed  = customers.filter(function(c) { return c.deliveryNo; }).length;
    var noCoord = customers.length - routed;
    var noCoordNames = customers.filter(function(c) { return !c.deliveryNo; })
      .map(function(c) { return (c.name || '—') + ' (' + (c.phone || '') + ')'; });

    return {
      success       : true,
      carriedOver   : carriedOver,
      message       : 'تم تجميع ' + routed + ' عميل من ' + vendors.length + ' تاجر'
                      + (carriedOver > 0 ? ' — شمل ' + carriedOver + ' أوردر متبقي من دورة سابقة' : '')
                      + (routed > 0 ? ' — الأرقام من ' + firstNo + ' إلى ' + (firstNo + routed - 1) : '')
                      + (noCoord > 0 ? ' — ⚠️ ' + noCoord + ' بدون رقم توصيل (مفيش لوكيشن مقروء): ' + noCoordNames.slice(0, 8).join('، ') + (noCoordNames.length > 8 ? '…' : '') : '')
                      + (step7Errors.length ? ' — ⚠️ فشل تحديث الحالة عند: ' + step7Errors.join(' | ') : ''),
      totalOrders   : allOrders.length,
      totalCustomers: customers.length,
      combinedText  : combinedText,
      vendorTexts   : vendorTexts,
      statusErrors  : step7Errors,
      noCoordCustomers: noCoordNames,
      links         : _getRouteLinksData()
    };

  } catch(err) {
    return { success: false, message: 'خطأ: ' + err.toString() };
  }
}

function _lateHaversineKm(lat1, lng1, lat2, lng2) {
  var R = 6371, rad = Math.PI / 180;
  var dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.sqrt(a));
}

function _lateNormPhone(p) {
  return String(p || '').replace(/[\s\-\(\)]/g, '').replace(/^\+?971/, '0').replace(/^00971/, '0');
}

function _lateGroupByCustomer(orders, dbSheet) {
  var dbLast = dbSheet.getLastRow();
  var dbData = dbLast >= 2 ? dbSheet.getRange(2, 1, dbLast - 1, 18).getValues() : [];
  var byId = {}, byPhone = {};
  dbData.forEach(function(r) {
    var id = String(r[0]).trim();
    var ph = _lateNormPhone(r[2]);
    var obj = {
      name: r[1] || '', phone: r[2] || '', area: r[4] || '', address: r[5] || '',
      location: String(r[6] || ''), lat: _dbRowLatLng(r).lat, lng: _dbRowLatLng(r).lng,
      areaMatch: _areaFlag(r[17])
    };
    if (id) byId[id] = obj;
    if (ph) byPhone[ph] = obj;
  });

  var map = {}, list = [];
  orders.forEach(function(order) {
    var c   = byId[order.clientId] || byPhone[order.phone] || {};
    var key = order.clientId || order.phone;
    if (!map[key]) {
      var lat = '', lng = '';
      if (c.location) {
        var m = c.location.match(/[?&]q=(-?\d+\.?\d*),\s*(-?\d+\.?\d*)/i)
             || c.location.match(/@(-?\d+\.?\d*),\s*(-?\d+\.?\d*)/i);
        if (m) { lat = m[1]; lng = m[2]; }
      }
      if ((!lat || !lng) && c.lat && c.lng) { lat = c.lat; lng = c.lng; }
      map[key] = {
        clientId: order.clientId, phone: c.phone || order.phone, name: c.name || order.name,
        area: c.area || '', address: c.address || '', lat: lat, lng: lng,
        areaMatch: c.areaMatch || '', deliveryNo: '', isLate: false, orders: []
      };
      list.push(map[key]);
    }
    map[key].orders.push(order);
  });
  return list;
}

function insertLateOrders(vendorsParam) {
  try {
    var vendors = String(vendorsParam || '').split(',').map(function(v){ return v.trim(); }).filter(function(v){ return v; });
    if (vendors.length === 0) return { success: false, message: 'لم يتم اختيار أي تاجر' };

    var ss      = SpreadsheetApp.openById(SPREADSHEET_ID);
    var dbSheet = ss.getSheetByName('DataBase');
    if (!dbSheet) return { success: false, message: 'شيت DataBase مش موجود' };

    var allOrders = [];
    vendors.forEach(function(sheetName) {
      var sheet = ss.getSheetByName(sheetName);
      if (!sheet || sheet.getLastRow() < 2) return;
      var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 17).getValues();
      data.forEach(function(r, ri) {
        if (r[0] && String(r[6]).trim() === 'Preparing') {
          allOrders.push({
            vendor        : sheetName,
            rowIndex      : ri + 2,
            orderId       : String(r[0]),
            clientId      : String(r[1]).trim(),
            items         : String(r[2] || '').trim(),
            name          : String(r[3] || ''),
            phone         : _lateNormPhone(r[4]),
            deliveryNo    : String(r[13] || '').trim(),
            deliveryOption: String(r[12] || '').trim(),
            invoice       : Number(r[15]) || 0,
            invoiceText   : String(r[16] || '').trim()
          });
        }
      });
    });
    if (allOrders.length === 0)
      return { success: false, message: 'لا توجد أوردرات Preparing في التجار المختارين' };

    var customers = _lateGroupByCustomer(allOrders, dbSheet);
    customers.forEach(function(c) {
      for (var i = 0; i < c.orders.length; i++) {
        if (c.orders[i].deliveryNo) { c.deliveryNo = c.orders[i].deliveryNo; break; }
      }
      c.waiting = c.orders.filter(function(o) { return !o.deliveryNo; });
    });
    var late = customers.filter(function(c) { return c.waiting.length > 0; });
    if (late.length === 0)
      return { success: false, message: 'مفيش أوردرات من غير رقم توصيل — مفيش حاجة تتدرج' };

    var taken = {};
    customers.forEach(function(c) { if (c.deliveryNo) taken[String(c.deliveryNo).toLowerCase()] = true; });
    var anchors = customers.filter(function(c) {
      return c.deliveryNo && c.lat && c.lng && /^\d+/.test(String(c.deliveryNo));
    });

    var placed = [], unplaced = [];
    late.forEach(function(c) {
      if (c.deliveryNo) { // same customer already has a stop → same number
        c.isLate = true;
        c.isAddition = true; // extra order on a stop the vendor already has
        placed.push({ name: c.name, no: c.deliveryNo, sameCustomer: true });
        return;
      }
      if (!c.lat || !c.lng) { unplaced.push({ name: c.name, phone: c.phone, reason: 'بدون لوكيشن' }); return; }
      if (!anchors.length)  { unplaced.push({ name: c.name, phone: c.phone, reason: 'مفيش أرقام قديمة يتحط جنبها' }); return; }

      var best = null, bestKm = Infinity;
      anchors.forEach(function(a) {
        var km = _lateHaversineKm(parseFloat(c.lat), parseFloat(c.lng), parseFloat(a.lat), parseFloat(a.lng));
        if (km < bestKm) { bestKm = km; best = a; }
      });
      var base = parseInt(String(best.deliveryNo), 10);
      var no = '';
      for (var code = 98; code <= 122; code++) { // b..z
        var cand = base + String.fromCharCode(code);
        if (!taken[cand]) { no = cand; break; }
      }
      if (!no) { unplaced.push({ name: c.name, phone: c.phone, reason: 'الحروف المتاحة لرقم ' + base + ' خلصت' }); return; }
      taken[no] = true;
      c.deliveryNo = no;
      c.isLate = true;
      placed.push({ name: c.name, no: no, nearNo: String(best.deliveryNo), nearName: best.name, km: Math.round(bestKm * 10) / 10 });
    });

    if (placed.length === 0)
      return { success: false, message: 'مفيش حد اتحط ليه رقم — ' + unplaced.length + ' عميل محتاجين رقم يدوي', unplaced: unplaced };

    var now = Utilities.formatDate(new Date(), 'Asia/Dubai', 'yyyy-MM-dd HH:mm:ss');
    var writeErrors = [];
    late.forEach(function(c) {
      if (!c.isLate) return;
      var val = /^\d+$/.test(String(c.deliveryNo)) ? Number(c.deliveryNo) : String(c.deliveryNo);
      c.waiting.forEach(function(o) {
        try {
          var sheet = ss.getSheetByName(o.vendor);
          if (sheet.getMaxColumns() < 14) sheet.insertColumnsAfter(sheet.getMaxColumns(), 14 - sheet.getMaxColumns());
          sheet.getRange(o.rowIndex, 14).setValue(val);
          sheet.getRange(o.rowIndex, 8).setValue(now);
        } catch(e) { writeErrors.push(o.vendor + ' #' + o.orderId + ': ' + e.toString()); }
      });
    });

    _writeMultiVendorExportSheets(ss, customers, vendors);

    var newOnes = customers
      .filter(function(c) { return c.isLate && c.waiting.length; })
      .sort(function(a, b) { return _routeNoKey(a.deliveryNo) - _routeNoKey(b.deliveryNo); });
    var vendorTexts = {};
    var combinedText = '';
    vendors.forEach(function(sheetName) {
      var rows = [], text = '', shipIdx = [];
      newOnes.forEach(function(c) {
        var vOrders = c.waiting.filter(function(o) { return o.vendor === sheetName; });
        if (!vOrders.length) return;
        if (_isShippingOrder(sheetName, vOrders)) shipIdx.push(rows.length);
        var addNote = c.isAddition ? '➕ إضافة على الأوردر السابق\n' : '';
        var row = _vendorExportRow(c, sheetName, vOrders);
        if (addNote) { row[8] = addNote + row[8]; row[9] = addNote + row[9]; } // I, J
        rows.push(row);
        var mapsUrl = (c.lat && c.lng) ? 'https://www.google.com/maps?q=' + c.lat + ',' + c.lng : '';
        var block = addNote + '🧾 رقم ' + c.deliveryNo + '\n'
                  + '📞 ' + c.phone + '\n'
                  + '👤 ' + c.name + '\n'
                  + '📍 ' + c.area + '\n'
                  + (c.address ? c.address + '\n' : '')
                  + (mapsUrl ? '🗺️ ' + mapsUrl + '\n' : '')
                  + '🛒 الاوردر 👇\n'
                  + vOrders.map(function(o) { return o.items; }).join('\n') + '\n'
                  + '---------------------------\n\n';
        text += block;
        combinedText += '[' + sheetName + ']\n' + block;
      });
      vendorTexts[sheetName] = text;
      _replaceSheet(ss, ('ملحق_' + sheetName).substring(0, 95), VENDOR_EXPORT_HEADER, rows, null, null, shipIdx);
    });

    return {
      success       : true,
      message       : 'تم إدراج ' + placed.length + ' عميل متأخر بدون تغيير الأرقام القديمة'
                      + (unplaced.length ? ' — ⚠️ ' + unplaced.length + ' محتاجين رقم يدوي' : '')
                      + (writeErrors.length ? ' — ⚠️ فشل الكتابة: ' + writeErrors.join(' | ') : ''),
      placed        : placed,
      unplaced      : unplaced,
      totalOrders   : allOrders.length,
      totalCustomers: customers.length,
      combinedText  : combinedText,
      vendorTexts   : vendorTexts,
      links         : []
    };
  } catch(err) {
    return { success: false, message: 'خطأ: ' + err.toString() };
  }
}

function fixDeliveryColumnMigration() {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var vendors = ['AlFalaki', 'AlRoknAlMasry'];
  var fixedCount = 0;

  vendors.forEach(function(sheetName) {
    var sheet = ss.getSheetByName(sheetName);
    if (!sheet || sheet.getLastRow() < 2) return;

    var lastRow = sheet.getLastRow();
    var data = sheet.getRange(2, 13, lastRow - 1, 2).getValues(); // cols M(13), N(14)

    data.forEach(function(r, i) {
      var mVal = String(r[0] || '').trim();
      var nVal = r[1];
      if (mVal && /^\d+$/.test(mVal) && (nVal === '' || nVal === null)) {
        var row = i + 2;
        sheet.getRange(row, 14).setValue(Number(mVal));               // restore DeliveryNo → col N
        sheet.getRange(row, 13).setValue(sheetName === 'AlFalaki'
          ? 'توصيل مع اوردر اللحوم الخاص بي'
          : '');                                                       // restore delivery-option text
        fixedCount++;
      }
    });
  });

  return { success: true, message: 'تم تصحيح ' + fixedCount + ' صف' };
}

function _routeNoKey(no) {
  var m = String(no == null ? '' : no).trim().match(/^(\d+)([a-zA-Z]?)$/);
  if (!m) return 999999;
  return parseInt(m[1], 10) * 100 + (m[2] ? m[2].toLowerCase().charCodeAt(0) - 97 : 0);
}

var VENDOR_EXPORT_HEADER = [
  'رقم التوصيل', 'الاسم', 'الهاتف', 'المنطقة', 'العنوان', 'رابط الموقع', 'التاجر', 'الطلب',
  'الرسالة الجاهزة', 'رسالة التاجر', 'بيانات العميل', 'الفاتورة', 'بيانات التوصيل'
]; // A..M

function _stripInvoiceNotes(text) {
  var itemRe = /^(.+?)\s*×\s*[\d.]+\s*\S+\s*—\s*/;
  function startsLine(l) { return itemRe.test(l) || /^رسوم التوصيل/.test(l) || /^—\s.+\s—$/.test(l); }
  var out = [], skipping = false;
  String(text || '').split('\n').forEach(function(line) {
    if (skipping && !startsLine(line)) return;
    skipping = false;
    if (itemRe.test(line)) {
      var cut = line.search(/\s—\s\(/);
      if (cut !== -1) { line = line.slice(0, cut); skipping = true; }
    }
    out.push(line);
  });
  return out.join('\n');
}

function _invoiceDeliveryFee(vOrders) {
  return (vOrders || []).reduce(function(sum, o) {
    return _stripInvoiceNotes(o.invoiceText).split('\n').reduce(function(s, line) {
      var m = line.match(/^\s*رسوم التوصيل.*—\s*([\d.]+)\s*درهم/);
      return m ? s + Number(m[1]) : s;
    }, sum);
  }, 0);
}

function _vendorExportRow(c, sheetName, vOrders) {
  var mapsUrl = (c.lat && c.lng) ? 'https://www.google.com/maps?q=' + c.lat + ',' + c.lng : '';
  var items = vOrders.map(function(o){ return o.items; }).join(' | ');
  var invoiceSum = vOrders.reduce(function(s, o){ return s + (Number(o.invoice) || 0); }, 0);

  var shippingFee = _isShippingOrder(sheetName, vOrders) ? _invoiceDeliveryFee(vOrders) : 0;
  var shippingNote = shippingFee ? '🚚 توصيل ' + shippingFee + ' درهم\n' : '';

  var msg = '🧾 رقم ' + c.deliveryNo + '\n'
          + '📞 ' + c.phone + '\n'
          + '👤 ' + c.name  + '\n'
          + '📍 ' + c.area + '\n'
          + (c.address ? c.address + '\n' : '')
          + (mapsUrl ? '🗺️ ' + mapsUrl + '\n' : '')
          + '🛒 الاوردر 👇\n'
          + vOrders.map(function(o){ return o.items; }).join('\n') + '\n'
          + shippingNote
          + '---------------------------';

  var storeMsg = '🧾 رقم ' + c.deliveryNo + '\n'
               + '🛒 الاوردر 👇\n'
               + vOrders.map(function(o){ return o.items; }).join('\n') + '\n'
               + '---------------------------';

  var nameMsg = '🧾 رقم ' + c.deliveryNo + '  👤 ' + c.name;

  var invoiceBreakdown = vOrders
    .map(function(o){ return _stripInvoiceNotes(o.invoiceText); })
    .filter(function(t){ return t; })
    .join('\n');
  var invoiceMsg = '🧾 رقم ' + c.deliveryNo + '\n'
                 + (invoiceBreakdown ? invoiceBreakdown + '\n' : '')
                 + '💰 الإجمالي: ' + invoiceSum + ' درهم';

  var riderMsg = '🧾 رقم ' + c.deliveryNo + '\n'
               + '📞 ' + c.phone + '\n'
               + '👤 ' + c.name + '\n'
               + '📍 ' + c.area + (c.address ? ' - ' + c.address : '') + '\n'
               + (mapsUrl ? '🗺️ ' + mapsUrl + '\n' : '')
               + '💰 الإجمالي: ' + invoiceSum + ' درهم'; // what the rider collects
  if (sheetName === 'AlRoknAlMasry') riderMsg = riderMsg.replace(/\n💰 الإجمالي:.*$/, '');

  return [
    c.deliveryNo, c.name, "'" + c.phone, c.area, c.address, mapsUrl, sheetName, items,
    msg, storeMsg, nameMsg,
    invoiceMsg, riderMsg
  ];
}

function _dbRowLatLng(r) {
  var ll = _effectiveLatLng(r[COL_LOCATION - 1], r[COL_LAT - 1], r[COL_LNG - 1]);
  if (ll) return { lat: String(ll.lat), lng: String(ll.lng) };
  var a = parseFloat(r[9]), b = parseFloat(r[10]);
  if (!isNaN(a) && !isNaN(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && (a !== 0 || b !== 0)) return { lat: String(a), lng: String(b) };
  return { lat: '', lng: '' };
}

function _isShippingOrder(sheetName, vOrders) {
  return sheetName === 'AlFalaki' && (vOrders || []).some(function(o) { return /شحن/.test(o.deliveryOption || ''); });
}

function _vendorDisplayNames() {
  var map = {};
  try {
    var r = getStoresList();
    (r && r.stores || []).forEach(function(st) { if (st.key && st.name) map[st.key] = st.name; });
  } catch (e) {}
  return map;
}

function _writeMultiVendorExportSheets(ss, customers, vendors) {
  try {
    var header = ['رقم التوصيل', 'الاسم', 'الهاتف', 'المنطقة', 'العنوان', 'رابط الموقع', 'التاجر', 'الطلب'];

    var routedCustomers = customers
      .filter(function(c) { return c.deliveryNo; })
      .sort(function(a, b) { return _routeNoKey(a.deliveryNo) - _routeNoKey(b.deliveryNo); });

    var vNames = _vendorDisplayNames();
    var orderedVendors = vendors.slice().sort(function(x, y) {
      return (x === 'AlRoknAlMasry' ? 0 : 1) - (y === 'AlRoknAlMasry' ? 0 : 1);
    });
    var cHeader = ['رقم التوصيل', 'الاسم', 'الهاتف', 'المنطقة', 'العنوان', 'رابط الموقع']
      .concat(orderedVendors.map(function(v) { return vNames[v] || v; }))
      .concat(['بيانات العميل']);
    var combinedRows = [];
    var combinedLate = []; // rows for customers inserted late (yellow)
    routedCustomers.forEach(function(c) {
      var mapsUrl = (c.lat && c.lng) ? 'https://www.google.com/maps?q=' + c.lat + ',' + c.lng : '';
      var byVendor = {};
      c.orders.forEach(function(o) {
        if (!byVendor[o.vendor]) byVendor[o.vendor] = [];
        byVendor[o.vendor].push(o.items);
      });
      if (c.isLate) combinedLate.push(combinedRows.length);
      combinedRows.push(
        [c.deliveryNo, c.name, "'" + c.phone, c.area, c.address, mapsUrl]
          .concat(orderedVendors.map(function(v) { return byVendor[v] ? byVendor[v].join(' | ') : ''; }))
          .concat(['🧾 رقم ' + c.deliveryNo + '  👤 ' + c.name])
      );
    });
    _replaceSheet(ss, 'تجميع_موحد', cHeader, combinedRows, null, combinedLate);

    vendors.forEach(function(sheetName) {
      var rows = [];
      var highlightRowIndices = []; // rows whose customer's pin didn't match their typed area
      var lateRowIndices = [];
      var shipRowIndices = [];      // AlFalaki customers who chose delivery by a shipping company → green row
      routedCustomers.forEach(function(c) {
        var vOrders = c.orders.filter(function(o) { return o.vendor === sheetName; });
        if (!vOrders.length) return;
        if (c.areaMatch === 'FALSE') highlightRowIndices.push(rows.length);
        if (c.isLate) lateRowIndices.push(rows.length);
        if (_isShippingOrder(sheetName, vOrders)) shipRowIndices.push(rows.length);
        rows.push(_vendorExportRow(c, sheetName, vOrders));
      });
      _replaceSheet(ss, ('تصدير_' + sheetName).substring(0, 95), VENDOR_EXPORT_HEADER, rows, highlightRowIndices, lateRowIndices, shipRowIndices);
    });
  } catch(e) {
    console.warn('_writeMultiVendorExportSheets error:', e.toString());
  }
}

function _replaceSheet(ss, name, header, rows, highlightRowIndices, lateRowIndices, greenRowIndices) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  sheet.clearContents();
  sheet.getRange(1, 1, sheet.getMaxRows(), sheet.getMaxColumns()).setBackground(null).setFontColor(null);
  sheet.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
  if (rows.length) {
    sheet.getRange(2, 1, rows.length, header.length).setValues(rows);
  }
  sheet.setFrozenRows(1);

  if (lateRowIndices && lateRowIndices.length) {
    lateRowIndices.forEach(function(ri) {
      sheet.getRange(ri + 2, 1, 1, header.length).setBackground('#fff2cc');
    });
  }

  if (highlightRowIndices && highlightRowIndices.length) {
    highlightRowIndices.forEach(function(ri) {
      sheet.getRange(ri + 2, 1, 1, header.length)
        .setBackground('#f4c7c3')
        .setFontColor('#7a0c00');
    });
  }

  if (greenRowIndices && greenRowIndices.length) {
    var redSet = {};
    (highlightRowIndices || []).forEach(function(ri) { redSet[ri] = true; });
    greenRowIndices.forEach(function(ri) {
      var rg = sheet.getRange(ri + 2, 1, 1, header.length).setBackground('#b6d7a8');
      if (!redSet[ri]) rg.setFontColor('#1e4620');
    });
  }
}

var WA_SHEET        = 'رسائل_واتساب';
var WA_RULE_FIRST   = 5;     // first input row of the date table
var WA_RULE_ROWS    = 6;     // how many date ranges can be entered
var WA_HEADER_ROW   = 14;    // header of the customers table
var WA_DATA_FIRST   = 15;    // first customer row
var WA_SENT_MARK    = '✅';
var WA_SENT_BG      = '#d9ead3';  // light green = this customer's link was already opened
var WA_DAYS_AR      = { 1: 'الاثنين', 2: 'الثلاثاء', 3: 'الأربعاء', 4: 'الخميس', 5: 'الجمعة', 6: 'السبت', 7: 'الأحد' };

function _waSetupSheet(ss) {
  var sh = ss.getSheetByName(WA_SHEET);
  if (sh) return sh;
  sh = ss.insertSheet(WA_SHEET);
  sh.setRightToLeft(true);
  sh.getRange('A1').setValue('📲 رسائل الواتساب للعملاء').setFontWeight('bold').setFontSize(14);
  sh.getRange('A2').setValue('اكتبي في الخانات الصفراء رقم التوصيل (من — إلى) وموعد التوصيل. الرسائل بتتحدّث لوحدها أول ما تعدّلي أي خانة صفراء، ولو عملتي تجميع جديد اضغطي من القايمة: 📲 رسائل الواتساب ← تجهيز / تحديث.');
  sh.getRange('A3').setValue('الموعد: اكتبي تاريخ (زي 12/11/2026) أو "غداً" أو "بعد غد"، واليوم والتاريخ بيتكتبوا أوتوماتيك (زي "غداً الخميس الموافق 12/11"). أي نص تاني بيتكتب زي ما هو.');
  sh.getRange(WA_RULE_FIRST - 1, 1, 1, 3).setValues([['من رقم', 'إلى رقم', 'موعد التوصيل']]).setFontWeight('bold').setBackground('#d9d9d9');
  sh.getRange(WA_RULE_FIRST, 1, WA_RULE_ROWS, 3).setBackground('#fff2cc');
  sh.getRange(WA_RULE_FIRST, 1, 1, 3).setValues([[1, 20, 'غداً']]);       // an example she can overwrite
  sh.getRange(WA_RULE_FIRST + WA_RULE_ROWS + 1, 1).setValue('الرسالة بتتكتب بس للعملاء اللي رقمهم داخل واحد من النطاقات فوق. اللي رقمه خارجهم بيتكتب جنبه "⚠️ مفيش موعد" ومبيتجهزش له رسالة.');
  sh.getRange(WA_HEADER_ROW, 1, 1, 7).setValues([['رقم التوصيل', 'الاسم', 'الهاتف', 'موعد التوصيل', 'الرسالة', 'واتساب (برسالة جاهزة)', 'واتساب (الشات بس)']]).setFontWeight('bold').setBackground('#d9d9d9');
  sh.setFrozenRows(WA_HEADER_ROW);
  sh.getRange('C:C').setNumberFormat('@');
  sh.setColumnWidths(1, 4, 120); sh.setColumnWidth(5, 520); sh.setColumnWidths(6, 2, 170);
  return sh;
}

function _waNumber(raw) {
  var d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.indexOf('00971') === 0) d = d.slice(5); else if (d.indexOf('971') === 0) d = d.slice(3);
  if (/^5\d{8}$/.test(d)) d = '0' + d;
  return /^05\d{8}$/.test(d) ? '971' + d.slice(1) : '';
}

function _waDatePhrase(v, tz) {
  var DAY = 86400000, now = Date.now(), zone = 'Asia/Dubai', d;
  var text = String(v == null ? '' : v).trim();
  var bare = text.replace(/[\u064B-\u0652]/g, '').replace(/\s+/g, ' ');   // ignore tashkeel: غداً = غدا
  if (v instanceof Date && !isNaN(v.getTime())) { d = v; zone = tz; }
  else if (/^(غدا|بكرة|بكره)$/.test(bare)) d = new Date(now + DAY);
  else if (/^بعد (غد|غدا|بكرة|بكره)$/.test(bare)) d = new Date(now + 2 * DAY);
  else return text;
  var day  = Utilities.formatDate(d, zone, 'yyyy-MM-dd');
  var lead = day === Utilities.formatDate(new Date(now + DAY), 'Asia/Dubai', 'yyyy-MM-dd') ? 'غداً'
           : day === Utilities.formatDate(new Date(now + 2 * DAY), 'Asia/Dubai', 'yyyy-MM-dd') ? 'بعد غد' : 'يوم';
  var name = WA_DAYS_AR[parseInt(Utilities.formatDate(d, zone, 'u'), 10)] || '';
  return lead + ' ' + name + ' الموافق ' + Utilities.formatDate(d, zone, 'dd/MM');
}

function _waFormatItems(text) {
  return String(text == null ? '' : text).split(/\n| \| /).map(function(l) { return l.trim(); }).filter(Boolean).map(function(line) {
    var m;
    if ((m = line.match(/^—\s*(.+?)\s*—$/))) return '▫️ ' + m[1] + ':';
    if ((m = line.match(/^عدد\s+(.+?)\s+—\s+(.+?)(?:\s+—\s+\((.+)\))?$/))) return '• ' + m[2].trim() + ' × ' + m[1].trim() + (m[3] ? ' (' + m[3].trim() + ')' : '');
    return '• ' + line;
  }).join('\n');
}

function _waMessage(c, dateText) {
  var parts = String(c.name || '').trim().split(/\s+/).filter(Boolean);
  var first = (/^(ام|أم|ابو|أبو|د|د\.|دكتور|دكتورة|الدكتور|الدكتورة|م\.|مهندس|مهندسة)$/.test(parts[0] || '') && parts[1]) ? parts[0] + ' ' + parts[1] : (parts[0] || '');
  var msg = 'أهلاً بك ' + first + ' 👋\nلديك أوردر مسجل من:\n\n🧾 رقم الأوردر: ' + c.no + ' ، 🚚 موعد التوصيل: ' + dateText + '\n';
  c.vendors.forEach(function(v) { msg += '\n🏪 ' + v.name + '\n' + _waFormatItems(v.items) + '\n'; });
  msg += '\n📞 رقم الهاتف المسجل: ' + c.phone + '\n';
  msg += c.location ? 'وسيتم التوصيل على هذا اللوكيشن 📍\n' + c.location + '\n' : 'لم يتم تسجيل لوكيشن — برجاء إرسال موقعك 📍\n';
  msg += '\nبرجاء التأكد من صحة اللوكيشن 🙏\n';
  msg += '\nشكراً لثقتكم 💙';
  return msg;
}

function onSelectionChange(e) {
  try {
    var rg = e && e.range;
    if (!rg || rg.getNumRows() !== 1 || rg.getNumColumns() !== 1) return;
    var sh = rg.getSheet();
    if (sh.getName() !== WA_SHEET) return;
    var row = rg.getRow(), col = rg.getColumn();
    if (row < WA_DATA_FIRST || col < 6 || col > 8) return;
    var mark = sh.getRange(row, 8);
    if (col === 8) {                                   // toggle by hand (undo a mistake / mark one manually)
      if (!String(sh.getRange(row, 1).getValue()).trim()) return;
      if (String(mark.getValue()).trim()) { mark.clearContent(); sh.getRange(row, 1, 1, 8).setBackground(null); }
      else { mark.setValue(WA_SENT_MARK); sh.getRange(row, 1, 1, 8).setBackground(WA_SENT_BG); }
      return;
    }
    if (!rg.getFormula()) return;                      // empty cell (a ⚠️ row has no link)
    if (String(mark.getValue()).trim()) return;        // already marked
    mark.setValue(WA_SENT_MARK);
    sh.getRange(row, 1, 1, 8).setBackground(WA_SENT_BG);
  } catch (err) {}
}

function _waQuote(t) { return '"' + String(t).replace(/"/g, '""') + '"'; }

function buildWhatsappMessages() {
  var ss = null;
  try { ss = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) {}
  if (!ss) ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var sh  = _waSetupSheet(ss);
  var tz  = 'Asia/Dubai';
  try { tz = ss.getSpreadsheetTimeZone() || 'Asia/Dubai'; } catch (e) {}

  var rules = [];
  sh.getRange(WA_RULE_FIRST, 1, WA_RULE_ROWS, 3).getValues().forEach(function(r) {
    var a = parseInt(r[0], 10), b = parseInt(r[1], 10), when = _waDatePhrase(r[2], tz);
    if (!isNaN(a) && !isNaN(b) && when) rules.push({ from: Math.min(a, b), to: Math.max(a, b), when: when });
  });

  var src = ss.getSheetByName('تجميع_موحد');
  var custs = [];
  if (src && src.getLastRow() >= 2) {
    var lastCol = src.getLastColumn();
    var head = src.getRange(1, 1, 1, lastCol).getValues()[0];
    var vendorCols = [];
    for (var c = 6; c < lastCol; c++) { if (String(head[c]) !== 'بيانات العميل') vendorCols.push(c); }
    src.getRange(2, 1, src.getLastRow() - 1, lastCol).getValues().forEach(function(r) {
      var no = String(r[0] == null ? '' : r[0]).trim();
      if (!no) return;
      var vendors = [];
      vendorCols.forEach(function(ci) { if (String(r[ci] || '').trim()) vendors.push({ name: String(head[ci]), items: String(r[ci]) }); });
      custs.push({ no: no, name: String(r[1] || ''), phone: String(r[2] || '').replace(/^'/, ''), location: String(r[5] || '').trim(), vendors: vendors });
    });
  }

  var rows = [], links = [], withDate = 0, noDate = 0, badPhone = 0;
  custs.forEach(function(c) {
    var n = parseInt(String(c.no).replace(/[^0-9]/g, ''), 10);      // "6b" → 6
    var rule = null;
    for (var i = 0; i < rules.length; i++) { if (!isNaN(n) && n >= rules[i].from && n <= rules[i].to) { rule = rules[i]; break; } }
    var num = _waNumber(c.phone);
    var msg = '', status = '';
    if (!c.vendors.length) status = '⚠️ مفيش أوردر';
    else if (!rule) { status = '⚠️ مفيش موعد لرقم ده'; noDate++; }
    else { msg = _waMessage(c, rule.when); withDate++; }
    if (msg && !num) { status = '⚠️ رقم الهاتف مش صحيح'; badPhone++; }
    var link1 = '', link2 = '';
    if (msg && num) {
      link2 = '=HYPERLINK(' + _waQuote('https://wa.me/' + num) + ',' + _waQuote('💬 افتح الشات') + ')';
      link1 = '=HYPERLINK(' + _waQuote('https://api.whatsapp.com/send?phone=' + num + '&text=' + encodeURIComponent(msg)) + ',' + _waQuote('💬 واتساب + الرسالة') + ')';
    }
    rows.push(["'" + c.no, c.name, "'" + c.phone, status || (rule ? rule.when : ''), msg]);
    links.push([link1, link2]);
  });

  var oldLast = sh.getLastRow();
  var sentKeys = {};
  if (oldLast >= WA_DATA_FIRST) {
    sh.getRange(WA_DATA_FIRST, 1, oldLast - WA_DATA_FIRST + 1, 8).getValues().forEach(function(r) {
      if (String(r[7] || '').trim()) sentKeys[String(r[0]).replace(/^'/, '').trim() + '|' + String(r[2]).replace(/^'/, '').trim()] = true;
    });
    sh.getRange(WA_DATA_FIRST, 1, oldLast - WA_DATA_FIRST + 1, 8).clearContent().setBackground(null);
  }
  sh.getRange(WA_HEADER_ROW, 8).setValue('تم الإرسال').setFontWeight('bold').setBackground('#d9d9d9');
  if (rows.length) {
    sh.getRange(WA_DATA_FIRST, 1, rows.length, 5).setValues(rows);
    sh.getRange(WA_DATA_FIRST, 6, rows.length, 2).setFormulas(links);
    sh.getRange(WA_DATA_FIRST, 5, rows.length, 1).setWrap(true);
    rows.forEach(function(r, i) {
      var warn = String(r[3]).indexOf('⚠️') === 0 || (!links[i][0] && r[4]);
      if (warn) { sh.getRange(WA_DATA_FIRST + i, 1, 1, 7).setBackground('#f4c7c3'); return; }
      if (sentKeys[custs[i].no + '|' + custs[i].phone]) {
        sh.getRange(WA_DATA_FIRST + i, 8).setValue(WA_SENT_MARK);
        sh.getRange(WA_DATA_FIRST + i, 1, 1, 8).setBackground(WA_SENT_BG);
      }
    });
  }
  var summary = 'اتجهزت رسائل ' + withDate + ' عميل'
    + (noDate ? ' — ⚠️ ' + noDate + ' من غير موعد (رقمهم خارج النطاقات)' : '')
    + (badPhone ? ' — ⚠️ ' + badPhone + ' رقم هاتف مش صحيح' : '');
  try { ss.toast(summary, '📲 رسائل الواتساب', 8); } catch (e) {}
  return { success: true, customers: custs.length, ready: withDate, noDate: noDate, badPhone: badPhone, rules: rules, message: summary };
}

function GenerateRoutesFromColumnA() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const routesSheet = ss.getSheetByName("Routes");
  if (!routesSheet) throw new Error('Sheet "Routes" not found');
  const lastRowForSort = routesSheet.getLastRow();
  if (lastRowForSort > 2) {
    routesSheet.getRange(2, 1, lastRowForSort - 1, 9).sort({ column: 7, ascending: true });
  }

  const lastRow = routesSheet.getLastRow();
  if (lastRow < 2) throw new Error("No data found in Routes sheet.");

  const links = routesSheet.getRange(2, 1, lastRow - 1, 1).getValues().flat();

  const coords = [];
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    if (!link) continue;

    const latLng = extractLatLngFromGoogleMapsLink(link);
    if (latLng) coords.push(latLng);
  }

  if (coords.length === 0) throw new Error("No valid Google Maps links found in column A.");

  const outputName = "RouteLinks";
  let outSheet = ss.getSheetByName(outputName);
  if (!outSheet) outSheet = ss.insertSheet(outputName);
  outSheet.clear();

  outSheet.getRange(1, 1, 1, 4).setValues([["Route #", "Stops Count", "Google Maps Route Link", "Notes"]]);

  const groupSize = 10;
  const output = [];
  let routeNumber = 1;

  for (let start = 0; start < coords.length; start += groupSize) {
    const group = coords.slice(start, start + groupSize);

    const routeLink = buildGoogleMapsDirectionsLink(group);
    output.push([
      routeNumber,
      group.length,
      routeLink,
      `Stops ${start + 1} → ${start + group.length}`
    ]);

    routeNumber++;
  }

  outSheet.getRange(2, 1, output.length, 4).setValues(output);

  for (let r = 0; r < output.length; r++) {
    const url = output[r][2];
    outSheet.getRange(2 + r, 3).setFormula(`=HYPERLINK("${url}","Open Route ${r + 1}")`);
  }

  outSheet.autoResizeColumns(1, 4);
}

function extractLatLngFromGoogleMapsLink(url) {
  try {
    const s = String(url).trim();

    const m1 = s.match(/[?&]q=(-?\d+(\.\d+)?),\s*(-?\d+(\.\d+)?)/i);
    if (m1) {
      return `${m1[1]},${m1[3]}`;
    }

    const m2 = s.match(/@(-?\d+(\.\d+)?),\s*(-?\d+(\.\d+)?)/i);
    if (m2) {
      return `${m2[1]},${m2[3]}`;
    }

    return null;
  } catch (err) {
    return null;
  }
}

function buildGoogleMapsDirectionsLink(coordArray) {
  const base = "https://www.google.com/maps/dir/";
  const path = coordArray.join("/");
  return base + path;
}

function nearestNeighborOrder() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName("Routes");
  if (!sheet) throw new Error('Sheet "Routes" not found');

  const COL_LAT = 4;    // D
  const COL_LNG = 5;    // E
  const COL_ORDER = 7;  // G

  const startLat = parseFloat(sheet.getRange("H1").getValue());
  const startLng = parseFloat(sheet.getRange("I1").getValue());

  if (!isFinite(startLat) || !isFinite(startLng)) {
    throw new Error("Start point missing! Put Start Lat in H1 and Start Lng in I1.");
  }

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return;

  const data = sheet.getRange(2, 1, lastRow - 1, COL_ORDER).getValues();

  const points = [];
  for (let i = 0; i < data.length; i++) {
    const lat = parseFloat(data[i][COL_LAT - 1]);
    const lng = parseFloat(data[i][COL_LNG - 1]);
    if (isFinite(lat) && isFinite(lng)) {
      points.push({ rowIndex: i, lat, lng });
    }
  }

  if (points.length === 0) throw new Error("No valid Lat/Lng found in D & E.");

  let curLat = startLat;
  let curLng = startLng;

  const remaining = points.slice();
  const route = [];

  while (remaining.length > 0) {
    let bestIndex = 0;
    let bestDist = Infinity;

    for (let j = 0; j < remaining.length; j++) {
      const p = remaining[j];
      const d = haversineKm(curLat, curLng, p.lat, p.lng);
      if (d < bestDist) {
        bestDist = d;
        bestIndex = j;
      }
    }

    const chosen = remaining.splice(bestIndex, 1)[0];
    route.push(chosen);
    curLat = chosen.lat;
    curLng = chosen.lng;
  }

  const improved = twoOptImprove(route, startLat, startLng);

  const orderMap = new Map();
  improved.forEach((p, idx) => orderMap.set(p.rowIndex, idx + 1));

  const output = data.map((row, i) => [orderMap.get(i) || ""]);
  sheet.getRange(2, COL_ORDER, output.length, 1).setValues(output);
}

function twoOptImprove(route, startLat, startLng) {
  let bestRoute = route.slice();
  let improved = true;

  function totalDistance(r) {
    let dist = 0;
    let curLat = startLat;
    let curLng = startLng;

    for (let i = 0; i < r.length; i++) {
      dist += haversineKm(curLat, curLng, r[i].lat, r[i].lng);
      curLat = r[i].lat;
      curLng = r[i].lng;
    }
    return dist;
  }

  let bestDist = totalDistance(bestRoute);

  while (improved) {
    improved = false;

    for (let i = 0; i < bestRoute.length - 1; i++) {
      for (let k = i + 1; k < bestRoute.length; k++) {
        const newRoute = bestRoute.slice();
        const reversed = newRoute.slice(i, k + 1).reverse();
        newRoute.splice(i, k - i + 1, ...reversed);

        const newDist = totalDistance(newRoute);
        if (newDist + 0.00001 < bestDist) {
          bestRoute = newRoute;
          bestDist = newDist;
          improved = true;
        }
      }
    }
  }

  return bestRoute;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (x) => (x * Math.PI) / 180;

  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);

  return 2 * R * Math.asin(Math.sqrt(a));
}


return { doGet: doGet, doPost: doPost };
};
