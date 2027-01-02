<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Tests\Media;

use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\ImageLibrary\ProjectImageLookup;
use CloakWP\Decoupled\Providers\ImageLibraryProvider;
use CloakWP\Decoupled\Tests\WpStubs;
use CloakWP\MediaReferences\PostImages;
use Inpsyde\WpContext;
use PHPUnit\Framework\Attributes\PreserveGlobalState;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;
use PHPUnit\Framework\TestCase;

#[RunTestsInSeparateProcesses]
#[PreserveGlobalState(false)]
final class ProjectImageLookupTest extends TestCase
{
  protected function setUp(): void
  {
    WpStubs::reset();
    WpStubs::$posts[10] = (object) [
      'ID' => 10, 'post_type' => 'project', 'post_title' => 'Garden', 'post_status' => 'publish',
    ];
  }

  public function testIndexSharesOneSchemaLookupAcrossProjectsAndSkipsPostScans(): void
  {
    require __DIR__ . '/../Support/image-fields.php';
    add_action(PostImages::LOAD_BLOCK_FIELDS, static function (string $name): void {
      self::assertSame('acf/story', $name);
      WpStubs::$acfOptions['field_cover'] = ['type' => 'image'];
    });
    foreach ([10, 20] as $id) {
      $project = clone WpStubs::$posts[10];
      $project->ID = $id;
      $project->post_content = json_encode([
        ['blockName' => 'acf/story', 'attrs' => ['data' => [
          'cover' => $id + 1, '_cover' => 'field_cover', 'product_ids' => [200, 201],
        ]]],
        ['blockName' => 'core/gallery', 'attrs' => ['ids' => [$id + 2]]],
      ], JSON_THROW_ON_ERROR);
      WpStubs::$posts[$id] = $project;
    }

    $lookup = new ProjectImageLookup();
    self::assertSame([11 => 10, 12 => 10, 21 => 20, 22 => 20], $lookup->projectIds([11, 12, 21, 22, 200], []));
    self::assertSame(1, did_action(PostImages::LOAD_BLOCK_FIELDS));
    self::assertSame(['field_cover'], WpStubs::$acfOptions['loaded']);
    self::assertSame([11 => 10], $lookup->projectIds([11], []));
    self::assertSame(1, did_action(PostImages::LOAD_BLOCK_FIELDS));
  }

  public function testProviderInvalidatesOnSaveAndAfterDeletionWithoutAReadFirst(): void
  {
    $cms = CMS::getInstance(WpContext::new()->force(WpContext::CORE));
    (new ImageLibraryProvider())->register($cms);
    self::assertContains('save_post', array_column(WpStubs::$actions, 'hook'));
    $lookup = new ProjectImageLookup();
    WpStubs::$postMeta[10]['_thumbnail_id'] = 61;
    self::assertSame([61 => 10], $lookup->projectIds([61, 62], []));

    WpStubs::$postMeta[10]['_thumbnail_id'] = 62;
    do_action('save_post', 10, WpStubs::$posts[10]);
    self::assertSame([62 => 10], $lookup->projectIds([61, 62], []));
    $deleted = WpStubs::$posts[10];
    unset(WpStubs::$posts[10]);
    do_action('deleted_post', 10, $deleted);
    self::assertSame([], $lookup->projectIds([62], []));
  }

  public function testIndexesStaySeparateWhenSwitchingSitesWithoutAcf(): void
  {
    self::assertNull(PostImages::fieldResolver());
    $lookup = new ProjectImageLookup();
    WpStubs::$postMeta[10]['_thumbnail_id'] = 71;
    self::assertSame([71 => 10], $lookup->projectIds([71, 72], []));
    WpStubs::$siteId = 2;
    WpStubs::$postMeta[10]['_thumbnail_id'] = 72;
    self::assertSame([72 => 10], $lookup->projectIds([71, 72], []));
    WpStubs::$siteId = 1;
    self::assertSame([71 => 10], $lookup->projectIds([71, 72], []));
  }
}
