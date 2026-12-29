<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Blocks;

use CloakWP\ACF\Forms\DeferredRows;
use CloakWP\BlockParser\Acf\ValueAwareFieldLoading;
use CloakWP\Decoupled\CMS;
use WP_Block;
use WP_HTML_Tag_Processor;
use WP_Post;

/** Build ACF v3 preload entries in the authenticated editor request. */
final class SavedBlockPreviews
{
  public static function supports(WP_Post $post): bool
  {
    // Avoid even the preload script on pages that have no CloakWP previews.
    preg_match_all('/<!-- wp:(acf\/[a-z0-9-]+) /', $post->post_content, $names);
    foreach (array_unique($names[1]) as $name) {
      if (self::supportedType($name)) {
        return true;
      }
    }
    return false;
  }

  /** @param list<string> $preloadForms */
  public static function forPost(WP_Post $post, array $preloadForms = []): array
  {
    $unique = self::index($post);
    $previews = [];
    $previous = $GLOBALS['post'] ?? null;
    try {
      foreach (array_filter($unique) as $id => [$attrs, $wp]) {
        // Formatting related content can move WordPress to another post.
        $GLOBALS['post'] = $post;
        setup_postdata($post);
        $attrs['id'] = $id;
        if (in_array($attrs['name'], $preloadForms, true)) {
          // Let ACF build the complete field definitions for editing.
          acf_rendered_block($attrs, '', true, $post->ID, $wp, $wp->context);
          $entry = acf_get_store('block-cache')->get($id);
        } else {
          $entry = ValueAwareFieldLoading::run($attrs['data'], static fn() =>
            self::render($attrs, $post->ID, $wp));
        }
        if ($entry && str_contains($entry['html'], 'block-preview-iframe')) {
          $previews[$id] = $entry;
        }
      }
      return $previews;
    } finally {
      $GLOBALS['post'] = $previous;
      if ($previous instanceof WP_Post) {
        setup_postdata($previous);
      }
    }
  }

  /** Look up the exact saved instance again. Never render fields from client-supplied attributes. */
  public static function find(WP_Post $post, string $id, string $name): ?array
  {
    $attributes = self::index($post, $name)[$id][0] ?? null;
    return $attributes && $attributes['name'] === $name ? $attributes : null;
  }

  private static function index(WP_Post $post, ?string $name = null): array
  {
    $context = ['postType' => $post->post_type, 'postId' => $post->ID];
    $unique = [];
    foreach (self::blocks(parse_blocks($post->post_content)) as $parsed) {
      if ($name !== null && $name !== $parsed['blockName']) {
        continue;
      }
      $wp = new WP_Block($parsed, $context);
      $attrs = $wp->attributes;
      $attrs['name'] = $parsed['blockName'];
      $id = acf_get_block_id($attrs, $wp->context);
      // Identical saved blocks need separate signed keys from native ACF.
      $unique[$id] = array_key_exists($id, $unique) ? null : [$attrs, $wp];
    }
    return $unique;
  }

  private static function blocks(array $blocks): iterable
  {
    foreach ($blocks as $block) {
      $name = $block['blockName'];
      if (in_array($name, ['core/group', 'core/columns', 'core/column', 'core/cover'], true)) {
        yield from self::blocks($block['innerBlocks']);
        continue;
      }
      if (!str_starts_with((string) $name, 'acf/') || !empty($block['attrs']['id'])
        || empty($block['attrs']['data']) || !is_array($block['attrs']['data'])) {
        continue;
      }
      if (self::supportedType($name)) {
        yield $block;
      }
    }
  }

  private static function supportedType(string $name): bool
  {
    $type = acf_get_block_type($name);
    return ($type['render_callback'] ?? null) === [CMS::getInstance(), 'renderBlockIframePreview']
      && ($type['acf_block_version'] ?? 0) === 3 && ($type['render_preview'] ?? true)
      && empty($type['use_post_meta']) && empty($type['auto_inline_editing']);
  }

  private static function render(array $attrs, int $postId, WP_Block $wp): ?array
  {
    $block = acf_prepare_block($attrs);
    // ACF v3 expects a string for form even when only the preview is available.
    $entry = ['form' => ''];
    if (!empty($block['validate'])) {
      acf_setup_meta($block['data'], $block['id'], true);
      try {
        $entry['validation'] = acf_get_block_validation_state($block, false, false, true);
        if (empty($entry['validation']['valid'])) {
          // Native ACF owns the initial field errors and expanded editor focus.
          return null;
        }
      } finally {
        acf_reset_meta($block['id']);
      }
    }

    $previous = acf_get_data('acf_doing_block_preview');
    ob_start();
    try {
      acf_set_data('acf_doing_block_preview', true);
      acf_render_block($attrs, '', true, $postId, $wp, $wp->context);
      $html = ob_get_contents();
    } finally {
      ob_end_clean();
      acf_set_data('acf_doing_block_preview', $previous);
    }

    $tags = new WP_HTML_Tag_Processor($html);
    if (!$tags->next_tag('iframe')) {
      return null;
    }
    // ACF replaces the saved hash with the live block's client ID.
    $tags->set_attribute('data-cloakwp-deferred-form', $attrs['id']);
    $entry['html'] = $tags->get_updated_html();
    // ACF uses these headings to expose the expanded editor. Keep the tree
    // of subfields, choices and conditional rules on the server.
    $fields = acf_get_block_fields($block);
    if (array_filter(array_column($fields, 'cloakwp_row_labels')) && class_exists(DeferredRows::class)) {
      $entry['rowsModule'] = DeferredRows::moduleUrl();
    }
    $entry['fields'] = array_map(static fn($field) => array_intersect_key($field,
      ['name' => true, 'type' => true, 'label' => true]), $fields);
    return $entry;
  }
}
