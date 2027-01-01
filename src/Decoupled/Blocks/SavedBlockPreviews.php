<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Blocks;

use CloakWP\AcfPerformance\Core\SavedBlocks;
use CloakWP\AcfPerformance\Plugin\Editor;
use CloakWP\BlockParser\Acf\ValueAwareFieldLoading;
use CloakWP\Decoupled\CMS;
use WP_Block;
use WP_HTML_Tag_Processor;
use WP_Post;

/** Build ACF v3 preload entries in the authenticated editor request. */
final class SavedBlockPreviews
{
  /** Integrations may defer block field registration until this hook is available. */
  public const LOAD_FIELDS = 'cloakwp/preview/load_block_fields';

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
    $unique = SavedBlocks::index($post, accept: self::supportedType(...));
    $previews = [];
    $previous = $GLOBALS['post'] ?? null;
    try {
      foreach (array_filter($unique) as $id => [$attrs, $wp]) {
        // Formatting related content can move WordPress to another post.
        $GLOBALS['post'] = $post;
        setup_postdata($post);
        $attrs['id'] = $id;
        // Both validation and preloaded forms need the schema before rendering.
        do_action(self::LOAD_FIELDS, $attrs['name']);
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

  private static function supportedType(string $name): bool
  {
    $type = acf_get_block_type($name);
    return ($type['render_callback'] ?? null) === [CMS::getInstance(), 'renderBlockIframePreview']
      && SavedBlocks::supportedType($name);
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
    $entry['html'] = $html;
    return Editor::preview($entry, acf_get_block_fields($block));
  }
}
