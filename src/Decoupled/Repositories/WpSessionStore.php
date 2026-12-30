<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Repositories;

use CloakWP\Decoupled\Contracts\SessionStore;

/** The database chooses a single winner when concurrent requests redeem a grant. */
final class WpSessionStore implements SessionStore
{
  public const REFRESH_OPTION = 'cloakwp_refresh_tokens';
  private const HANDSHAKE_OPTION = 'cloakwp_session_handshakes';

  public function saveRefreshToken(int $userId, string $tokenHash, int $expiresAt): void
  {
    $this->save(self::REFRESH_OPTION, $tokenHash, ['userId' => $userId, 'exp' => $expiresAt]);
  }

  public function consumeRefreshToken(string $tokenHash): ?int
  {
    $entry = $this->take(self::REFRESH_OPTION, $tokenHash);
    return (int) ($entry['userId'] ?? 0) ?: null;
  }

  public function revokeRefreshToken(string $tokenHash): void
  {
    $this->take(self::REFRESH_OPTION, $tokenHash);
  }

  public function revokeAllRefreshTokens(int $userId): void
  {
    (new AtomicOption(self::REFRESH_OPTION))->change(static function (array &$entries) use ($userId): void {
      foreach ($entries as $hash => $entry) {
        if ((int) ($entry['userId'] ?? 0) === $userId) {
          unset($entries[$hash]);
        }
      }
    });
  }

  public function saveHandshakeCode(string $codeHash, int $userId, string $purpose, int $expiresAt): void
  {
    $this->save(self::HANDSHAKE_OPTION, $codeHash, [
      'userId' => $userId, 'purpose' => $purpose, 'exp' => $expiresAt,
    ]);
  }

  public function consumeHandshakeCode(string $codeHash): ?array
  {
    $entry = $this->take(self::HANDSHAKE_OPTION, $codeHash);
    if (!isset($entry['userId'], $entry['purpose'])) {
      return null;
    }
    return ['userId' => (int) $entry['userId'], 'purpose' => (string) $entry['purpose']];
  }

  private function save(string $option, string $key, array $record): void
  {
    $now = time();
    (new AtomicOption($option))->change(static function (array &$entries) use ($key, $record, $now): void {
      foreach ($entries as $hash => $entry) {
        if ((int) ($entry['exp'] ?? 0) <= $now) {
          unset($entries[$hash]);
        }
      }
      $entries[$key] = $record;
    });
  }

  private function take(string $option, string $key): ?array
  {
    return (new AtomicOption($option))->change(static function (array &$entries) use ($key): ?array {
      $entry = $entries[$key] ?? null;
      unset($entries[$key]);
      return is_array($entry) && (int) ($entry['exp'] ?? 0) > time() ? $entry : null;
    });
  }
}
