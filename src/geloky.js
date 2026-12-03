// The Actor's work, apart from the Apify SDK so it can be tested with plain Node (test/geloky.test.mjs).
// It calls the Geloky API behind this Actor (modules/api/controllers/ApifyController.php in Geloky's code), which
// measures every origin to every destination: by road through a routing matrix, or in a straight line. A call takes up
// to 500 places and 2,500 pairs by road (10,000 in a straight line), so a bigger matrix goes as blocks of origins by
// destinations, one call at a time. The API counts what it measured in the X-Geloky-Lookups header: each pair by road,
// or in a straight line each origin, and each different address found. The Actor charges that many "lookup" events.
// A place given as an address is found once, on the first call that holds it, and sent as its point after that.

export const API_BASE = 'https://geloky.com/api/apify';
/** places in one call, origins and destinations together, as the API takes them */
export const MAX_PLACES = 500;
/** pairs in one call by road, and in a straight line, as the API takes them */
export const MAX_ROAD_PAIRS = 2500;
export const MAX_LINE_PAIRS = 10000;
/** a longer line is no address; the API reads 500 characters at most anyway */
export const MAX_ITEM_CHARS = 500;
/** pairs one run measures for a user on Apify's free plan, as Geloky's own free plan */
export const FREE_PLAN_PAIRS = 100;
/** the pay-per-event event: one pair by road, one origin in a straight line, or one address found */
export const EVENT = 'lookup';
/** rounds a pair that routing couldn't reach is asked for again, and the wait before each (ms): Matrix's calls come back every minute */
export const RETRIES = 3;
export const RETRY_WAIT = 61000;

/** the travel modes, as the API names them */
export const MODES = { car: 'auto', walk: 'walk', straight: 'direct' };

// two numbers, as the API reads a point: latitude first, then longitude, apart by a comma or a space
const POINT = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*(?:,\s*|\s+)(-?\d{1,3}(?:\.\d+)?)\s*$/;

/** The input's list without blank lines, each line trimmed and cut to MAX_ITEM_CHARS. */
export function cleanList(list) {
    return (Array.isArray(list) ? list : [])
        .map((item) => String(item ?? '').trim().slice(0, MAX_ITEM_CHARS))
        .filter((item) => item !== '');
}

/**
 * What a place is, as the API will read it: a point (latitude,longitude) or an address. Two numbers that can't be a
 * point on Earth are no place at all: the API would refuse the whole call, so they never go to it.
 *
 * @returns {{kind: 'point'|'address'|'bad', query: string|null, latitude?: number, longitude?: number}}
 */
export function readPlace(text) {
    const value = String(text).trim();
    const match = POINT.exec(value);
    if (match) {
        const latitude = Number(match[1]);
        const longitude = Number(match[2]);
        if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
            return { kind: 'bad', query: null };
        }
        return { kind: 'point', query: `${match[1]},${match[2]}`, latitude, longitude };
    }
    return { kind: 'address', query: value };
}

/**
 * One line of a list: "name | place", or the place alone, which then names it.
 *
 * @returns {{name: string, place: string, kind: 'point'|'address'|'bad', query: string|null}}
 */
export function readLocation(line) {
    const text = String(line);
    const bar = text.indexOf('|');
    const place = (bar >= 0 ? text.slice(bar + 1) : text).trim();
    const name = (bar >= 0 ? text.slice(0, bar).trim() : '') || place;
    return { name: name.slice(0, 200), place, ...readPlace(place) };
}

/** A problem with the input or a call the API refused: the run stops, and nothing is charged for that call. */
export class GelokyError extends Error {}

/**
 * How the pairs are measured, as the API takes it.
 *
 * @returns {{mode: string, vehicle: string, units: 'mi'|'km', apiUnits: 'ml'|'km'}}
 */
export function readSettings(input) {
    const mode = input?.travelMode ?? 'car';
    if (!Object.hasOwn(MODES, mode)) {
        throw new GelokyError('The travel mode must be car, walk or straight.');
    }
    const units = String(input?.units ?? 'mi').toLowerCase() === 'km' ? 'km' : 'mi';
    return { mode, vehicle: MODES[mode], units, apiUnits: units === 'km' ? 'km' : 'ml' };
}

/**
 * The calls a matrix goes as: blocks of origins by destinations, each within what one call takes. Within one list
 * (no destinations), the list goes in blocks of 50 places by road (100 in a straight line): a block with itself is one
 * list, so no place is measured to itself, and two blocks are origins by destinations.
 *
 * @param {number} origins how many origins
 * @param {number|null} destinations how many destinations; null within one list
 * @param {boolean} road by road, or in a straight line
 * @returns {{origins: number[], destinations: number[], oneList: boolean}[]} each block's [from, to) indexes
 */
export function plan(origins, destinations, road) {
    const most = road ? MAX_ROAD_PAIRS : MAX_LINE_PAIRS;
    const side = Math.floor(Math.sqrt(most));
    const blocks = [];
    if (destinations === null) {
        for (let a = 0; a < origins; a += side) {
            for (let b = 0; b < origins; b += side) {
                blocks.push({ origins: [a, Math.min(a + side, origins)], destinations: [b, Math.min(b + side, origins)], oneList: a === b });
            }
        }
        return blocks;
    }
    // the shorter list in blocks of up to 50 (100), the longer one in as many as a call then takes
    let ob;
    let db;
    if (origins <= destinations) {
        ob = Math.min(origins, side);
        db = Math.min(destinations, Math.floor(most / ob), MAX_PLACES - ob);
    } else {
        db = Math.min(destinations, side);
        ob = Math.min(origins, Math.floor(most / db), MAX_PLACES - db);
    }
    for (let a = 0; a < origins; a += ob) {
        for (let b = 0; b < destinations; b += db) {
            blocks.push({ origins: [a, Math.min(a + ob, origins)], destinations: [b, Math.min(b + db, destinations)], oneList: false });
        }
    }
    return blocks;
}

/** A place as the API takes it: its point once known, else its address; named either way. */
function toSend(place) {
    if (place.latitude !== undefined && place.latitude !== null) {
        return { name: place.name, latitude: place.latitude, longitude: place.longitude };
    }
    return { name: place.name, address: place.query };
}

/**
 * One call: the grids of the places sent.
 *
 * @returns {Promise<{answer: object, lookups: number}>} the API's answer and what it counted
 */
export async function measure({ origins, destinations, settings, secret, fetchImpl = fetch, base = API_BASE, sleep = wait, tries = 4 }) {
    const payload = { origins: origins.map(toSend), vehicle: settings.vehicle, units: settings.apiUnits };
    if (destinations) {
        payload.destinations = destinations.map(toSend);
    }
    const body = JSON.stringify(payload);
    let problem = '';
    for (let attempt = 1; attempt <= tries; attempt++) {
        let response;
        try {
            response = await fetchImpl(`${base}/distance-matrix`, {
                method: 'POST',
                headers: { 'X-Geloky-Apify-Secret': secret, Accept: 'application/json', 'Content-Type': 'application/json' },
                body,
            });
        } catch (error) {
            problem = `Geloky could not be reached: ${error.message}`;
            response = null;
        }
        if (response && response.status === 403) {
            throw new GelokyError('Geloky refused the Actor\'s calls. Its secret is missing or wrong; please tell hello@geloky.com.');
        }
        if (response && response.ok) {
            const answer = await response.json();
            const rows = answer && Array.isArray(answer.straight_line) ? answer.straight_line.length : -1;
            if (rows !== origins.length) {
                throw new GelokyError(`Geloky answered: ${answer && answer.message ? answer.message : JSON.stringify(answer).slice(0, 300)}`);
            }
            return { answer, lookups: Number.parseInt(response.headers.get('x-geloky-lookups') ?? '0', 10) || 0 };
        }
        if (response) {
            problem = `Geloky answered HTTP ${response.status}.`;
        }
        if (attempt < tries) {
            await sleep(1000 * 3 ** (attempt - 1));
        }
    }
    throw new GelokyError(`${problem} Tried ${tries} times; nothing was charged for these pairs.`);
}

const numberOf = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

/** Where a place was found: the address found for an address, the point as given for a point. */
function foundAs(place) {
    return place.kind === 'address' ? (place.found ?? null) : place.query;
}

/**
 * The output row for one pair.
 *
 * @param {object} origin a place (readLocation(), with its point and the address found once known)
 * @param {object} destination a place
 * @param {{line: number|null, length: number|null, time: number|null, busy: boolean}|null} pair what was measured;
 *     null when a place is no place or wasn't found
 * @param {object} settings from readSettings()
 * @returns {object}
 */
export function toRow(origin, destination, pair, settings) {
    const row = { origin: origin.name, destination: destination.name };
    const problem = (place) => (place.kind === 'bad' ? 'is not a point: write it as latitude,longitude, like 38.9044,-77.0643' : 'was not found');
    if (origin.kind === 'bad' || origin.missing || destination.kind === 'bad' || destination.missing) {
        const bad = [];
        if (origin.kind === 'bad' || origin.missing) {
            bad.push(`The origin ${problem(origin)}.`);
        }
        if (destination.kind === 'bad' || destination.missing) {
            bad.push(`The destination ${problem(destination)}.`);
        }
        return { ...row, error: bad.join(' ') };
    }
    const road = settings.mode !== 'straight';
    const line = pair ? numberOf(pair.line) : null;
    const length = pair && road ? numberOf(pair.length) : null;
    Object.assign(row, {
        distance: road ? length : line,
        minutes: road && length !== null ? numberOf(pair.time) : null,
        straight_line: line,
        by_road: road && length !== null,
        units: settings.units,
        mode: settings.mode,
        origin_found_as: foundAs(origin),
        destination_found_as: foundAs(destination),
        origin_latitude: origin.latitude ?? null,
        origin_longitude: origin.longitude ?? null,
        destination_latitude: destination.latitude ?? null,
        destination_longitude: destination.longitude ?? null,
    });
    if (road && length === null) {
        row.note = pair && pair.busy
            ? 'Routing was busy: measured in a straight line only, at no charge. Run again for the road distance.'
            : 'No road leads between these places: measured in a straight line only, at no charge.';
    }
    return row;
}

/** Whether a place can go to the API: a point, or an address not known to be missing. */
const sendable = (place) => place.kind !== 'bad' && !place.missing;

/**
 * Takes what one call's answer says about its places: points and addresses found, or not found.
 *
 * @param {object[]} sent the places sent, in order
 * @param {object[]} answered the API's origins or destinations, in the same order
 */
function learn(sent, answered) {
    sent.forEach((place, i) => {
        const got = answered[i];
        if (place.kind !== 'address' || place.latitude !== undefined || !got) {
            return;
        }
        if (got.found) {
            place.latitude = numberOf(got.latitude);
            place.longitude = numberOf(got.longitude);
            place.found = got.address ?? null;
        } else {
            place.missing = true;
        }
    });
}

/** The addresses among these places that haven't been looked up yet, each line once. */
function newAddresses(places) {
    return new Set(places.filter((p) => p.kind === 'address' && p.latitude === undefined && !p.missing).map((p) => p.query));
}

/**
 * The whole run.
 *
 * @param {object} o
 * @param {object} o.input the Actor's input: origins, destinations, travelMode, units
 * @param {string} o.secret GELOKY_APIFY_SECRET
 * @param {boolean} o.freePlan the user is on Apify's free plan
 * @param {(count: number) => Promise<{eventChargeLimitReached: boolean}>} o.charge charges `count` lookups
 * @param {() => number} o.chargeableLookups how many more lookups the user's spending limit allows
 * @param {(rows: object[]) => Promise<void>} o.pushData
 * @param {{info: Function, warning: Function}} o.log
 * @returns {Promise<{pairs: number, byRoad: number, rows: number, lookups: number, stopped: string}>}
 */
export async function run({ input, secret, freePlan, charge, chargeableLookups, pushData, log, fetchImpl = fetch, base = API_BASE, sleep = wait, retryWait = RETRY_WAIT }) {
    const originLines = cleanList(input && input.origins);
    if (!originLines.length) {
        throw new GelokyError('Add at least one origin to the input: an address or a point, with a name before | if you like.');
    }
    const destinationLines = cleanList(input && input.destinations);
    const oneList = !destinationLines.length;
    if (oneList && originLines.length < 2) {
        throw new GelokyError('Add a second place, or destinations to measure the origin to: a matrix needs two places.');
    }
    const settings = readSettings(input);
    if (!secret) {
        throw new GelokyError('The Actor has no GELOKY_APIFY_SECRET; please tell hello@geloky.com.');
    }
    const road = settings.vehicle !== 'direct';

    // each place knows its index in its list: pairs are kept by "origin index:destination index"
    let origins = originLines.map((line, index) => ({ ...readLocation(line), index }));
    let destinations = oneList ? origins : destinationLines.map((line, index) => ({ ...readLocation(line), index }));
    let stopped = '';
    if (freePlan) {
        // Apify doesn't pay for what its free-plan users run: they get Geloky's free allowance, in whole origins
        let o = origins.length;
        let d = destinations.length;
        if (oneList) {
            while (o > 2 && o * (o - 1) > FREE_PLAN_PAIRS) {
                o--;
            }
        } else {
            d = Math.min(d, FREE_PLAN_PAIRS);
            o = Math.min(o, Math.max(1, Math.floor(FREE_PLAN_PAIRS / d)));
        }
        if (o < origins.length || (!oneList && d < destinations.length)) {
            stopped = `Apify's free plan measures ${FREE_PLAN_PAIRS} pairs a run: ${oneList ? `the first ${o} places, each to every other` : `the first ${o} origin(s) by the first ${d} destination(s)`} were measured. A paid Apify plan measures the whole matrix.`;
            origins = origins.slice(0, o);
            destinations = oneList ? origins : destinations.slice(0, d);
        }
    }
    const bad = [...origins, ...(oneList ? [] : destinations)].filter((p) => p.kind === 'bad');
    if (bad.length) {
        log.warning(`${bad.length} place(s) were two numbers that can't be a point; their pairs say so: ${bad.map((p) => p.place).join('; ').slice(0, 300)}`);
    }

    const maxCost = 'The run reached the maximum cost you set for it; the rest was not measured.';
    const total = oneList ? origins.length * (origins.length - 1) : origins.length * destinations.length;
    let rows = 0;
    let measuredPairs = 0;
    let byRoad = 0;
    let lookups = 0;

    /** Charges what a call counted; whether the user's limit was reached. */
    const pay = async (counted) => {
        lookups += counted;
        if (counted > 0) {
            const charged = await charge(counted);
            return Boolean(charged && charged.eventChargeLimitReached);
        }
        return false;
    };

    for (const block of plan(origins.length, oneList ? null : destinations.length, road)) {
        const blockOrigins = origins.slice(block.origins[0], block.origins[1]);
        const blockDestinations = destinations.slice(block.destinations[0], block.destinations[1]);
        let sendO = blockOrigins.filter(sendable);
        const sendD = block.oneList ? sendO : blockDestinations.filter(sendable);

        // what the call can count at most: its pairs by road (or its origins in a straight line) and its new addresses
        const cost = (from) => {
            const pairs = block.oneList ? from.length * (from.length - 1) : from.length * sendD.length;
            return (road ? pairs : from.length) + newAddresses(block.oneList ? from : [...from, ...sendD]).size;
        };
        const left = chargeableLookups();
        let last = false;
        if (sendO.length && sendD.length && cost(sendO) > left) {
            // only the origins the maximum cost still covers, then the run stops
            let k = sendO.length;
            while (k > 0 && cost(sendO.slice(0, k)) > left) {
                k--;
            }
            if (k === 0 || (block.oneList && k < 2)) {
                stopped = maxCost;
                break;
            }
            sendO = sendO.slice(0, k);
            last = true;
        }
        const callD = block.oneList ? sendO : sendD;

        // pair key "origin index:destination index" => what was measured
        const pairs = new Map();
        const keyOf = (o, d) => `${o.index}:${d.index}`;
        const take = (fromO, fromD, answer) => {
            let busy = [];
            fromO.forEach((o, i) => {
                fromD.forEach((d, j) => {
                    if (o === d) {
                        return;
                    }
                    const pair = {
                        line: answer.straight_line[i][j],
                        length: road ? answer.road_distance[i][j] : null,
                        time: road ? answer.travel_time[i][j] : null,
                        busy: false,
                    };
                    pairs.set(keyOf(o, d), pair);
                });
            });
            for (const [i, j] of Array.isArray(answer.unavailable) ? answer.unavailable : []) {
                const pair = pairs.get(keyOf(fromO[i], fromD[j]));
                if (pair) {
                    pair.busy = true;
                    busy.push([fromO[i], fromD[j]]);
                }
            }
            return busy;
        };

        let reached = false;
        if (sendO.length && callD.length && (!block.oneList || sendO.length > 1)) {
            const { answer, lookups: counted } = await measure({
                origins: sendO, destinations: block.oneList ? null : callD, settings, secret, fetchImpl, base, sleep,
            });
            learn(sendO, answer.origins || []);
            if (!block.oneList) {
                learn(callD, answer.destinations || []);
            }
            let busy = take(sendO, callD, answer);
            reached = await pay(counted);

            // pairs routing couldn't reach now are asked for again a minute later, grouped as the API takes them
            for (let round = 1; round <= RETRIES && busy.length && !reached; round++) {
                log.info(`Routing was busy for ${busy.length} pair(s); asking again in a minute (${round} of ${RETRIES}).`);
                await sleep(retryWait);
                const byOrigin = new Map();
                for (const [o, d] of busy) {
                    if (!byOrigin.has(o)) {
                        byOrigin.set(o, []);
                    }
                    byOrigin.get(o).push(d);
                }
                const groups = new Map();
                for (const [o, ds] of byOrigin) {
                    const id = ds.map((d) => d.index).join(',');
                    if (!groups.has(id)) {
                        groups.set(id, { os: [], ds });
                    }
                    groups.get(id).os.push(o);
                }
                busy = [];
                for (const group of groups.values()) {
                    if (reached || group.os.length * group.ds.length > chargeableLookups()) {
                        // the maximum cost doesn't cover asking again: these pairs keep their straight line
                        busy.push(...group.os.flatMap((o) => group.ds.map((d) => [o, d])));
                        continue;
                    }
                    const again = await measure({ origins: group.os, destinations: group.ds, settings, secret, fetchImpl, base, sleep });
                    busy.push(...take(group.os, group.ds, again.answer));
                    reached = await pay(again.lookups);
                }
            }
        }

        const out = [];
        for (const o of blockOrigins) {
            for (const d of blockDestinations) {
                if (block.oneList && o === d) {
                    continue;
                }
                const pair = pairs.get(keyOf(o, d)) ?? null;
                if (!pair && sendable(o) && sendable(d)) {
                    // two places that were never measured together: the maximum cost stopped the run first
                    continue;
                }
                const row = toRow(o, d, pair, settings);
                if (!row.error) {
                    measuredPairs++;
                    byRoad += row.by_road ? 1 : 0;
                }
                out.push(row);
            }
        }
        if (out.length) {
            await pushData(out);
            rows += out.length;
        }
        log.info(`Measured ${rows} of ${total} pairs.`);
        if (last || reached) {
            stopped = maxCost;
            break;
        }
    }
    const missing = [...origins, ...(oneList ? [] : destinations)].filter((p) => p.missing);
    if (missing.length) {
        log.warning(`${missing.length} place(s) were not found; their pairs say so: ${missing.map((p) => p.place).join('; ').slice(0, 300)}`);
    }
    if (stopped) {
        log.warning(stopped);
    }
    return { pairs: measuredPairs, byRoad, rows, lookups, stopped };
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
