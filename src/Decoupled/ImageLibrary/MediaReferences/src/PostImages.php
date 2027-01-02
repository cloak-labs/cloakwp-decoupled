<?php

declare(strict_types=1);

namespace CloakWP\MediaReferences;

/** WordPress adapter for a single post. Callers decide which posts the viewer may access. */
final class PostImages
{
  public const LOAD_BLOCK_FIELDS = 'cloakwp/media-references/load_block_fields';

  /** @return list<int> Sorted, verified image attachment IDs. */
  public static function ids(int $postId): array
  {
    if ($postId < 1 || !($post = get_post($postId))) {
      return [];
    }

    $ids = [(int) get_post_thumbnail_id($postId)];
    $children = get_posts([
      'post_type' => 'attachment',
      'post_status' => 'inherit',
      'post_parent' => $postId,
      'post_mime_type' => 'image',
      'posts_per_page' => -1,
      'fields' => 'ids',
      'orderby' => 'ID',
      'order' => 'ASC',
      'suppress_filters' => false,
    ]);
    foreach ($children as $child) {
      $ids[] = is_object($child) ? (int) ($child->ID ?? 0) : (int) $child;
    }

    $fields = function_exists('get_field_objects') ? get_field_objects($postId, false, true, false) : null;
    if (is_array($fields)) {
      array_push($ids, ...ImageReferences::fromFields($fields));
    }
    $content = $post->post_content ?? '';
    if (is_string($content) && $content !== '') {
      array_push($ids, ...ImageReferences::fromBlocks(parse_blocks($content), self::fieldResolver()));
    }

    $ids = array_values(array_unique(array_filter($ids, static fn(int $id): bool => $id > 0)));
    // Validation reads both the attachment and its file metadata.
    if (count($ids) > 1 && function_exists('_prime_post_caches')) {
      _prime_post_caches($ids, false, true);
    }
    $ids = array_filter($ids, 'wp_attachment_is_image');
    sort($ids, SORT_NUMERIC);

    return $ids;
  }

  /** Share this resolver across one scan on one site, including a batch of posts. */
  public static function fieldResolver(): ?\Closure
  {
    if (!function_exists('acf_get_field')) {
      return null;
    }

    return static function (string $key, string $block): array|false {
      static $fields = [];
      if (!isset($fields[$block])) {
        $fields[$block] = [];
        do_action(self::LOAD_BLOCK_FIELDS, $block);
      }

      return $fields[$block][$key] ??= acf_get_field($key) ?: false;
    };
  }
}
