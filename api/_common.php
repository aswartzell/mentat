<?php
/**
 * Shared by Mentat's server pages (index.php, config.php, version.php, api/*.php).
 *
 * Private files live OUTSIDE the web folder, in "mentat-private" next to public_html
 * (on Hostinger: ~/domains/lentil.red/mentat-private/):
 *   config.php   <?php return ['serpapi_key' => '…', 'google_client_id' => '…'];
 *   cache/       showtimes cache, plan statuses (plans/), short links (links/)
 * Set MENTAT_PRIVATE to use another folder (tests do).
 */

const MENTAT_ORIGINS = [
    'https://mentat.lentil.red',
    'https://aswartzell.github.io', // the old address, while it forwards
    'http://localhost:8000',
    'http://127.0.0.1:8000',
];

function mentat_private_dir() {
    $env = getenv('MENTAT_PRIVATE');
    if ($env) return rtrim($env, '/');
    $root = realpath($_SERVER['DOCUMENT_ROOT'] ?? '') ?: realpath(__DIR__ . '/..');
    $pos = strpos($root, '/public_html');
    $base = $pos !== false ? substr($root, 0, $pos) : dirname($root);
    return $base . '/mentat-private';
}

/** Settings from mentat-private/config.php (key => value), or [] if it isn't there. */
function mentat_config() {
    static $cfg = null;
    if ($cfg !== null) return $cfg;
    $file = mentat_private_dir() . '/config.php';
    $cfg = is_file($file) ? (include $file) : [];
    if (!is_array($cfg)) $cfg = [];
    return $cfg;
}

/** A writable folder under mentat-private/cache, made if needed; '' if none can be made. */
function mentat_cache_dir($sub = '') {
    $dir = mentat_private_dir() . '/cache' . ($sub !== '' ? '/' . $sub : '');
    if ((is_dir($dir) || @mkdir($dir, 0700, true)) && is_writable($dir)) return $dir;
    return '';
}

/** Where the helpers kept data before Mentat moved here (same hosting account): links and plan
 *  statuses made then are read from there when this site doesn't have them. '' if not there. */
function mentat_legacy_dir($sub) {
    $env = getenv('MENTAT_LEGACY');
    $base = $env ? rtrim($env, '/') : dirname(mentat_private_dir()) . '/../aswartzell.net/mentat-cache';
    $dir = $base . '/' . $sub;
    return is_dir($dir) ? $dir : '';
}

/** The request's Origin, or the origin of its Referer (same-site GETs send no Origin). */
function mentat_request_origin() {
    $o = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($o !== '') return $o;
    $r = parse_url($_SERVER['HTTP_REFERER'] ?? '');
    if (empty($r['scheme']) || empty($r['host'])) return '';
    return $r['scheme'] . '://' . $r['host'] . (isset($r['port']) ? ':' . $r['port'] : '');
}
function mentat_origins() {
    $extra = getenv('MENTAT_EXTRA_ORIGIN'); // tests run on other ports
    return $extra ? array_merge(MENTAT_ORIGINS, [$extra]) : MENTAT_ORIGINS;
}
function mentat_is_mentat() {
    return in_array(mentat_request_origin(), mentat_origins(), true);
}

/** JSON headers and CORS for the API. Ends OPTIONS preflights. */
function mentat_api_headers($methods = 'GET, POST, OPTIONS') {
    header('Content-Type: application/json; charset=utf-8');
    header('X-Robots-Tag: noindex');
    header('X-Content-Type-Options: nosniff');
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    if ($origin !== '' && in_array($origin, mentat_origins(), true)) {
        header('Access-Control-Allow-Origin: ' . $origin);
        header('Vary: Origin');
        header('Access-Control-Allow-Methods: ' . $methods);
        header('Access-Control-Allow-Headers: Content-Type');
        header('Access-Control-Max-Age: 86400');
    }
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') { http_response_code(204); exit; }
}
function mentat_out($code, $data) {
    http_response_code($code);
    echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}
function mentat_fail($code, $msg) { mentat_out($code, ['error' => $msg]); }

/** This deploy's version: the first 7 characters of the checked-out Git commit. */
function mentat_version() {
    $git = __DIR__ . '/../.git';
    $head = @file_get_contents("$git/HEAD");
    if (!$head) return 'dev';
    $head = trim($head);
    if (strpos($head, 'ref: ') === 0) {
        $ref = substr($head, 5);
        $sha = @file_get_contents("$git/$ref");
        if (!$sha && is_file("$git/packed-refs")) {
            foreach (file("$git/packed-refs") as $line) {
                if (substr(trim($line), -strlen($ref)) === $ref) { $sha = strtok($line, ' '); break; }
            }
        }
        $head = trim((string)$sha);
    }
    return preg_match('/^[0-9a-f]{7,}$/', $head) ? substr($head, 0, 7) : 'dev';
}
