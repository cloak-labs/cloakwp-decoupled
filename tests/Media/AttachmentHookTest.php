<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Tests\Media;

use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Contracts\ImageFormatter;
use CloakWP\Decoupled\Providers\ImageFormattingProvider;
use CloakWP\Decoupled\Tests\WpStubs;
use Inpsyde\WpContext;
use PHPUnit\Framework\TestCase;

final class AttachmentHookTest extends TestCase
{
  private const HOOK = 'cloakwp/eloquent/posts/post_type=attachment';

  protected function setUp(): void
  {
    WpStubs::reset();
    CMS::resetInstance();
    $cms = CMS::getInstance(WpContext::new()->force(WpContext::CORE));
    $cms->useImageFormatter(new class implements ImageFormatter {
      public function format(mixed $imageId): mixed
      {
        return ['src' => "image-{$imageId}.jpg"];
      }
    });
    (new ImageFormattingProvider())->boot($cms);
  }

  protected function tearDown(): void
  {
    CMS::resetInstance();
    WpStubs::reset();
  }

  public function testDirectAndLegacyAttachmentArgumentsReturnTheSameList(): void
  {
    $post = ['ID' => 42, 'post_type' => 'attachment', 'post_title' => 'Photo'];
    $expected = [['src' => 'image-42.jpg']];
    self::assertSame($expected, apply_filters(self::HOOK, $post));
    self::assertSame($expected, apply_filters(self::HOOK, [$post]));
  }

  public function testLegacyListsRetainOrderAndIgnoreMissingIds(): void
  {
    $posts = [['ID' => 7], [], null, ['ID' => '12']];
    self::assertSame([['src' => 'image-7.jpg'], ['src' => 'image-12.jpg']], apply_filters(self::HOOK, $posts));
    self::assertSame([], apply_filters(self::HOOK, []));
    self::assertSame([], apply_filters(self::HOOK, null));
  }
}
