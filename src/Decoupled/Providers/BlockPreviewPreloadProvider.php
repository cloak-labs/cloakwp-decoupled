<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Providers;

use CloakWP\AcfPerformance\Performance;
use CloakWP\AcfPerformance\Plugin\Editor;
use CloakWP\BlockParser\Acf\ValueAwareFieldLoading;
use CloakWP\Decoupled\Blocks\SavedBlockPreviews;
use CloakWP\Decoupled\CMS;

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
    if (!defined('CLOAKWP_ACF_PERFORMANCE') || !is_callable([Performance::class, 'handlesForms'])
      || !is_callable([ValueAwareFieldLoading::class, 'run'])) {
      return;
    }
    add_action('cloakwp/acf-performance/prepare_form', [self::class, 'prepareForm']);
    add_action('wp_loaded', function (): void {
      if (!Performance::handlesForms()) {
        return;
      }
      add_action('enqueue_block_editor_assets', [self::class, 'enqueue'], 11);
      add_action('wp_ajax_' . self::ACTION, [$this, 'respond']);
    });
  }

  /** Load only the layouts used in this saved block's inner fields. */
  public static function prepareForm(array $data): void
  {
    add_filter('cloakwp/acf/inner_blocks/form_layouts', static function (?array $names, array $field) use ($data) {
      return ValueAwareFieldLoading::run($data, static fn() =>
        apply_filters('cloakwp/acf/inner_blocks/load_layouts', true, $field)
          ? apply_filters('cloakwp/acf/inner_blocks/required_layouts', $names, $field) : []);
    }, 10, 2);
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

    Editor::enqueue();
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
