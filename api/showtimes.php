<?php
/**
 * Showtimes for Mentat (https://aswartzell.github.io/mentat/).
 *
 * GET /api/mentat.php?film=<title>&near=<ZIP or town>
 *   → { film, near, fetchedAt, cached, theaters: [{name, address, distance}],
 *       shows: [{date: "YYYY-MM-DD", time: <minutes after midnight>, theater: <index>, type}] }
 * GET /api/mentat.php            → { ok, configured }  (health check, uses no searches)
 *
 * Showtimes come from Google's movie results through SerpApi (serpapi.com).
 * The SerpApi key is NOT in this repo: it's 'serpapi_key' in mentat-private/config.php
 * (see _common.php), which Hostinger's Git deploy never touches.
 *
 * Results are cached for a few hours and live searches are capped per day and per
 * month, so the free SerpApi plan (250 searches a month) isn't used up.
 */

const CACHE_TTL = 6 * 3600;      // seconds a lookup is reused
const MAX_PER_DAY = 20;          // live SerpApi searches per day
const MAX_PER_MONTH = 230;       // stay under the free plan's 250
const LOCAL_TZ = 'America/New_York';

require __DIR__ . '/_common.php';
mentat_api_headers('GET, OPTIONS');
if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'GET') fail(405, 'Only GET is supported.');

function out($code, $data) { mentat_out($code, $data); }
function fail($code, $msg) { mentat_fail($code, $msg); }

function apiKey() {
    $env = getenv('SERPAPI_KEY');
    if ($env) return $env;
    return trim((string)(mentat_config()['serpapi_key'] ?? ''));
}
function cacheDir() { return mentat_cache_dir('showtimes'); }

$film = trim(preg_replace('/\s+/u', ' ', (string)($_GET['film'] ?? '')));
$near = trim(preg_replace('/\s+/u', ' ', (string)($_GET['near'] ?? '')));

if ($film === '' && $near === '') out(200, ['ok' => true, 'configured' => apiKey() !== '']);

// Only Mentat's own pages may spend searches.
if (!mentat_is_mentat()) fail(403, 'This endpoint only answers Mentat.');

if ($film === '' || mb_strlen($film) > 100) fail(400, 'Give the film title (up to 100 characters).');
if ($near === '' || mb_strlen($near) > 60 || !preg_match('/^[\p{L}\p{N} ,.\'-]+$/u', $near)) {
    fail(400, 'Give a ZIP code or town to search near.');
}

$dir = cacheDir();
$cacheFile = $dir ? $dir . '/' . sha1(mb_strtolower($film) . '|' . mb_strtolower($near)) . '.json' : '';
$cached = ($cacheFile && is_file($cacheFile)) ? json_decode((string)file_get_contents($cacheFile), true) : null;
if ($cached && time() - filemtime($cacheFile) < CACHE_TTL) out(200, $cached + ['cached' => true]);

$key = apiKey();
if ($key === '') fail(503, 'Showtimes aren\'t set up yet: the SerpApi key is missing on the server.');

// Search budget, counted in a small file next to the cache.
$tz = new DateTimeZone(LOCAL_TZ);
$now = new DateTime('now', $tz);
$budgetFile = $dir ? $dir . '/budget.json' : '';
$budget = ($budgetFile && is_file($budgetFile)) ? json_decode((string)file_get_contents($budgetFile), true) : [];
$day = $now->format('Y-m-d');
$month = $now->format('Y-m');
if (($budget['day'] ?? '') !== $day) { $budget['day'] = $day; $budget['dayCount'] = 0; }
if (($budget['month'] ?? '') !== $month) { $budget['month'] = $month; $budget['monthCount'] = 0; }
if ($budget['dayCount'] >= MAX_PER_DAY || $budget['monthCount'] >= MAX_PER_MONTH) {
    if ($cached) out(200, $cached + ['cached' => true, 'stale' => true]);
    fail(429, 'Mentat has used up its showtime searches for now. Try again tomorrow.');
}

// Google shows its showtimes box for "<film> showtimes" searched *from* a place, so turn the ZIP or
// town into one of SerpApi's locations (its locations lookup is free and needs no key).
$location = serpLocation($near, $dir);
$params = [
    'engine' => 'google',
    'q' => $location ? $film . ' showtimes' : $film . ' showtimes near ' . $near,
    'hl' => 'en',
    'gl' => 'us',
    'api_key' => $key,
];
if ($location) $params['location'] = $location;
$query = http_build_query($params);
$upstream = getenv('MENTAT_UPSTREAM') ?: 'https://serpapi.com/search.json'; // tests point this at a fixture
$ch = curl_init($upstream . '?' . $query);
curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 25, CURLOPT_CONNECTTIMEOUT => 8]);
$body = curl_exec($ch);
$status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
curl_close($ch);

$budget['dayCount']++;
$budget['monthCount']++;
if ($budgetFile) file_put_contents($budgetFile, json_encode($budget), LOCK_EX);

$data = is_string($body) ? json_decode($body, true) : null;
if (!is_array($data) || $status >= 400) {
    if ($cached) out(200, $cached + ['cached' => true, 'stale' => true]);
    $msg = is_array($data) && !empty($data['error']) ? $data['error'] : 'no answer';
    error_log('mentat showtimes: SerpApi ' . $status . ': ' . $msg);
    fail(502, 'The showtimes service didn\'t answer. Try again in a minute.');
}

$result = normalize($data, $film, $near, $now);
if (!$result['shows']) {
    // Say what Google did return, so an empty answer can be diagnosed (no key or personal data in here).
    $result['diagnostic'] = [
        'location' => $location,
        'sections' => array_values(array_diff(array_keys($data), ['search_metadata', 'search_parameters', 'search_information'])),
        'showtimesShape' => isset($data['showtimes'][0]) ? array_keys($data['showtimes'][0]) : null,
        'firstTheaterShape' => isset($data['showtimes'][0]['theaters'][0]) ? array_keys($data['showtimes'][0]['theaters'][0]) : null,
    ];
}
if ($cacheFile && $result['shows']) file_put_contents($cacheFile, json_encode($result, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), LOCK_EX);
out(200, $result + ['cached' => false]);

/** "06511" → "06511,Connecticut,United States" (cached for a month); '' if SerpApi doesn't know it. */
function serpLocation($near, $dir) {
    $file = $dir ? $dir . '/loc-' . sha1(mb_strtolower($near)) . '.txt' : '';
    if ($file && is_file($file) && time() - filemtime($file) < 30 * 86400) return trim((string)file_get_contents($file));
    $base = getenv('MENTAT_LOCATIONS') ?: 'https://serpapi.com/locations.json';
    $ch = curl_init($base . '?' . http_build_query(['q' => $near, 'limit' => 5]));
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 10, CURLOPT_CONNECTTIMEOUT => 5]);
    $list = json_decode((string)curl_exec($ch), true);
    curl_close($ch);
    $name = '';
    foreach (is_array($list) ? $list : [] as $loc) {
        if (($loc['country_code'] ?? '') === 'US' && !empty($loc['canonical_name'])) { $name = $loc['canonical_name']; break; }
    }
    if ($file && is_array($list)) file_put_contents($file, $name, LOCK_EX);
    return $name;
}

/** SerpApi's Google showtimes → one list of theaters and one list of showings. */
function normalize(array $data, $film, $near, DateTime $now) {
    $theaters = [];
    $index = [];
    $shows = [];
    $title = $data['knowledge_graph']['title'] ?? $film;
    foreach ($data['showtimes'] ?? [] as $dayBlock) {
        $date = parseDay($dayBlock['date'] ?? '', $dayBlock['day'] ?? '', $now);
        if (!$date) continue;
        foreach ($dayBlock['theaters'] ?? [] as $t) {
            $name = trim((string)($t['name'] ?? ''));
            if ($name === '') continue;
            $id = mb_strtolower($name);
            if (!isset($index[$id])) {
                $index[$id] = count($theaters);
                $theaters[] = [
                    'name' => $name,
                    'address' => trim((string)($t['address'] ?? '')),
                    'distance' => trim((string)($t['distance'] ?? '')),
                ];
            }
            foreach ($t['showing'] ?? [] as $showing) {
                $type = trim((string)($showing['type'] ?? '')) ?: 'Standard';
                foreach ((array)($showing['time'] ?? []) as $time) {
                    $m = parseTime((string)$time);
                    if ($m === null) continue;
                    $shows[$date . '|' . $m . '|' . $index[$id] . '|' . $type] = [
                        'date' => $date, 'time' => $m, 'theater' => $index[$id], 'type' => $type,
                    ];
                }
            }
        }
    }
    $shows = array_values($shows);
    usort($shows, fn($a, $b) => [$a['date'], $a['time'], $a['theater']] <=> [$b['date'], $b['time'], $b['theater']]);
    return [
        'film' => $title,
        'near' => $near,
        'fetchedAt' => $now->format(DATE_ATOM),
        'theaters' => $theaters,
        'shows' => $shows,
    ];
}

/** "Dec 19" / "Today" → "2026-12-19". Google leaves out the year, so pick the nearest one. */
function parseDay($date, $day, DateTime $now) {
    $label = mb_strtolower(trim($day));
    if ($label === 'today') return $now->format('Y-m-d');
    if ($label === 'tomorrow') return (clone $now)->modify('+1 day')->format('Y-m-d');
    if (!preg_match('/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})/', $date, $m)) return null;
    $months = ['jan' => 1, 'feb' => 2, 'mar' => 3, 'apr' => 4, 'may' => 5, 'jun' => 6,
               'jul' => 7, 'aug' => 8, 'sep' => 9, 'oct' => 10, 'nov' => 11, 'dec' => 12];
    $mon = $months[strtolower($m[1])] ?? 0;
    if (!$mon) return null;
    $year = (int)$now->format('Y');
    $d = DateTime::createFromFormat('!Y-n-j', "$year-$mon-{$m[2]}", $now->getTimezone());
    if (!$d) return null;
    if ($d < (clone $now)->modify('-60 days')) $d->modify('+1 year');
    return $d->format('Y-m-d');
}

/** "7:00pm", "10:10 PM", "12:05am" → minutes after midnight. */
function parseTime($s) {
    if (!preg_match('/^\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?\s*$/i', $s, $m)) return null;
    $h = (int)$m[1];
    $min = isset($m[2]) && $m[2] !== '' ? (int)$m[2] : 0;
    if ($h < 1 || $h > 12 || $min > 59) return null;
    $h %= 12;
    if (strtolower($m[3]) === 'p') $h += 12;
    return $h * 60 + $min;
}
