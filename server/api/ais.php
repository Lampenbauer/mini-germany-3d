<?php
/**
 * AIS vessel positions for the map, from two sources that between them
 * hear the harbours one used to (aisstream.io, until it closed on
 * 31 December 2026):
 *
 *   - Open Waters AIS (openwaters.io), a WebSocket in aisstream's own
 *     shape: ships with their names, where a volunteer has a receiver –
 *     Rostock, Berlin, part of Hamburg. Shared hosting cannot hold a
 *     socket open, so every refresh opens the stream for a short listen
 *     window, merges what it heard into a persistent state file, and
 *     closes again; every window we are NOT listening is a gap, so the
 *     duty cycle is the one knob that matters.
 *   - EuRIS (eurisportal.eu), the waterway administrations' portal,
 *     polled over HTTP during the same window: nearly every ship from
 *     Cologne to Kiel, about every 30 s, most without a name.
 *
 * Either works without the other. What EuRIS sends is brought into the
 * stream's shape and a ship both have is shown once – see
 * src/lib/ais-euris.ts.
 *
 * Response (also served while a refresh is still pending):
 *   { "timestamp": <unix ms of the state>, "vessels": [ { mmsi, name,
 *     lat, lon, sogKn, cogDeg, headingDeg, lastCourseDeg, navStatus,
 *     typeCode, lengthM, widthM, draughtM, positionAt, track }, ... ] }
 * track is the vessel's recent fixes ([unix ms, lat, lon, sogKn, cogDeg,
 * headingDeg], oldest first): the app renders the fleet 4 minutes behind
 * the wall clock and interpolates BETWEEN these – see the playback notes
 * in src/lib/ais-extract.ts.
 *
 * The browser is always answered from the state file. When it has gone
 * stale, the request that noticed responds first (stale beats waiting
 * 12 s) and runs the listen window after fastcgi_finish_request. A lock
 * keeps concurrent listeners to one – which also respects Open Waters'
 * two streams per token.
 *
 * The keeper cron calls this endpoint every minute with ?listen=45
 * (capped) and is treated differently in two ways: its window runs no
 * matter how fresh the state looks, and it queues for the lock instead
 * of giving up. Both exist because the browser's short windows would
 * otherwise crowd it out – see the TTL constant below. With a cron key
 * configured (mg3d_ais_cron_key) the cron adds &key=… and a ?listen=
 * without it is answered 403.
 *
 * Keys (never in the repo), each the first hit of
 *   - the environment variable OPENWATERS_KEY / EURIS_TOKEN
 *   - openwaters-key.txt / euris-token.txt next to this script, written
 *     there by the deploy from the repository's secrets (ci.yml)
 * Without the first there is no stream, and the ships are EuRIS's alone;
 * EuRIS answers without a token as well, at the limit of an address the
 * hosting shares with other sites (100 requests a minute).
 *
 * Bounding boxes: every city's cities/<slug>/city.json next to this
 * script – the definitions the whole project shares (src/cities/, see
 * src/lib/city.ts), copied here by the deploy – or, in a repository
 * checkout, the src/cities folders two levels up. ONE subscription
 * carries every city's box (a token has two streams); a request answers for the city it names (?city=<slug>,
 * default rostock) with the vessels inside that city's box.
 *   php ais.php --bbox
 * prints the boxes the script subscribes with; scripts/test-ais-parity.mjs
 * compares them against the TypeScript side.
 *
 * Self-test (CLI, no network):
 *   php ais.php --selftest messages.json <now-ms>
 * replays a captured message file (JSON array) at a fixed clock and
 * prints the state JSON. scripts/test-ais-parity.mjs compares this
 * against ais-extract.ts – both implementations must agree on every
 * vessel. --selftest-euris polls.json does it for EuRIS's answers.
 */

declare(strict_types=1);

// Shortest round-trip floats – hosts pinning serialize_precision high
// would otherwise inflate every coordinate to 48 digits.
ini_set('serialize_precision', '-1');

const MG3D_AIS_HOST = 'ais.openwaters.io';
const MG3D_AIS_PATH = '/v0/stream';
/** EuRIS – mirrors of the constants in src/lib/ais-euris.ts. */
const MG3D_EURIS_URL = 'https://www.eurisportal.eu/api/v3/tracks/bounding-box';
const MG3D_EURIS_PAGE_SIZE = 100;
const MG3D_EURIS_MAX_PAGES = 12;
const MG3D_EURIS_BOX_PADDING_DEG = 0.2;
const MG3D_EURIS_POLL_INTERVAL_MS = 25_000;
const MG3D_EURIS_TWIN_RADIUS_M = 60;
const MG3D_EURIS_TWIN_PART_M = 200;
const MG3D_EURIS_TWIN_LENGTH_M = 3;
const MG3D_EURIS_TWIN_SILENCE_MS = 150_000;
const MG3D_EURIS_TWIN_END_MS = 5_000;
/**
 * How many pages are fetched at a time: one after the other the round's
 * nineteen took eleven seconds, a page being most of one to make.
 */
const MG3D_EURIS_CONNECTIONS = 4;
/** Past this a round ends with what it has. */
const MG3D_EURIS_ROUND_MAX_SECONDS = 12.0;
/** The lowest number an MMSI can be; below it are EuRIS's own. Mirror of FIRST_MMSI. */
const MG3D_AIS_FIRST_MMSI = 100_000_000;
/** Where cities/<slug>/city.json is looked for, in order (see the header). */
const MG3D_AIS_CITY_DIRS = [
    __DIR__ . '/cities',
    __DIR__ . '/../../src/cities',
];
const MG3D_AIS_DEFAULT_CITY = 'rostock';
/**
 * State age at which a BROWSER request triggers the next listen window –
 * it bounds the blind gap the browser-driven path leaves when no keeper
 * cron runs. The keeper ignores it: with the TTL at 40 s the short
 * windows kept the state fresh almost continuously, the keeper answered
 * from the cache instead of listening, and the endpoint spent 27 % of
 * the time on the stream where the minutely cron alone buys 75 %.
 */
const MG3D_AIS_TTL_SECONDS = 15;
/** How long the keeper queues for the lock before skipping its minute. */
const MG3D_AIS_LOCK_WAIT_SECONDS = 15;
/** Default listen window; ?listen= raises it up to the cap below. */
const MG3D_AIS_LISTEN_SECONDS = 12;
/** Hard cap for ?listen= (the 60 s wall-clock budget needs headroom). */
const MG3D_AIS_LISTEN_MAX_SECONDS = 45;
/**
 * Wall-clock budget for the whole request in seconds: the host caps PHP
 * at 60 s, and FastCGI timeouts count wall time. The window is bounded
 * by an absolute deadline derived from this, so a slow connect shrinks
 * the listen instead of the process being killed mid-window with the
 * state write still pending.
 */
const MG3D_AIS_WALL_BUDGET_SECONDS = 52.0;
/** During a window the state is flushed this often – polls arriving
 *  mid-window pick up near-live fixes instead of waiting for its end. */
const MG3D_AIS_FLUSH_SECONDS = 8;
/** Vessels drop out of the LIST after this long without a position. */
const MG3D_AIS_EXPIRE_MS = 30 * 60_000;
/** Records survive in the STATE this long – static data (name, type,
 *  dimensions, learned only every 6 minutes) must outlive a ferry's
 *  round trip to Gedser. Mirror of ais-extract.ts. */
const MG3D_AIS_STATIC_KEEP_MS = 48 * 3600_000;
/** How far behind the clock the app plays the fleet. Mirror of ais-extract.ts. */
const MG3D_AIS_PLAYBACK_DELAY_MS = 240_000;
/** Track points older than this are pruned. Mirror of ais-extract.ts. */
const MG3D_AIS_TRACK_KEEP_MS = 10 * 60_000;
/** Hard cap per vessel – a runaway-transmitter backstop. */
const MG3D_AIS_TRACK_MAX_POINTS = 40;
/** From this speed a fix's COG is a course, not GNSS drift. Mirror of ais-extract.ts. */
const MG3D_AIS_UNDER_WAY_SOG_KN = 0.5;
// A message's own time counts as the fix's time within this window of
// the keeper's clock (see AIS_MESSAGE_TIME_* in ais-extract.ts).
const MG3D_AIS_MESSAGE_TIME_BEHIND_MS = 10 * 60_000;
const MG3D_AIS_MESSAGE_TIME_AHEAD_MS = 5_000;
/**
 * The archive: every fix, kept for five days in one file per city and
 * UTC hour, so the app can replay the harbour when its clock is set into
 * the past – see src/lib/ais-archive.ts for the format and the reasons,
 * and mg3d_ais_archive_dir for where it lives. Mirror of
 * AIS_ARCHIVE_KEEP_HOURS and AIS_ARCHIVE_SETTLE_MS there.
 */
const MG3D_AIS_ARCHIVE_KEEP_HOURS = 120;
const MG3D_AIS_ARCHIVE_SETTLE_SECONDS = 60;

// ---------------------------------------------------------------------------
// Extraction – the PHP twin of src/lib/ais-extract.ts
// ---------------------------------------------------------------------------

/** AIS "not available" sentinels → null (Sog 102.3, Cog 360, heading 511). */
function mg3d_ais_sog($value): ?float
{
    return !is_numeric($value) || $value >= 102.3 ? null : (float) $value;
}

function mg3d_ais_cog($value): ?float
{
    return !is_numeric($value) || $value >= 360 ? null : (float) $value;
}

function mg3d_ais_heading($value): ?float
{
    return !is_numeric($value) || $value >= 511 ? null : (float) $value;
}

/** Dimension halves A+B / C+D → length/width, null when unreported. */
function mg3d_ais_dimensions(?array $dim): array
{
    $length = (float) ($dim['A'] ?? 0) + (float) ($dim['B'] ?? 0);
    $width = (float) ($dim['C'] ?? 0) + (float) ($dim['D'] ?? 0);
    return [$length > 0 ? $length : null, $width > 0 ? $width : null];
}

/**
 * The shape of a vessel record, in one place. Also what an older state
 * file is completed to when it is read back (see mg3d_ais_load): the state
 * outlives deploys, so a record written before a field existed would
 * otherwise reach the browser without that key at all – which is not the
 * same as null, and crashed the vessel card when draughtM arrived.
 */
function mg3d_ais_default_vessel(int $mmsi): array
{
    return [
        'mmsi' => $mmsi,
        'name' => '',
        'lat' => null,
        'lon' => null,
        'sogKn' => null,
        'cogDeg' => null,
        'headingDeg' => null,
        'lastCourseDeg' => null,
        'navStatus' => null,
        'typeCode' => 0,
        'lengthM' => null,
        'widthM' => null,
        'draughtM' => null,
        'positionAt' => 0,
        'track' => [],
    ];
}

/**
 * The time the stream stamps a message with ("2026-08-27 11:15:39.673431615
 * +0000 UTC"), as unix ms; null for anything else. Mirror of
 * aisMessageTimeMs in src/lib/ais-extract.ts.
 */
function mg3d_ais_message_time($timeUtc): ?int
{
    if (!is_string($timeUtc)) return null;
    if (!preg_match('/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))? \+0000 UTC$/', $timeUtc, $m)) {
        return null;
    }
    $seconds = gmmktime((int) $m[4], (int) $m[5], (int) $m[6], (int) $m[2], (int) $m[3], (int) $m[1]);
    $ms = isset($m[7]) ? (int) substr($m[7] . '00', 0, 3) : 0;
    return $seconds * 1000 + $ms;
}

/**
 * When a fix was made: the message's own time within the window of the
 * keeper's clock, the keeper's clock otherwise – and what a polled
 * source says it is (mirror of aisFixTimeMs).
 */
function mg3d_ais_fix_time(array $raw, int $nowMs): int
{
    if (is_int($raw['PositionAt'] ?? null)) return $raw['PositionAt'];
    $stamped = mg3d_ais_message_time($raw['MetaData']['time_utc'] ?? null);
    if ($stamped === null) return $nowMs;
    if ($stamped > $nowMs + MG3D_AIS_MESSAGE_TIME_AHEAD_MS) return $nowMs;
    if ($stamped < $nowMs - MG3D_AIS_MESSAGE_TIME_BEHIND_MS) return $nowMs;
    return $stamped;
}

/**
 * Folds one raw message into the state (mmsi → vessel record).
 * Field-for-field port of mergeAisMessage in src/lib/ais-extract.ts – any
 * behavioral change must land in both, the parity test insists.
 */
function mg3d_ais_merge(array &$state, array $raw, int $nowMs): void
{
    $meta = $raw['MetaData'] ?? null;
    $mmsi = $meta['MMSI'] ?? null;
    if (!is_int($mmsi) || $mmsi <= 0) return;
    $fixMs = mg3d_ais_fix_time($raw, $nowMs);

    $vessel = $state[$mmsi] ?? mg3d_ais_default_vessel($mmsi);

    // Position: the message payload is authoritative (full precision), the
    // MetaData copy fills in for static reports.
    $report = $raw['Message']['PositionReport']
        ?? $raw['Message']['StandardClassBPositionReport']
        ?? null;
    $lat = $report['Latitude'] ?? $meta['latitude'] ?? null;
    $lon = $report['Longitude'] ?? $meta['longitude'] ?? null;
    // A message older than the fix already held is late, not news
    $hasFix = is_numeric($lat) && is_numeric($lon) && abs((float) $lat) <= 90
        && $fixMs >= $vessel['positionAt'];
    if ($hasFix) {
        $vessel['lat'] = (float) $lat;
        $vessel['lon'] = (float) $lon;
        $vessel['positionAt'] = $fixMs;
    }
    if ($report !== null && $fixMs >= $vessel['positionAt']) {
        $vessel['sogKn'] = mg3d_ais_sog($report['Sog'] ?? null);
        $vessel['cogDeg'] = mg3d_ais_cog($report['Cog'] ?? null);
        $vessel['headingDeg'] = mg3d_ais_heading($report['TrueHeading'] ?? null);
        // The course she last held under way survives her lying still –
        // a moored ship's own COG is drift (see AIS_UNDER_WAY_SOG_KN).
        if ($vessel['cogDeg'] !== null && ($vessel['sogKn'] === null || $vessel['sogKn'] >= MG3D_AIS_UNDER_WAY_SOG_KN)) {
            $vessel['lastCourseDeg'] = $vessel['cogDeg'];
        }
        if (array_key_exists('NavigationalStatus', $report)) {
            $vessel['navStatus'] = $report['NavigationalStatus'] ?? $vessel['navStatus'];
        }
    }
    if ($hasFix) {
        // Record AFTER the kinematics update, so a MetaData-only fix
        // (static report) carries the last known speed and course – and
        // the playback knows it by them (isStaticCopy in ais-extract.ts).
        $vessel['track'][] = [$fixMs, $vessel['lat'], $vessel['lon'],
            $vessel['sogKn'], $vessel['cogDeg'], $vessel['headingDeg']];
        $track = [];
        foreach ($vessel['track'] as $point) {
            if ($nowMs - $point[0] <= MG3D_AIS_TRACK_KEEP_MS) $track[] = $point;
        }
        $vessel['track'] = array_slice($track, -MG3D_AIS_TRACK_MAX_POINTS);
    }

    // Static data: name, type, dimensions – whichever report carries them.
    $staticData = $raw['Message']['ShipStaticData'] ?? null;
    $partReport = $raw['Message']['StaticDataReport'] ?? null;
    $reportA = ($partReport['ReportA']['Valid'] ?? false) ? $partReport['ReportA'] : null;
    $reportB = ($partReport['ReportB']['Valid'] ?? false) ? $partReport['ReportB'] : null;
    $staticName = trim((string) ($staticData['Name'] ?? $reportA['Name'] ?? ''));
    $metaName = trim((string) ($meta['ShipName'] ?? ''));
    $vessel['name'] = $staticName !== '' ? $staticName : ($vessel['name'] !== '' ? $vessel['name'] : $metaName);
    $typeCode = $staticData['Type'] ?? $reportB['ShipType'] ?? 0;
    if ($typeCode) $vessel['typeCode'] = (int) $typeCode;
    [$length, $width] = mg3d_ais_dimensions($staticData['Dimension'] ?? $reportB['Dimension'] ?? null);
    if ($length !== null) $vessel['lengthM'] = $length;
    if ($width !== null) $vessel['widthM'] = $width;
    // Draught rides with the name and dimensions – only the full static
    // report carries it, and 0 is AIS for "not reported", not a value.
    $draught = $staticData['MaximumStaticDraught'] ?? null;
    if (is_numeric($draught) && $draught > 0) $vessel['draughtM'] = (float) $draught;

    if ($vessel['lat'] !== null) $state[$mmsi] = $vessel;
}

/**
 * Lists vessels with a fresh position, sorted by MMSI. Stale records
 * stay in the state as memory until MG3D_AIS_STATIC_KEEP_MS – see the
 * constant above.
 */
function mg3d_ais_vessels(array &$state, int $nowMs): array
{
    $fresh = [];
    foreach ($state as $mmsi => $vessel) {
        $age = $nowMs - $vessel['positionAt'];
        if ($age > MG3D_AIS_STATIC_KEEP_MS) {
            unset($state[$mmsi]);
        } elseif ($age <= MG3D_AIS_EXPIRE_MS) {
            $fresh[$mmsi] = $vessel;
        }
    }
    ksort($fresh);
    return array_values($fresh);
}

/** Takes a ship out of the fleet before her fixes expire. Mirror of dropVessel. */
function mg3d_ais_drop(array &$state, int $id, int $nowMs): void
{
    if (!isset($state[$id])) return;
    if ($id < MG3D_AIS_FIRST_MMSI) {
        unset($state[$id]);
        return;
    }
    $state[$id]['positionAt'] = min($state[$id]['positionAt'], $nowMs - MG3D_AIS_EXPIRE_MS - 1);
    $state[$id]['track'] = [];
}

// ---------------------------------------------------------------------------
// WebSocket client (proven by ais-test.php on this hosting)
// ---------------------------------------------------------------------------

/** Sends one masked client frame (RFC 6455: client frames MUST be masked). */
function mg3d_ws_send($fp, int $opcode, string $payload): void
{
    $len = strlen($payload);
    $header = chr(0x80 | $opcode);
    if ($len < 126) {
        $header .= chr(0x80 | $len);
    } elseif ($len < 65536) {
        $header .= chr(0x80 | 126) . pack('n', $len);
    } else {
        $header .= chr(0x80 | 127) . pack('N', 0) . pack('N', $len);
    }
    $mask = random_bytes(4);
    for ($i = 0; $i < $len; $i++) {
        $payload[$i] = $payload[$i] ^ $mask[$i % 4];
    }
    fwrite($fp, $header . $mask . $payload);
}

/** Extracts one complete frame from the buffer front, null while partial. */
function mg3d_ws_parse(string &$buffer): ?array
{
    $available = strlen($buffer);
    if ($available < 2) return null;
    $b0 = ord($buffer[0]);
    $b1 = ord($buffer[1]);
    $fin = ($b0 & 0x80) !== 0;
    $opcode = $b0 & 0x0F;
    $masked = ($b1 & 0x80) !== 0;
    $len = $b1 & 0x7F;
    $offset = 2;
    if ($len === 126) {
        if ($available < 4) return null;
        $len = unpack('n', substr($buffer, 2, 2))[1];
        $offset = 4;
    } elseif ($len === 127) {
        if ($available < 10) return null;
        $parts = unpack('N2', substr($buffer, 2, 8));
        $len = ($parts[1] << 32) | $parts[2];
        $offset = 10;
    }
    $maskLen = $masked ? 4 : 0;
    if ($available < $offset + $maskLen + $len) return null;
    $payload = substr($buffer, $offset + $maskLen, $len);
    if ($masked) {
        $mask = substr($buffer, $offset, 4);
        for ($i = 0; $i < $len; $i++) {
            $payload[$i] = $payload[$i] ^ $mask[$i % 4];
        }
    }
    $buffer = substr($buffer, $offset + $maskLen + $len);
    return ['fin' => $fin, 'opcode' => $opcode, 'payload' => $payload];
}

/**
 * The cities with AIS, from the first directory that holds any city.json:
 * slug → box in degrees (west/south/east/north). Definitions with
 * ais.enabled false are left out. Empty when nothing is found, which is
 * a deployment error and gets a log line, unlike the transient failures
 * around it.
 *
 * @return array<string, array{west:float,south:float,east:float,north:float}>
 */
function mg3d_ais_cities(): array
{
    foreach (MG3D_AIS_CITY_DIRS as $dir) {
        $files = glob($dir . '/*/city.json');
        if (!is_array($files) || $files === []) continue;
        sort($files);
        $cities = [];
        foreach ($files as $file) {
            $data = json_decode((string) file_get_contents($file), true);
            if (!is_array($data)) continue;
            $slug = $data['slug'] ?? basename(dirname($file));
            $box = $data['boundingBox'] ?? null;
            if (!is_string($slug) || !is_array($box)
                || !isset($box['west'], $box['south'], $box['east'], $box['north'])) {
                error_log('ais.php: ' . $file . ' carries no usable boundingBox');
                continue;
            }
            $ais = $data['ais'] ?? [];
            if (is_array($ais) && array_key_exists('enabled', $ais) && $ais['enabled'] === false) continue;
            $cities[$slug] = [
                'west' => (float) $box['west'],
                'south' => (float) $box['south'],
                'east' => (float) $box['east'],
                'north' => (float) $box['north'],
                'simulatedSizes' => is_array($ais['simulatedSizes'] ?? null) ? $ais['simulatedSizes'] : [],
            ];
        }
        return $cities;
    }
    error_log('ais.php: no cities/<slug>/city.json found (' . implode(', ', MG3D_AIS_CITY_DIRS) . ')');
    return [];
}

/**
 * Every city's box as the stream wants it ([[lat, lon] SW, [lat, lon] NE]
 * each), in city order – null when there is none to subscribe with.
 */
function mg3d_ais_bboxes(): ?array
{
    $boxes = [];
    foreach (mg3d_ais_cities() as $box) {
        $boxes[] = [
            [$box['south'], $box['west']],
            [$box['north'], $box['east']],
        ];
    }
    return $boxes === [] ? null : $boxes;
}

/** Whether a position lies inside a city's box (edges included). */
function mg3d_ais_inside(array $box, $lat, $lon): bool
{
    return is_numeric($lat) && is_numeric($lon)
        && $lon >= $box['west'] && $lon <= $box['east']
        && $lat >= $box['south'] && $lat <= $box['north'];
}

// ---------------------------------------------------------------------------
// The archive – the PHP twin of the writer in src/lib/ais-archive.ts
// ---------------------------------------------------------------------------

/**
 * Where the archive lives: beside the API key two levels up, above the
 * docroot – the deploy's rsync --delete never reaches there, and neither
 * does the web – or, when that cannot be written, the temp directory the
 * state file is in. Null when neither can be, which is logged once per
 * request rather than failing the request: the live fleet does not
 * depend on the recording.
 */
function mg3d_ais_archive_dir(): ?string
{
    foreach ([__DIR__ . '/../../ais-archive', sys_get_temp_dir() . '/mg3d-ais-archive'] as $dir) {
        if (is_dir($dir) ? is_writable($dir) : @mkdir($dir, 0755, true)) return $dir;
    }
    error_log('ais.php: no writable directory for the AIS archive');
    return null;
}

/** The hour file a moment belongs to, as its name: UTC "YYYY-MM-DDTHH". */
function mg3d_ais_archive_hour_key(int $ms): string
{
    return gmdate('Y-m-d\TH', intdiv($ms, 1000));
}

/** The start of a named hour in unix seconds, null for anything else. */
function mg3d_ais_archive_hour_start(string $key): ?int
{
    if (!preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}$/', $key)) return null;
    // The '!' resets what the format does not name to zero – without it
    // the missing minutes and seconds would be the current ones.
    $at = DateTimeImmutable::createFromFormat('!Y-m-d\TH', $key, new DateTimeZone('UTC'));
    return $at === false ? null : $at->getTimestamp();
}

function mg3d_ais_archive_file(string $dir, string $slug, string $hourKey): string
{
    return $dir . '/' . $slug . '/' . $hourKey . '.ndjson';
}

/**
 * A vessel's static data as the archive keeps it – the fields no fix
 * carries, and the course she last held under way, which a snapshot's
 * fix (her last, at rest) cannot say.
 */
function mg3d_ais_archive_static(array $vessel): array
{
    return [
        'mmsi' => $vessel['mmsi'],
        'name' => $vessel['name'],
        'typeCode' => $vessel['typeCode'],
        'lengthM' => $vessel['lengthM'],
        'widthM' => $vessel['widthM'],
        'draughtM' => $vessel['draughtM'],
        'lastCourseDeg' => $vessel['lastCourseDeg'],
    ];
}

/**
 * What a change of static data is judged by: the line without the
 * course, which changes with every fix under way and is carried by the
 * fixes themselves. Mirror of staticSignature in ais-archive.ts.
 */
function mg3d_ais_archive_static_signature(array $vessel): string
{
    $static = mg3d_ais_archive_static($vessel);
    unset($static['lastCourseDeg']);
    return json_encode($static);
}

/**
 * The vessel's last fix as a line: [mmsi, ms, lat, lon, sog, cog,
 * heading, navStatus]. The track's last point is that fix as it was
 * heard; the record's own fields stand in for a record without a track.
 */
function mg3d_ais_archive_fix(array $vessel): array
{
    $track = $vessel['track'];
    $last = $track === [] ? null : $track[count($track) - 1];
    if ($last !== null && $last[0] === $vessel['positionAt']) {
        return [$vessel['mmsi'], $last[0], $last[1], $last[2], $last[3], $last[4], $last[5], $vessel['navStatus']];
    }
    return [$vessel['mmsi'], $vessel['positionAt'], $vessel['lat'], $vessel['lon'],
        $vessel['sogKn'], $vessel['cogDeg'], $vessel['headingDeg'], $vessel['navStatus']];
}

/**
 * The lines an hour file opens with: every ship with a fresh position
 * inside the box, sorted by MMSI, her static data and her last fix.
 */
function mg3d_ais_archive_snapshot(array &$state, int $nowMs, array $box): string
{
    $text = '';
    foreach (mg3d_ais_vessels($state, $nowMs) as $vessel) {
        if (!mg3d_ais_inside($box, $vessel['lat'], $vessel['lon'])) continue;
        $text .= json_encode(mg3d_ais_archive_static($vessel)) . "\n"
            . json_encode(mg3d_ais_archive_fix($vessel)) . "\n";
    }
    return $text;
}

/** Deletes a city's hour files named before $oldestKept. */
function mg3d_ais_archive_prune(string $cityDir, string $oldestKept): void
{
    foreach (glob($cityDir . '/*.ndjson') ?: [] as $file) {
        if (basename($file, '.ndjson') < $oldestKept) @unlink($file);
    }
}

/**
 * Folds one message into the state (mg3d_ais_merge) and records what it
 * changed: the fix it carried, and the static data when that is new. A
 * city whose hour file does not exist yet gets the snapshot instead –
 * taken after the merge, so it already holds this ship and this fix –
 * and its files older than the retention go. Line for line the twin of
 * AisArchiveWriter.record in src/lib/ais-archive.ts.
 */
function mg3d_ais_archive_record(array &$state, array $raw, int $nowMs, array $cities, string $dir): void
{
    $mmsi = $raw['MetaData']['MMSI'] ?? null;
    if (!is_int($mmsi) || $mmsi <= 0) return;
    $before = $state[$mmsi] ?? null;
    $beforePositionAt = $before['positionAt'] ?? 0;
    $beforeStatic = $before === null ? null : mg3d_ais_archive_static_signature($before);
    mg3d_ais_merge($state, $raw, $nowMs);
    $vessel = $state[$mmsi] ?? null;
    if ($vessel === null) return;

    $lines = '';
    if (mg3d_ais_archive_static_signature($vessel) !== $beforeStatic) {
        $lines .= json_encode(mg3d_ais_archive_static($vessel)) . "\n";
    }
    if ($vessel['positionAt'] !== $beforePositionAt) {
        $lines .= json_encode(mg3d_ais_archive_fix($vessel)) . "\n";
    }
    if ($lines === '') return;

    $hourKey = mg3d_ais_archive_hour_key($nowMs);
    foreach ($cities as $slug => $box) {
        if (!mg3d_ais_inside($box, $vessel['lat'], $vessel['lon'])) continue;
        $file = mg3d_ais_archive_file($dir, $slug, $hourKey);
        if (is_file($file)) @file_put_contents($file, $lines, FILE_APPEND | LOCK_EX);
        else mg3d_ais_archive_open($file, $state, $nowMs, $box);
    }
}

/** Begins a city's hour with its snapshot, and lets the files past the retention go. */
function mg3d_ais_archive_open(string $file, array &$state, int $nowMs, array $box): void
{
    $cityDir = dirname($file);
    if (!is_dir($cityDir) && !@mkdir($cityDir, 0755, true)) return;
    mg3d_ais_archive_prune(
        $cityDir,
        mg3d_ais_archive_hour_key($nowMs - MG3D_AIS_ARCHIVE_KEEP_HOURS * 3600_000)
    );
    @file_put_contents($file, mg3d_ais_archive_snapshot($state, $nowMs, $box), FILE_APPEND | LOCK_EX);
}

/**
 * Takes a ship out of the fleet and says so in the hour file. The twin of
 * AisArchiveWriter.leave in src/lib/ais-archive.ts.
 */
function mg3d_ais_archive_leave(array &$state, int $id, int $nowMs, array $cities, string $dir): void
{
    $vessel = $state[$id] ?? null;
    if ($vessel === null) return;
    mg3d_ais_drop($state, $id, $nowMs);
    foreach ($cities as $slug => $box) {
        $file = mg3d_ais_archive_file($dir, $slug, mg3d_ais_archive_hour_key($nowMs));
        if (!mg3d_ais_inside($box, $vessel['lat'], $vessel['lon'])) continue;
        if (!is_file($file)) mg3d_ais_archive_open($file, $state, $nowMs, $box);
        @file_put_contents($file, json_encode(['mmsi' => $id, 'goneAt' => $nowMs]) . "\n", FILE_APPEND | LOCK_EX);
    }
}

/**
 * Serves one hour file of one city (?hour=YYYY-MM-DDTHH), from the byte
 * ?from= on – the app fetches the hour still being written for its tail
 * every few seconds and would not want the whole file each time. A
 * closed hour is complete and cacheable; an open one, and any tail,
 * must not be cached. 404 where nothing was recorded, 416 for a start
 * beyond the end (nothing new).
 */
function mg3d_ais_archive_serve(?string $dir, string $slug, string $hourKey, int $from): void
{
    $hourStart = mg3d_ais_archive_hour_start($hourKey);
    $file = $dir === null || $hourStart === null ? null : mg3d_ais_archive_file($dir, $slug, $hourKey);
    if ($file === null || !is_file($file)) {
        http_response_code(404);
        echo json_encode(['error' => 'No recording for this hour']);
        return;
    }
    $size = (int) filesize($file);
    if ($from < 0 || $from > $size) {
        http_response_code(416);
        header('Content-Range: bytes */' . $size);
        return;
    }
    $closed = ($hourStart + 3600 + MG3D_AIS_ARCHIVE_SETTLE_SECONDS) * 1000 < mg3d_now_ms();
    header('Content-Type: application/x-ndjson');
    header('Cache-Control: ' . ($closed && $from === 0 ? 'public, max-age=86400' : 'no-store'));
    header('Content-Length: ' . ($size - $from));
    // Exactly the bytes announced – the file may grow while they go out
    $in = fopen($file, 'rb');
    $out = fopen('php://output', 'wb');
    if ($in !== false && $out !== false && $size > $from) {
        stream_copy_to_stream($in, $out, $size - $from, $from);
    }
    if ($in !== false) fclose($in);
    if ($out !== false) fclose($out);
}

// ---------------------------------------------------------------------------
// EuRIS – the PHP twin of src/lib/ais-euris.ts, where the reasons are
// ---------------------------------------------------------------------------

/** The page of a city's box, and the margin round it, that starts at the $skip-th ship. */
function mg3d_euris_page_url(array $box, int $skip): string
{
    $edge = fn(float $deg): float => round($deg, 4);
    return MG3D_EURIS_URL
        . '?minLat=' . $edge($box['south'] - MG3D_EURIS_BOX_PADDING_DEG)
        . '&minLon=' . $edge($box['west'] - MG3D_EURIS_BOX_PADDING_DEG)
        . '&maxLat=' . $edge($box['north'] + MG3D_EURIS_BOX_PADDING_DEG)
        . '&maxLon=' . $edge($box['east'] + MG3D_EURIS_BOX_PADDING_DEG)
        . '&pageSize=' . MG3D_EURIS_PAGE_SIZE . '&skip=' . $skip;
}

/** "2026-12-25T08:19:23.9491321+00:00" as unix ms; null for anything else. */
function mg3d_euris_time($value): ?int
{
    if (!is_string($value)) return null;
    if (!preg_match('/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/', $value, $m)) {
        return null;
    }
    $seconds = gmmktime((int) $m[4], (int) $m[5], (int) $m[6], (int) $m[2], (int) $m[3], (int) $m[1]);
    $ms = isset($m[7]) ? (int) substr($m[7] . '00', 0, 3) : 0;
    return $seconds * 1000 + $ms;
}

/** A positive number, 0 for everything else. */
function mg3d_euris_num($value): float
{
    return (is_int($value) || is_float($value)) && $value > 0 ? (float) $value : 0.0;
}

/**
 * One track as an AIS message, or null where it says nothing usable.
 * speedGround is in knots, whatever EuRIS's documentation says (km/h) –
 * measured, see eurisMessage.
 */
function mg3d_euris_message(array $track): ?array
{
    $measuredAt = mg3d_euris_time($track['positionMeasuredAt'] ?? null);
    $lat = $track['lat'] ?? null;
    $lon = $track['lon'] ?? null;
    if ($measuredAt === null || !(is_int($lat) || is_float($lat)) || !(is_int($lon) || is_float($lon))) return null;
    if (($track['isLost'] ?? null) === true || abs($lat) > 90) return null;
    $mmsi = is_int($track['mmsi'] ?? null) ? $track['mmsi'] : 0;
    $named = $mmsi >= MG3D_AIS_FIRST_MMSI;
    $trackId = $track['trackId'] ?? '';
    $id = $named ? $mmsi : (is_string($trackId) && preg_match('/^\d{1,8}$/D', $trackId) ? (int) $trackId : 0);
    if ($id <= 0) return null;

    $length = mg3d_euris_num($track['dimensionA'] ?? null) + mg3d_euris_num($track['dimensionB'] ?? null);
    if ($length <= 0) $length = mg3d_euris_num($track['length'] ?? null);
    $width = mg3d_euris_num($track['dimensionC'] ?? null) + mg3d_euris_num($track['dimensionD'] ?? null);
    if ($width <= 0) $width = mg3d_euris_num($track['beam'] ?? null);
    $name = $named ? (string) ($track['name'] ?? '') : '';
    $sog = $track['speedGround'] ?? null;
    $cog = $track['courseGround'] ?? null;
    $report = [
        'Latitude' => $lat,
        'Longitude' => $lon,
        'Sog' => (is_int($sog) || is_float($sog)) && $sog >= 0 ? $sog : 102.3,
        'Cog' => (is_int($cog) || is_float($cog)) && $cog >= 0 ? $cog : 360,
        'TrueHeading' => 511,
    ];
    $status = $track['navigationalStatus'] ?? null;
    if (is_int($status) && $status >= 0 && $status <= 15) $report['NavigationalStatus'] = $status;
    return [
        'PositionAt' => $measuredAt,
        'MessageType' => 'EurisTrack',
        'MetaData' => ['MMSI' => $id, 'ShipName' => $name, 'latitude' => $lat, 'longitude' => $lon],
        'Message' => [
            'PositionReport' => $report,
            'ShipStaticData' => [
                'Name' => $name,
                'Type' => (int) mg3d_euris_num($track['aisShipType'] ?? null),
                'Dimension' => ['A' => $length, 'C' => $width],
            ],
        ],
    ];
}

/** Where a ship was at a moment, off her own fixes, as [lat, lon]; null where it would be a guess. */
function mg3d_euris_position_at(array $track, int $atMs): ?array
{
    if ($track === []) return null;
    $end = fn(array $p): ?array => abs($p[0] - $atMs) <= MG3D_EURIS_TWIN_END_MS
        || ($p[3] !== null && $p[3] < MG3D_AIS_UNDER_WAY_SOG_KN) ? [$p[1], $p[2]] : null;
    $last = $track[count($track) - 1];
    if ($atMs <= $track[0][0]) return $end($track[0]);
    if ($atMs >= $last[0]) return $end($last);
    $i = 0;
    while ($track[$i + 1][0] <= $atMs) $i++;
    $a = $track[$i];
    $b = $track[$i + 1];
    $u = ($atMs - $a[0]) / ($b[0] - $a[0]);
    return [$a[1] + ($b[1] - $a[1]) * $u, $a[2] + ($b[2] - $a[2]) * $u];
}

/** Metres between two [lat, lon]. */
function mg3d_euris_apart(array $a, array $b): float
{
    $northM = ($b[0] - $a[0]) * 111320;
    $eastM = ($b[1] - $a[1]) * 111320 * cos($a[0] * M_PI / 180);
    return sqrt($northM * $northM + $eastM * $eastM);
}

/** A record's track; one written before tracks existed, or pruned bare, is her last fix. */
function mg3d_euris_fixes(array $vessel): array
{
    return $vessel['track'] !== [] ? $vessel['track'] : [[$vessel['positionAt'], $vessel['lat'], $vessel['lon'],
        $vessel['sogKn'], $vessel['cogDeg'], $vessel['headingDeg']]];
}

/**
 * Takes one round of EuRIS's answers: hands every fix that is news to
 * $take, and to $leave every ship that is to go from the fleet. Step for
 * step the twin of takeEurisTracks, which says what is left out and why.
 * $twins is trackId → [mmsi, left].
 */
function mg3d_euris_take(
    array &$state,
    array &$twins,
    array $tracks,
    array $cities,
    int $nowMs,
    callable $take,
    callable $leave
): void {
    $fixes = [];
    foreach ($tracks as $track) {
        $raw = is_array($track) ? mg3d_euris_message($track) : null;
        if ($raw === null) continue;
        $id = $raw['MetaData']['MMSI'];
        $at = $raw['PositionAt'];
        $lat = $raw['MetaData']['latitude'];
        $lon = $raw['MetaData']['longitude'];
        if ($at < $nowMs - MG3D_AIS_EXPIRE_MS || $at > $nowMs + MG3D_AIS_MESSAGE_TIME_AHEAD_MS) continue;
        $around = array_filter($cities, fn(array $city): bool => mg3d_ais_inside($city, $lat, $lon));
        if ($around === []) continue;
        if (isset($fixes[$id]) && $fixes[$id]['at'] >= $at) continue;
        $lengthM = $raw['Message']['ShipStaticData']['Dimension']['A'];
        $widthM = $raw['Message']['ShipStaticData']['Dimension']['C'];
        if ($id < MG3D_AIS_FIRST_MMSI) {
            foreach ($around as $city) {
                foreach ($city['simulatedSizes'] ?? [] as [$l, $w]) {
                    if ((float) $l === $lengthM && (float) $w === $widthM) continue 3;
                }
            }
        }
        $fixes[$id] = ['id' => $id, 'raw' => $raw, 'at' => $at, 'lat' => $lat, 'lon' => $lon,
            'sogKn' => $raw['Message']['PositionReport']['Sog'], 'lengthM' => $lengthM];
    }

    // The pairs there are: does each still hold?
    $held = [];
    $taken = [];
    foreach (array_keys($twins) as $id) {
        $fix = $fixes[$id] ?? null;
        [$mmsi, $left] = $twins[$id];
        $named = $state[$mmsi] ?? null;
        if ($named === null || $nowMs - $named['positionAt'] > MG3D_AIS_EXPIRE_MS) {
            unset($twins[$id]);
            continue;
        }
        if ($fix !== null) {
            $there = mg3d_euris_position_at(mg3d_euris_fixes($named), $fix['at']);
            $silent = $fix['at'] - $named['positionAt'] > MG3D_EURIS_TWIN_SILENCE_MS;
            $together = $there !== null
                ? mg3d_euris_apart($there, [$fix['lat'], $fix['lon']]) <= MG3D_EURIS_TWIN_PART_M
                : !$silent;
            if (!$together && !$silent) {
                unset($twins[$id]);
                continue;
            }
            $left = !$together;
        } elseif ($nowMs - $named['positionAt'] <= MG3D_EURIS_TWIN_SILENCE_MS) {
            $left = false;
        }
        $twins[$id] = [$mmsi, $left];
        $taken[$mmsi] = true;
        if (!$left) $held[$id] = true;
        $quiet = $left ? $named : ($state[$id] ?? null);
        if ($quiet === null || $nowMs - $quiet['positionAt'] <= MG3D_AIS_PLAYBACK_DELAY_MS) continue;
        $leave($quiet['mmsi']);
        if ($left) unset($twins[$id]);
    }

    // New pairs, the nearest first
    $namedShips = [];
    foreach ($state as $mmsi => $vessel) {
        if ($mmsi < MG3D_AIS_FIRST_MMSI || isset($taken[$mmsi])) continue;
        if ($nowMs - $vessel['positionAt'] <= MG3D_AIS_EXPIRE_MS) $namedShips[] = $vessel;
    }
    $pairs = [];
    foreach ($fixes as $id => $fix) {
        if ($id >= MG3D_AIS_FIRST_MMSI || isset($twins[$id])) continue;
        $own = [];
        if (isset($state[$id])) {
            foreach (mg3d_euris_fixes($state[$id]) as $p) {
                if ($p[0] < $fix['at']) $own[] = $p;
            }
        }
        $own[] = [$fix['at'], $fix['lat'], $fix['lon'], $fix['sogKn'], null, null];
        foreach ($namedShips as $vessel) {
            if (abs($vessel['lat'] - $fix['lat']) > 0.02 || abs($vessel['lon'] - $fix['lon']) > 0.035) continue;
            if ($fix['lengthM'] > 0 && $vessel['lengthM'] !== null
                && abs($fix['lengthM'] - $vessel['lengthM']) > MG3D_EURIS_TWIN_LENGTH_M) continue;
            $both = min($fix['at'], $vessel['positionAt']);
            $a = mg3d_euris_position_at($own, $both);
            $b = mg3d_euris_position_at(mg3d_euris_fixes($vessel), $both);
            if ($a === null || $b === null) continue;
            $meters = mg3d_euris_apart($a, $b);
            if ($meters <= MG3D_EURIS_TWIN_RADIUS_M) $pairs[] = [$meters, $id, $vessel['mmsi']];
        }
    }
    sort($pairs);
    foreach ($pairs as [, $id, $mmsi]) {
        if (isset($twins[$id]) || isset($taken[$mmsi])) continue;
        $twins[$id] = [$mmsi, false];
        $taken[$mmsi] = true;
        $held[$id] = true;
    }

    foreach ($fixes as $id => $fix) {
        if (isset($held[$id])) continue;
        if (isset($state[$id]) && $state[$id]['positionAt'] >= $fix['at']) continue;
        $take($fix['raw']);
    }
}

/**
 * Every ship EuRIS has in and around the cities' boxes, or null when not
 * one page came back. The first page of every city goes out in one go and
 * says how many more there are, which go out in a second. A page that
 * fails is left out of the round, its ships have their next fix a round
 * later.
 */
function mg3d_euris_fetch(array $cities, string $token, float $deadline): ?array
{
    $first = [];
    foreach ($cities as $slug => $box) $first["$slug 1"] = mg3d_euris_page_url($box, 0);
    $pages = mg3d_euris_pages($first, $token, $deadline);
    $more = [];
    foreach ($cities as $slug => $box) {
        $count = (int) ($pages["$slug 1"]['count'] ?? 0);
        $last = min(MG3D_EURIS_MAX_PAGES, (int) ceil($count / MG3D_EURIS_PAGE_SIZE));
        for ($page = 2; $page <= $last; $page++) {
            $more["$slug $page"] = mg3d_euris_page_url($box, ($page - 1) * MG3D_EURIS_PAGE_SIZE);
        }
    }
    $pages += mg3d_euris_pages($more, $token, $deadline);
    return $pages === [] ? null : array_merge(...array_column($pages, 'items'));
}

/** Fetches pages side by side; answers name → page for those that came back whole. */
function mg3d_euris_pages(array $urls, string $token, float $deadline): array
{
    $left = $deadline - microtime(true);
    if ($urls === [] || $left < 1) return [];
    $headers = ['Accept: application/json', 'User-Agent: mini-germany-3d (https://minigermany3d.com)'];
    if ($token !== '') $headers[] = 'Authorization: Bearer ' . $token;
    $multi = curl_multi_init();
    // The others wait their turn, and their timeout runs meanwhile
    curl_multi_setopt($multi, CURLMOPT_MAX_TOTAL_CONNECTIONS, MG3D_EURIS_CONNECTIONS);
    curl_multi_setopt($multi, CURLMOPT_PIPELINING, CURLPIPE_NOTHING);
    $handles = [];
    foreach ($urls as $name => $url) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT_MS => (int) ($left * 1000),
            CURLOPT_ENCODING => '',
            CURLOPT_HTTPHEADER => $headers,
        ]);
        curl_multi_add_handle($multi, $ch);
        $handles[$name] = $ch;
    }
    do {
        $status = curl_multi_exec($multi, $running);
        if ($running) curl_multi_select($multi, 0.5);
    } while ($running && $status === CURLM_OK && microtime(true) < $deadline);
    $pages = [];
    foreach ($handles as $name => $ch) {
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $body = $code === 200 ? json_decode((string) curl_multi_getcontent($ch), true) : null;
        if (is_array($body['items'] ?? null)) $pages[$name] = $body;
        else error_log("ais.php: EuRIS answered HTTP $code for page $name " . curl_error($ch));
        curl_multi_remove_handle($multi, $ch);
    }
    curl_multi_close($multi);
    return $pages;
}

/**
 * One listen window: connect, subscribe, merge everything heard into
 * $state – through $record where given, which is how the archive is
 * written. $between runs once a second or so and answers whether it
 * changed the state: EuRIS is polled there, its few seconds buffered by
 * the socket. Answers whether a SHIP was heard – a confirmation or an
 * error is not one, and counting it as one hid the end of aisstream for
 * two days behind a state that looked fresh. The previous state stays
 * where nothing was.
 */
function mg3d_ais_listen(
    array &$state,
    string $apiKey,
    int $listenSeconds,
    ?callable $onFlush = null,
    ?float $hardDeadline = null,
    ?callable $record = null,
    ?callable $between = null
): bool {
    $bboxes = mg3d_ais_bboxes();
    if ($bboxes === null) return false;
    $context = stream_context_create(['ssl' => ['peer_name' => MG3D_AIS_HOST]]);
    $fp = @stream_socket_client(
        'ssl://' . MG3D_AIS_HOST . ':443', $errno, $errstr, 10, STREAM_CLIENT_CONNECT, $context
    );
    if ($fp === false) {
        error_log('ais.php: ' . MG3D_AIS_HOST . ' cannot be reached: ' . $errstr);
        return false;
    }

    $wsKey = base64_encode(random_bytes(16));
    fwrite($fp,
        'GET ' . MG3D_AIS_PATH . " HTTP/1.1\r\n" .
        'Host: ' . MG3D_AIS_HOST . "\r\n" .
        "Upgrade: websocket\r\n" .
        "Connection: Upgrade\r\n" .
        'Sec-WebSocket-Key: ' . $wsKey . "\r\n" .
        "Sec-WebSocket-Version: 13\r\n\r\n");
    stream_set_timeout($fp, 5);
    $buffer = '';
    while (strpos($buffer, "\r\n\r\n") === false && strlen($buffer) < 65536) {
        $chunk = fread($fp, 4096);
        if ($chunk === false || $chunk === '') {
            if (feof($fp) || stream_get_meta_data($fp)['timed_out']) break;
            continue;
        }
        $buffer .= $chunk;
    }
    $headerEnd = strpos($buffer, "\r\n\r\n");
    if ($headerEnd === false || !preg_match('#^HTTP/1\.[01] 101#', $buffer)) {
        fclose($fp);
        error_log('ais.php: ' . MG3D_AIS_HOST . ' refused the stream: ' . strtok($buffer, "\r\n"));
        return false;
    }
    // Bytes past the header block are already frames – keep them.
    $buffer = substr($buffer, $headerEnd + 4);

    mg3d_ws_send($fp, 0x1, json_encode(['APIKey' => $apiKey, 'BoundingBoxes' => $bboxes]));

    $fragment = '';
    $heard = false;
    stream_set_timeout($fp, 1);
    $deadline = microtime(true) + $listenSeconds;
    if ($hardDeadline !== null && $hardDeadline < $deadline) $deadline = $hardDeadline;
    $nextFlush = microtime(true) + MG3D_AIS_FLUSH_SECONDS;
    while (microtime(true) < $deadline) {
        $closed = false;
        while (($frame = mg3d_ws_parse($buffer)) !== null) {
            switch ($frame['opcode']) {
                case 0x0:
                case 0x1:
                case 0x2:
                    $fragment .= $frame['payload'];
                    if ($frame['fin']) {
                        $message = json_decode($fragment, true);
                        $fragment = '';
                        if (isset($message['error'])) {
                            error_log('ais.php: the stream says: ' . json_encode($message['error']));
                        } elseif (is_int($message['MetaData']['MMSI'] ?? null)) {
                            if ($record !== null) {
                                $record($state, $message, mg3d_now_ms());
                            } else {
                                mg3d_ais_merge($state, $message, mg3d_now_ms());
                            }
                            $heard = true;
                        }
                    }
                    break;
                case 0x8:
                    $closed = true;
                    break;
                case 0x9:
                    mg3d_ws_send($fp, 0xA, $frame['payload']);
                    break;
            }
            if ($closed) break;
        }
        if ($closed) break;
        if ($between !== null && $between($state)) $heard = true;
        if ($onFlush !== null && $heard && microtime(true) >= $nextFlush) {
            $onFlush($state);
            $nextFlush = microtime(true) + MG3D_AIS_FLUSH_SECONDS;
        }
        $chunk = fread($fp, 8192);
        if ($chunk !== false && $chunk !== '') {
            $buffer .= $chunk;
            continue;
        }
        if (feof($fp)) break;
    }
    fclose($fp);
    return $heard;
}

// ---------------------------------------------------------------------------
// State file, key lookup, serving
// ---------------------------------------------------------------------------

function mg3d_now_ms(): int
{
    return (int) round(microtime(true) * 1000);
}

/** A secret from the environment, else from the file the deploy writes next to this script; '' without either. */
function mg3d_ais_secret(string $variable, string $file): string
{
    $env = getenv($variable);
    if (is_string($env) && $env !== '') return trim($env);
    return is_readable($file) ? trim((string) file_get_contents($file)) : '';
}

/**
 * The key the keeper cron sends with ?listen= (&key=…): the environment
 * variable CRON_KEY, else cron-key.txt next to this script, which the
 * deploy writes from the repository secret CRON_KEY (ci.yml). Empty
 * without either, and then any caller may start the keeper. The twin in
 * aircraft.php guards ?record= the same way.
 */
function mg3d_ais_cron_key(): string
{
    return mg3d_ais_secret('CRON_KEY', __DIR__ . '/cron-key.txt');
}

/** @return array{listenedAt:int, state:array<int,array>, eurisAt:int, twins:array<int,array>} */
function mg3d_ais_load(string $stateFile): array
{
    $raw = @file_get_contents($stateFile);
    $data = is_string($raw) ? json_decode($raw, true) : null;
    if (!is_array($data) || !is_array($data['state'] ?? null)) {
        return ['listenedAt' => 0, 'state' => [], 'eurisAt' => 0, 'twins' => []];
    }
    // JSON object keys arrive as strings – vessels are keyed by int MMSI.
    $state = [];
    foreach ($data['state'] as $mmsi => $vessel) {
        if (!is_array($vessel)) continue;
        $mmsi = (int) $mmsi;
        // A state file written by an earlier deploy is missing whatever
        // fields were added since. Union with the defaults fills those in
        // (PHP's + keeps the keys the record already has), so a record
        // that predates a field arrives as null rather than as absent.
        $vessel = $vessel + mg3d_ais_default_vessel($mmsi);
        // The track additionally has to BE a list, not merely present.
        if (!is_array($vessel['track'])) $vessel['track'] = [];
        $state[$mmsi] = $vessel;
    }
    $twins = [];
    foreach (is_array($data['twins'] ?? null) ? $data['twins'] : [] as $id => $twin) {
        if (is_array($twin) && count($twin) === 2) $twins[(int) $id] = [(int) $twin[0], (bool) $twin[1]];
    }
    return [
        'listenedAt' => (int) ($data['listenedAt'] ?? 0),
        'state' => $state,
        'eurisAt' => (int) ($data['eurisAt'] ?? 0),
        'twins' => $twins,
    ];
}

function mg3d_ais_save(string $stateFile, array $state, int $listenedAt, int $eurisAt, array $twins): void
{
    $tmp = $stateFile . '.' . getmypid() . '.tmp';
    file_put_contents($tmp, json_encode([
        'listenedAt' => $listenedAt,
        'state' => $state,
        'eurisAt' => $eurisAt,
        'twins' => (object) $twins,
    ]));
    rename($tmp, $stateFile);
}

/**
 * Answers with the vessels of one city's box – the state holds every
 * city's ships, the browser asked for one harbor.
 */
function mg3d_ais_respond(array $state, int $listenedAt, ?array $box = null): void
{
    $nowMs = mg3d_now_ms();
    $vessels = mg3d_ais_vessels($state, $nowMs);
    if ($box !== null) {
        $vessels = array_values(array_filter(
            $vessels,
            fn(array $vessel) => mg3d_ais_inside($box, $vessel['lat'], $vessel['lon'])
        ));
    }
    // servedAt is the clock-skew anchor: positionAt stamps only compare
    // to the client's clock through the moment THIS response left, not
    // through the (possibly much older) moment the state was written.
    echo json_encode([
        'timestamp' => $listenedAt,
        'servedAt' => $nowMs,
        'vessels' => $vessels,
    ]);
}

// --- CLI: the boxes this script subscribes with ----------------------------
// scripts/test-ais-parity.mjs compares them against the city definitions.
if (PHP_SAPI === 'cli' && ($argv[1] ?? '') === '--bbox') {
    $bboxes = mg3d_ais_bboxes();
    if ($bboxes === null) exit(1);
    echo json_encode($bboxes), "\n";
    exit(0);
}

// --- CLI self-test: state migration ----------------------------------------
// Replays a STATE file (as written to disk) through the loader and prints
// what would be served. scripts/test-ais-state.mjs feeds it a record from
// before a field existed and insists every field comes back.
if (PHP_SAPI === 'cli' && ($argv[1] ?? '') === '--selftest-state') {
    $file = $argv[2] ?? '';
    $nowMs = (int) ($argv[3] ?? 0);
    if (!is_readable($file) || $nowMs <= 0) {
        fwrite(STDERR, "usage: php ais.php --selftest-state state.json <now-ms>\n");
        exit(2);
    }
    $data = mg3d_ais_load($file);
    echo json_encode([
        'timestamp' => $data['listenedAt'],
        'vessels' => mg3d_ais_vessels($data['state'], $nowMs),
    ]), "\n";
    exit(0);
}

// --- CLI self-test: EuRIS ----------------------------------------------------
// Takes entries of {atMs, tracks} (a round of EuRIS's answers) and {atMs,
// message} (one of the stream's), in order, and prints the fleet and the
// pairs after the last. scripts/test-ais-parity.mjs compares both.
if (PHP_SAPI === 'cli' && ($argv[1] ?? '') === '--selftest-euris') {
    $entries = json_decode((string) @file_get_contents($argv[2] ?? ''), true);
    if (!is_array($entries) || $entries === []) {
        fwrite(STDERR, "usage: php ais.php --selftest-euris entries.json\n");
        exit(2);
    }
    $state = [];
    $twins = [];
    $cities = mg3d_ais_cities();
    foreach ($entries as $entry) {
        $nowMs = $entry['atMs'];
        if (isset($entry['message'])) {
            mg3d_ais_merge($state, $entry['message'], $nowMs);
            continue;
        }
        mg3d_euris_take($state, $twins, $entry['tracks'], $cities, $nowMs,
            function (array $raw) use (&$state, $nowMs): void {
                mg3d_ais_merge($state, $raw, $nowMs);
            },
            function (int $id) use (&$state, $nowMs): void {
                mg3d_ais_drop($state, $id, $nowMs);
            });
    }
    $pairs = [];
    foreach ($twins as $id => [$mmsi, $left]) $pairs[] = [$id, $mmsi, $left];
    echo json_encode([
        'vessels' => mg3d_ais_vessels($state, $nowMs),
        'twins' => $pairs,
        'urls' => array_values(array_map(fn(array $box): string => mg3d_euris_page_url($box, 100), $cities)),
    ]), "\n";
    exit(0);
}

// --- CLI self-test: the archive --------------------------------------------
// Records a captured message file – entries of {atMs, message}, in order –
// into an archive directory, as a listen window would. The parity script
// scripts/test-ais-archive-parity.mjs runs the TypeScript writer over the
// same entries and compares the files line by line.
if (PHP_SAPI === 'cli' && ($argv[1] ?? '') === '--selftest-archive') {
    $file = $argv[2] ?? '';
    $dir = $argv[3] ?? '';
    if (!is_readable($file) || $dir === '' || !is_dir($dir)) {
        fwrite(STDERR, "usage: php ais.php --selftest-archive timed-messages.json <archive-dir>\n");
        exit(2);
    }
    $state = [];
    $cities = mg3d_ais_cities();
    $twins = [];
    $entries = json_decode((string) file_get_contents($file), true);
    foreach (is_array($entries) ? $entries : [] as $entry) {
        if (is_array($entry['tracks'] ?? null) && is_int($entry['atMs'] ?? null)) {
            mg3d_euris_take($state, $twins, $entry['tracks'], $cities, $entry['atMs'],
                function (array $raw) use (&$state, $entry, $cities, $dir): void {
                    mg3d_ais_archive_record($state, $raw, $entry['atMs'], $cities, $dir);
                },
                function (int $id) use (&$state, $entry, $cities, $dir): void {
                    mg3d_ais_archive_leave($state, $id, $entry['atMs'], $cities, $dir);
                });
            continue;
        }
        if (!is_array($entry['message'] ?? null) || !is_int($entry['atMs'] ?? null)) continue;
        mg3d_ais_archive_record($state, $entry['message'], $entry['atMs'], $cities, $dir);
    }
    exit(0);
}

// --- CLI self-test ---------------------------------------------------------
if (PHP_SAPI === 'cli' && ($argv[1] ?? '') === '--selftest') {
    $file = $argv[2] ?? '';
    $nowMs = (int) ($argv[3] ?? 0);
    if (!is_readable($file) || $nowMs <= 0) {
        fwrite(STDERR, "usage: php ais.php --selftest messages.json <now-ms>\n");
        exit(2);
    }
    $state = [];
    $messages = json_decode((string) file_get_contents($file), true);
    foreach (is_array($messages) ? $messages : [] as $message) {
        if (is_array($message)) mg3d_ais_merge($state, $message, $nowMs);
    }
    echo json_encode(['timestamp' => $nowMs, 'vessels' => mg3d_ais_vessels($state, $nowMs)]), "\n";
    exit(0);
}

// --- HTTP entry ------------------------------------------------------------
header('Content-Type: application/json');
header('Cache-Control: no-store');

// ?listen= is the keeper cron's alone – the app never sends it – and a
// call holds a PHP process for its window or its wait for the lock. With
// a cron key configured, one without the key is turned away before any
// work is done.
if (isset($_GET['listen'])) {
    $cronKey = mg3d_ais_cron_key();
    $given = $_GET['key'] ?? '';
    if ($cronKey !== '' && !(is_string($given) && hash_equals($cronKey, $given))) {
        http_response_code(403);
        echo json_encode(['error' => 'The keeper needs the cron key']);
        exit;
    }
}

$citySlug = $_GET['city'] ?? MG3D_AIS_DEFAULT_CITY;
$cities = mg3d_ais_cities();
if (!is_string($citySlug) || !isset($cities[$citySlug])) {
    http_response_code(404);
    echo json_encode(['error' => 'Unknown city']);
    exit;
}
$cityBox = $cities[$citySlug];

// A recorded hour is served from the archive and needs no stream – see
// mg3d_ais_archive_serve; the browser reads it when its clock is in the past.
if (isset($_GET['hour'])) {
    mg3d_ais_archive_serve(
        mg3d_ais_archive_dir(),
        $citySlug,
        is_string($_GET['hour']) ? $_GET['hour'] : '',
        (int) ($_GET['from'] ?? 0)
    );
    exit;
}

$apiKey = mg3d_ais_secret('OPENWATERS_KEY', __DIR__ . '/openwaters-key.txt');
$eurisToken = mg3d_ais_secret('EURIS_TOKEN', __DIR__ . '/euris-token.txt');

$stateFile = sys_get_temp_dir() . '/mg3d-ais-state.json';
$lockFile = sys_get_temp_dir() . '/mg3d-ais-state.lock';

$data = mg3d_ais_load($stateFile);
// A request that names its own window is the keeper cron. Freshness must
// not silence it: the browser's short windows hold the state inside the
// TTL almost continuously, so a keeper that trusted that freshness would
// answer from the cache and skip its window nearly every minute – which
// is the one thing it was deployed to prevent.
$keeper = isset($_GET['listen']);
// Freshness keys on when the last window STARTED: a long window must not
// push the next one further out – the blind gap between windows is what
// a moving ship's jump grows with.
$ageSeconds = (mg3d_now_ms() - $data['listenedAt']) / 1000;
if (!$keeper && $ageSeconds <= MG3D_AIS_TTL_SECONDS) {
    mg3d_ais_respond($data['state'], $data['listenedAt'], $cityBox);
    exit;
}

// Answer from the state either way, then listen with the response gone –
// nobody waits on a window, not even while the keeper queues for the lock.
mg3d_ais_respond($data['state'], $data['listenedAt'], $cityBox);
if (function_exists('fastcgi_finish_request')) {
    fastcgi_finish_request();
} else {
    flush();
}
set_time_limit(60);

$lock = fopen($lockFile, 'c');
if ($lock === false) exit;
$haveLock = flock($lock, LOCK_EX | LOCK_NB);
if (!$haveLock) {
    // A browser request gives up – whoever holds the lock is refreshing
    // the state anyway. The keeper waits the short window out instead of
    // losing its minute; the wall budget then shortens its own window by
    // whatever the wait cost, so it still ends in time for the next
    // minute's keeper to find the lock free.
    if (!$keeper) {
        fclose($lock);
        exit;
    }
    $waitUntil = microtime(true) + MG3D_AIS_LOCK_WAIT_SECONDS;
    while (!($haveLock = flock($lock, LOCK_EX | LOCK_NB)) && microtime(true) < $waitUntil) {
        usleep(250_000);
    }
    if (!$haveLock) {
        fclose($lock);
        exit;
    }
}

// The keeper asks for a longer window (?listen=45): higher listening
// duty cycle, smaller blind gaps, smoother ships – same single lock.
$listenSeconds = max(5, min(MG3D_AIS_LISTEN_MAX_SECONDS, (int) ($_GET['listen'] ?? MG3D_AIS_LISTEN_SECONDS)));
$requestStart = (float) ($_SERVER['REQUEST_TIME_FLOAT'] ?? microtime(true));
$windowStart = mg3d_now_ms();
// Re-read the state now that the lock is ours: a keeper that queued
// behind another window would otherwise save its pre-wait snapshot and
// silently drop every track point that window just recorded.
$data = mg3d_ais_load($stateFile);
$state = $data['state'];
$eurisAt = $data['eurisAt'];
$twins = $data['twins'];
$flush = function (array $flushState) use ($stateFile, $windowStart, &$eurisAt, &$twins): void {
    mg3d_ais_vessels($flushState, mg3d_now_ms()); // expiry prunes the copy
    mg3d_ais_save($stateFile, $flushState, $windowStart, $eurisAt, $twins);
};
// Every fix heard goes into the archive as well as into the state – one
// writer at a time, which the lock above already guarantees.
$archiveDir = mg3d_ais_archive_dir();
$record = $archiveDir === null
    ? null
    : function (array &$recordState, array $message, int $nowMs) use ($cities, $archiveDir): void {
        mg3d_ais_archive_record($recordState, $message, $nowMs, $cities, $archiveDir);
    };
$hardDeadline = $requestStart + MG3D_AIS_WALL_BUDGET_SECONDS;
// EuRIS, whenever its interval has passed: twice in a keeper's window.
// The moment is taken down before the round, so that a round that fails
// waits its turn like any other.
$pollEuris = function (array &$pollState) use ($cities, $eurisToken, $hardDeadline, $archiveDir, $record, &$eurisAt, &$twins): bool {
    $startedAt = mg3d_now_ms();
    if ($startedAt - $eurisAt < MG3D_EURIS_POLL_INTERVAL_MS) return false;
    $eurisAt = $startedAt;
    $tracks = mg3d_euris_fetch($cities, $eurisToken, min($hardDeadline, microtime(true) + MG3D_EURIS_ROUND_MAX_SECONDS));
    if ($tracks === null) return false;
    $nowMs = mg3d_now_ms();
    mg3d_euris_take($pollState, $twins, $tracks, $cities, $nowMs,
        function (array $raw) use (&$pollState, $record, $nowMs): void {
            if ($record !== null) $record($pollState, $raw, $nowMs);
            else mg3d_ais_merge($pollState, $raw, $nowMs);
        },
        function (int $id) use (&$pollState, $archiveDir, $cities, $nowMs): void {
            if ($archiveDir !== null) mg3d_ais_archive_leave($pollState, $id, $nowMs, $cities, $archiveDir);
            else mg3d_ais_drop($pollState, $id, $nowMs);
        });
    return true;
};
// The first round before the stream opens: its ships are in the state for
// the next request whatever the stream does.
$heard = $pollEuris($state);
if ($heard) $flush($state);
if ($apiKey !== '') {
    $heard = mg3d_ais_listen($state, $apiKey, $listenSeconds, $flush, $hardDeadline, $record, $pollEuris) || $heard;
}
// A stream that is missing or broke off leaves the keeper's window to EuRIS
$pollUntil = min($hardDeadline, $windowStart / 1000 + $listenSeconds);
while ($keeper && microtime(true) + 1 < $pollUntil) {
    sleep(1);
    if ($pollEuris($state)) {
        $heard = true;
        $flush($state);
    }
}
if ($heard) {
    // A window that never even reached a source keeps the old
    // listenedAt – the next request retries right away instead of
    // trusting a freshness the failed window did not earn.
    $flush($state);
}
flock($lock, LOCK_UN);
fclose($lock);
