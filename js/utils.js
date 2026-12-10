(function (root) {
    'use strict';

    const NPD = root.NPD = root.NPD || {};
    const {
        GROUP_ORDER,
        MONTHS_LIST,
        MONTH_MAP,
        PRECOMPILED_BRAND_REGEXES,
        VOLUME_PIN_SHA256,
        FETCH_TIMEOUT_MS,
        STREAM_STALL_TIMEOUT_MS = 25000,
        MAX_TEXT_CACHE_SIZE,
        CACHE_DB_NAME,
        CACHE_STORE_NAME,
        CACHE_KEY,
        LEGACY_CACHE_KEYS = ['dataset_v2_3'],
        IDB_TIMEOUT_MS = 3000
    } = NPD.config;

    const isMobileDevice = () => {
        if (typeof window === 'undefined') return false;
        const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
        return window.innerWidth < 1024 || /iPhone|iPad|iPod|Android|Mobile|LINE\//i.test(ua);
    };

    // Bounded text normalization cache (prevents unbounded memory growth)
    const normalizeTextCache = new Map();
    const clearNormalizeCache = () => normalizeTextCache.clear();

    const normalizeText = (text, type = 'general') => {
        if (text === null || text === undefined) return 'Unknown';
        const str = String(text).trim();
        if (!str) return 'Unknown';

        const cacheKey = `${type}:${str}`;
        if (normalizeTextCache.has(cacheKey)) {
            return normalizeTextCache.get(cacheKey);
        }

        const upper = str.toUpperCase();
        let result = str;

        if (upper === 'MT' || upper === 'GT' || upper === 'TT' || upper === 'OB' || upper === 'BJC' || upper === 'CVS') {
            result = upper;
        } else if (upper === 'ONLINE') {
            result = 'Online';
        } else if (upper === 'INTER COMPANY' || upper === 'INTERCOMPANY') {
            result = 'Inter Company';
        } else if (type === 'channel' || type === 'customer') {
            let formatted = str.toLowerCase().replace(/(?:^|\s|-|\/)\S/g, (m) => m.toUpperCase());
            for (let i = 0; i < PRECOMPILED_BRAND_REGEXES.length; i++) {
                const { regex, replacement } = PRECOMPILED_BRAND_REGEXES[i];
                formatted = formatted.replace(regex, replacement);
            }
            result = formatted;
        } else if (type === 'product' || type === 'sku' || type === 'subgroup') {
            result = upper;
        }

        if (normalizeTextCache.size >= MAX_TEXT_CACHE_SIZE) {
            const oldestKey = normalizeTextCache.keys().next().value;
            if (oldestKey !== undefined) normalizeTextCache.delete(oldestKey);
        }
        normalizeTextCache.set(cacheKey, result);
        return result;
    };

    const cleanCurrency = (val) => {
        if (val === null || val === undefined) return 0;
        if (typeof val === 'number') return (Number.isNaN(val) || !Number.isFinite(val)) ? 0 : val;
        const strVal = String(val).trim();
        if (!strVal || strVal === '-') return 0;
        if (strVal.indexOf('฿') === -1 && strVal.indexOf(',') === -1 && strVal.indexOf('"') === -1) {
            const parsed = parseFloat(strVal);
            return (Number.isNaN(parsed) || !Number.isFinite(parsed)) ? 0 : parsed;
        }
        const parsed = parseFloat(strVal.replace(/[฿",\s]/g, ''));
        return (Number.isNaN(parsed) || !Number.isFinite(parsed)) ? 0 : parsed;
    };

    const sanitizeString = (val, defaultVal = 'Unknown') => {
        if (val === null || val === undefined) return defaultVal;
        const str = String(val).trim();
        return str === '' ? defaultVal : str;
    };

    // Defensive month parser: handles "Jan-26", "January 2026", "2026-01", "01/2026", and Excel serial numbers
    const parseMonthInfo = (rawMonth) => {
        if (rawMonth === null || rawMonth === undefined) {
            return { MonthShort: 'Unk', MonthIndex: -1 };
        }
        const str = String(rawMonth).trim();
        if (!str) return { MonthShort: 'Unk', MonthIndex: -1 };

        const firstThree = str.slice(0, 3);
        const capThree = firstThree.charAt(0).toUpperCase() + firstThree.slice(1).toLowerCase();
        if (MONTH_MAP[capThree]) {
            return { MonthShort: capThree, MonthIndex: MONTH_MAP[capThree] };
        }

        const isoMatch = str.match(/^(?:20\d{2})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/);
        if (isoMatch) {
            const idx = parseInt(isoMatch[1], 10);
            if (idx >= 1 && idx <= 12) {
                return { MonthShort: MONTHS_LIST[idx - 1], MonthIndex: idx };
            }
        }

        const tokenMatch = str.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i);
        if (tokenMatch) {
            const mShort = tokenMatch[1].charAt(0).toUpperCase() + tokenMatch[1].slice(1, 3).toLowerCase();
            if (MONTH_MAP[mShort]) {
                return { MonthShort: mShort, MonthIndex: MONTH_MAP[mShort] };
            }
        }

        if (/^\d{5}(?:\.\d+)?$/.test(str)) {
            const serial = Math.floor(parseFloat(str));
            if (serial >= 40000 && serial <= 60000) {
                const utcMs = Date.UTC(1899, 11, 30) + serial * 86400000;
                const mIdx = new Date(utcMs).getUTCMonth() + 1;
                if (mIdx >= 1 && mIdx <= 12) {
                    return { MonthShort: MONTHS_LIST[mIdx - 1], MonthIndex: mIdx };
                }
            }
        }

        return { MonthShort: 'Unk', MonthIndex: -1 };
    };

    const sanitizeSalesRow = (row, type, targetGroupSet) => {
        if (!row || typeof row !== 'object') return null;

        const rawMonth = String(row['Month'] || '').trim();
        const rawProductName = String(
            row['Product Name'] || row['Product Name_1'] || row['NS Name'] || ''
        ).trim();

        if (!rawMonth || !rawProductName) return null;

        const rawGrp = row['Product Group'] || row['ProductGroup'];
        const groupName = rawGrp ? String(rawGrp).toUpperCase().trim() : 'UNKNOWN';
        const isAllowed = targetGroupSet instanceof Set
            ? targetGroupSet.has(groupName)
            : Array.isArray(targetGroupSet) && targetGroupSet.includes(groupName);
        if (!isAllowed) return null;

        const { MonthShort, MonthIndex } = parseMonthInfo(rawMonth);
        if (MonthIndex < 1 || MonthIndex > 12) return null;

        const rawCost = row['Cost'] ?? row['COGS'] ?? row['Standard Cost'] ?? row['Total Cost'] ?? row['Standard Price'];
        const costVal = cleanCurrency(rawCost);
        const hasCost = rawCost !== null && rawCost !== undefined && String(rawCost).trim() !== '' && String(rawCost).trim() !== '-' && costVal > 0;

        return {
            Month: rawMonth,
            MonthShort,
            MonthIndex,
            ProductGroup: groupName,
            Channel: normalizeText(row['Channel'], 'channel'),
            SubChannel: normalizeText(row['Sub-channel'] || row['Sub-Channel'], 'channel'),
            SoldToParty: normalizeText(row['Sold-to party'] || row['Sold-To Party'], 'customer'),
            MaterialNumber: sanitizeString(row['Material Number'] || row['Material Number_1'] || row['NS Number']),
            ProductName: normalizeText(rawProductName, 'product'),
            SubProductGroup: normalizeText(row['Sub-product group'] || row['Sub-Product Group'], 'subgroup'),
            GroupSKU: normalizeText(row['Group SKU'] || row['Sub-product group'] || row['Sub-Product Group'], 'sku'),
            NetPrice: cleanCurrency(row['Net Price']),
            Cost: costVal,
            HasCost: hasCost,
            Quantity: cleanCurrency(row['Quantity'] || row['Qty']),
            BaseUnit: sanitizeString(row['Base Unit'] || row['BaseUnit'] || row['UOM'], 'PC').toUpperCase(),
            Year: type === 's25' ? '2025' : '2026'
        };
    };

    const sanitizeBudgetRow = (row, type, targetGroupSet) => {
        if (!row || typeof row !== 'object') return null;
        const rawGrp = row['Product Group'] || row['ProductGroup'];
        const groupName = rawGrp ? String(rawGrp).toUpperCase().trim() : 'UNKNOWN';
        const isAllowed = targetGroupSet instanceof Set
            ? targetGroupSet.has(groupName)
            : Array.isArray(targetGroupSet) && targetGroupSet.includes(groupName);
        if (!isAllowed) return null;

        const base = {
            ProductGroup: groupName,
            Target2026: cleanCurrency(row['Target 2026 (Plan)'] ?? row['Target 2026 (Budget)'] ?? row['Target 2026']),
            Plan2027: cleanCurrency(row['Target 2027 (Plan)'] ?? row['Target 2027 (Budget)'] ?? row['Plan 2027']),
            Forecast2026: cleanCurrency(row['L.E. 2026 (Forecast)'] ?? row['Forecast 2026'] ?? row['L.E. 2026'])
        };

        if (type === 'bCh') {
            const rawCh = sanitizeString(row['Channel']).toUpperCase();
            if (rawCh === 'TOTAL' || rawCh === 'UNKNOWN') return null;
            return { ...base, Channel: normalizeText(row['Channel'], 'channel') };
        }

        const subGroup = sanitizeString(row['Sub-product Group'] || row['Sub-Product Group']).toUpperCase();
        if (subGroup === 'TOTAL' || subGroup === 'UNKNOWN') return null;
        return { ...base, SubProductGroup: normalizeText(row['Sub-product Group'] || row['Sub-Product Group'], 'subgroup') };
    };

    const isChainBasedChannel = (channel) => {
        const upper = String(channel || '').toUpperCase();
        return upper === 'MT' || upper === 'INTER COMPANY' || upper === 'ONLINE' || upper === 'BJC';
    };

    const resolveAccountName = (row) => {
        if (!row) return 'Unknown';
        const upperCh = String(row.Channel || '').toUpperCase();
        if (upperCh === 'MT' || upperCh === 'ONLINE') {
            return row.SubChannel || 'Unknown';
        }
        return row.SoldToParty || 'Unknown';
    };

    const getImgFilename = (groupName, ext = 'png') => {
        const slug = String(groupName || '').toLowerCase().replace(/&/g, '');
        return `image/${slug}.${ext}`;
    };

    const getParetoTopItems = (dataObj, maxItems = 5, threshold = 0.8) => {
        if (!dataObj) return [];
        const entries = Object.entries(dataObj).filter((e) => e[1] > 0).sort((a, b) => b[1] - a[1]);
        const total = entries.reduce((sum, [, val]) => sum + val, 0);
        if (total <= 0) return [];

        let cumulative = 0;
        const result = [];
        for (let i = 0; i < entries.length; i++) {
            const pct = ((entries[i][1] / total) * 100).toFixed(1);
            result.push({ name: entries[i][0], pct });
            cumulative += entries[i][1];
            if (cumulative / total >= threshold || result.length >= maxItems) break;
        }
        return result;
    };

    const computeNiceYAxisTicks = (maxVal, defaultMax = 5000000) => {
        if (!maxVal || maxVal <= 0 || !Number.isFinite(maxVal)) return [0, defaultMax];
        const targetMax = maxVal * 1.15;
        const roughStep = targetMax / 4;
        const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep || 1)));
        const normalized = roughStep / magnitude;
        const niceNorm = normalized <= 1 ? 1 : (normalized <= 2 ? 2 : (normalized <= 2.5 ? 2.5 : (normalized <= 5 ? 5 : 10)));
        const step = niceNorm * magnitude;
        const maxTick = Math.ceil(targetMax / step) * step;
        const ticks = [];
        for (let current = 0; current <= maxTick + step * 0.1; current += step) {
            ticks.push(current);
        }
        return ticks;
    };

    const copyTextToClipboard = async (text) => {
        if (!text) return false;
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch (_) {
                // Fall through to legacy textarea copy
            }
        }
        if (typeof document === 'undefined') return false;
        const textArea = document.createElement('textarea');
        textArea.value = text;
        textArea.setAttribute('readonly', '');
        textArea.style.position = 'fixed';
        textArea.style.left = '-999999px';
        document.body.appendChild(textArea);
        textArea.select();
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch (_) {
            ok = false;
        } finally {
            textArea.remove();
        }
        return ok;
    };

    // Defensive CSV String Builder & UTF-8 BOM Exporter (Thai Excel safe + formula-injection safe)
    const escapeCSVCell = (rawVal) => {
        if (rawVal === null || rawVal === undefined) return '';
        if (typeof rawVal === 'number') {
            return Number.isFinite(rawVal) ? String(rawVal) : '';
        }
        let str = String(rawVal);
        // Prevent spreadsheet formula injection on string cells starting with =, +, -, @
        if (/^[=+\-@]/.test(str) && !/^-[0-9]/.test(str)) {
            str = `'${str}`;
        }
        if (/[",\r\n]/.test(str)) {
            return `"${str.replace(/"/g, '""')}"`;
        }
        return str;
    };

    const buildCSVContent = (columns, rows) => {
        const cols = columns || [];
        const headerLine = cols.map((c) => escapeCSVCell(c.label)).join(',');
        const bodyLines = (rows || []).map((row, idx) =>
            cols.map((c) => {
                const val = typeof c.accessor === 'function' ? c.accessor(row, idx) : row[c.key];
                return escapeCSVCell(val);
            }).join(',')
        );
        return '\uFEFF' + [headerLine, ...bodyLines].join('\r\n');
    };

    const exportRowsToCSV = (filename, columns, rows) => {
        if (!rows || rows.length === 0) return false;
        const csvContent = buildCSVContent(columns, rows);
        if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
            return csvContent;
        }
        const safeName = String(filename || 'export.csv').replace(/[^a-zA-Z0-9._-]/g, '_');
        const finalName = safeName.endsWith('.csv') ? safeName : `${safeName}.csv`;
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', finalName);
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return true;
    };

    // Shareable URL Query State Parser & Synchronizer
    const VALID_URL_TABS = new Set(['Overview', 'Core', 'Distribution', 'Innovation']);

    const parseUrlViewState = (searchStr) => {
        const rawSearch = typeof searchStr === 'string'
            ? searchStr
            : (typeof window !== 'undefined' && window.location ? window.location.search : '');
        const defaults = {
            activeTab: 'Overview',
            selectedGroups: ['ALL'],
            filterSubProduct: 'All',
            filterChannel: 'All',
            filterSubChannel: 'All',
            filterMonth: [...MONTHS_LIST],
            excludeReturns: false
        };
        if (!rawSearch) return defaults;

        try {
            const params = new URLSearchParams(rawSearch);
            const tab = params.get('tab');
            if (tab && VALID_URL_TABS.has(tab)) defaults.activeTab = tab;

            const grpParam = params.get('groups');
            if (grpParam && grpParam !== 'ALL') {
                const validGrps = grpParam
                    .split(',')
                    .map((g) => g.trim().toUpperCase())
                    .filter((g) => GROUP_ORDER.includes(g));
                if (validGrps.length > 0 && validGrps.length < GROUP_ORDER.length) {
                    validGrps.sort((a, b) => GROUP_ORDER.indexOf(a) - GROUP_ORDER.indexOf(b));
                    defaults.selectedGroups = validGrps;
                }
            }

            const sub = params.get('sub');
            if (sub && sub.trim()) defaults.filterSubProduct = sub.trim();

            const ch = params.get('ch');
            if (ch && ch.trim()) defaults.filterChannel = ch.trim();

            const subCh = params.get('subCh');
            if (subCh && subCh.trim()) defaults.filterSubChannel = subCh.trim();

            const mParam = params.get('months');
            if (mParam) {
                if (mParam === 'NONE') {
                    defaults.filterMonth = [];
                } else {
                    const validMonths = mParam
                        .split(',')
                        .map((m) => m.trim())
                        .filter((m) => MONTHS_LIST.includes(m));
                    if (validMonths.length > 0 && validMonths.length < MONTHS_LIST.length) {
                        defaults.filterMonth = MONTHS_LIST.filter((m) => validMonths.includes(m));
                    }
                }
            }

            if (params.get('exclRet') === '1') {
                defaults.excludeReturns = true;
            }
        } catch (_) {
            // Ignore malformed URL query strings
        }
        return defaults;
    };

    const buildViewQueryString = (state) => {
        if (!state) return '';
        const params = new URLSearchParams();
        if (state.activeTab && state.activeTab !== 'Overview' && VALID_URL_TABS.has(state.activeTab)) {
            params.set('tab', state.activeTab);
        }
        if (Array.isArray(state.selectedGroups) && !state.selectedGroups.includes('ALL') && state.selectedGroups.length > 0) {
            params.set('groups', state.selectedGroups.join(','));
        }
        if (state.filterSubProduct && state.filterSubProduct !== 'All') {
            params.set('sub', state.filterSubProduct);
        }
        if (state.filterChannel && state.filterChannel !== 'All') {
            params.set('ch', state.filterChannel);
        }
        if (state.filterSubChannel && state.filterSubChannel !== 'All') {
            params.set('subCh', state.filterSubChannel);
        }
        if (Array.isArray(state.filterMonth) && state.filterMonth.length < MONTHS_LIST.length) {
            params.set('months', state.filterMonth.length === 0 ? 'NONE' : state.filterMonth.join(','));
        }
        if (state.excludeReturns) {
            params.set('exclRet', '1');
        }
        const qs = params.toString();
        return qs ? `?${qs}` : '';
    };

    const syncUrlViewState = (state) => {
        if (typeof window === 'undefined' || !window.history || typeof window.history.replaceState !== 'function') {
            return;
        }
        try {
            const qs = buildViewQueryString(state);
            const nextUrl = `${window.location.pathname}${qs}${window.location.hash || ''}`;
            if (`${window.location.pathname}${window.location.search}${window.location.hash || ''}` !== nextUrl) {
                window.history.replaceState(null, '', nextUrl);
            }
        } catch (_) {
            // Safely ignore sandboxed iframe history restrictions
        }
    };

    // Defensive IndexedDB Snapshot Cache for Stale-While-Revalidate instant startup (timeout & blocked safe for mobile WebViews)
    const openCacheDB = (timeoutMs = IDB_TIMEOUT_MS) => new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            reject(new Error('IndexedDB unavailable'));
            return;
        }
        let settled = false;
        let timerId = null;
        const done = (fn, val) => {
            if (settled) return;
            settled = true;
            if (timerId !== null) clearTimeout(timerId);
            fn(val);
        };
        timerId = setTimeout(() => done(reject, new Error('IndexedDB open timeout')), timeoutMs);
        try {
            const req = indexedDB.open(CACHE_DB_NAME, 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
                    db.createObjectStore(CACHE_STORE_NAME);
                }
            };
            req.onblocked = () => done(reject, new Error('IndexedDB open blocked'));
            req.onsuccess = () => {
                if (settled) {
                    try { req.result.close(); } catch (_) {}
                    return;
                }
                done(resolve, req.result);
            };
            req.onerror = () => done(reject, req.error || new Error('IndexedDB open error'));
        } catch (err) {
            done(reject, err);
        }
    });

    const loadCachedDataset = async () => {
        let db = null;
        try {
            db = await openCacheDB(IDB_TIMEOUT_MS);
            return await new Promise((resolve) => {
                let settled = false;
                let timerId = null;
                const finish = (val) => {
                    if (settled) return;
                    settled = true;
                    if (timerId !== null) clearTimeout(timerId);
                    resolve(val);
                };
                timerId = setTimeout(() => finish(null), IDB_TIMEOUT_MS);
                const tx = db.transaction(CACHE_STORE_NAME, 'readonly');
                const store = tx.objectStore(CACHE_STORE_NAME);
                const req = store.get(CACHE_KEY);
                req.onsuccess = () => {
                    const val = req.result;
                    if (val && Array.isArray(val.salesData) && val.salesData.length > 0) {
                        finish(val);
                    } else {
                        finish(null);
                    }
                };
                req.onerror = () => finish(null);
                tx.onabort = () => finish(null);
            });
        } catch (_) {
            return null;
        } finally {
            if (db) {
                try { db.close(); } catch (_) {}
            }
        }
    };

    const saveCachedDataset = async (payload) => {
        let db = null;
        try {
            db = await openCacheDB(IDB_TIMEOUT_MS);
            return await new Promise((resolve) => {
                let settled = false;
                let timerId = null;
                const finish = (ok) => {
                    if (settled) return;
                    settled = true;
                    if (timerId !== null) clearTimeout(timerId);
                    resolve(ok);
                };
                timerId = setTimeout(() => finish(false), 8000);
                const tx = db.transaction(CACHE_STORE_NAME, 'readwrite');
                const store = tx.objectStore(CACHE_STORE_NAME);
                if (Array.isArray(LEGACY_CACHE_KEYS)) {
                    for (let i = 0; i < LEGACY_CACHE_KEYS.length; i++) {
                        try { store.delete(LEGACY_CACHE_KEYS[i]); } catch (_) {}
                    }
                }
                store.put(payload, CACHE_KEY);
                tx.oncomplete = () => finish(true);
                tx.onerror = () => finish(false);
                tx.onabort = () => finish(false);
            });
        } catch (_) {
            return false;
        } finally {
            if (db) {
                try { db.close(); } catch (_) {}
            }
        }
    };

    const formatSyncTimestamp = (ts) => {
        if (!ts) return null;
        try {
            const d = new Date(ts);
            if (Number.isNaN(d.getTime())) return null;
            const day = d.getDate();
            const mon = MONTHS_LIST[d.getMonth()] || '';
            const hh = String(d.getHours()).padStart(2, '0');
            const mm = String(d.getMinutes()).padStart(2, '0');
            return `${day} ${mon}, ${hh}:${mm}`;
        } catch (_) {
            return null;
        }
    };

    // Pure-JS SHA-256 fallback when Web Crypto SubtleCrypto is unavailable
    const sha256FallbackHex = (ascii) => {
        const rightRotate = (value, amount) => (value >>> amount) | (value << (32 - amount));
        const mathPow = Math.pow;
        const maxWord = mathPow(2, 32);
        let result = '';
        const words = [];
        const asciiBitLength = ascii.length * 8;

        let hash = [];
        const k = [];
        let primeCounter = 0;
        const isComposite = {};
        for (let candidate = 2; primeCounter < 64; candidate++) {
            if (!isComposite[candidate]) {
                for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
                hash[primeCounter] = (mathPow(candidate, 0.5) * maxWord) | 0;
                k[primeCounter++] = (mathPow(candidate, 1 / 3) * maxWord) | 0;
            }
        }

        ascii += '\x80';
        while ((ascii.length % 64) - 56) ascii += '\x00';
        for (let i = 0; i < ascii.length; i++) {
            const j = ascii.charCodeAt(i);
            words[i >> 2] |= j << (((3 - i) % 4) * 8);
        }
        words[words.length] = (asciiBitLength / maxWord) | 0;
        words[words.length] = asciiBitLength;

        for (let j = 0; j < words.length;) {
            const w = words.slice(j, (j += 16));
            const oldHash = hash.slice(0);

            for (let i = 0; i < 64; i++) {
                const w15 = w[i - 15], w2 = w[i - 2];
                const a = hash[0], e = hash[4];
                const temp1 =
                    hash[7] +
                    (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
                    ((e & hash[5]) ^ (~e & hash[6])) +
                    k[i] +
                    (w[i] = i < 16 ? w[i] : (
                        w[i - 16] +
                        (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
                        w[i - 7] +
                        (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
                    ) | 0);
                const temp2 =
                    (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) +
                    ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));

                hash = [(temp1 + temp2) | 0].concat(hash);
                hash[4] = (hash[4] + temp1) | 0;
                hash.pop();
            }

            for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
        }

        for (let i = 0; i < 8; i++) {
            for (let j = 3; j + 1; j--) {
                const b = (hash[i] >> (j * 8)) & 255;
                result += (b < 16 ? '0' : '') + b.toString(16);
            }
        }
        return result;
    };

    const sha256Hex = async (input) => {
        const str = String(input ?? '');
        if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
            try {
                const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
                return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
            } catch (_) {
                return sha256FallbackHex(str);
            }
        }
        return sha256FallbackHex(str);
    };

    const verifyVolumePin = async (pinInput) => {
        const digest = await sha256Hex(String(pinInput || '').trim());
        return digest === VOLUME_PIN_SHA256;
    };

    const requestCache = new Map();
    const clearRequestCache = () => requestCache.clear();

    const fetchWithTimeout = async (url, timeoutMs = FETCH_TIMEOUT_MS) => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timerId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
            const response = await fetch(url, controller ? { signal: controller.signal, cache: 'no-store' } : { cache: 'no-store' });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
            }
            return await response.text();
        } finally {
            if (timerId !== null) clearTimeout(timerId);
        }
    };

    const parseCSVText = (csvText) => {
        const trimmed = String(csvText || '').trimStart();
        if (!trimmed) throw new Error('Empty CSV response');
        if (/^(<!doctype\s+html|<html\b)/i.test(trimmed)) {
            throw new Error('Received HTML error page instead of CSV');
        }
        if (!root.Papa || typeof root.Papa.parse !== 'function') {
            throw new Error('PapaParse library is not loaded');
        }
        return new Promise((resolve, reject) => {
            root.Papa.parse(csvText, {
                header: true,
                skipEmptyLines: true,
                complete: (results) => {
                    if (!results || !Array.isArray(results.data)) {
                        reject(new Error('Malformed CSV parse output'));
                        return;
                    }
                    if (results.data.length === 0 && Array.isArray(results.errors) && results.errors.length > 0) {
                        reject(new Error(`CSV parse error: ${results.errors[0].message || 'Unknown'}`));
                        return;
                    }
                    resolve(results.data);
                },
                error: (err) => reject(err)
            });
        });
    };

    const fetchCSV = async (url) => {
        if (!url) return null;
        if (requestCache.has(url)) return requestCache.get(url);

        const fetchPromise = (async () => {
            let retries = 3;
            let lastError;
            while (retries > 0) {
                try {
                    const csvText = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
                    await new Promise((r) => setTimeout(r, 0));
                    return await parseCSVText(csvText);
                } catch (error) {
                    lastError = error;
                    retries--;
                    if (retries > 0) {
                        await new Promise((r) => setTimeout(r, 600 * (4 - retries)));
                    }
                }
            }
            throw lastError;
        })();

        requestCache.set(url, fetchPromise);
        return fetchPromise;
    };

    const processRowsInChunks = async (rawData, processorFn, chunkSize = 2500) => {
        const len = rawData.length;
        for (let i = 0; i < len; i += chunkSize) {
            const end = Math.min(i + chunkSize, len);
            for (let j = i; j < end; j++) {
                processorFn(rawData[j]);
            }
            if (end < len) {
                await new Promise((r) => setTimeout(r, 0));
            }
        }
    };

    // Streaming RFC-4180 CSV Parser & Exact Lossless Monthly Rollup Helpers
    // Avoids buffering 35MB strings or 550k raw objects in RAM (prevents mobile WebKit Jetsam OOM reload loops)
    const buildHeaderIndexMap = (headerCells) => {
        const seen = Object.create(null);
        const headers = [];
        const colIdx = Object.create(null);
        for (let i = 0; i < headerCells.length; i++) {
            const raw = String(headerCells[i] ?? '').replace(/^\uFEFF/, '');
            let name = raw;
            if (seen[raw] === undefined) {
                seen[raw] = 0;
            } else {
                seen[raw] += 1;
                name = `${raw}_${seen[raw]}`;
            }
            headers.push(name);
            if (colIdx[name] === undefined) colIdx[name] = i;
            const trimmed = name.trim();
            if (trimmed && colIdx[trimmed] === undefined) colIdx[trimmed] = i;
        }
        return { headers, colIdx };
    };

    const firstDefinedCol = (colIdx, names) => {
        for (let i = 0; i < names.length; i++) {
            const idx = colIdx[names[i]];
            if (idx !== undefined) return idx;
        }
        return -1;
    };

    const createSalesColResolver = (colIdx) => ({
        iMonth: firstDefinedCol(colIdx, ['Month']),
        iGroup1: firstDefinedCol(colIdx, ['Product Group']),
        iGroup2: firstDefinedCol(colIdx, ['ProductGroup']),
        iChannel: firstDefinedCol(colIdx, ['Channel']),
        iSubChannel1: firstDefinedCol(colIdx, ['Sub-channel']),
        iSubChannel2: firstDefinedCol(colIdx, ['Sub-Channel']),
        iSoldTo1: firstDefinedCol(colIdx, ['Sold-to party']),
        iSoldTo2: firstDefinedCol(colIdx, ['Sold-To Party']),
        iProd1: firstDefinedCol(colIdx, ['Product Name']),
        iProd2: firstDefinedCol(colIdx, ['Product Name_1']),
        iProd3: firstDefinedCol(colIdx, ['NS Name']),
        iSubProd1: firstDefinedCol(colIdx, ['Sub-product group']),
        iSubProd2: firstDefinedCol(colIdx, ['Sub-Product Group']),
        iGroupSku1: firstDefinedCol(colIdx, ['Group SKU']),
        iGroupSku2: firstDefinedCol(colIdx, ['Sub-product group']),
        iGroupSku3: firstDefinedCol(colIdx, ['Sub-Product Group']),
        iNetPrice: firstDefinedCol(colIdx, ['Net Price']),
        iCostCols: ['Cost', 'COGS', 'Standard Cost', 'Total Cost', 'Standard Price']
            .map((k) => colIdx[k])
            .filter((idx) => idx !== undefined && idx >= 0),
        iQty1: firstDefinedCol(colIdx, ['Quantity']),
        iQty2: firstDefinedCol(colIdx, ['Qty']),
        iUnit1: firstDefinedCol(colIdx, ['Base Unit']),
        iUnit2: firstDefinedCol(colIdx, ['BaseUnit']),
        iUnit3: firstDefinedCol(colIdx, ['UOM'])
    });

    const addSalesColsToRollup = (rollupMap, cols, r, type, targetGroupSet) => {
        if (!cols || cols.length === 0) return;

        const rawMonth = String((r.iMonth >= 0 ? cols[r.iMonth] : '') || '').trim();
        const rawProductName = String(
            (r.iProd1 >= 0 && cols[r.iProd1]) ||
            (r.iProd2 >= 0 && cols[r.iProd2]) ||
            (r.iProd3 >= 0 && cols[r.iProd3]) ||
            ''
        ).trim();
        if (!rawMonth || !rawProductName) return;

        const rawGrp = (r.iGroup1 >= 0 && cols[r.iGroup1]) || (r.iGroup2 >= 0 && cols[r.iGroup2]);
        const groupName = rawGrp ? String(rawGrp).toUpperCase().trim() : 'UNKNOWN';
        const isAllowed = targetGroupSet instanceof Set
            ? targetGroupSet.has(groupName)
            : Array.isArray(targetGroupSet) && targetGroupSet.includes(groupName);
        if (!isAllowed) return;

        const { MonthShort, MonthIndex } = parseMonthInfo(rawMonth);
        if (MonthIndex < 1 || MonthIndex > 12) return;

        // Match `row['Cost'] ?? row['COGS'] ?? ...`: pick first column index whose value is defined (not undefined/null)
        let rawCost;
        for (let k = 0; k < r.iCostCols.length; k++) {
            const cIdx = r.iCostCols[k];
            if (cols[cIdx] !== undefined && cols[cIdx] !== null) {
                rawCost = cols[cIdx];
                break;
            }
        }
        const costVal = cleanCurrency(rawCost);
        const hasCost = rawCost !== null && rawCost !== undefined && String(rawCost).trim() !== '' && String(rawCost).trim() !== '-' && costVal > 0;

        const netPrice = cleanCurrency(r.iNetPrice >= 0 ? cols[r.iNetPrice] : 0);
        const rawQty = (r.iQty1 >= 0 && cols[r.iQty1]) || (r.iQty2 >= 0 && cols[r.iQty2]);
        const qty = cleanCurrency(rawQty);

        const channel = normalizeText(r.iChannel >= 0 ? cols[r.iChannel] : undefined, 'channel');
        const subChannel = normalizeText(
            (r.iSubChannel1 >= 0 && cols[r.iSubChannel1]) || (r.iSubChannel2 >= 0 && cols[r.iSubChannel2]),
            'channel'
        );
        const soldTo = normalizeText(
            (r.iSoldTo1 >= 0 && cols[r.iSoldTo1]) || (r.iSoldTo2 >= 0 && cols[r.iSoldTo2]),
            'customer'
        );
        const productName = normalizeText(rawProductName, 'product');
        const subProduct = normalizeText(
            (r.iSubProd1 >= 0 && cols[r.iSubProd1]) || (r.iSubProd2 >= 0 && cols[r.iSubProd2]),
            'subgroup'
        );
        const groupSku = normalizeText(
            (r.iGroupSku1 >= 0 && cols[r.iGroupSku1]) ||
            (r.iGroupSku2 >= 0 && cols[r.iGroupSku2]) ||
            (r.iGroupSku3 >= 0 && cols[r.iGroupSku3]),
            'sku'
        );
        const baseUnit = sanitizeString(
            (r.iUnit1 >= 0 && cols[r.iUnit1]) ||
            (r.iUnit2 >= 0 && cols[r.iUnit2]) ||
            (r.iUnit3 >= 0 && cols[r.iUnit3]),
            'PC'
        ).toUpperCase();
        const year = type === 's25' ? '2025' : '2026';

        // Preserve sign, cost availability, and quantity availability flags so all downstream
        // profitability, return rate, gross sales, and ASP calculations remain 100% identical.
        const signBucket = netPrice < 0 ? 'R' : (netPrice > 0 ? 'P' : 'Z');
        const costFlag = hasCost ? '1' : '0';
        const qtyFlag = qty > 0 ? '1' : '0';
        const key = `${year}\x1f${MonthIndex}\x1f${groupName}\x1f${channel}\x1f${subChannel}\x1f${soldTo}\x1f${productName}\x1f${subProduct}\x1f${groupSku}\x1f${baseUnit}\x1f${signBucket}\x1f${costFlag}\x1f${qtyFlag}`;

        const existing = rollupMap.get(key);
        if (existing) {
            existing.NetPrice += netPrice;
            existing.Cost += costVal;
            existing.Quantity += qty;
            return;
        }

        rollupMap.set(key, {
            MonthShort,
            MonthIndex,
            ProductGroup: groupName,
            Channel: channel,
            SubChannel: subChannel,
            SoldToParty: soldTo,
            ProductName: productName,
            SubProductGroup: subProduct,
            GroupSKU: groupSku,
            NetPrice: netPrice,
            Cost: costVal,
            HasCost: hasCost,
            Quantity: qty,
            BaseUnit: baseUnit,
            Year: year
        });
    };

    const sanitizeBudgetRowFromCols = (cols, colIdx, type, targetGroupSet) => {
        if (!cols || cols.length === 0) return null;
        const iGrp1 = firstDefinedCol(colIdx, ['Product Group']);
        const iGrp2 = firstDefinedCol(colIdx, ['ProductGroup']);
        const rawGrp = (iGrp1 >= 0 && cols[iGrp1]) || (iGrp2 >= 0 && cols[iGrp2]);
        const groupName = rawGrp ? String(rawGrp).toUpperCase().trim() : 'UNKNOWN';
        const isAllowed = targetGroupSet instanceof Set
            ? targetGroupSet.has(groupName)
            : Array.isArray(targetGroupSet) && targetGroupSet.includes(groupName);
        if (!isAllowed) return null;

        const firstNonNullVal = (names) => {
            for (let k = 0; k < names.length; k++) {
                const idx = colIdx[names[k]];
                if (idx !== undefined && cols[idx] !== undefined && cols[idx] !== null) {
                    return cols[idx];
                }
            }
            return undefined;
        };

        const base = {
            ProductGroup: groupName,
            Target2026: cleanCurrency(firstNonNullVal(['Target 2026 (Plan)', 'Target 2026 (Budget)', 'Target 2026'])),
            Plan2027: cleanCurrency(firstNonNullVal(['Target 2027 (Plan)', 'Target 2027 (Budget)', 'Plan 2027'])),
            Forecast2026: cleanCurrency(firstNonNullVal(['L.E. 2026 (Forecast)', 'Forecast 2026', 'L.E. 2026']))
        };

        if (type === 'bCh') {
            const iCh = firstDefinedCol(colIdx, ['Channel']);
            const rawChVal = iCh >= 0 ? cols[iCh] : undefined;
            const rawCh = sanitizeString(rawChVal).toUpperCase();
            if (rawCh === 'TOTAL' || rawCh === 'UNKNOWN') return null;
            return { ...base, Channel: normalizeText(rawChVal, 'channel') };
        }

        const iSub1 = firstDefinedCol(colIdx, ['Sub-product Group']);
        const iSub2 = firstDefinedCol(colIdx, ['Sub-Product Group']);
        const rawSubVal = (iSub1 >= 0 && cols[iSub1]) || (iSub2 >= 0 && cols[iSub2]);
        const subGroup = sanitizeString(rawSubVal).toUpperCase();
        if (subGroup === 'TOTAL' || subGroup === 'UNKNOWN') return null;
        return { ...base, SubProductGroup: normalizeText(rawSubVal, 'subgroup') };
    };

    const streamFetchCSVRows = async (url, { onHeader, onRow } = {}, options = {}) => {
        if (!url) throw new Error('Missing CSV URL');
        const initTimeoutMs = options.timeoutMs || FETCH_TIMEOUT_MS;
        const stallTimeoutMs = options.stallTimeoutMs || STREAM_STALL_TIMEOUT_MS;
        const maxRetries = options.retries ?? 3;
        const yieldEvery = options.yieldEvery || 2000;

        let attempt = 0;
        let lastError = null;

        while (attempt < maxRetries) {
            attempt++;
            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            let timerId = null;
            const armTimer = (ms) => {
                if (!controller) return;
                if (timerId !== null) clearTimeout(timerId);
                timerId = setTimeout(() => controller.abort(), ms);
            };
            const clearTimer = () => {
                if (timerId !== null) {
                    clearTimeout(timerId);
                    timerId = null;
                }
            };

            try {
                armTimer(initTimeoutMs);
                const response = await fetch(
                    url,
                    controller ? { signal: controller.signal, cache: 'no-store' } : { cache: 'no-store' }
                );
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
                }

                let inQuotes = false;
                let pendingQuote = false;
                let pendingCR = false;
                let field = '';
                let row = [];
                let headers = null;
                let colIdx = null;
                let checkedHtml = false;
                let firstChunkBuf = '';
                let rowCount = 0;
                let rowsSinceYield = 0;

                const emitRow = (cells) => {
                    if (cells.length === 1 && cells[0].trim() === '') return;
                    if (headers === null) {
                        const parsed = buildHeaderIndexMap(cells);
                        headers = parsed.headers;
                        colIdx = parsed.colIdx;
                        if (typeof onHeader === 'function') onHeader(colIdx, headers);
                    } else {
                        rowCount++;
                        rowsSinceYield++;
                        if (typeof onRow === 'function') onRow(cells, colIdx);
                    }
                };

                const processTextChunk = async (chunk) => {
                    if (!chunk) return;
                    if (!checkedHtml) {
                        firstChunkBuf += chunk;
                        const trimmedLead = firstChunkBuf.replace(/^\uFEFF/, '').trimStart();
                        if (trimmedLead.length >= 15 || trimmedLead.indexOf('\n') !== -1) {
                            checkedHtml = true;
                            if (/^(<!doctype\s+html|<html\b)/i.test(trimmedLead)) {
                                throw new Error('Received HTML error page instead of CSV');
                            }
                            firstChunkBuf = '';
                        }
                    }

                    const len = chunk.length;
                    for (let i = 0; i < len; i++) {
                        const ch = chunk.charAt(i);

                        if (pendingCR) {
                            pendingCR = false;
                            if (ch === '\n') continue;
                        }

                        if (pendingQuote) {
                            pendingQuote = false;
                            if (ch === '"') {
                                field += '"';
                                continue;
                            }
                            inQuotes = false;
                        }

                        if (inQuotes) {
                            if (ch === '"') {
                                pendingQuote = true;
                            } else {
                                field += ch;
                            }
                        } else if (ch === '"' && field.length === 0) {
                            inQuotes = true;
                        } else if (ch === ',') {
                            row.push(field);
                            field = '';
                        } else if (ch === '\r' || ch === '\n') {
                            row.push(field);
                            field = '';
                            emitRow(row);
                            row = [];
                            if (ch === '\r') pendingCR = true;
                            if (rowsSinceYield >= yieldEvery) {
                                rowsSinceYield = 0;
                                await new Promise((r) => setTimeout(r, 0));
                            }
                        } else {
                            field += ch;
                        }
                    }
                };

                if (response.body && typeof response.body.getReader === 'function' && typeof TextDecoder !== 'undefined') {
                    const reader = response.body.getReader();
                    const decoder = new TextDecoder('utf-8');
                    try {
                        while (true) {
                            armTimer(stallTimeoutMs);
                            const { value, done } = await reader.read();
                            if (done) break;
                            if (value && value.byteLength > 0) {
                                const textChunk = decoder.decode(value, { stream: true });
                                await processTextChunk(textChunk);
                            }
                        }
                        const tail = decoder.decode();
                        if (tail) await processTextChunk(tail);
                    } finally {
                        try { reader.releaseLock(); } catch (_) {}
                    }
                } else {
                    armTimer(initTimeoutMs);
                    const fullText = await response.text();
                    const sliceSize = 65536;
                    for (let pos = 0; pos < fullText.length; pos += sliceSize) {
                        await processTextChunk(fullText.slice(pos, pos + sliceSize));
                    }
                }

                if (pendingQuote) {
                    pendingQuote = false;
                    inQuotes = false;
                }
                if (!checkedHtml && firstChunkBuf) {
                    const trimmedLead = firstChunkBuf.replace(/^\uFEFF/, '').trimStart();
                    if (/^(<!doctype\s+html|<html\b)/i.test(trimmedLead)) {
                        throw new Error('Received HTML error page instead of CSV');
                    }
                }
                if (field.length > 0 || row.length > 0) {
                    row.push(field);
                    emitRow(row);
                }

                clearTimer();
                if (headers === null) {
                    throw new Error('Empty CSV response');
                }
                return { headers, rowCount };
            } catch (error) {
                clearTimer();
                lastError = error;
                if (attempt < maxRetries) {
                    await new Promise((r) => setTimeout(r, 700 * attempt));
                }
            }
        }

        throw lastError || new Error('CSV stream fetch failed');
    };

    const runWithConcurrency = async (taskFns, concurrency = 3) => {
        const results = new Array(taskFns.length);
        let nextIndex = 0;

        const worker = async () => {
            while (nextIndex < taskFns.length) {
                const current = nextIndex++;
                results[current] = await taskFns[current]();
            }
        };

        const workers = Array.from({ length: Math.min(concurrency, taskFns.length) }, () => worker());
        await Promise.all(workers);
        return results;
    };

    NPD.utils = {
        isMobileDevice,
        normalizeText,
        clearNormalizeCache,
        cleanCurrency,
        sanitizeString,
        parseMonthInfo,
        sanitizeSalesRow,
        sanitizeBudgetRow,
        buildHeaderIndexMap,
        createSalesColResolver,
        addSalesColsToRollup,
        sanitizeBudgetRowFromCols,
        streamFetchCSVRows,
        isChainBasedChannel,
        resolveAccountName,
        getImgFilename,
        getParetoTopItems,
        computeNiceYAxisTicks,
        copyTextToClipboard,
        escapeCSVCell,
        buildCSVContent,
        exportRowsToCSV,
        parseUrlViewState,
        buildViewQueryString,
        syncUrlViewState,
        loadCachedDataset,
        saveCachedDataset,
        formatSyncTimestamp,
        sha256Hex,
        verifyVolumePin,
        parseCSVText,
        fetchCSV,
        clearRequestCache,
        processRowsInChunks,
        runWithConcurrency
    };
})(typeof globalThis !== 'undefined' ? globalThis : window);
