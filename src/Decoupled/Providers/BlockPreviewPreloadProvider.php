<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Providers;

use CloakWP\ACF\Forms\ConditionalGroups;
use CloakWP\BlockParser\Acf\ValueAwareFieldLoading;
use CloakWP\Decoupled\Blocks\SavedBlockForm;
use CloakWP\Decoupled\Blocks\SavedBlockPreviews;
use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Support\PluginAssets;

/** Only saved CloakWP iframe previews can share a request. */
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
      || !is_callable([ValueAwareFieldLoading::class, 'run'])
      || !function_exists('acf_current_user_can_edit_post')
      || !str_starts_with((string) acf_get_setting('version'), '6.8.')) {
      return;
    }

    add_action('enqueue_block_editor_assets', [self::class, 'enqueue'], 11);
    add_action('wp_ajax_' . self::ACTION, [$this, 'respond']);
    add_action('wp_ajax_cloakwp_block_form', [self::class, 'form']);
    add_action('wp_ajax_acf/ajax/fetch-block', [self::class, 'reuseForm'], 5);
  }

  /** ACF v3 also generates a form inside its preview, even for preview-only requests. */
  public static function reuseForm(): void
  {
    $id = $_POST['clientId'] ?? null;
    if (($_POST['cloakwp_mounted_form'] ?? null) !== '1' || !is_string($id)
      || empty($_POST['query']['preview']) || isset($_POST['query']['form'])) {
      return;
    }
    // Leave ACF's authorization, field loading, validation and preview callback intact.
    add_filter('acf/pre_render_fields', static fn($fields, $postId) =>
      $postId === 'block_' . $id ? [] : $fields, 10, 2);
  }

  public static function form(): void
  {
    $postId = filter_var($_POST['post_id'] ?? null, FILTER_VALIDATE_INT);
    $name = $_POST['block_name'] ?? null;
    $key = $_POST['saved'] ?? null;
    $id = $_POST['clientId'] ?? null;
    if (!acf_verify_ajax() || !$postId || $postId < 1 || !acf_current_user_can_edit_post($postId)) {
      wp_send_json_error(null, 403);
    }
    if (!is_string($key) || !is_string($name) || !is_string($id)
      || !preg_match('/^[a-zA-Z0-9_-]+$/D', $id)) {
      wp_send_json_error(null, 400);
    }

    $post = get_post($postId);
    $attributes = $post ? SavedBlockPreviews::find($post, $key, $name) : null;
    if (!$attributes) {
      // Another editor may have saved a different version since the preview.
      wp_send_json_error(null, 409);
    }

    $requested = $_POST['groups'] ?? [];
    if (!is_array($requested) || !array_is_list($requested) || array_filter($requested, 'is_string') !== $requested) {
      wp_send_json_error(null, 400);
    }
    // Older cached editor scripts need all fields in their first response.
    $lazy = ($_POST['defer_groups'] ?? null) === '1';
    $rows = ($_POST['defer_rows'] ?? null) === '1';
    $repeater = $_POST['repeater'] ?? null;
    $row = $_POST['row'] ?? null;
    if (($repeater !== null || $row !== null) && (!$rows || $requested || !is_string($repeater) || !is_string($row))) {
      wp_send_json_error(null, 400);
    }
    SavedBlockForm::send($post, $attributes, $id, $lazy, $requested, $rows, $row === null ? null : [$repeater, $row]);
  }

  public static function enqueue(): void
  {
    $post = get_post();
    if (!$post || !acf_is_block_editor() || !current_user_can('edit_post', $post->ID)
      || !SavedBlockPreviews::supports($post)) {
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

    if (class_exists(ConditionalGroups::class)) {
      acf_localize_data(['cloakwpConditionalFields' => ConditionalGroups::moduleUrl()]);
    }
    $assets = new PluginAssets();
    $script = 'js/block-preview-preload.js';
    wp_enqueue_script('cloakwp-block-preloads', $assets->url($script),
      ['acf-blocks', 'jquery', 'wp-data', 'wp-block-editor', 'wp-notices'], (string) filemtime($assets->path($script)), true);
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
