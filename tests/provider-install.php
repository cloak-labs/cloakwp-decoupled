<?php

declare(strict_types=1);

use CloakWP\BlockParser\BlockParser;
use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Providers\VirtualFieldsProvider;
use CloakWP\Decoupled\Tests\WpStubs;
use Inpsyde\WpContext;

// Always check the archive's dependency tree, even in a monorepo checkout.
putenv('CLOAKWP_CORE_SRC=' . dirname(__DIR__) . '/vendor/cloakwp/core/src');
require __DIR__ . '/bootstrap.php';

function get_post_types($filter = [], $mode = 'names'): array
{
  return $mode === 'objects' ? ['page' => (object) ['show_in_rest' => false]] : ['page' => 'page'];
}

WpStubs::reset();
$cms = CMS::forSite(1, WpContext::new()->force(WpContext::CORE), false);
(new VirtualFieldsProvider())->boot($cms);
WpStubs::runAction('init');
if (!method_exists(BlockParser::class, 'parseBlocksFromPostCached')) {
  throw new RuntimeException('The installed Block Parser lacks cached post parsing.');
}
echo "Provider initialization passed.\n";
