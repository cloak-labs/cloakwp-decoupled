<?php

declare(strict_types=1);

use CloakWP\Decoupled\Tests\WpStubs;

function get_post_thumbnail_id(int $id): int
{
  return WpStubs::$postMeta[$id]['_thumbnail_id'] ?? 0;
}

function _prime_post_caches(array $ids, bool $terms, bool $meta): void
{
  do_action('primed_images', $ids, $terms, $meta);
}

function wp_attachment_is_image(int $id): bool
{
  if (!did_action('primed_images')) {
    throw new LogicException('The attachment batch must be primed before validation.');
  }
  return $id !== 82;
}
