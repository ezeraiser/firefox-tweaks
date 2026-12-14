// updater.uc.js — GitHub'daki ezeraiser/firefox-tweaks deposunun son release'inde yeni sürüm var mı diye bakar.
// Yeni sürüm varsa bildirim çubuğunda gösterir; "Güncelle" denirse değişen dosyaları indirir,
// eskilerini chrome/.backup/<zaman>/ altına yedekler ve yeniden başlatmayı önerir.
// Hiçbir şeyi onaysız kurmaz. Hata olursa sessizce (konsola uyarı yazarak) çıkar, diğer betikleri etkilemez.
(function () {
    'use strict';
    if (window.__ucUpdaterLoaded) return;
    window.__ucUpdaterLoaded = true;

    const CONFIG = {
        REPO: 'ezeraiser/firefox-tweaks',
        SOURCE: 'release',            // 'release': son yayımlanan release | 'branch': BRANCH'in son commit'i
        BRANCH: 'main',
        START_DELAY_MS: 15000,        // açılışta bir kez kontrol; açılışı yavaşlatmamak için gecikme
        // depo yolu öneki -> yerel klasör ('chrome' veya 'profile')
        MAP: [
            { prefix: 'profile/chrome/', dir: 'chrome' },
            { prefix: 'profile/user.js', dir: 'profile', exact: true }
        ]
    };
    const TAG = 'updater';
    const PREF_VER = 'uc.updater.installedVersion'; // kurulu release etiketi (ör. v1.0.2)
    const PREF_SKIP = 'uc.updater.skipVersion';
    try { Services.prefs.clearUserPref('uc.updater.lastCheck'); Services.prefs.clearUserPref('uc.updater.skipSha'); } catch (e) {}
    const NOTE_ID = 'uc-updater';

    const warn = (...a) => console.warn('[' + TAG + ']', ...a);

    function localDir(kind) {
        return Services.dirsvc.get(kind === 'chrome' ? 'UChrm' : 'ProfD', Ci.nsIFile).path;
    }
    function mapPath(repoPath) {
        for (const m of CONFIG.MAP) {
            if (m.exact ? repoPath === m.prefix : repoPath.startsWith(m.prefix)) {
                const rel = m.exact ? repoPath.split('/').pop() : repoPath.slice(m.prefix.length);
                if (!rel || rel.includes('..')) return null;
                return PathUtils.join(localDir(m.dir), ...rel.split('/'));
            }
        }
        return null;
    }

    // git blob SHA-1: sha1("blob <boyut>\0" + içerik)
    async function blobSha(bytes) {
        const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
        const buf = new Uint8Array(head.length + bytes.length);
        buf.set(head); buf.set(bytes, head.length);
        const d = new Uint8Array(await crypto.subtle.digest('SHA-1', buf));
        return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
    }
    function crlfToLf(bytes) {
        const out = new Uint8Array(bytes.length); let n = 0;
        for (let i = 0; i < bytes.length; i++) if (!(bytes[i] === 13 && bytes[i + 1] === 10)) out[n++] = bytes[i];
        return out.subarray(0, n);
    }
    // Yerel dosya uzak blob ile aynı mı? (CRLF/LF farkı yok sayılır)
    async function sameAsRemote(path, remoteSha) {
        let bytes;
        try { bytes = await IOUtils.read(path); } catch (e) { return false; } // yoksa: yeni dosya
        if (await blobSha(bytes) === remoteSha) return true;
        return await blobSha(crlfToLf(bytes)) === remoteSha;
    }

    async function getJson(url) {
        const r = await fetch(url, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' });
        if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
        return r.json();
    }

    async function findUpdate(force) {
        const api = `https://api.github.com/repos/${CONFIG.REPO}`;
        // Kaynak: son GitHub release'i (taslak/ön sürümler hariç). Release yoksa CONFIG.BRANCH.
        let ref = CONFIG.BRANCH, title = '';
        if (CONFIG.SOURCE === 'release') {
            try {
                const rel = await getJson(`${api}/releases/latest`);
                ref = rel.tag_name; title = rel.name || rel.tag_name;
            } catch (e) { warn('release bulunamadı, dala bakılıyor:', e.message); }
        }
        const version = ref;
        const installed = Services.prefs.getStringPref(PREF_VER, '');
        // Sürüm kodu aynıysa dosyalara hiç bakma.
        if (!force && CONFIG.SOURCE === 'release' && version === installed) return null;
        const commit = await getJson(`${api}/commits/${encodeURIComponent(ref)}`);
        const sha = commit.sha;
        const tree = await getJson(`${api}/git/trees/${sha}?recursive=1`);
        const changed = [];
        for (const e of tree.tree || []) {
            if (e.type !== 'blob') continue;
            const local = mapPath(e.path);
            if (!local) continue;
            if (!(await sameAsRemote(local, e.sha))) changed.push({ repoPath: e.path, local, sha: e.sha });
        }
        return { sha, version, message: title || (commit.commit && commit.commit.message || '').split('\n')[0], changed };
    }

    async function install(upd) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backup = PathUtils.join(localDir('chrome'), '.backup', stamp);
        // Önce hepsini indir; biri bile başarısızsa hiçbir dosyaya dokunma.
        const files = [];
        for (const f of upd.changed) {
            const url = `https://raw.githubusercontent.com/${CONFIG.REPO}/${upd.sha}/${f.repoPath}`;
            const r = await fetch(url, { cache: 'no-store' });
            if (!r.ok) throw new Error(`${f.repoPath} indirilemedi (HTTP ${r.status})`);
            const bytes = new Uint8Array(await r.arrayBuffer());
            if (await blobSha(bytes) !== f.sha) throw new Error(`${f.repoPath} doğrulanamadı (SHA uyuşmuyor)`);
            files.push({ ...f, bytes });
        }
        await IOUtils.makeDirectory(backup, { createAncestors: true });
        for (const f of files) {
            if (await IOUtils.exists(f.local)) {
                await IOUtils.copy(f.local, PathUtils.join(backup, f.repoPath.replace(/\//g, '_')));
            }
            await IOUtils.makeDirectory(PathUtils.parent(f.local), { createAncestors: true });
            await IOUtils.write(f.local, f.bytes, { tmpPath: f.local + '.tmp' });
        }
        if (CONFIG.SOURCE === 'release') Services.prefs.setStringPref(PREF_VER, upd.version);
        return backup;
    }

    function notify(label, buttons, priorityName = 'PRIORITY_INFO_MEDIUM') {
        try {
            const box = gNotificationBox;
            const old = box.getNotificationWithValue(NOTE_ID);
            if (old) box.removeNotification(old);
            return box.appendNotification(NOTE_ID, { label, priority: box[priorityName] }, buttons);
        } catch (e) { warn('bildirim gösterilemedi', e); }
    }

    function restart() {
        const cancel = Cc['@mozilla.org/supports-PRBool;1'].createInstance(Ci.nsISupportsPRBool);
        Services.obs.notifyObservers(cancel, 'quit-application-requested', 'restart');
        if (cancel.data) return;
        Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit | Ci.nsIAppStartup.eRestart);
    }

    function showUpdate(upd) {
        const names = upd.changed.map(f => f.repoPath.split('/').pop());
        const list = names.length > 4 ? names.slice(0, 4).join(', ') + ` +${names.length - 4}` : names.join(', ');
        const from = Services.prefs.getStringPref(PREF_VER, '');
        notify(`Firefox-Tweaks ${from ? from + ' → ' : ''}${upd.version} güncellemesi var: "${upd.message}" (${list})`, [
            {
                label: 'Güncelle', accessKey: 'G',
                callback: () => {
                    install(upd).then(backup => {
                        notify(`Güncellendi (${names.length} dosya). Yedek: ${backup}. Etkin olması için yeniden başlatın.`,
                            [{ label: 'Yeniden başlat', accessKey: 'Y', callback: restart }]);
                    }).catch(e => {
                        warn('kurulum hatası', e);
                        notify(`Güncelleme kurulamadı, dosyalara dokunulmadı: ${e.message}`, [], 'PRIORITY_WARNING_MEDIUM');
                    });
                    return true; // bildirimi açık tut, sonuç bildirimi yerine geçecek
                }
            },
            {
                label: 'Bu sürümü atla', accessKey: 'A',
                callback: () => { Services.prefs.setStringPref(PREF_SKIP, upd.version); }
            }
        ]);
    }

    async function check(force = false) {
        const upd = await findUpdate(force);
        if (!upd) return; // kurulu sürüm güncel
        if (!upd.changed.length) {
            // Dosyalar zaten bu sürümle aynı: sürüm kodunu kaydet, bildirme.
            if (CONFIG.SOURCE === 'release') Services.prefs.setStringPref(PREF_VER, upd.version);
            if (force) notify(`Firefox-Tweaks güncel (${upd.version}).`, []);
            return;
        }
        if (!force && Services.prefs.getStringPref(PREF_SKIP, '') === upd.version) return;
        showUpdate(upd);
    }

    // Elle kontrol: Tarayıcı Konsolu'nda  ucUpdaterCheck()
    window.ucUpdaterCheck = () => check(true).catch(e => warn('kontrol hatası', e));

    // Her açılışta bir kez, yalnızca ilk pencerede. Sonradan açılan pencereler kontrol etmez.
    let windows = 0;
    for (const w of Services.wm.getEnumerator('navigator:browser')) if (w.__ucUpdaterLoaded) windows++;
    if (windows > 1) return;
    window.setTimeout(() => check().catch(e => warn('kontrol hatası', e)), CONFIG.START_DELAY_MS);
})();
