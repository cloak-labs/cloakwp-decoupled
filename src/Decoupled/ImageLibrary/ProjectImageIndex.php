<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\ImageLibrary;

use CloakWP\MediaReferences\ImageReferences;

/**
 * Pure helpers for mapping image attachments to published portfolio projects.
 *
 * WP attachment `post_parent` is the strongest signal, but most library images
 * are unattached — those are resolved from project gallery/image fields and
 * Gutenberg blocks. This class does no I/O so the lookup can stay batched.
 */
final class ProjectImageIndex
{
  /**
   * @param array<int, list<int>> $projectImageIds projectId => image IDs
   * @return array<int, int> imageId => projectId (lowest project ID wins)
   */
  public static function imageToProjectMap(array $projectImageIds): array
  {
    $projectIds = array_keys($projectImageIds);
    sort($projectIds, SORT_NUMERIC);

    $map = [];
    foreach ($projectIds as $projectId) {
      $projectId = (int) $projectId;
      if ($projectId <= 0) {
        continue;
      }
      foreach ($projectImageIds[$projectId] ?? [] as $imageId) {
        $imageId = (int) $imageId;
        if ($imageId > 0 && !isset($map[$imageId])) {
          $map[$imageId] = $projectId;
        }
      }
    }

    return $map;
  }

  /**
   * @param array<int, true> $publishedProjects projectId => true
   * @param array<int, int> $imageToProject imageId => projectId from galleries/blocks
   */
  public static function resolveProjectId(
    int $imageId,
    int $parentId,
    array $imageToProject,
    array $publishedProjects,
  ): ?int {
    if ($parentId > 0 && isset($publishedProjects[$parentId])) {
      return $parentId;
    }

    $fromIndex = $imageToProject[$imageId] ?? null;
    if (is_int($fromIndex) && $fromIndex > 0 && isset($publishedProjects[$fromIndex])) {
      return $fromIndex;
    }

    return null;
  }

  /**
   * @return list<int>
   */
  public static function idsFromMetaValue(mixed $value): array
  {
    if (is_string($value)) {
      $value = self::maybeUnserialize(trim($value));
      if (is_string($value) && str_contains($value, ',')) {
        $value = array_map('trim', explode(',', $value));
      }
    }

    return ImageReferences::fromValue($value);
  }

  /**
   * @param list<array<string, mixed>> $blocks parse_blocks() shape
   * @param null|callable(string, string): (array|false|null) $resolveField
   * @return list<int>
   */
  public static function idsFromBlocks(array $blocks, ?callable $resolveField = null): array
  {
    return ImageReferences::fromBlocks($blocks, $resolveField, inferFieldNames: true);
  }

  private static function maybeUnserialize(string $value): mixed
  {
    $trimmed = trim($value);
    if (
      $trimmed === ''
      || (
        !str_starts_with($trimmed, 'a:')
        && !str_starts_with($trimmed, 'i:')
        && !str_starts_with($trimmed, 's:')
      )
    ) {
      return $value;
    }

    $unserialized = @unserialize($trimmed, ['allowed_classes' => false]);

    return $unserialized === false ? $value : $unserialized;
  }
}
