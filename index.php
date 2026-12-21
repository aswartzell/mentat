<?php
/**
 * Mentat's page as mentat.lentil.red serves it: index.html with what GitHub Pages' build step used to
 * add (the version, and ?v= on assets so phones fetch fresh copies after a deploy), plus a preview
 * card for Messages and other apps when the link is a short one (?s=<id>).
 *
 * The preview shows only what the invite or reply already says to whoever holds the link: who sent
 * it, the plan's title and dates, or whose answer it is.
 */
require __DIR__ . '/api/_common.php';

$v = mentat_version();
$html = (string)file_get_contents(__DIR__ . '/index.html');
$html = str_replace(
    ['href="styles.css"', 'src="config.js"', 'src="app.js"', 'name="mentat-version" content="dev"'],
    ["href=\"styles.css?v=$v\"", "src=\"config.js?v=$v\"", "src=\"app.js?v=$v\"", "name=\"mentat-version\" content=\"$v\""],
    $html
);

$scheme = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? 'https' : 'http';
$host = preg_replace('/[^A-Za-z0-9.:-]/', '', $_SERVER['HTTP_HOST'] ?? 'mentat.lentil.red');
$base = "$scheme://$host/";
$card = ['title' => null, 'description' => null, 'url' => $base];

$s = (string)($_GET['s'] ?? '');
if (preg_match('/^[A-Za-z0-9]{8,16}$/', $s)) {
    $card['url'] = $base . '?s=' . $s;
    $preview = mentat_link_preview($s);
    if ($preview) $card = array_merge($card, $preview);
}

$esc = fn($t) => htmlspecialchars($t, ENT_QUOTES, 'UTF-8'); // &#039; for ', which every preview reader knows
$html = str_replace('https://mentat.lentil.red/img/og.jpg', $esc($base . 'img/og.jpg'), $html);
$html = str_replace('<meta property="og:url" content="https://mentat.lentil.red/" />', '<meta property="og:url" content="' . $esc($card['url']) . '" />', $html);
if ($card['title']) {
    $html = preg_replace('#<meta property="og:title" content="[^"]*" />#', '<meta property="og:title" content="' . $esc($card['title']) . '" />', $html, 1);
}
if ($card['description']) {
    $html = preg_replace('#<meta property="og:description" content="[^"]*" />#', '<meta property="og:description" content="' . $esc($card['description']) . '" />', $html, 1);
}

header('Content-Type: text/html; charset=utf-8');
header('Cache-Control: no-cache');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: strict-origin-when-cross-origin');
echo $html;

/** Title and description for a short link's card, or null if it isn't one we can read. */
function mentat_link_preview($id) {
    $dir = mentat_cache_dir('links');
    $file = "$dir/$id.json";
    $legacy = mentat_legacy_dir('links');
    if (!is_file($file) && $legacy !== '') $file = "$legacy/$id.json"; // made before the move
    if (!is_file($file) || time() - filemtime($file) > 90 * 86400) return null;
    $rec = json_decode((string)file_get_contents($file), true);
    $data = is_array($rec) ? (string)($rec['data'] ?? '') : '';
    if (!preg_match('#^([pr])/([A-Za-z0-9_-]+)$#', $data, $m)) return null;
    $json = base64_decode(strtr($m[2], '-_', '+/') . str_repeat('=', (4 - strlen($m[2]) % 4) % 4));
    $x = json_decode((string)$json, true);
    if (!is_array($x)) return null;
    $clip = fn($t, $n = 60) => mb_substr(trim(preg_replace('/\s+/u', ' ', (string)$t)), 0, $n);

    if ($m[1] === 'r') {
        $name = $clip($x['n'] ?? '') ?: 'A friend';
        if (($x['q'] ?? 0) === 1) return ['title' => "$name picked a time", 'description' => 'Tap to see it in Mentat.'];
        return ['title' => "$name answered your summons", 'description' => "Tap to add $name's times to Mentat."];
    }
    $film = is_array($x['v'] ?? null) ? $clip($x['v']['f'] ?? '') : '';
    $what = $clip($x['t'] ?? '') ?: ($film ?: 'Dune game time');
    $from = $clip($x['f'] ?? '', 40);
    $to = $clip($x['wn'] ?? '', 40);
    $title = ($to !== '' ? "$to, " : '') . ($from !== '' ? "$from summons you to $what" : "You're summoned to $what");
    if (($x['q'] ?? 0) === 1) { // a quick reply, not a summons
        return ['title' => $what, 'description' => ($from !== '' ? "Times from $from. " : '') . 'Tap the ones that work.'];
    }
    $desc = ($m[1] === 'p' && ($x['m'] ?? '') === 'v') ? 'Tap the showings you could make.' : 'Tap the times you could make.';
    $when = mentat_date_range($x);
    return ['title' => $title, 'description' => $when ? "$when · $desc" : $desc];
}
/** "Dec 19 – Jan 10" from an invite's start date and length. */
function mentat_date_range($x) {
    $start = (string)($x['s'] ?? '');
    $days = (int)($x['n'] ?? 0);
    if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $start) || $days < 1) return '';
    $a = DateTime::createFromFormat('!Y-m-d', $start);
    if (!$a) return '';
    $b = (clone $a)->modify('+' . ($days - 1) . ' days');
    return $days === 1 ? $a->format('M j') : $a->format('M j') . ' – ' . $b->format('M j');
}
