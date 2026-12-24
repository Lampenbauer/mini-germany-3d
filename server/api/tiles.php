<?php
/**
 * Hands out the sessions of Google's Photorealistic 3D Tiles: asks
 * Cesium ion for the tileset's address (asset 2275207) once per session
 * and answers it to the browser, which loads the tiles from Google
 * itself – the shape src/lib/tiles-session.ts reads, and the dev
 * middleware (vite.config.ts) answers alike, without the limits.
 *
 * Why it goes through here: ion counts a session per call of that
 * endpoint, the free plan has 1000 a month, and ion offers no limit per
 * token or visitor. The token used to be in the browser bundle, locked
 * to the site's domain – a check of the Referer header, which any script
 * can send – and on 10 December 2026 it was used for 6729 sessions in
 * one day. Here the token stays on the server, and what is handed out is
 * counted: MG3D_TILES_PER_DAY for everyone together, MG3D_TILES_PER_IP
 * for one address. Past either the answer is 429 and the app shows the
 * flat map.
 *
 * One ion call per session handed out, never a cached answer: the answer
 * is the same every time, but serving it from a cache would be running
 * past ion's count.
 *
 * Answers: 200 { url, attributions }, 403 from another site, 405 for
 * anything but POST (a crawler following links takes no session), 429
 * past a limit, 502 when ion fails (the session is given back), 503
 * without a token or a place to count in – never a session uncounted.
 *
 * Token (never in the repo): first hit of
 *   - environment variable CESIUM_ION_TOKEN
 *   - ion-token.txt next to this script – the deploy writes it from the
 *     repository secret CESIUM_ION_TOKEN (ci.yml)
 *
 * The count lives above the docroot (tiles-sessions/, beside the
 * archives), where the deploy's rsync --delete never reaches. Addresses
 * are kept as hashes only, salted with a random value that is thrown
 * away with the day's count.
 *
 * Self-test (CLI, no network), used by scripts/test-tiles-limit.mjs:
 *   php tiles.php --selftest <state-dir> < requests.json
 * takes [{ at, ip, ion }, …] – unix seconds, address, whether ion
 * answers – and prints the status of each.
 */

declare(strict_types=1);

const MG3D_TILES_ENDPOINT = 'https://api.cesium.com/v1/assets/2275207/endpoint';
/** The token is locked to this site in the ion account; ion checks the header. */
const MG3D_TILES_REFERER = 'https://minigermany3d.com/';
/**
 * Sessions a UTC day for everyone together. Not a month's guarantee: used
 * up every day, 45 pass the plan's 1000 a month on the 23rd (32 would not).
 */
const MG3D_TILES_PER_DAY = 45;
/** Sessions a UTC day for one address (an IPv6 /64 counts as one). */
const MG3D_TILES_PER_IP = 12;

function mg3d_tiles_token(): string
{
    $env = getenv('CESIUM_ION_TOKEN');
    if (is_string($env) && $env !== '') return trim($env);
    $file = __DIR__ . '/ion-token.txt';
    return is_readable($file) ? trim((string) file_get_contents($file)) : '';
}

/**
 * Who is asking, as the limit counts them: an IPv4 address as it is, an
 * IPv6 one by its /64 – a household has that many addresses to itself.
 */
function mg3d_tiles_client(string $ip): string
{
    $packed = @inet_pton($ip);
    if ($packed === false) return 'unknown';
    if (strlen($packed) === 4) return bin2hex($packed);
    // ::ffff:a.b.c.d is an IPv4 address in IPv6 clothes
    if (substr($packed, 0, 12) === str_repeat("\0", 10) . "\xff\xff") return bin2hex(substr($packed, 12));
    return bin2hex(substr($packed, 0, 8));
}

/**
 * Runs $change on the day's count under a lock and writes the result.
 * The file is replaced, never written into, so a killed process leaves
 * the old count. A file that cannot be read stops the day rather than
 * starting it over.
 * @param callable(array{day:string,salt:string,total:int,clients:array<array-key,int>}):array{0:array,1:mixed} $change
 * @return mixed what $change returned beside the state
 */
function mg3d_tiles_update(string $dir, int $now, callable $change)
{
    if (!is_dir($dir) && !@mkdir($dir, 0755, true) && !is_dir($dir)) {
        throw new RuntimeException('no directory for the session count');
    }
    $lock = @fopen($dir . '/lock', 'c');
    if ($lock === false || !flock($lock, LOCK_EX)) throw new RuntimeException('cannot lock the session count');
    try {
        $file = $dir . '/sessions.json';
        $day = gmdate('Y-m-d', $now);
        $state = null;
        if (is_file($file)) {
            $state = json_decode((string) file_get_contents($file), true);
            if (!is_array($state) || !isset($state['day'], $state['salt'], $state['total'], $state['clients'])) {
                if (gmdate('Y-m-d', (int) filemtime($file)) === $day) {
                    throw new RuntimeException('the session count is unreadable');
                }
                $state = null;
            }
        }
        if ($state === null || $state['day'] !== $day) {
            $state = ['day' => $day, 'salt' => bin2hex(random_bytes(16)), 'total' => 0, 'clients' => []];
        }
        [$state, $result] = $change($state);
        $fresh = $dir . '/sessions.json.new';
        if (@file_put_contents($fresh, json_encode($state)) === false || !@rename($fresh, $file)) {
            throw new RuntimeException('cannot write the session count');
        }
        return $result;
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

/**
 * One request: counts a session, has $ion fetch it, and gives the count
 * back when ion fails. The lock is not held while ion is asked.
 * @param callable():array $ion
 * @return array{0:int,1:array} status and answer
 */
function mg3d_tiles_request(string $dir, string $ip, int $now, callable $ion): array
{
    $client = mg3d_tiles_client($ip);
    $taken = mg3d_tiles_update($dir, $now, function (array $state) use ($client): array {
        $key = substr(hash_hmac('sha256', $client, $state['salt']), 0, 24);
        $mine = $state['clients'][$key] ?? 0;
        if ($state['total'] >= MG3D_TILES_PER_DAY || $mine >= MG3D_TILES_PER_IP) return [$state, null];
        $state['total']++;
        $state['clients'][$key] = $mine + 1;
        return [$state, ['salt' => $state['salt'], 'key' => $key]];
    });
    if ($taken === null) return [429, ['error' => 'No 3D sessions left today']];
    try {
        return [200, $ion()];
    } catch (Throwable $e) {
        error_log('tiles.php: ' . $e->getMessage());
        mg3d_tiles_update($dir, $now, function (array $state) use ($taken): array {
            // Not if the day has turned since: that count is gone
            if ($state['salt'] === $taken['salt']) {
                $state['total']--;
                $state['clients'][$taken['key']]--;
            }
            return [$state, null];
        });
        return [502, ['error' => 'Cesium ion did not answer']];
    }
}

/** The tileset's address and the credits it has to be shown with. */
function mg3d_tiles_fetch(string $token): array
{
    $ch = curl_init(MG3D_TILES_ENDPOINT);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT => 15,
        CURLOPT_REFERER => MG3D_TILES_REFERER,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $token, 'Accept: application/json'],
    ]);
    $body = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $data = is_string($body) && $status === 200 ? json_decode($body, true) : null;
    $url = $data['options']['url'] ?? null;
    if (!is_string($url)) throw new RuntimeException('Cesium ion answered HTTP ' . $status);
    return ['url' => $url, 'attributions' => $data['attributions'] ?? []];
}

if (PHP_SAPI === 'cli') {
    if (($argv[1] ?? '') !== '--selftest' || !isset($argv[2])) exit(1);
    $statuses = [];
    foreach (json_decode((string) stream_get_contents(STDIN), true) as $request) {
        $statuses[] = mg3d_tiles_request($argv[2], $request['ip'], $request['at'], function () use ($request): array {
            if (!$request['ion']) throw new RuntimeException('self-test: ion fails');
            return ['url' => 'https://tile.googleapis.com/', 'attributions' => []];
        })[0];
    }
    echo json_encode($statuses);
    exit;
}

header('Content-Type: application/json');
header('Cache-Control: no-store');

/** @param array<string, mixed> $answer */
function mg3d_tiles_answer(int $status, array $answer): void
{
    http_response_code($status);
    echo json_encode($answer, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    header('Allow: POST');
    mg3d_tiles_answer(405, ['error' => 'POST only']);
}
// Another site's page cannot spend this site's sessions. A script can
// send any header it likes – the limits are what holds it.
if (($_SERVER['HTTP_SEC_FETCH_SITE'] ?? 'same-origin') !== 'same-origin') {
    mg3d_tiles_answer(403, ['error' => 'Same origin only']);
}
$token = mg3d_tiles_token();
if ($token === '') {
    mg3d_tiles_answer(503, ['error' => 'No Cesium ion token configured (see header comment of tiles.php)']);
}
// A visitor who leaves must not take the count's correction with them
ignore_user_abort(true);
try {
    [$status, $answer] = mg3d_tiles_request(
        __DIR__ . '/../../tiles-sessions',
        (string) ($_SERVER['REMOTE_ADDR'] ?? ''),
        time(),
        fn(): array => mg3d_tiles_fetch($token),
    );
} catch (Throwable $e) {
    error_log('tiles.php: ' . $e->getMessage());
    mg3d_tiles_answer(503, ['error' => 'The session count is not available']);
}
mg3d_tiles_answer($status, $answer);
