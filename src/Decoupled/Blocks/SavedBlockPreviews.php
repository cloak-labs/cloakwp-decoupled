<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Blocks;

use CloakWP\BlockParser\Acf\ValueAwareFieldLoading;
use CloakWP\Decoupled\CMS;
use WP_Block;
use WP_HTML_Tag_Processor;
use WP_Post;

/** Build ACF v3 preload entries in the authenticated editor request. */
final class SavedBlockPreviews
{
  /** @param list<string> $preloadForms */
  public static function forPost(WP_Post $post, array $preloadForms = []): array
  {
    $context = ['postType' => $post->post_type, 'postId' => $post->ID];
    $unique = [];
    foreach (self::blocks(parse_blocks($post->post_content)) as $parsed) {
      $wp = new WP_Block($parsed, $context);
      $attrs = $wp->attributes;
      $attrs['name'] = $parsed['blockName'];
      $id = acf_get_block_id($attrs, $wp->context);
      // Identical saved blocks need separate signed keys from native ACF.
      $unique[$id] = array_key_exists($id, $unique) ? null : [$attrs, $wp];
    }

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
      $type = acf_get_block_type($name);
      if (($type['render_callback'] ?? null) === [CMS::getInstance(), 'renderBlockIframePreview']
        && ($type['acf_block_version'] ?? 0) === 3 && ($type['render_preview'] ?? true)
        && empty($type['use_post_meta']) && empty($type['auto_inline_editing'])) {
        yield $block;
      }
    }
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
    return $entry;
  }
}
