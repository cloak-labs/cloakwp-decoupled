<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Repositories;

/**
 * Site-local array option. A writer retries against fresh data when another
 * request wins. Callbacks must only change the supplied array and return data.
 */
final class AtomicOption
{
  public function __construct(private readonly string $name)
  {
  }

  public function read(): array
  {
    return $this->change(static fn(array $value): array => $value);
  }

  public function change(callable $change): mixed
  {
    global $wpdb;
    // Standalone WordPress adapters without a database run in one process.
    if (!isset($wpdb->options)) {
      $value = get_option($this->name, []);
      $value = is_array($value) ? $value : [];
      $before = $value;
      $result = $change($value);
      if ($before !== $value) {
        $value === [] ? delete_option($this->name) : update_option($this->name, $value, false);
      }
      return $result;
    }

    $table = $wpdb->options;
    for ($attempt = 0; $attempt < 12; ++$attempt) {
      // get_option may retain stale data for the lifetime of a worker.
      $raw = $wpdb->get_var($wpdb->prepare(
        "SELECT option_value FROM $table WHERE option_name = %s", $this->name
      ));
      if ($wpdb->last_error !== '') {
        throw new \RuntimeException("Could not read {$this->name}.");
      }
      $value = $raw === null ? [] : maybe_unserialize($raw);
      if (!is_array($value)) {
        throw new \UnexpectedValueException("Expected an array in {$this->name}.");
      }
      $before = $value;
      $result = $change($value);
      if ($before === $value) {
        return $result;
      }

      $sql = match (true) {
        $raw === null => $wpdb->prepare(
          "INSERT IGNORE INTO $table (option_name, option_value, autoload) VALUES (%s, %s, 'no')",
          $this->name, maybe_serialize($value)
        ),
        $value === [] => $wpdb->prepare(
          "DELETE FROM $table WHERE option_name = %s AND BINARY option_value = %s", $this->name, $raw
        ),
        default => $wpdb->prepare(
          "UPDATE $table SET option_value = %s WHERE option_name = %s AND BINARY option_value = %s",
          maybe_serialize($value), $this->name, $raw
        ),
      };
      $changed = $wpdb->query($sql);
      if ($changed === false) {
        throw new \RuntimeException("Could not save {$this->name}.");
      }
      if ($changed === 1) {
        wp_cache_delete($this->name, 'options');
        if ($raw === null) {
          wp_cache_delete('notoptions', 'options');
        }
        return $result;
      }
    }

    throw new \RuntimeException("Concurrent writes prevented saving {$this->name}.");
  }
}
