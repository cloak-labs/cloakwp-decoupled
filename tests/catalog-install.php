<?php

declare(strict_types=1);

use CloakWP\Decoupled\Styles\ContentStyleCatalog;
use Crosswind\WordPress\Catalog;

require dirname(__DIR__) . '/vendor/autoload.php';

// The catalog must load outside a workspace, before WordPress runs any hooks.
$catalog = ContentStyleCatalog::make();
if (!$catalog instanceof Catalog || !$catalog instanceof ContentStyleCatalog) {
  throw new RuntimeException('The catalog must keep the CloakWP block parser adapter.');
}
