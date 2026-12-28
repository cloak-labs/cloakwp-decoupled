<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Providers;

use CloakWP\BlockParser\Acf\ValueAwareFieldLoading;
use CloakWP\Decoupled\Blocks\SavedBlockPreviews;
use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Support\PluginAssets;

/** Opt in per site. Only saved CloakWP previews can share a request. */
final class BlockPreviewPreloadProvider implements ServiceProvider
{
  private const ACTION = 'cloakwp_block_previews';

  /** @param list<string> $preloadForms Block types whose fields should be ready on first selection. */
  public function __construct(private readonly array $preloadForms = [])
  {
  }

  public function register(CMS $cms): void
  {
  }

  public function boot(CMS $cms): void
  {
    if (!function_exists('acf_get_block_validation_state') || !acf_get_setting('preload_blocks')
      || !is_callable([ValueAwareFieldLoading::class, 'run'])) {
      return;
    }

    add_action('enqueue_block_editor_assets', [self::class, 'enqueue'], 11);
    add_action('wp_ajax_' . self::ACTION, [$this, 'respond']);
    add_action('wp_ajax_acf/ajax/fetch-block', [self::class, 'prepareForm'], 5);
  }

  /** ACF owns nonce, post and context permissions, validation and form rendering. */
  public static function prepareForm(): void
  {
    if (($_POST['cloakwp_deferred_form'] ?? null) !== '1'
      || ($_POST['query'] ?? null) !== ['form' => 'true']
      || !is_string($_POST['block'] ?? null)) {
      return;
    }

    $block = json_decode(wp_unslash($_POST['block']), true);
    $data = $block['data'] ?? null;
    if (!is_array($data) || !self::hasSavedReferences($data)) {
      return;
    }

    AcfPerformanceProvider::indexFields();
    add_filter('cloakwp/acf/inner_blocks/form_layouts', static function (?array $names, array $field) use ($data) {
      return ValueAwareFieldLoading::run($data, static fn() =>
        apply_filters('cloakwp/acf/inner_blocks/load_layouts', true, $field)
          ? apply_filters('cloakwp/acf/inner_blocks/required_layouts', $names, $field) : []);
    }, 10, 2);
  }

  // Serialized edits use field keys directly. Only saved attributes carry
  // the name-to-key references needed to identify populated layouts.
  private static function hasSavedReferences(array $data): bool
  {
    $found = false;
    foreach ($data as $name => $value) {
      if (acf_is_field_key($name)) {
        return false;
      }
      if (is_string($name) && str_starts_with($name, '_') && is_string($value) && str_starts_with($value, 'field_')) {
        $found = true;
      }
    }
    return $found;
  }

  public static function enqueue(): void
  {
    $post = get_post();
    if (!$post || !acf_is_block_editor() || !current_user_can('edit_post', $post->ID)
      || !str_contains($post->post_content, '<!-- wp:acf/')) {
      return;
    }

    // Start before stylesheets and editor dependencies can block the request.
    $url = wp_json_encode(admin_url('admin-ajax.php'));
    $params = wp_json_encode([
      'action' => self::ACTION,
      'post' => $post->ID,
      '_ajax_nonce' => wp_create_nonce(self::ACTION . $post->ID),
    ]);
    add_action('admin_print_styles', static function () use ($url, $params): void {
      wp_print_inline_script_tag(<<<JS
window.cloakwpBlockPreviews = fetch($url, { method: 'POST', body: new URLSearchParams($params) })
  .then(response => response.ok ? response.json() : null)
  .catch(() => null);
JS);
    }, 1);

    $assets = new PluginAssets();
    $script = 'js/block-preview-preload.js';
    wp_enqueue_script('cloakwp-block-preloads', $assets->url($script),
      ['acf-blocks', 'jquery', 'wp-hooks', 'wp-element'], (string) filemtime($assets->path($script)), true);
  }

  public function respond(): void
  {
    $id = absint($_POST['post'] ?? 0);
    check_ajax_referer(self::ACTION . $id);
    $post = $id ? get_post($id) : null;
    if (!$post || !current_user_can('edit_post', $id)) {
      wp_send_json_error(null, 403);
    }

    // Never accept block attributes, callbacks or preview URLs from the request.
    wp_send_json_success(SavedBlockPreviews::forPost($post, $this->preloadForms));
  }
}
