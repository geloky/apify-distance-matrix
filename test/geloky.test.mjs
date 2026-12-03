// node --test test/*.test.mjs : the Actor's work against a fake Geloky API, without the Apify SDK or the network.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    FREE_PLAN_PAIRS, GelokyError, MAX_LINE_PAIRS, MAX_PLACES, MAX_ROAD_PAIRS, RETRIES, plan, readLocation, readPlace, readSettings, run, toRow,
} from '../src/geloky.js';

const KNOWN = {
    '6801 Industrial Rd, Springfield, VA 22151': [38.7972, -77.1766],
    '8001 Ardwick Ardmore Rd, Landover, MD 20785': [38.9441, -76.8731],
    '1600 King St, Alexandria, VA 22314': [38.8058, -77.0553],
};

/**
 * A fake distance-matrix API, as ApifyController answers it: finds the addresses it knows, measures every pair
 * (a straight line from the points, by road 1.3 times longer), leaves pairs unavailable while `busy` says so, has no
 * road to an island, counts lookups like the server (each different address found, and each pair by road, or in a
 * straight line each origin with a pair measured), and records the calls.
 */
function fakeApi({ status = [], busy = () => false, island = 'Avalon' } = {}) {
    const calls = [];
    const fetchImpl = async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ url, method: options.method, body, secret: options.headers['X-Geloky-Apify-Secret'] });
        const code = status.length ? status.shift() : 200;
        if (code !== 200) {
            return { ok: false, status: code, headers: new Headers(), json: async () => ({}) };
        }
        const found = new Set();
        const locate = (p) => {
            if (p.latitude !== undefined) {
                return { at: [p.latitude, p.longitude] };
            }
            if (KNOWN[p.address]) {
                found.add(p.address);
                return { at: KNOWN[p.address], address: `Found: ${p.address}` };
            }
            return { at: null };
        };
        const oneList = !body.destinations;
        const origins = body.origins.map((p) => ({ ...p, ...locate(p) }));
        const destinations = oneList ? origins : body.destinations.map((p) => ({ ...p, ...locate(p) }));
        const road = body.vehicle !== 'direct';
        const callNumber = calls.length;
        const line = [];
        const length = [];
        const time = [];
        const unavailable = [];
        let byRoad = 0;
        let measuredOrigins = 0;
        origins.forEach((o, i) => {
            line[i] = [];
            length[i] = [];
            time[i] = [];
            let any = false;
            destinations.forEach((d, j) => {
                if (oneList && i === j) {
                    line[i][j] = o.at ? 0 : null;
                    length[i][j] = o.at ? 0 : null;
                    time[i][j] = o.at ? 0 : null;
                    return;
                }
                if (!o.at || !d.at) {
                    line[i][j] = length[i][j] = time[i][j] = null;
                    return;
                }
                any = true;
                const miles = Math.round(Math.hypot(o.at[0] - d.at[0], o.at[1] - d.at[1]) * 69 * 1000) / 1000;
                line[i][j] = miles;
                if (road && busy(callNumber, o, d)) {
                    unavailable.push([i, j]);
                    length[i][j] = time[i][j] = null;
                } else if (road && (o.name === island || d.name === island)) {
                    length[i][j] = time[i][j] = null;
                } else {
                    length[i][j] = road ? Math.round(miles * 1300) / 1000 : null;
                    time[i][j] = road ? Math.round(miles * 2.2 * 100) / 100 : null;
                    byRoad += road ? 1 : 0;
                }
            });
            measuredOrigins += any ? 1 : 0;
        });
        const place = (p) => ({ input: p, name: p.name, found: Boolean(p.at), latitude: p.at ? p.at[0] : null, longitude: p.at ? p.at[1] : null, ...(p.address !== undefined ? { address: p.at ? p.address : null } : {}) });
        const lookups = found.size + (road ? byRoad : measuredOrigins);
        const answer = {
            origins: origins.map(place),
            destinations: destinations.map(place),
            one_list: oneList,
            vehicle: body.vehicle,
            units: body.units,
            ...(road ? { by_road: byRoad, unavailable, road_distance: length, travel_time: time } : {}),
            straight_line: line,
            lookups,
        };
        return { ok: true, status: 200, headers: new Headers(lookups ? { 'X-Geloky-Lookups': String(lookups) } : {}), json: async () => answer };
    };
    return { calls, fetchImpl };
}

function harness({ input, freePlan = false, limit = Infinity, api = fakeApi(), secret = 's3cret' }) {
    const pushed = [];
    const charges = [];
    const warnings = [];
    const waits = [];
    let left = limit;
    const promise = run({
        input,
        secret,
        freePlan,
        charge: async (count) => {
            charges.push(count);
            left -= count;
            return { eventChargeLimitReached: left <= 0 };
        },
        chargeableLookups: () => left,
        pushData: async (rows) => { pushed.push(...rows); },
        log: { info: () => {}, warning: (m) => warnings.push(m) },
        fetchImpl: api.fetchImpl,
        base: 'https://example.test/api/apify',
        sleep: async (ms) => { waits.push(ms); },
        retryWait: 61000,
    });
    return { promise, pushed, charges, warnings, waits, api };
}

const depots = ['Springfield depot | 6801 Industrial Rd, Springfield, VA 22151', 'Landover depot | 8001 Ardwick Ardmore Rd, Landover, MD 20785'];
const stores = ['Georgetown store | 38.9044,-77.0643', 'Navy Yard store | 38.8758,-77.0002', 'Clarendon store | 38.8875,-77.0920'];
const grid = (n, from = 0) => Array.from({ length: n }, (_, i) => `${(38.8 + (from + i) * 0.001).toFixed(4)},-77.0500`);

test('readPlace, readLocation and readSettings', () => {
    assert.deepEqual(readPlace('38.9044, -77.0643'), { kind: 'point', query: '38.9044,-77.0643', latitude: 38.9044, longitude: -77.0643 });
    assert.equal(readPlace('95,200').kind, 'bad');
    assert.deepEqual(readLocation('Springfield depot | 6801 Industrial Rd, Springfield, VA'),
        { name: 'Springfield depot', place: '6801 Industrial Rd, Springfield, VA', kind: 'address', query: '6801 Industrial Rd, Springfield, VA' });
    assert.equal(readLocation('38.9044,-77.0643').name, '38.9044,-77.0643', 'a place without a name is named by itself');
    assert.deepEqual(readSettings({}), { mode: 'car', vehicle: 'auto', units: 'mi', apiUnits: 'ml' });
    assert.deepEqual(readSettings({ travelMode: 'straight', units: 'km' }), { mode: 'straight', vehicle: 'direct', units: 'km', apiUnits: 'km' });
    assert.equal(readSettings({ travelMode: 'walk' }).vehicle, 'walk');
    assert.throws(() => readSettings({ travelMode: 'truck' }), GelokyError);
});

test('plan: every pair exactly once, every call within what the API takes', () => {
    const shapes = [[2, 3, true], [5, 1000, true], [120, 30, true], [600, 600, true], [7, 9000, false], [1, 1, true], [120, null, true], [250, null, false], [2, null, true]];
    for (const [o, d, road] of shapes) {
        const blocks = plan(o, d, road);
        const seen = new Set();
        for (const b of blocks) {
            const no = b.origins[1] - b.origins[0];
            const nd = b.destinations[1] - b.destinations[0];
            const pairs = b.oneList ? no * (no - 1) : no * nd;
            assert.ok(pairs <= (road ? MAX_ROAD_PAIRS : MAX_LINE_PAIRS), `${o}x${d}: ${pairs} pairs in a call`);
            assert.ok((b.oneList ? no : no + nd) <= MAX_PLACES, `${o}x${d}: ${no + nd} places in a call`);
            assert.equal(b.oneList, d === null && b.origins[0] === b.destinations[0]);
            for (let i = b.origins[0]; i < b.origins[1]; i++) {
                for (let j = b.destinations[0]; j < b.destinations[1]; j++) {
                    if (d === null && i === j) {
                        continue;
                    }
                    assert.ok(!seen.has(`${i}:${j}`), `${o}x${d}: pair ${i}:${j} twice`);
                    seen.add(`${i}:${j}`);
                }
            }
        }
        assert.equal(seen.size, d === null ? o * (o - 1) : o * d, `${o}x${d}: every pair`);
    }
    assert.equal(plan(2, 3, true).length, 1);
    assert.deepEqual(plan(5, 1000, true).map((b) => b.destinations), [[0, 495], [495, 990], [990, 1000]], 'a few origins go with as many destinations as fit');
    assert.equal(plan(120, null, true).length, 9, 'one list of 120: blocks of 50, each with each');
});

test('toRow: by road, busy, no road, a straight line, not found, no place', () => {
    const settings = readSettings({});
    const o = { name: 'A', kind: 'address', query: 'a', latitude: 1, longitude: 2, found: 'A found' };
    const d = { name: 'B', kind: 'point', query: '3,4', latitude: 3, longitude: 4 };
    const row = toRow(o, d, { line: 1, length: 1.5, time: 3, busy: false }, settings);
    assert.deepEqual([row.distance, row.minutes, row.straight_line, row.by_road, row.origin_found_as, row.destination_found_as, 'note' in row],
        [1.5, 3, 1, true, 'A found', '3,4', false]);
    assert.match(toRow(o, d, { line: 1, length: null, time: null, busy: true }, settings).note, /Routing was busy/);
    assert.match(toRow(o, d, { line: 1, length: null, time: null, busy: false }, settings).note, /No road leads/);
    const straight = toRow(o, d, { line: 1, length: null, time: null, busy: false }, readSettings({ travelMode: 'straight' }));
    assert.deepEqual([straight.distance, straight.minutes, straight.by_road, 'note' in straight], [1, null, false, false]);
    assert.equal(toRow({ ...o, missing: true }, d, null, settings).error, 'The origin was not found.');
    assert.match(toRow(o, { name: '95,200', kind: 'bad' }, null, settings).error, /^The destination is not a point/);
});

test('run: two depots as addresses by three stores as points, in one call, charged what it counted', async () => {
    const h = harness({ input: { origins: depots, destinations: stores } });
    const result = await h.promise;
    assert.equal(h.api.calls.length, 1);
    const call = h.api.calls[0];
    assert.equal(call.url, 'https://example.test/api/apify/distance-matrix');
    assert.equal(call.method, 'POST');
    assert.equal(call.secret, 's3cret');
    assert.deepEqual(call.body.origins[0], { name: 'Springfield depot', address: '6801 Industrial Rd, Springfield, VA 22151' });
    assert.deepEqual(call.body.destinations[2], { name: 'Clarendon store', latitude: 38.8875, longitude: -77.092 });
    assert.deepEqual([call.body.vehicle, call.body.units], ['auto', 'ml']);
    assert.deepEqual(h.charges, [6 + 2], '6 pairs by road and 2 addresses');
    assert.deepEqual(h.pushed.map((r) => `${r.origin} > ${r.destination}`), [
        'Springfield depot > Georgetown store', 'Springfield depot > Navy Yard store', 'Springfield depot > Clarendon store',
        'Landover depot > Georgetown store', 'Landover depot > Navy Yard store', 'Landover depot > Clarendon store',
    ]);
    assert.equal(h.pushed[0].origin_found_as, 'Found: 6801 Industrial Rd, Springfield, VA 22151');
    assert.equal(h.pushed[0].by_road, true);
    assert.ok(h.pushed[0].distance > h.pushed[0].straight_line);
    assert.deepEqual([result.pairs, result.byRoad, result.rows, result.lookups, result.stopped], [6, 6, 6, 8, '']);
});

test('run: a long list of destinations goes in calls of up to 495, the origins\' addresses found once', async () => {
    const h = harness({ input: { origins: [...depots, 'Old Town | 1600 King St, Alexandria, VA 22314'], destinations: grid(600) } });
    const result = await h.promise;
    assert.equal(h.api.calls.length, 2);
    const [first, second] = h.api.calls;
    assert.deepEqual([first.body.origins.length, first.body.destinations.length, second.body.destinations.length], [3, 497, 103]);
    assert.ok('address' in first.body.origins[0]);
    assert.deepEqual(second.body.origins[0], { name: 'Springfield depot', latitude: 38.7972, longitude: -77.1766 }, 'sent as its point after the first call');
    assert.deepEqual(h.charges, [3 * 497 + 3, 3 * 103]);
    assert.equal(h.pushed.length, 1800);
    assert.equal(result.lookups, 1803);
});

test('run: one list goes without destinations, no place to itself; a big one in blocks of 50', async () => {
    let h = harness({ input: { origins: [...depots, ...stores.slice(0, 2)] } });
    await h.promise;
    assert.equal(h.api.calls.length, 1);
    assert.equal('destinations' in h.api.calls[0].body, false);
    assert.equal(h.pushed.length, 12);
    assert.ok(h.pushed.every((r) => r.origin !== r.destination));
    assert.deepEqual(h.charges, [12 + 2]);

    h = harness({ input: { origins: grid(60) } });
    const result = await h.promise;
    assert.equal(h.api.calls.length, 4, '50 + 10: two lists of one list each, and two calls between them');
    assert.deepEqual(h.api.calls.map((c) => [c.body.origins.length, c.body.destinations ? c.body.destinations.length : null]), [[50, null], [50, 10], [10, 50], [10, null]]);
    assert.equal(h.pushed.length, 60 * 59);
    assert.equal(new Set(h.pushed.map((r) => `${r.origin}>${r.destination}`)).size, 60 * 59, 'every pair once');
    assert.equal(result.lookups, 60 * 59);
});

test('run: pairs routing couldn\'t reach are asked for again a minute later, and paid once', async () => {
    let h = harness({ input: { origins: depots, destinations: stores }, api: fakeApi({ busy: (call) => call === 1 }) });
    let result = await h.promise;
    assert.equal(h.api.calls.length, 2);
    assert.deepEqual(h.waits, [61000]);
    const retry = h.api.calls[1].body;
    assert.deepEqual([retry.origins.length, retry.destinations.length], [2, 3]);
    assert.ok(retry.origins.every((p) => 'latitude' in p), 'asked again with the points found');
    assert.deepEqual(h.charges, [2, 6], 'the addresses on the first call, the pairs on the second');
    assert.ok(h.pushed.every((r) => r.by_road && !r.note));
    assert.equal(result.lookups, 8);

    // still busy after every round: the straight line, free, and a note
    h = harness({ input: { origins: depots, destinations: stores }, api: fakeApi({ busy: () => true }) });
    result = await h.promise;
    assert.equal(h.api.calls.length, 1 + RETRIES);
    assert.deepEqual(h.charges, [2]);
    assert.ok(h.pushed.every((r) => r.by_road === false && /Routing was busy/.test(r.note) && r.straight_line > 0));
    assert.equal(result.byRoad, 0);

    // only one pair busy: only that pair is asked for again
    h = harness({ input: { origins: depots, destinations: stores }, api: fakeApi({ busy: (call, o, d) => call === 1 && o.name === 'Landover depot' && d.name === 'Navy Yard store' }) });
    await h.promise;
    assert.deepEqual([h.api.calls[1].body.origins.map((p) => p.name), h.api.calls[1].body.destinations.map((p) => p.name)], [['Landover depot'], ['Navy Yard store']]);
    assert.deepEqual(h.charges, [5 + 2, 1]);
});

test('run: places not found, places that are no point and islands say so, and cost nothing', async () => {
    const h = harness({ input: { origins: ['Lost | 1 Nowhere Rd, Atlantis', '95,200', ...depots.slice(0, 1)], destinations: [...stores.slice(0, 2), 'Avalon | 33.3487,-118.3260'] } });
    const result = await h.promise;
    const call = h.api.calls[0].body;
    assert.deepEqual(call.origins.map((p) => p.name), ['Lost', 'Springfield depot'], 'a line that is no point is never sent');
    const rows = Object.fromEntries(h.pushed.map((r) => [`${r.origin}>${r.destination}`, r]));
    assert.equal(rows['Lost>Georgetown store'].error, 'The origin was not found.');
    assert.match(rows['95,200>Navy Yard store'].error, /^The origin is not a point/);
    assert.match(rows['Springfield depot>Avalon'].note, /No road leads/);
    assert.equal(rows['Springfield depot>Georgetown store'].by_road, true);
    assert.deepEqual(h.charges, [2 + 1], 'two pairs by road and Springfield\'s address');
    assert.equal(result.pairs, 3);
    assert.match(h.warnings.join(' '), /1 place\(s\) were not found/);
});

test('run: Apify\'s free plan measures 100 pairs and says so', async () => {
    let h = harness({ input: { origins: grid(30), destinations: grid(30, 100) }, freePlan: true });
    let result = await h.promise;
    assert.equal(h.pushed.length, 90, '3 origins by 30 destinations');
    assert.match(result.stopped, /free plan measures 100 pairs/);
    h = harness({ input: { origins: grid(20) }, freePlan: true });
    result = await h.promise;
    assert.equal(h.pushed.length, 90, 'one list: the first 10 places, each to every other');
    assert.ok(h.pushed.length <= FREE_PLAN_PAIRS);
    h = harness({ input: { origins: depots, destinations: stores }, freePlan: true });
    result = await h.promise;
    assert.equal(result.stopped, '', 'a small matrix is measured whole');
});

test('run: the maximum cost per run measures only the origins it covers, then stops', async () => {
    let h = harness({ input: { origins: depots, destinations: stores }, limit: 5 });
    let result = await h.promise;
    assert.deepEqual(h.api.calls[0].body.origins.map((p) => p.name), ['Springfield depot'], '3 pairs and 1 address fit in 5, not 6 and 2');
    assert.deepEqual(h.charges, [4]);
    assert.equal(h.pushed.length, 3);
    assert.match(result.stopped, /maximum cost/);
    h = harness({ input: { origins: depots, destinations: stores }, limit: 2 });
    result = await h.promise;
    assert.equal(h.api.calls.length, 0);
    assert.match(result.stopped, /maximum cost/);
});

test('run: input problems fail before any call', async () => {
    await assert.rejects(harness({ input: { origins: [] } }).promise, /at least one origin/);
    await assert.rejects(harness({ input: { origins: depots.slice(0, 1) } }).promise, /a matrix needs two places/);
    await assert.rejects(harness({ input: { origins: depots, travelMode: 'truck' } }).promise, /travel mode/);
    await assert.rejects(harness({ input: { origins: depots }, secret: '' }).promise, /GELOKY_APIFY_SECRET/);
});

test('run: a refused secret and a server that keeps failing stop the run, charging nothing', async () => {
    let h = harness({ input: { origins: depots, destinations: stores }, api: fakeApi({ status: [403] }) });
    await assert.rejects(h.promise, /secret is missing or wrong/);
    h = harness({ input: { origins: depots, destinations: stores }, api: fakeApi({ status: [502, 502, 502, 502] }) });
    await assert.rejects(h.promise, /Tried 4 times/);
    assert.deepEqual(h.charges, []);
    h = harness({ input: { origins: depots, destinations: stores }, api: fakeApi({ status: [502, 200] }) });
    const result = await h.promise;
    assert.equal(result.lookups, 8, 'a second try that works is charged once');
});
