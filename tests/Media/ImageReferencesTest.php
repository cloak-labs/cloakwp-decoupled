<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Tests\Media;

use CloakWP\Decoupled\ImageLibrary\ProjectImageIndex;
use CloakWP\Decoupled\Tests\WpStubs;
use CloakWP\MediaReferences\ImageReferences;
use CloakWP\MediaReferences\PostImages;
use PHPUnit\Framework\Attributes\PreserveGlobalState;
use PHPUnit\Framework\Attributes\RunInSeparateProcess;
use PHPUnit\Framework\TestCase;

final class ImageReferencesTest extends TestCase
{
  #[RunInSeparateProcess]
  #[PreserveGlobalState(false)]
  public function testWordPressAdapterPrimesDistinctCandidatesAndVerifiesImagesWithoutAcf(): void
  {
    WpStubs::reset();
    require __DIR__ . '/../Support/image-attachments.php';
    self::assertSame([], PostImages::ids(10));
    WpStubs::$posts[10] = (object) ['post_content' => json_encode([
      ['blockName' => 'core/gallery', 'attrs' => ['ids' => [82, 83, 84, 81]]],
    ], JSON_THROW_ON_ERROR)];
    WpStubs::$postMeta[10]['_thumbnail_id'] = 84;
    WpStubs::$posts[81] = (object) [
      'ID' => 81, 'post_type' => 'attachment', 'post_parent' => 10, 'post_status' => 'inherit',
    ];
    add_action('primed_images', static function (array $ids, bool $terms, bool $meta): void {
      self::assertSame([84, 81, 82, 83], $ids);
      self::assertFalse($terms);
      self::assertTrue($meta);
    }, 10, 3);
    self::assertSame([81, 83, 84], PostImages::ids(10));
    self::assertSame(1, did_action('primed_images'));
  }

  public function testBothReadersFindAllFiveImagesWithAnOptionalFieldResolver(): void
  {
    $blocks = [
      ['blockName' => 'core/image', 'attrs' => ['id' => 11]],
      ['blockName' => 'core/group', 'innerBlocks' => [
        ['blockName' => 'core/gallery', 'attrs' => ['ids' => ['12', 13, 11]]],
        ['blockName' => 'core/media-text', 'attrs' => ['mediaId' => 14]],
        ['blockName' => 'acf/story', 'attrs' => ['data' => ['cover' => 15, '_cover' => 'field_cover']]],
      ]],
    ];
    $resolver = static fn(string $key, string $name) => $key === 'field_cover' && $name === 'acf/story'
      ? ['type' => 'image'] : false;

    self::assertSame([11, 12, 13, 14], ImageReferences::fromBlocks($blocks));
    self::assertSame([11, 12, 13, 14, 15], ImageReferences::fromBlocks($blocks, $resolver));
    self::assertSame([11, 12, 13, 14, 15], ProjectImageIndex::idsFromBlocks($blocks, $resolver));
  }

  public function testOnlyMediaAttributesAndKnownLegacyNamesCanSupplyUntypedIds(): void
  {
    $blocks = [
      null,
      ['blockName' => 'core/cover', 'attrs' => ['id' => 21]],
      ['blockName' => 'core/navigation', 'attrs' => ['id' => 22]],
      ['blockName' => 'core/gallery', 'attrs' => ['id' => 23], 'innerBlocks' => [
        ['blockName' => 'core/image', 'attrs' => ['id' => 24]],
      ]],
      ['blockName' => 'custom/hero', 'attrs' => ['backgroundImageId' => '25', 'galleryIds' => [26, 21], 'imageGrid' => 3]],
      ['blockName' => 'acf/story', 'attrs' => ['data' => [
        'manual_images' => [27, 28], 'per_page' => 29, 'image_width' => 30, 'products' => [31, 32],
        'image' => 33, '_image' => 'field_product', 'hero_photo' => 34, '_hero_photo' => 'field_missing',
        'header' => '', '_header' => 'field_group', 'subtitle' => 'Title', '_subtitle' => 'field_text',
      ]]],
      ['attrs' => 'invalid', 'innerBlocks' => false],
    ];
    $lookups = [];
    $resolver = static function (string $key) use (&$lookups) {
      $lookups[] = $key;
      return $key === 'field_product' ? ['type' => 'post_object'] : false;
    };
    self::assertSame([21, 24, 25, 26], ImageReferences::fromBlocks($blocks, $resolver));
    self::assertSame(['field_product', 'field_missing'], $lookups);
    self::assertSame([21, 24, 25, 26, 27, 28, 34], ProjectImageIndex::idsFromBlocks($blocks, $resolver));
  }

  public function testAcfRowsRespectLayoutsAndSubfieldsByNameOrKey(): void
  {
    $fields = [
      ['type' => 'flexible_content', 'layouts' => [
        ['name' => 'photos', 'sub_fields' => [
          ['name' => 'content', 'type' => 'group', 'sub_fields' => [
            ['name' => 'slides', 'key' => 'field_slides', 'type' => 'repeater', 'sub_fields' => [
              ['type' => 'clone', 'name' => 'tile', 'sub_fields' => [
                ['name' => 'media', 'key' => 'field_media', 'type' => 'gallery'],
              ]],
            ]],
          ]],
        ]],
        ['name' => 'products', 'sub_fields' => [['name' => 'content', 'type' => 'relationship']]],
      ], 'value' => [
        ['acf_fc_layout' => 'photos', 'content' => ['field_slides' => [
          ['tile' => ['media' => [41, ['ID' => '42', 'width' => 640]]]],
          ['tile' => ['field_media' => [(object) ['id' => 43], 41]]],
        ]]],
        ['acf_fc_layout' => 'products', 'content' => ['slides' => [['tile' => ['media' => [44]]]]]],
        ['acf_fc_layout' => 'unknown', 'content' => [45]],
      ]],
      ['type' => 'image', 'value' => ['attachment_id' => '46']],
      ['type' => 'number', 'value' => 47],
    ];
    self::assertSame([41, 42, 43, 46], ImageReferences::fromFields($fields));
  }

  public function testMalformedOrUnrelatedNumbersNeverTurnIntoIds(): void
  {
    self::assertSame([51, 52], ImageReferences::fromValue([
      0, -51, '52px', '-1', '1.5', '1e3', true, 4.5, ['id' => []], ['width' => 654],
      ['ID' => 51, 'height' => 1024], (object) ['attachment_id' => '52'], 51,
    ]));
    self::assertSame([53], ProjectImageIndex::idsFromMetaValue(['ID' => 53, 'width' => 650]));
    self::assertSame([54, 55], ProjectImageIndex::idsFromMetaValue('54, 55, 55, 56px, -1'));
  }
}
