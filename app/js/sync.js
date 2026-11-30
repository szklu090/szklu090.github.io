/* ============================================================
   stol-kos — sync.js
   Synchronizacja danych z serwerem: Google Apps Script + Arkusz.
   Aplikacja wysyła cały stan (JSON) przez POST, a odczytuje przez GET.
   Konfiguracja: Ustawienia → „Baza na serwerze (Google)”.
   ============================================================ */
(function (root) {
  const SK = (root.SK = root.SK || {});
  const S = SK.store;

  const STATUS_KEY = 'stol-kos-sync-status';
  const DEVICE_KEY = 'stol-kos-device';

  function settings() { return (S.get() || {}).settings || {}; }
  function cfg() { return settings().sync || {}; }
  function url() { return String(cfg().url || '').trim(); }
  function token() { return String(cfg().token || ''); }
  function autoEnabled() { return cfg().auto !== false; }

  /* ---------------- status (poza stanem aplikacji) ---------------- */
  function readStatus() {
    try {
      const o = JSON.parse(root.localStorage.getItem(STATUS_KEY) || 'null');
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  }
  function writeStatus(patch) {
    const s = Object.assign(readStatus(), patch || {});
    try { root.localStorage.setItem(STATUS_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
    return s;
  }
  function status() {
    const s = readStatus();
    return {
      url: url(), token: token(), auto: autoEnabled(),
      ready: !!url(),
      lastAt: s.lastAt || '',
      lastError: s.lastError || '',
      lastDir: s.lastDir || '',
      pending: !!s.pending,
    };
  }

  function deviceName() {
    try {
      let id = root.localStorage.getItem(DEVICE_KEY);
      if (!id) {
        id = 'dev-' + Math.random().toString(36).slice(2, 10);
        root.localStorage.setItem(DEVICE_KEY, id);
      }
      const ua = (root.navigator && root.navigator.userAgent) || '';
      let label = 'Urządzenie';
      if (/Android/i.test(ua)) label = 'Android';
      else if (/iPhone|iPad|iPod/i.test(ua)) label = 'iPhone/iPad';
      else if (/Windows/i.test(ua)) label = 'Windows';
      else if (/Mac/i.test(ua)) label = 'Mac';
      return label + ' · ' + id;
    } catch (e) { return 'Urządzenie'; }
  }

  /* ---------------- dane ---------------- */
  /** Kopia stanu do wysyłki — bez konfiguracji synchronizacji (URL/sekret). */
  function payload() {
    const st = S.get() || {};
    const settingsCopy = Object.assign({}, st.settings || {});
    delete settingsCopy.sync;
    return {
      app: 'stol-kos', version: 3, exportedAt: new Date().toISOString(),
      profile: st.profile, settings: settingsCopy, projects: st.projects,
      entries: st.entries, settlements: st.settlements, templates: st.templates,
      sheetsExported: st.sheetsExported, notifiedMonths: st.notifiedMonths,
    };
  }

  function parse(text) {
    try { return JSON.parse(text); }
    catch (e) { throw new Error('Serwer nie zwrócił JSON — sprawdź adres Web App (/exec).'); }
  }

  function post(body) {
    if (typeof root.fetch !== 'function') return Promise.reject(new Error('Brak połączenia (fetch).'));
    const opts = {
      method: 'POST',
      // text/plain unika preflightu CORS; Apps Script czyta e.postData.contents
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
    };
    return root.fetch(url(), opts)
      .then(
        function (r) { return r.text(); },
        function () { return null; } // błąd sieci / CORS
      )
      .then(function (text) {
        if (text === null) {
          // Awaryjnie: wyślij bez odczytu odpowiedzi (gdy przeglądarka blokuje CORS).
          return root.fetch(url(), Object.assign({ mode: 'no-cors' }, opts))
            .then(function () { return { ok: true, opaque: true }; });
        }
        return parse(text);
      });
  }

  /* ---------------- powiadomienia ---------------- */
  function notify(type, title, detail) {
    try { if (SK.notify && SK.notify.add) SK.notify.add(type, title, detail, {}); } catch (e) { /* ignore */ }
  }
  function notifyLog(type, title, detail) {
    try { if (SK.notify && SK.notify.log) SK.notify.log(type, title, detail); } catch (e) { /* ignore */ }
  }

  /* ---------------- wysyłka ---------------- */
  let saving = null;
  let blockedToken = null; // sekret, przy którym serwer zwrócił błąd — nie ponawiamy w kółko

  function push(opts) {
    const silent = !!(opts && opts.silent);
    if (!url()) return Promise.reject(new Error('Najpierw wpisz adres Web App (URL) w Ustawieniach.'));
    if (saving) return saving;
    saving = post({ action: 'save', secret: token(), device: deviceName(), data: payload() })
      .then(function (res) {
        if (!res || !res.ok) throw new Error((res && res.error) || 'Serwer odrzucił zapis.');
        blockedToken = null;
        writeStatus({ lastAt: new Date().toISOString(), lastError: '', lastDir: 'push', pending: false });
        notifyLog('sync', silent ? 'Automatyczny zapis na serwerze' : 'Zapisano na serwerze',
          (res.entries || 0) + ' wpisów · ' + deviceName());
        if (res && res.mailed) notifyLog('sync', 'Nowe urządzenie w bazie', 'Wysłano e-mail do właściciela bazy');
        return res;
      })
      .catch(function (e) {
        const msg = (e && e.message) ? e.message : String(e);
        if (/sekret/i.test(msg)) blockedToken = token();
        // Zapis nie doszedł — zapamiętaj, żeby nie nadpisać lokalnych zmian
        // danymi z serwera przy najbliższym starcie.
        writeStatus({ lastError: msg, pending: true });
        if (silent) notify('err', 'Błąd zapisu na serwerze', msg);
        else notifyLog('err', 'Błąd zapisu na serwerze', msg);
        throw e;
      });
    const clear = function () { saving = null; };
    saving.then(clear, clear);
    return saving;
  }

  /* ---------------- odczyt ---------------- */
  function pull() {
    if (!url()) return Promise.reject(new Error('Najpierw wpisz adres Web App (URL) w Ustawieniach.'));
    const sep = url().indexOf('?') >= 0 ? '&' : '?';
    const base = url() + sep + 'action=load&secret=' + encodeURIComponent(token()) + '&_=' + Date.now();
    const finish = function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || 'Serwer odrzucił odczyt.');
      if (!res.data) throw new Error('Na serwerze nie ma jeszcze danych.');
      return res.data;
    };

    if (typeof root.fetch !== 'function') return jsonpLoad().then(finish);
    return root.fetch(base)
      .then(
        function (r) { return r.text(); },
        function () { return null; } // błąd sieci / CORS
      )
      .then(function (text) {
        if (text === null) return jsonpLoad();
        try { return JSON.parse(text); }
        catch (e) { return jsonpLoad(); }
      })
      .then(finish)
      .then(function (data) {
        const count = Array.isArray(data.entries) ? data.entries.length : 0;
        notifyLog('sync', 'Pobrano dane z serwera', count + ' wpisów');
        return data;
      });
  }

  /** Odczyt przez JSONP — działa nawet gdy przeglądarka blokuje CORS. */
  function jsonpLoad() {
    return new Promise(function (resolve, reject) {
      const doc = root.document;
      if (!doc || !doc.createElement) { reject(new Error('Brak dokumentu (JSONP).')); return; }
      const cb = 'skSyncCb' + Math.random().toString(36).slice(2);
      const sep = url().indexOf('?') >= 0 ? '&' : '?';
      const s = doc.createElement('script');
      let timer = null;
      const cleanup = function () {
        if (timer) root.clearTimeout(timer);
        try { delete root[cb]; } catch (e) { root[cb] = undefined; }
        if (s && s.parentNode) s.parentNode.removeChild(s);
      };
      timer = root.setTimeout(function () {
        cleanup();
        reject(new Error('Serwer nie odpowiedział (timeout).'));
      }, 20000);
      root[cb] = function (res) { cleanup(); resolve(res); };
      s.onerror = function () { cleanup(); reject(new Error('Nie udało się pobrać danych (JSONP).')); };
      s.src = url() + sep + 'action=load&secret=' + encodeURIComponent(token()) +
        '&callback=' + cb + '&_=' + Date.now();
      (doc.head || doc.body).appendChild(s);
    });
  }

  /** Wstawia dane z serwera, zachowując lokalną konfigurację synchronizacji. */
  function applyRemote(data) {
    const keep = Object.assign({ url: '', token: '', auto: true }, cfg());
    if (timer) { root.clearTimeout(timer); timer = null; }
    blockedToken = null;
    suspended = true;
    try {
      S.importData(data, { skipSnapshot: true });
      const st = S.get();
      st.settings.sync = Object.assign({ url: '', token: '', auto: true }, keep);
      S.save();
    } finally {
      suspended = false;
    }
    writeStatus({ lastAt: new Date().toISOString(), lastError: '', lastDir: 'pull', pending: false });
    return S.get();
  }

  /** Czy dane z serwera zawierają cokolwiek wartościowego. */
  function hasData(data) {
    if (!data || typeof data !== 'object') return false;
    if (Array.isArray(data.entries) && data.entries.length > 0) return true;
    if (Array.isArray(data.settlements) && data.settlements.length > 0) return true;
    if (Array.isArray(data.templates) && data.templates.length > 0) return true;
    if (Array.isArray(data.projects) && data.projects.length > 1) return true;
    if (data.profile && data.profile.name) return true;
    return false;
  }

  /**
   * Start aplikacji: serwer jest źródłem prawdy.
   * • są dane na serwerze → wczytaj je i zastąp lokalne,
   * • serwer pusty → wyślij dane lokalne,
   * • lokalne zmiany czekają na wysłanie (pending) → najpierw wyślij je.
   */
  let booting = null;
  function bootstrap(opts) {
    const silent = !(opts && opts.loud);
    if (!url()) return Promise.resolve({ ok: false, error: 'Brak adresu bazy.' });
    if (booting) return booting;
    const finishPush = function (res) {
      return { ok: true, loaded: false, pushed: true, entries: (res && res.entries) || 0 };
    };
    booting = Promise.resolve()
      .then(function () {
        // Nie wysłane wcześniej zmiany (offline) mają pierwszeństwo.
        if (readStatus().pending) {
          return push({ silent: silent }).then(finishPush, function (e) {
            writeStatus({ lastError: e.message });
            return { ok: false, error: e.message };
          });
        }
        return pull().then(function (data) {
          if (hasData(data)) {
            applyRemote(data);
            notifyLog('sync', 'Wczytano dane z serwera', ((data && data.entries) || []).length + ' wpisów');
            return { ok: true, loaded: true, entries: ((data && data.entries) || []).length };
          }
          return push({ silent: silent }).then(finishPush, function (e) {
            writeStatus({ lastError: e.message });
            return { ok: false, error: e.message };
          });
        }, function (e) {
          const msg = (e && e.message) || String(e);
          if (/nie ma jeszcze danych/i.test(msg)) {
            return push({ silent: silent }).then(finishPush, function (e2) {
              writeStatus({ lastError: e2.message });
              return { ok: false, error: e2.message };
            });
          }
          writeStatus({ lastError: msg });
          if (!silent) notifyLog('err', 'Błąd wczytywania z serwera', msg);
          return { ok: false, error: msg };
        });
      });
    const clear = function () { booting = null; };
    booting.then(clear, clear);
    return booting;
  }

  /* ---------------- automatyczny zapis ---------------- */
  let timer = null;
  let suspended = false;

  function schedule() {
    if (suspended || !url() || !autoEnabled()) return;
    // Serwer odrzucił ten sekret — czekamy, aż użytkownik zmieni go w Ustawieniach.
    if (blockedToken !== null && blockedToken === token()) return;
    if (timer) root.clearTimeout(timer);
    timer = root.setTimeout(function () {
      timer = null;
      push({ silent: true }).catch(function () { /* błąd trafia do statusu i powiadomień */ });
    }, 2500);
  }

  function init() {
    if (!S || typeof S.onSave !== 'function') return false;
    S.onSave(schedule);
    return true;
  }

  SK.sync = {
    status: status, payload: payload, push: push, pull: pull, applyRemote: applyRemote,
    bootstrap: bootstrap, hasData: hasData,
    schedule: schedule, init: init, url: url, deviceName: deviceName,
    clearBlocked: function () { blockedToken = null; },
    suspend: function (v) { suspended = !!v; },
  };
})(typeof window !== 'undefined' ? window : globalThis);