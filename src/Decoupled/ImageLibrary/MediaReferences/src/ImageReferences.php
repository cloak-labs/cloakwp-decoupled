<?php

declare(strict_types=1);

namespace CloakWP\MediaReferences;

/** Read candidate IDs in source order without querying WordPress or rendering blocks. */
final class ImageReferences
{
  /**
   * @param array $blocks Output from parse_blocks().
   * @param null|callable(string, string): (array|false|null) $resolveField Receives an ACF key and block name.
   * @return list<int>
   */
  public static function fromBlocks(array $blocks, ?callable $resolveField = null, bool $inferFieldNames = false): array
  {
    $ids = [];
    self::collectBlocks($blocks, $resolveField, $inferFieldNames, $ids);

    return array_keys($ids);
  }

  /**
   * @param array $fields Unformatted ACF field objects with their values.
   * @return list<int>
   */
  public static function fromFields(array $fields): array
  {
    $ids = [];
    foreach ($fields as $field) {
      if (is_array($field)) {
        self::collectField($field, $field['value'] ?? null, $ids);
      }
    }

    return array_keys($ids);
  }

  /** @return list<int> */
  public static function fromValue(mixed $value): array
  {
    $ids = [];
    self::collectValue($value, $ids);

    return array_keys($ids);
  }

  private static function collectBlocks(array $blocks, ?callable $resolveField, bool $inferFieldNames, array &$ids): void
  {
    foreach ($blocks as $block) {
      if (!is_array($block)) {
        continue;
      }

      $name = is_string($block['blockName'] ?? null) ? $block['blockName'] : '';
      $attrs = is_array($block['attrs'] ?? null) ? $block['attrs'] : [];
      $attribute = match ($name) {
        'core/image', 'core/cover' => 'id',
        'core/gallery' => 'ids',
        'core/media-text' => 'mediaId',
        default => null,
      };
      if ($attribute !== null) {
        self::collectValue($attrs[$attribute] ?? null, $ids);
      }
      foreach ($attrs as $key => $value) {
        if (is_string($key) && preg_match('/(?:images?|gallery)(?:[_-]?attachment)?[_-]?ids?$/iD', $key)) {
          self::collectValue($value, $ids);
        }
      }

      if (is_array($attrs['data'] ?? null)) {
        self::collectBlockData($attrs['data'], $name, $resolveField, $inferFieldNames, $ids);
      }
      if (is_array($block['innerBlocks'] ?? null)) {
        self::collectBlocks($block['innerBlocks'], $resolveField, $inferFieldNames, $ids);
      }
    }
  }

  private static function collectBlockData(
    array $data,
    string $block,
    ?callable $resolveField,
    bool $inferFieldNames,
    array &$ids,
  ): void {
    foreach ($data as $name => $value) {
      if (!is_string($name) || str_starts_with($name, '_')) {
        continue;
      }
      // ACF flattens groups into separate entries. Skip empty parents, flags and prose.
      if (!self::isId($value) && !(is_array($value) && $value !== []) && !is_object($value)) {
        continue;
      }
      $key = $data['_' . $name] ?? null;
      $field = $resolveField && is_string($key) && str_starts_with($key, 'field_')
        ? $resolveField($key, $block)
        : null;
      if (is_array($field)) {
        self::collectField($field, $value, $ids);
      } elseif ($inferFieldNames && preg_match('/(?:^|[_-])(?:images?|gallery|thumbnails?|photos?|media)(?:[_-]?ids?)?$/iD', $name)) {
        // Older blocks may have lost their schema. Never guess from an arbitrary numeric list.
        self::collectValue($value, $ids);
      }
    }
  }

  private static function collectField(array $field, mixed $value, array &$ids): void
  {
    $type = $field['type'] ?? null;
    if ($type === 'image' || $type === 'gallery') {
      self::collectValue($value, $ids);
      return;
    }
    if (!is_array($value) || !in_array($type, ['group', 'clone', 'repeater', 'flexible_content'], true)) {
      return;
    }

    $rows = in_array($type, ['repeater', 'flexible_content'], true) ? $value : [$value];
    foreach ($rows as $row) {
      if (!is_array($row)) {
        continue;
      }

      $children = $field['sub_fields'] ?? [];
      if ($type === 'flexible_content' && is_array($field['layouts'] ?? null)) {
        $children = [];
        foreach ($field['layouts'] as $layout) {
          if (is_array($layout) && isset($layout['name']) && $layout['name'] === ($row['acf_fc_layout'] ?? null)) {
            $children = $layout['sub_fields'] ?? [];
            break;
          }
        }
      }
      if (!is_array($children)) {
        continue;
      }
      foreach ($children as $child) {
        if (!is_array($child)) {
          continue;
        }
        foreach (['name', 'key'] as $property) {
          $key = $child[$property] ?? null;
          if (is_string($key) && $key !== '' && array_key_exists($key, $row)) {
            self::collectField($child, $row[$key], $ids);
            break;
          }
        }
      }
    }
  }

  /** @param array<int, true> $ids */
  private static function collectValue(mixed $value, array &$ids): void
  {
    if (is_array($value) && array_is_list($value)) {
      foreach ($value as $item) {
        self::collectId($item, $ids);
      }
      return;
    }
    self::collectId($value, $ids);
  }

  private static function collectId(mixed $item, array &$ids): void
  {
    if (is_object($item)) {
      $item = $item->ID ?? $item->id ?? $item->attachment_id ?? null;
    } elseif (is_array($item)) {
      $item = $item['ID'] ?? $item['id'] ?? $item['attachment_id'] ?? null;
    }
    if (self::isId($item)) {
      $ids[(int) $item] = true;
    }
  }

  private static function isId(mixed $value): bool
  {
    return (is_int($value) || (is_string($value) && preg_match('/^[0-9]+$/D', $value))) && (int) $value > 0;
  }
}
