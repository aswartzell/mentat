<?php
/**
 * Short links for Mentat (https://aswartzell.github.io/mentat/).
 *
 * Mentat's invites and replies carry everything in the link (…/mentat/#p/<data>), which makes them
 * hundreds of characters long, and Messages often won't link them whole. This stores that data and
 * hands back a short ID, so texts carry …/mentat/#s/<id> instead.
 *
 * POST /api/mentat-link.php   body: { data: "p/…" | "r/…" }  → { id }
 * GET  /api/mentat-link.php?id=<id>                          → { data }
 *
 * Stored in mentat-private/cache/links/ (see _common.php), one file per link, deleted after
 * 90 days. IDs are 12 random characters, so a link can't be guessed; anyone holding a link could
 * already read what it says.
 */

const KEEP_DAYS = 90;
const MAX_BYTES = 16000;     // an invite with many showings is a few KB
const MAX_PER_DAY = 1000;    // new links a day, in case someone floods it
const MAX_FILES = 30000;

require __DIR__ . '/_common.php';
mentat_api_headers();
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$allowed = mentat_is_mentat();
header('Cache-Control: no-store');

function out($code, $data) { mentat_out($code, $data); }
function fail($code, $msg) { mentat_fail($code, $msg); }

function linksDir() {
    $dir = mentat_cache_dir('links');
    if ($dir === '') fail(500, 'Storage is not available.');
    return $dir;
}

if ($method === 'GET') {
    $id = (string)($_GET['id'] ?? '');
    if (!preg_match('/^[A-Za-z0-9]{8,16}$/', $id)) fail(404, 'No such link.');
    $file = linksDir() . "/$id.json";
    $legacy = mentat_legacy_dir('links');
    if (!is_file($file) && $legacy !== '') $file = "$legacy/$id.json"; // made before the move
    if (!is_file($file) || time() - filemtime($file) > KEEP_DAYS * 86400) fail(404, 'This link has expired.');
    $rec = json_decode((string)file_get_contents($file), true);
    if (!is_array($rec) || empty($rec['data'])) fail(404, 'No such link.');
    out(200, ['data' => $rec['data']]);
}

if ($method !== 'POST') fail(405, 'Only GET and POST are supported.');
if (!$allowed) fail(403, 'This endpoint only answers Mentat.');

$raw = (string)file_get_contents('php://input', false, null, 0, MAX_BYTES + 200);
$in = json_decode($raw, true);
$data = is_array($in) ? ($in['data'] ?? '') : '';
if (!is_string($data) || strlen($data) > MAX_BYTES || !preg_match('/^[pr]\/[A-Za-z0-9_-]{8,}$/', $data)) {
    fail(400, 'That is not a Mentat invite or reply.');
}

$dir = linksDir();

// Daily budget and an occasional sweep of expired links.
$budgetFile = "$dir/_budget.json";
$today = gmdate('Y-m-d');
$budget = is_file($budgetFile) ? json_decode((string)file_get_contents($budgetFile), true) : [];
if (($budget['day'] ?? '') !== $today) $budget = ['day' => $today, 'count' => 0];
if ($budget['count'] >= MAX_PER_DAY) fail(429, 'Too many links today. The long link still works.');
$budget['count']++;
file_put_contents($budgetFile, json_encode($budget), LOCK_EX);
if (random_int(1, 50) === 1) {
    foreach (glob("$dir/*.json") as $f) {
        if (basename($f) !== '_budget.json' && time() - filemtime($f) > KEEP_DAYS * 86400) @unlink($f);
    }
}
if (count(glob("$dir/*.json")) > MAX_FILES) fail(507, 'Link storage is full. The long link still works.');

$alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
do {
    $id = '';
    for ($i = 0; $i < 12; $i++) $id .= $alphabet[random_int(0, strlen($alphabet) - 1)];
    $file = "$dir/$id.json";
} while (file_exists($file));
file_put_contents($file, json_encode(['data' => $data]), LOCK_EX);
out(200, ['id' => $id]);
