<?php

declare(strict_types=1);

use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Frontend;

require_once ABSPATH . 'vendor/autoload.php';
require_once __DIR__ . '/decoupled/cloakwp-decoupled.php';

add_action('init', static function () {
  register_post_meta('page', 'fixture', ['type' => 'string', 'single' => true, 'show_in_rest' => true]);
});

CMS::getInstance()->frontends([
  Frontend::make('website', 'https://frontend.example')->authSecret('local-fixture'),
]);
