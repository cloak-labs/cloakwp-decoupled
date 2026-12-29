<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Blocks;

use CloakWP\ACF\Forms\ConditionalGroups;
use CloakWP\ACF\Forms\DeferredRows;
use CloakWP\BlockParser\Acf\ValueAwareFieldLoading;
use CloakWP\Decoupled\Providers\AcfPerformanceProvider;
use WP_Post;

/** Send native ACF markup in order, without the redundant JSON field tree. */
final class SavedBlockForm
{
  /** @internal Project the saved layout names only within this AJAX request. */
  public static function configure(array $data): void
  {
    if (!self::hasSavedReferences($data)) {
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

  /**
   * @param list<string> $requested Group keys from a previous response for this saved block.
   * @param array{string, string}|null $row Repeater key and original row ID.
   */
  public static function send(
    WP_Post $post,
    array $attributes,
    string $clientId,
    bool $deferGroups = false,
    array $requested = [],
    bool $deferRows = false,
    ?array $row = null,
  ): void {
    self::configure($attributes['data']);
    $GLOBALS['post'] = $post;
    setup_postdata($post);
    $attributes['id'] = $clientId;
    $block = acf_prepare_block($attributes);
    if (!$block) {
      wp_send_json_error(null, 409);
    }
    $load = static fn() => array_values(acf_get_block_fields($block));
    if ($deferGroups && class_exists(ConditionalGroups::class)) {
      $fields = ConditionalGroups::fields($block['data'], $load, $requested);
    } else {
      $fields = $requested ? [] : $load();
    }
    if (!$fields) {
      wp_send_json_error(null, 409);
    }

    acf_setup_meta($block['data'], $block['id'], true);
    acf_prefix_fields($fields, 'acf-' . $block['id']);
    // Let PHP negotiate compression with the browser unless the host already does.
    if (function_exists('ob_gzhandler') && !ini_get('zlib.output_compression')
      && !in_array('ob_gzhandler', ob_list_handlers(), true)) {
      ob_start('ob_gzhandler');
    }

    $rows = $deferRows && class_exists(DeferredRows::class);
    if ($row !== null) {
      $html = $rows ? DeferredRows::row($fields, $block['data'], $block['id'], ...$row) : null;
      acf_reset_meta($block['id']);
      if ($html === null) {
        wp_send_json_error(null, 409);
      }
      wp_send_json_success($html);
    }
    if ($rows && !$requested) {
      $fields = DeferredRows::fields($fields, $block['data']);
    }
    header('Content-Type: application/x-ndjson; charset=UTF-8');
    header('X-Accel-Buffering: no');
    $parts = self::sections($fields);
    foreach ($parts as $index => $part) {
      ob_start();
      try {
        acf_render_fields($part, $block['id'], 'div', 'field');
        $html = ob_get_contents();
      } finally {
        ob_end_clean();
      }
      $next = $parts[$index + 1][0]['key'] ?? null;
      echo wp_json_encode(['html' => $html, 'next' => $next], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
      if ($next) {
        if ((ob_get_status()['flags'] ?? 0) & PHP_OUTPUT_HANDLER_FLUSHABLE) {
          ob_flush();
        }
        flush();
      }
    }
    acf_reset_meta($block['id']);
    exit;
  }

  /** Only split a flat series of fields or a single outer ACF accordion. */
  public static function sections(array $fields): array
  {
    $types = array_column($fields, 'type');
    if (count($types) !== count($fields)) {
      return [$fields];
    }
    $start = ($types[0] ?? '') === 'accordion' ? 1 : 0;
    $end = $start && !empty($fields[array_key_last($fields)]['endpoint']) ? 1 : 0;
    $inner = array_slice($types, $start, count($fields) - $start - $end);
    if ($start !== $end || array_intersect(['accordion', 'tab'], $inner)) {
      return [$fields];
    }
    foreach ($types as $i => $type) {
      if (in_array($type, ['repeater', 'flexible_content'], true) && $i > $start) {
        // With the rows deferred, widgets before the repeater can be the
        // slowest part. Stream any leading radio controls before those widgets.
        $split = $i;
        if (!empty($fields[$i]['wrapper']['data-cloakwp-rows'])) {
          $leading = $start;
          while ($leading < $i && in_array($types[$leading], ['radio', 'button_group'], true)) {
            $leading++;
          }
          if ($leading > $start) {
            $split = $leading;
          }
        }
        $first = array_slice($fields, 0, $split);
        $rest = array_slice($fields, $split);
        // Initial controls must be able to resolve their own conditions.
        $keys = array_column($first, 'key');
        foreach ($first as $field) {
          foreach (($field['conditional_logic'] ?? false) ?: [] as $rules) {
            foreach ($rules as $rule) {
              if (!in_array($rule['field'], $keys, true)) {
                return [$fields];
              }
            }
          }
        }
        return [$first, $rest];
      }
    }
    return [$fields];
  }
}
