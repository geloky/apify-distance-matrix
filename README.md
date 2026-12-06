# Distance Matrix

Get the driving distance and travel time from every origin to every destination: depots to stores, offices to
clients, technicians to job sites, or every place on one list to every other. Origins and destinations can be
addresses or points (latitude,longitude), anywhere in the world. Run the Actor and download every pair as a
spreadsheet, CSV or JSON.

Use it to quote delivery by distance, plan which depot serves which stores, draw sales territories by drive time, or
build the distance table a route planner needs.

Made by [Geloky](https://geloky.com), the batch geocoder for spreadsheets.

## How it measures

By car or on foot, each pair gets the distance and the usual travel time of the fastest route by road, without live
traffic, and the straight line too. A drive from A to B can differ from B to A (one-way streets, highway exits), so
each direction is measured on its own. In a straight line, each pair gets the distance as the crow flies.

Leave the destinations empty to measure one list within itself: each place to every other, both ways. There is no
size limit: a big matrix is measured in blocks, one after another.

## What you get

One row for each pair:

- `origin` and `destination`: the names you gave them, or the places themselves
- `distance` in miles or km by road (in a straight line with the straight-line mode), and `minutes`: the travel time
- `straight_line`: the distance as the crow flies, and `by_road`: whether `distance` was measured by road
- `origin_found_as` and `destination_found_as`: the address found, or the point you gave
- the points of both: `origin_latitude`, `origin_longitude`, `destination_latitude` and `destination_longitude`

## Input

```json
{
    "origins": [
        "Springfield depot | 6801 Industrial Rd, Springfield, VA 22151",
        "Landover depot | 8001 Ardwick Ardmore Rd, Landover, MD 20785"
    ],
    "destinations": [
        "Georgetown store | 38.9044,-77.0643",
        "Navy Yard store | 38.8758,-77.0002",
        "Clarendon store | 38.8875,-77.0920"
    ],
    "travelMode": "car",
    "units": "mi"
}
```

- `origins`: one per line, an address or a point, with a name and `|` before it if you like.
- `destinations`: the same. Leave it empty to measure the origins within one list.
- `travelMode`: `car`, `walk`, or `straight` for a straight line, with no travel time.
- `units`: `mi` or `km`.

## Output

One row per pair, origin by origin:

```json
{
    "origin": "Springfield depot",
    "destination": "Georgetown store",
    "distance": 12.614,
    "minutes": 26.66,
    "straight_line": 9.561,
    "by_road": true,
    "units": "mi",
    "mode": "car",
    "origin_found_as": "6801 Industrial Rd, Springfield, Virginia, 22151",
    "destination_found_as": "38.9044,-77.0643",
    "origin_latitude": 38.797152200154,
    "origin_longitude": -77.176595775958,
    "destination_latitude": 38.9044,
    "destination_longitude": -77.0643
}
```

A pair with a place that isn't found gets an `error`. A pair with no road between its places, such as to an island
without a car ferry, keeps its straight line, with a `note` saying so.

## Price

**$1.25 per 1,000 lookups**, and $0.00005 each time a run starts:

- each pair measured by road: 1 lookup
- in a straight line: 1 lookup for each origin, however many destinations
- each address found: 1 lookup more, once a run however many pairs it is in

The example above costs 8 lookups, $0.01: 6 pairs by road and the two depots' addresses. Pairs with no road between
them, places that aren't found and pairs routing can't reach are free.

Set a maximum cost per run in Apify, and the run stops before it. On Apify's free plan, a run measures 100 pairs.

## Tips

- Write each address on one line, with its city and its state or country: `6801 Industrial Rd, Springfield, VA` finds
  more than `6801 Industrial Rd`.
- Points are latitude first: `38.9044,-77.0643`. Points cost less than addresses: nothing to find.
- Name your places (`Georgetown store | 38.9044,-77.0643`) to read the table at a glance.
- When routing is busy, the run waits a minute and asks again, up to 3 times; a pair it still can't reach keeps its
  straight line, at no charge, with a note.
- AI agents can run this Actor as a tool through Apify's MCP server.

## More from Geloky

- The same matrix for two whole spreadsheets, as a row for each pair or a grid, in Excel or CSV:
  [geloky.com/distance/driving-distance-matrix](https://geloky.com/distance/driving-distance-matrix).
- The Geloky API and MCP server for your own code and AI assistants: [geloky.com/help-api](https://geloky.com/help-api).
- Geloky's other Actors: [Batch Geocoder](https://apify.com/geloky/batch-geocoder),
  [Distance Calculator](https://apify.com/geloky/distance-calculator),
  [Nearest Location Finder](https://apify.com/geloky/nearest-location-finder),
  [US ZIP Code, County & City Lookup](https://apify.com/geloky/us-zip-code-county-city-lookup) and
  [ZIP Codes Within Radius](https://apify.com/geloky/zip-codes-within-radius).
- Questions or a problem: [hello@geloky.com](mailto:hello@geloky.com).
