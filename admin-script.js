// Visits dashboard. Access is controlled by firestore.rules (the admin UID), not by this file.
(function () {
    const SDK = 'https://www.gstatic.com/firebasejs/10.7.1/';
    const BATCH = 500;       // records per request
    const ROWS = 50;         // visits shown at a time
    const DAY = 86400000;
    const DHAKA = 6 * 3600000; // no daylight saving time in Bangladesh
    const PAGE_NAMES = { '/': 'Home', '/end': 'End page' };
    const PAGE_COLORS = ['coral', 'blue', 'yellow', 'green'];

    const $ = id => document.getElementById(id);
    let auth, db, authApi, fs;

    const emptyState = () => ({
        records: new Map(), // Firestore ID -> page view
        devices: [],        // ownerDevices
        visits: [],         // grouped page views
        last: null,         // where the next batch starts
        complete: false,
        ready: false
    });
    let state = emptyState();
    let run = 0;            // changes on reload and sign-out, so late answers are ignored
    let range = '7', group = 'visitors', shown = ROWS;
    let pendingRule = null;

    // Every value from the database goes through here as text, never as HTML.
    function make(tag, props = {}, ...children) {
        const element = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (key === 'class') element.className = value;
            else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
            else element.setAttribute(key, value);
        }
        element.append(...children.filter(child => child !== null));
        return element;
    }

    const plural = (count, word) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;
    const known = value => typeof value === 'string' && value && value !== 'Unknown' ? value : null;

    function formatStay(seconds) {
        if (seconds === null) return 'Not recorded';
        const minutes = Math.floor(seconds / 60);
        if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
        return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
    }
    const dateTime = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Dhaka', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit'
    });
    const clock = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Dhaka', hour: 'numeric', minute: '2-digit', second: '2-digit'
    });
    const formatDate = (format, time) => Number.isFinite(time) ? format.format(time) : 'Unknown time';

    // =====================================================
    // SIGN IN
    // =====================================================

    function showScreen(name, message = '') {
        $('startMessage').hidden = name !== 'message';
        $('startMessage').textContent = message;
        $('loginScreen').hidden = name !== 'login';
        $('dashboard').hidden = name !== 'dashboard';
    }

    async function start() {
        if (typeof firebaseConfig === 'undefined') {
            showScreen('message', 'firebase-config.js is missing. Copy firebase-config.template.js and fill it in.');
            return;
        }
        try {
            const [appApi, authModule, fsModule] = await Promise.all(
                ['firebase-app.js', 'firebase-auth.js', 'firebase-firestore.js'].map(file => import(SDK + file)));
            authApi = authModule;
            fs = fsModule;
            const app = appApi.initializeApp(firebaseConfig);
            auth = authApi.getAuth(app);
            db = fs.getFirestore(app);
            // Signed in until this tab is closed.
            await authApi.setPersistence(auth, authApi.browserSessionPersistence);
        } catch (error) {
            console.error(error);
            showScreen('message', 'Firebase did not load. Check your internet connection and reload the page.');
            return;
        }
        authApi.onAuthStateChanged(auth, user => {
            clearData();
            if (user) {
                showScreen('dashboard');
                load();
            } else {
                showScreen('login');
                $('email').focus();
            }
        });
    }

    // There are no live listeners to stop. This drops requests still on their way and wipes the page.
    function clearData() {
        run++;
        state = emptyState();
        pendingRule = null;
        shown = ROWS;
        document.querySelectorAll('#dashboard form').forEach(form => form.reset());
        $('search').value = '';
        resetOldForm();
        for (const id of ['ownerStatus', 'deviceError', 'loadStatus']) $(id).textContent = '';
        $('loadError').hidden = true;
        render();
    }

    $('loginForm').addEventListener('submit', async event => {
        event.preventDefault();
        const button = $('loginBtn');
        button.disabled = true;
        button.textContent = 'Signing in...';
        $('loginError').textContent = '';
        try {
            await authApi.signInWithEmailAndPassword(auth, $('email').value.trim(), $('password').value);
        } catch (error) {
            $('loginError').textContent = {
                'auth/network-request-failed': 'No connection. Check your internet and try again.',
                'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
                'auth/operation-not-allowed': 'Email and password sign-in is off. Turn it on in the Firebase console.'
            }[error.code] || 'Sign-in failed. Check the email and password.';
            console.warn('Sign-in failed:', error.code);
        }
        $('password').value = '';
        button.disabled = false;
        button.textContent = 'Sign in';
    });
    $('logoutBtn').addEventListener('click', () => authApi.signOut(auth));

    // =====================================================
    // LOADING
    // =====================================================

    // Start of the first day in the range, at midnight in Dhaka. Stored times are ISO text in UTC.
    function rangeStart() {
        if (range === 'all') return null;
        const today = Math.floor((Date.now() + DHAKA) / DAY) * DAY - DHAKA;
        return new Date(today - (range === 'today' ? 0 : Number(range) - 1) * DAY).toISOString();
    }

    function explain(error) {
        console.error(error);
        if (error.code === 'permission-denied') {
            return 'This account is not allowed to do that. Check that firestore.rules is published with your own user UID.';
        }
        if (error.code === 'resource-exhausted') return 'The Firebase daily limit is used up. Try again tomorrow.';
        return 'The database did not answer. Check your internet connection.';
    }

    async function load({ older = false } = {}) {
        const current = ++run;
        if (!older) state = { ...emptyState(), devices: state.devices };
        const target = state;
        $('loadError').hidden = true;
        $('loadOlderBtn').hidden = true;
        $('loadStatus').textContent = 'Loading visits...';
        if (!older) render();
        try {
            if (!older) {
                const devices = await fs.getDocsFromServer(fs.collection(db, 'ownerDevices'));
                if (current !== run) return;
                target.devices = devices.docs.map(entry => ({ ...entry.data(), id: entry.id }));
            }
            const from = rangeStart();
            do {
                const batch = await fs.getDocsFromServer(fs.query(
                    fs.collection(db, 'visitors'),
                    ...(from ? [fs.where('timestamp', '>=', from)] : []),
                    fs.orderBy('timestamp', 'desc'),
                    ...(target.last ? [fs.startAfter(target.last)] : []),
                    fs.limit(BATCH)
                ));
                if (current !== run) return;
                batch.docs.forEach(entry => target.records.set(entry.id, entry.data()));
                target.last = batch.docs.at(-1) || target.last;
                target.complete = batch.docs.length < BATCH;
                if (!target.complete && from) {
                    $('loadStatus').textContent = `Loading visits... ${plural(target.records.size, 'record')} so far`;
                }
            } while (from && !target.complete);
            target.ready = true;
            regroup();
            $('loadStatus').textContent = target.complete
                ? `Updated ${clock.format(Date.now())}`
                : `Totals cover only the newest ${plural(target.records.size, 'record')}.`;
            $('loadOlderBtn').hidden = target.complete;
        } catch (error) {
            if (current !== run) return;
            $('loadStatus').textContent = '';
            $('loadErrorText').textContent = explain(error);
            $('loadError').hidden = false;
            $('loadOlderBtn').hidden = !older;
            render();
        }
    }

    // =====================================================
    // GROUPING PAGE VIEWS INTO VISITS
    // =====================================================

    const isOld = record => !record.visitId; // firestore.rules requires a visitId on new records

    function pagePath(record) {
        if (record.page) return record.page;
        try {
            return new URL(record.pageUrl).pathname.replace(/\.html$/, '').replace(/\/index$/, '/');
        } catch { return 'Unknown'; }
    }
    const pageName = path => PAGE_NAMES[path] || path;

    function deviceName(device = {}) {
        if (known(device.name)) return device.name;
        if (known(device.model)) return device.model;
        return { Windows: 'Windows PC', macOS: 'Mac', Linux: 'Linux PC', iOS: device.type === 'Tablet' ? 'iPad' : 'iPhone',
            Android: device.type === 'Tablet' ? 'Android tablet' : 'Android phone' }[device.os] || known(device.type) || 'Unknown';
    }

    function matchesRule(record, rule) {
        return isOld(record) && (record.ip || '').trim() === rule.ip
            && (!rule.model || record.device?.model === rule.model);
    }

    // New visits are mine only by owner ID, old ones only by a saved rule.
    function findOwner(records) {
        const ownerId = records.find(record => record.ownerId)?.ownerId;
        if (ownerId) return state.devices.find(device => device.kind === 'owner' && device.ownerId === ownerId) || null;
        const rules = state.devices.filter(device => device.kind === 'old' && matchesRule(records[0], device));
        return rules.find(rule => rule.model) || rules[0] || null;
    }

    function regroup() {
        const groups = new Map();
        for (const [id, record] of state.records) {
            const key = isOld(record) ? id : 'visit-' + record.visitId;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(record);
        }
        state.visits = [...groups].map(([key, records]) => {
            records.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
            const first = records[0];
            const old = isOld(first);
            const place = records.find(record => known(record.ip)) || first;
            const owner = findOwner(records);
            const pages = records.map(record => ({
                path: pagePath(record),
                start: Date.parse(record.timestamp),
                seconds: Number.isInteger(record.activeSeconds) ? record.activeSeconds : null
            }));
            let referrer = first.referrer || 'Direct';
            if (old && referrer !== 'Direct') {
                try { referrer = new URL(referrer).hostname.replace(/^www\./, ''); } catch { /* show as saved */ }
            }
            const visit = {
                key, old, owner, pages, referrer,
                start: pages[0].start,
                stay: old ? null : pages.reduce((sum, page) => sum + (page.seconds || 0), 0),
                device: owner?.name || deviceName(first.device),
                model: known(first.device?.model) || '',
                type: known(first.device?.type) || 'Unknown',
                browser: [first.device?.browser, known(first.device?.browserVersion)].filter(Boolean).join(' ') || 'Unknown',
                browserName: first.device?.browser || 'Unknown',
                os: [first.device?.os, known(first.device?.osVersion)].filter(Boolean).join(' ') || 'Unknown',
                ip: known(place.ip) || 'Unknown',
                city: known(place.location?.city) || 'Unknown',
                region: known(place.location?.region) || 'Unknown',
                country: known(place.location?.country) || 'Unknown',
                isp: known(place.isp) || 'Unknown',
                unknownOwnerId: owner ? null : first.ownerId || null
            };
            visit.place = [known(visit.city), known(visit.country)].filter(Boolean).join(', ') || 'Unknown';
            visit.search = [visit.device, visit.model, visit.ip, visit.city, visit.region, visit.country, visit.isp,
                visit.browser, visit.os, referrer, ...pages.map(page => pageName(page.path))].join(' ').toLowerCase();
            return visit;
        }).sort((a, b) => (b.start || 0) - (a.start || 0));
        render();
    }

    const visitors = () => state.visits.filter(visit => !visit.owner);
    const mine = () => state.visits.filter(visit => visit.owner);

    function listed() {
        const words = $('search').value.toLowerCase().trim();
        return (group === 'mine' ? mine() : visitors()).filter(visit => visit.search.includes(words));
    }

    function tally(items) {
        const counts = new Map();
        for (const item of items) counts.set(item, (counts.get(item) || 0) + 1);
        return [...counts].sort((a, b) => b[1] - a[1]);
    }

    // =====================================================
    // DRAWING
    // =====================================================

    function render() {
        const people = visitors();
        const ready = state.ready;
        $('visitorCount').textContent = ready ? people.length.toLocaleString('en-US') : '–';
        $('mineCount').textContent = ready ? mine().length.toLocaleString('en-US') : '–';
        $('summary').hidden = group !== 'visitors';
        $('devicePanel').hidden = group !== 'mine';
        $('listTitle').textContent = group === 'mine' ? 'Visits from my devices' : 'Visitors';

        $('totalVisits').textContent = ready ? people.length.toLocaleString('en-US') : '–';
        const timed = people.filter(visit => visit.stay !== null);
        $('averageStay').textContent = !ready ? '–' : timed.length
            ? formatStay(Math.round(timed.reduce((sum, visit) => sum + visit.stay, 0) / timed.length)) : 'Not recorded';
        const top = tally(people.flatMap(visit => visit.pages.map(page => page.path)))[0];
        $('topPage').textContent = !ready ? '–' : top ? pageName(top[0]) : 'None';

        renderHours(people);
        renderDevices();
        renderList();
        renderStatistics(people);
    }

    function renderHours(people) {
        const counts = Array(24).fill(0);
        for (const visit of people) {
            if (Number.isFinite(visit.start)) counts[Math.floor((visit.start + DHAKA) % DAY / 3600000)]++;
        }
        const max = Math.max(1, ...counts);
        $('hours').replaceChildren(...counts.map((count, hour) => {
            const bar = make('div', { class: 'hour-bar', 'aria-hidden': 'true' });
            bar.style.height = `${count / max * 100}%`;
            const name = `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;
            return make('li', { title: `${name}: ${plural(count, 'visit')}` },
                make('span', { class: 'sr-only' }, `${name}: ${plural(count, 'visit')}`),
                make('span', { class: 'hour-count', 'aria-hidden': 'true' }, count ? String(count) : ''),
                make('div', { class: 'hour-track', 'aria-hidden': 'true' }, bar),
                make('span', { class: 'hour-name', 'aria-hidden': 'true' }, hour % 6 ? '' : name));
        }));
    }

    function pageColors() {
        const paths = tally(state.visits.flatMap(visit => visit.pages.map(page => page.path))).map(([path]) => path);
        // Known pages first, so their colors never change.
        const order = [...new Set([...Object.keys(PAGE_NAMES), ...paths])];
        return new Map(order.map((path, index) => [path, PAGE_COLORS[Math.min(index, PAGE_COLORS.length - 1)]]));
    }

    function renderList() {
        const visits = listed();
        const colors = pageColors();
        const open = new Set([...document.querySelectorAll('.visit-row[aria-expanded="true"]')].map(row => row.dataset.key));
        const longest = Math.max(1, ...visits.map(visit => visit.stay || 0));
        const used = new Set(visits.filter(visit => !visit.old).flatMap(visit => visit.pages.map(page => page.path)));

        $('legend').replaceChildren(...[...colors].filter(([path]) => used.has(path)).map(([path, color]) =>
            make('li', {}, make('span', { class: `swatch ${color}`, 'aria-hidden': 'true' }), pageName(path))));
        $('visitList').replaceChildren(...visits.slice(0, shown).map(visit => renderVisit(visit, colors, longest, open.has(visit.key))));
        $('moreBtn').hidden = visits.length <= shown;
        $('exportBtn').disabled = !visits.length;

        $('listMessage').textContent = !state.ready
            ? ($('loadError').hidden ? 'Loading...' : 'Visits could not be loaded.')
            : visits.length ? `${plural(visits.length, 'visit')}${visits.length > shown ? `, showing the newest ${shown}` : ''}`
            : $('search').value.trim() ? 'No visits match your search.'
            : group === 'mine' ? 'No visits from your devices in these dates.' : 'No visitors in these dates.';
    }

    function renderVisit(visit, colors, longest, isOpen) {
        const detailId = 'detail-' + visit.key;
        const bar = make('span', { class: 'stay-bar', 'aria-hidden': 'true' });
        if (visit.stay !== null) {
            bar.append(...visit.pages.filter(page => page.seconds).map(page => {
                const part = make('span', { class: colors.get(page.path) });
                part.style.width = `${page.seconds / longest * 100}%`;
                return part;
            }));
        }
        const detail = make('div', { class: 'visit-detail', id: detailId });
        detail.hidden = !isOpen;
        if (isOpen) detail.append(...renderDetail(visit));
        const row = make('button', {
            type: 'button', class: 'visit-row', 'data-key': visit.key,
            'aria-expanded': String(isOpen), 'aria-controls': detailId,
            onclick: () => {
                const opening = detail.hidden;
                detail.hidden = !opening;
                row.setAttribute('aria-expanded', String(opening));
                detail.replaceChildren(...(opening ? renderDetail(visit) : []));
            }
        },
            make('span', { class: 'visit-time' }, formatDate(dateTime, visit.start)),
            make('span', { class: 'visit-device' }, visit.device),
            make('span', { class: 'visit-place' }, visit.place, make('span', { class: 'visit-ip' }, visit.ip)),
            make('span', { class: 'visit-stay' }, make('span', { class: 'sr-only' }, 'Stay: '), formatStay(visit.stay)),
            bar);
        return make('li', {}, row, detail);
    }

    function renderDetail(visit) {
        const facts = [
            ['Region', visit.region], ['Internet provider', visit.isp], ['Browser', visit.browser],
            ['Operating system', visit.os], ['Came from', visit.referrer]
        ];
        if (visit.model && visit.model !== visit.device) facts.push(['Device model', visit.model]);
        if (visit.unknownOwnerId) facts.push(['Owner ID not in My devices', visit.unknownOwnerId]);
        return [
            make('dl', { class: 'facts' }, ...facts.map(([name, value]) =>
                make('div', {}, make('dt', {}, name), make('dd', {}, value)))),
            make('h3', {}, 'Pages visited'),
            make('ol', { class: 'pages' }, ...visit.pages.map(page => make('li', {},
                make('strong', {}, pageName(page.path)),
                make('span', {}, formatDate(clock, page.start)),
                make('span', {}, formatStay(page.seconds))))),
            visit.old && !visit.owner && known(visit.ip)
                ? make('button', { type: 'button', class: 'button', onclick: () => prefillOldForm(visit) }, 'This was my device') : null
        ].filter(Boolean);
    }

    function renderStatistics(people) {
        for (const [id, pick] of [
            ['statDevice', visit => visit.type], ['statBrowser', visit => visit.browserName],
            ['statCountry', visit => visit.country], ['statIsp', visit => visit.isp]
        ]) {
            const rows = tally(people.map(pick)).slice(0, 10);
            $(id).replaceChildren(...(rows.length ? rows.map(([name, count]) => {
                const share = Math.round(count / people.length * 100);
                const fill = make('span', { class: 'stat-fill' });
                fill.style.width = `${count / people.length * 100}%`;
                return make('li', {},
                    make('span', { class: 'stat-name' }, name),
                    make('span', { class: 'stat-count' }, `${count.toLocaleString('en-US')} (${share || '<1'}%)`),
                    make('span', { class: 'stat-track', 'aria-hidden': 'true' }, fill));
            }) : [make('li', {}, state.ready ? 'No visitors in these dates.' : 'No data loaded.')]));
        }
    }

    // =====================================================
    // MY DEVICES
    // =====================================================

    function renderDevices() {
        const rows = [...state.devices].sort((a, b) => a.name.localeCompare(b.name)).map(device => {
            const count = state.visits.filter(visit => visit.owner?.id === device.id).length;
            const about = device.kind === 'owner' ? `Owner ID ${device.ownerId}`
                : `Old visits: ${device.ip}${device.model ? `, ${device.model}` : ', any device'}`;
            return make('li', {},
                make('span', {}, make('strong', {}, device.name), make('span', { class: 'device-about' }, about)),
                make('span', {}, `${plural(count, 'visit')} in these dates`),
                make('button', {
                    type: 'button', class: 'button', 'aria-label': `Remove ${device.name}, ${about}`,
                    onclick: event => removeDevice(device, event.currentTarget)
                }, 'Remove'));
        });
        $('deviceList').replaceChildren(...(rows.length ? rows
            : [make('li', {}, state.ready ? 'No devices added yet.' : 'No devices loaded.')]));
    }

    async function saveDevice(device) {
        const current = run;
        const saved = await fs.addDoc(fs.collection(db, 'ownerDevices'), { ...device, createdAt: new Date().toISOString() });
        if (current !== run) return;
        state.devices.push({ ...device, id: saved.id });
        regroup();
    }

    async function removeDevice(device, button) {
        if (!confirm(`Remove "${device.name}"? Its visits will move back to Visitors. No visits are deleted.`)) return;
        button.disabled = true;
        $('deviceError').textContent = '';
        try {
            await fs.deleteDoc(fs.doc(db, 'ownerDevices', device.id));
            state.devices = state.devices.filter(item => item.id !== device.id);
            regroup();
            $('ownerName').focus();
        } catch (error) {
            $('deviceError').textContent = explain(error);
            button.disabled = false;
        }
    }

    $('ownerForm').addEventListener('submit', async event => {
        event.preventDefault();
        const name = $('ownerName').value.trim();
        const ownerId = $('ownerId').value.trim().toLowerCase();
        const status = $('ownerStatus');
        if (!name) { status.textContent = 'Enter a name.'; return; }
        if (!/^[a-f0-9]{32}$/.test(ownerId)) { status.textContent = 'That is not an owner ID. It has 32 letters and numbers.'; return; }
        if (state.devices.some(device => device.ownerId === ownerId)) { status.textContent = 'This device is already added.'; return; }
        const button = event.target.querySelector('button');
        button.disabled = true;
        status.textContent = 'Saving...';
        try {
            await saveDevice({ kind: 'owner', name, ownerId });
            event.target.reset();
            status.textContent = `${name} added.`;
        } catch (error) {
            status.textContent = explain(error);
        }
        button.disabled = false;
    });

    // --- Rules for old visits

    function resetOldForm() {
        pendingRule = null;
        $('oldResult').replaceChildren();
        $('saveRuleBtn').hidden = true;
    }

    function prefillOldForm(visit) {
        setGroup('mine');
        resetOldForm();
        $('oldIp').value = visit.ip;
        $('oldModel').value = visit.model;
        $('oldName').value = '';
        $('oldName').focus();
    }

    // Counts against every saved record with this IP, not only the dates on screen.
    $('oldForm').addEventListener('submit', async event => {
        event.preventDefault();
        resetOldForm();
        const rule = { kind: 'old', name: $('oldName').value.trim(), ip: $('oldIp').value.trim(), model: $('oldModel').value.trim() };
        const result = $('oldResult');
        if (!rule.name) { result.textContent = 'Enter a name.'; return; }
        if (!/^[0-9a-f:.]{3,45}$/i.test(rule.ip)) { result.textContent = 'Enter a full IP address.'; return; }
        if (state.devices.some(device => device.kind === 'old' && device.ip === rule.ip && device.model === rule.model)) {
            result.textContent = 'This rule is already saved.';
            return;
        }
        const button = $('checkBtn');
        const current = run;
        button.disabled = true;
        result.textContent = 'Checking all old visits...';
        try {
            const found = await fs.getDocsFromServer(fs.query(fs.collection(db, 'visitors'), fs.where('ip', '==', rule.ip)));
            // Ignore the answer if the form was edited or the page reloaded meanwhile.
            const same = rule.ip === $('oldIp').value.trim() && rule.model === $('oldModel').value.trim() && rule.name === $('oldName').value.trim();
            if (current !== run || !same) { result.textContent = ''; return; }
            const matches = found.docs.map(entry => entry.data()).filter(record => matchesRule(record, rule));
            if (!matches.length) {
                result.textContent = 'No old visits match. Nothing was saved.';
                return;
            }
            const times = matches.map(record => Date.parse(record.timestamp)).filter(Number.isFinite).sort((a, b) => a - b);
            const devices = tally(matches.map(record => deviceName(record.device))).slice(0, 5)
                .map(([name, count]) => `${name} (${count})`).join(', ');
            result.replaceChildren(
                make('p', {}, make('strong', {}, `${plural(matches.length, 'old visit')} ${matches.length === 1 ? 'matches' : 'match'}.`),
                    ` From ${formatDate(dateTime, times[0])} to ${formatDate(dateTime, times.at(-1))}. Devices: ${devices}.`));
            if (!rule.model) {
                result.append(make('p', {}, 'This matches every device that used this IP address. Mobile networks often share one address between many people.'));
            }
            pendingRule = rule;
            $('saveRuleBtn').textContent = `Save and move ${plural(matches.length, 'visit')}`;
            $('saveRuleBtn').hidden = false;
        } catch (error) {
            result.textContent = explain(error);
        } finally {
            button.disabled = false;
        }
    });
    $('oldForm').addEventListener('input', resetOldForm);

    $('saveRuleBtn').addEventListener('click', async () => {
        const rule = pendingRule;
        if (!rule) return;
        $('saveRuleBtn').disabled = true;
        try {
            await saveDevice(rule);
            $('oldForm').reset();
            resetOldForm();
            $('oldResult').textContent = `Saved. Matching old visits are now under My devices as ${rule.name}.`;
            $('oldName').focus();
        } catch (error) {
            $('oldResult').textContent = explain(error);
        }
        $('saveRuleBtn').disabled = false;
    });

    // =====================================================
    // CSV
    // =====================================================

    // Quotes are doubled. A leading ' stops spreadsheets from running a value as a formula.
    function csvCell(value) {
        let text = String(value ?? '');
        if (/^\s*[=+\-@]|^[\t\r\n]/.test(text)) text = "'" + text;
        return `"${text.replace(/"/g, '""')}"`;
    }

    $('exportBtn').addEventListener('click', () => {
        const rows = [['Start (Dhaka)', 'Group', 'Device', 'Device model', 'IP address', 'City', 'Region', 'Country', 'Internet provider',
            'Browser', 'Operating system', 'Came from', 'Stay (seconds)', 'Pages']];
        for (const visit of listed()) {
            rows.push([
                Number.isFinite(visit.start) ? new Date(visit.start + DHAKA).toISOString().slice(0, 19).replace('T', ' ') : '',
                visit.owner ? 'My devices' : 'Visitors', visit.device, visit.model, visit.ip, visit.city, visit.region, visit.country, visit.isp,
                visit.browser, visit.os, visit.referrer, visit.stay ?? 'Not recorded',
                visit.pages.map(page => `${pageName(page.path)}: ${formatStay(page.seconds)}`).join('; ')
            ]);
        }
        // The first character tells Excel that the file is UTF-8, for Bangla text.
        const url = URL.createObjectURL(new Blob(['\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv' }));
        const day = new Date(Date.now() + DHAKA).toISOString().slice(0, 10);
        make('a', { href: url, download: `${group === 'mine' ? 'my-devices' : 'visitors'}-${range === '7' || range === '30' ? range + '-days' : range}-${day}.csv` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    // =====================================================
    // CONTROLS
    // =====================================================

    function press(attribute, value) {
        document.querySelectorAll(`[data-${attribute}]`).forEach(button =>
            button.setAttribute('aria-pressed', String(button.dataset[attribute] === value)));
    }
    function setGroup(value) {
        group = value;
        shown = ROWS;
        press('group', value);
        render();
    }

    document.querySelectorAll('[data-group]').forEach(button =>
        button.addEventListener('click', () => setGroup(button.dataset.group)));
    document.querySelectorAll('[data-range]').forEach(button => button.addEventListener('click', () => {
        range = button.dataset.range;
        shown = ROWS;
        press('range', range);
        load();
    }));
    document.querySelectorAll('[data-page]').forEach(button => button.addEventListener('click', () => {
        document.querySelectorAll('[data-page]').forEach(item => item.removeAttribute('aria-current'));
        button.setAttribute('aria-current', 'page');
        $('visitsPage').hidden = button.dataset.page !== 'visits';
        $('statisticsPage').hidden = button.dataset.page !== 'statistics';
    }));
    $('refreshBtn').addEventListener('click', () => load());
    $('retryBtn').addEventListener('click', () => load());
    $('loadOlderBtn').addEventListener('click', () => load({ older: true }));
    $('moreBtn').addEventListener('click', () => {
        const firstNew = shown;
        shown += ROWS;
        renderList();
        document.querySelectorAll('.visit-row')[firstNew]?.focus();
    });
    $('search').addEventListener('input', () => { shown = ROWS; renderList(); });

    start();
})();
