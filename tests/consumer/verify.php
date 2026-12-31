<?php

declare(strict_types=1);

$page = json_decode(stream_get_contents(STDIN), true, flags: JSON_THROW_ON_ERROR);
if (($page['pathname'] ?? null) !== '/about/team/'
    || ($page['blocks_data'][0]['name'] ?? null) !== 'core/paragraph'
    || ($page['meta']['fixture'] ?? null) !== 'keep'
    || array_key_exists('footnotes', $page['meta'])
    || ($page['title'] ?? null) !== 'Team') {
  throw new RuntimeException('The nested REST document has an unexpected shape.');
}
echo "REST page, block parsing and cleaned metadata passed.\n";
