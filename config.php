<?php
/* config.js as mentat.lentil.red serves it (.htaccess sends /config.js here): the Google client ID
 * from mentat-private/config.php, and the helpers on this same site. */
require __DIR__ . '/api/_common.php';
header('Content-Type: application/javascript; charset=utf-8');
header('Cache-Control: no-cache');
header('X-Content-Type-Options: nosniff');
$js = (string)file_get_contents(__DIR__ . '/config.js');
$id = preg_replace('/[^A-Za-z0-9._-]/', '', (string)(mentat_config()['google_client_id'] ?? ''));
if ($id !== '') $js = str_replace('__GOOGLE_CLIENT_ID__', $id, $js);
echo $js, "\nObject.assign(window.MENTAT_CONFIG, {\n",
    "  showtimesApi: \"/api/showtimes.php\",\n",
    "  statusApi: \"/api/status.php\",\n",
    "  linkApi: \"/api/link.php\",\n",
    "  moveTo: \"\",\n",
    "});\n";
