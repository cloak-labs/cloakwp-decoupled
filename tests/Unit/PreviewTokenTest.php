<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Tests\Unit;

use CloakWP\Decoupled\Frontend;
use CloakWP\Decoupled\Services\PreviewToken;
use CloakWP\Decoupled\Services\PreviewUrlHandler;
use CloakWP\Decoupled\Tests\WpStubs;
use PHPUnit\Framework\TestCase;

final class PreviewTokenTest extends TestCase
{
  public function testNestedPagesAndTheirRevisionsUseTheChildPath(): void
  {
    WpStubs::reset();
    WpStubs::$posts[20] = (object) [
      'ID' => 20, 'post_status' => 'publish', 'post_parent' => 10, 'permalink' => 'https://web.test/a/b/',
    ];
    WpStubs::$posts[21] = (object) ['ID' => 21, 'post_parent' => 20, 'post_type' => 'revision'];
    WpStubs::$revisionIds = [21];
    $tokens = new PreviewToken(static fn() => 'fixture');
    $urls = new PreviewUrlHandler($tokens);
    foreach ([20, 21, WpStubs::$posts[20], WpStubs::$posts[21]] as $post) {
      $url = $urls->forPost(Frontend::make('web', 'https://web.test'), $post);
      parse_str((string) parse_url($url, PHP_URL_QUERY), $params);
      self::assertSame('20', $params['postId']);
      self::assertSame(($post->ID ?? $post) === 21 ? '21' : '', $params['revisionId']);
      self::assertSame('/a/b/', $params['pathname']);
      self::assertSame('post-20', $tokens->verify($params['token'])['previewKey']);
    }
  }

  public function testIssuesSignedClaimsWithTwelveHourDefault(): void
  {
    $tokens = new PreviewToken(static fn(): string => 'test-secret', static fn(): int => 1000);
    $token = $tokens->issue('block_123', '/about');

    $this->assertSame([
      'previewKey' => 'block_123',
      'pathname' => '/about',
      'exp' => 44200,
    ], $tokens->verify($token));
    $this->assertStringNotContainsString('test-secret', $token);
  }

  public function testRejectsTamperedAndExpiredTokens(): void
  {
    $now = 1000;
    $tokens = new PreviewToken(
      static fn(): string => 'test-secret',
      static function () use (&$now): int {
        return $now;
      },
    );
    $token = $tokens->issue('block_123', '/', 60);

    $this->assertNull($tokens->verify($token . 'tampered'));
    $now = 1061;
    $this->assertNull($tokens->verify($token));
  }

  public function testBlockPreviewUrlContainsTokenWithoutRawSecret(): void
  {
    $tokens = new PreviewToken(static fn(): string => 'raw-secret', static fn(): int => 1000);
    $urls = new PreviewUrlHandler($tokens);
    $frontend = Frontend::make('web', 'https://web.test')
      ->blockPreviewPath('/preview-block');

    $url = $urls->forBlock($frontend, 'block_123', '/about');
    parse_str((string) parse_url($url, PHP_URL_QUERY), $query);

    $this->assertSame('https://web.test/preview-block', strtok($url, '?'));
    $this->assertSame(['token'], array_keys($query));
    $this->assertArrayHasKey('token', $query);
    $this->assertStringNotContainsString('raw-secret', $url);
    $payload = $tokens->verify($query['token']);
    $this->assertSame('block_123', $payload['previewKey']);
    $this->assertSame('/about', $payload['pathname']);
  }

  public function testTrailingSlashInBlockPreviewPathIsExplicit(): void
  {
    $urls = new PreviewUrlHandler(new PreviewToken(static fn(): string => 'test-secret'));
    $frontend = Frontend::make('web', 'https://web.test');
    foreach ([false, true] as $trailingSlash) {
      $frontend->blockPreviewPath('/blocks/preview/', trailingSlash: $trailingSlash);
      $url = $urls->forBlock($frontend, 'block_123', '/');
      $this->assertSame($trailingSlash ? '/blocks/preview/' : '/blocks/preview', parse_url($url, PHP_URL_PATH));
    }
  }

  public function testBindsWpOriginIntoIssuedToken(): void
  {
    $tokens = new PreviewToken(static fn(): string => 'test-secret', static fn(): int => 1000);
    $token = $tokens->issue('block_123', '/about', 43200, 'https://wp.localhost');

    $this->assertSame('https://wp.localhost', $tokens->verify($token)['wpOrigin']);
  }

  public function testPortlessLocalhostRequestOriginIsHttps(): void
  {
    $previousHost = $_SERVER['HTTP_HOST'] ?? null;
    $previousForwarded = $_SERVER['HTTP_X_FORWARDED_PROTO'] ?? null;
    $_SERVER['HTTP_HOST'] = 'wp.localhost';
    unset($_SERVER['HTTP_X_FORWARDED_PROTO']);

    try {
      $tokens = new PreviewToken(static fn(): string => 'test-secret', static fn(): int => 1000);
      $urls = new PreviewUrlHandler($tokens);
      $frontend = Frontend::make('web', 'https://web.test')
        ->blockPreviewPath('/preview-block');

      $url = $urls->forBlock($frontend, 'block_123', '/about');
      parse_str((string) parse_url($url, PHP_URL_QUERY), $query);

      $this->assertSame(
        'https://wp.localhost',
        $tokens->verify($query['token'])['wpOrigin'],
      );
    } finally {
      if ($previousHost === null) {
        unset($_SERVER['HTTP_HOST']);
      } else {
        $_SERVER['HTTP_HOST'] = $previousHost;
      }
      if ($previousForwarded === null) {
        unset($_SERVER['HTTP_X_FORWARDED_PROTO']);
      } else {
        $_SERVER['HTTP_X_FORWARDED_PROTO'] = $previousForwarded;
      }
    }
  }
}
