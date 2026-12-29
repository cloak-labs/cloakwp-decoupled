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

    self::compress();
    $rows = $deferRows && class_exists(DeferredRows::class);
    $first = $rows && $row === null && !$requested ? self::initialChoices($block['name']) : null;
    if ($first) {
      acf_setup_meta($block['data'], $block['id'], true);
      acf_prefix_fields($first['fields'], 'acf-' . $block['id']);
      self::sendSection($first['fields'], $block['id'], $first['next']);
      acf_reset_meta($block['id']);
    }

    $load = static fn() => array_values(acf_get_block_fields($block));
    if ($deferGroups && class_exists(ConditionalGroups::class)) {
      $fields = ConditionalGroups::fields($block['data'], $load, $requested);
    } else {
      $fields = $requested ? [] : $load();
    }
    if ($first) {
      // A changed definition must not splice unrelated fields onto live inputs.
      // Ending the stream early invokes the editor's native ACF recovery.
      $offset = count($first['fields']);
      $expected = [...array_column($first['fields'], 'key'), $first['next']];
      if (array_column(array_slice($fields, 0, $offset + 1), 'key') !== $expected) {
        exit;
      }
      $fields = array_slice($fields, $offset);
    } elseif (!$fields) {
      wp_send_json_error(null, 409);
    }

    acf_setup_meta($block['data'], $block['id'], true);
    acf_prefix_fields($fields, 'acf-' . $block['id']);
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
    $parts = $first ? [$fields] : self::sections($fields);
    foreach ($parts as $index => $part) {
      self::sendSection($part, $block['id'], $parts[$index + 1][0]['key'] ?? null);
    }
    acf_reset_meta($block['id']);
    exit;
  }

  /**
   * ACF resolves every descendant when loading a group. For a single local
   * schema, use its ordered keys to load just the first independent choices.
   * ACF caches those fields for the subsequent full load.
   *
   * @internal
   * @return array{fields: list<array>, next: string}|null
   */
  public static function initialChoices(string $name): ?array
  {
    if (self::hasCustomFieldListFilters()) {
      return null;
    }
    $groups = acf_get_field_groups(['block' => $name]);
    if (count($groups) !== 1) {
      return null;
    }
    $local = array_values(acf_get_local_fields(reset($groups)['key']));
    if (in_array('clone', array_column($local, 'type'), true)) {
      return null;
    }
    $parts = self::sections($local, true);
    $next = $parts[1][0]['key'] ?? null;
    if (!$next) {
      return null;
    }
    $fields = [];
    foreach ($parts[0] as $item) {
      $field = acf_get_field($item['key']);
      if (!$field || $field['type'] !== $item['type'] || $field['key'] !== $item['key']
        || !empty($field['conditional_logic']) || !empty($field['conditions'])) {
        return null;
      }
      $fields[] = $field;
    }
    return ['fields' => $fields, 'next' => $next];
  }

  /** A custom list filter can reorder, remove or replace the leading fields. */
  private static function hasCustomFieldListFilters(): bool
  {
    // ACF bridges the two filters and expands clones. We exclude clones above.
    $native = ['_acf_apply_deprecated_hook', [acf_get_field_type('clone'), 'acf_get_fields']];
    foreach (['acf/load_fields', 'acf/get_fields'] as $hook) {
      foreach ($GLOBALS['wp_filter'][$hook]->callbacks ?? [] as $callbacks) {
        foreach ($callbacks as $callback) {
          if (!in_array($callback['function'], $native, true)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private static function compress(): void
  {
    // Let PHP negotiate compression with the browser unless the host already does.
    if (function_exists('ob_gzhandler') && !ini_get('zlib.output_compression')
      && !in_array('ob_gzhandler', ob_list_handlers(), true)) {
      ob_start('ob_gzhandler');
    }
  }

  private static function sendSection(array $part, string $id, ?string $next): void
  {
    if (!headers_sent()) {
      header('Content-Type: application/x-ndjson; charset=UTF-8');
      header('X-Accel-Buffering: no');
    }
    ob_start();
    try {
      acf_render_fields($part, $id, 'div', 'field');
      $html = ob_get_contents();
    } finally {
      ob_end_clean();
    }
    echo wp_json_encode(['html' => $html, 'next' => $next], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
    if ($next) {
      if ((ob_get_status()['flags'] ?? 0) & PHP_OUTPUT_HANDLER_FLUSHABLE) {
        ob_flush();
      }
      flush();
    }
  }

  /** Only split a flat series of fields or a single outer ACF accordion. */
  public static function sections(array $fields, bool $choicesOnly = false): array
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
        if ($choicesOnly || !empty($fields[$i]['wrapper']['data-cloakwp-rows'])) {
          $leading = $start;
          while ($leading < $i && in_array($types[$leading], ['radio', 'button_group'], true)) {
            $leading++;
          }
          if ($choicesOnly && $leading === $start) {
            return [$fields];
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
