<?php
/* version.json as mentat.lentil.red serves it: the deployed Git commit, which open pages compare
 * with their own to reload themselves after a deploy. */
require __DIR__ . '/api/_common.php';
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
echo json_encode(['version' => mentat_version()]);
