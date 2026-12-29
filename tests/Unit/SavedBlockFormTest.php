<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Tests\Unit;

use CloakWP\Decoupled\Blocks\SavedBlockForm;
use CloakWP\Decoupled\Providers\BlockPreviewPreloadProvider;
use CloakWP\Decoupled\Tests\WpStubs;
use PHPUnit\Framework\TestCase;

final class SavedBlockFormTest extends TestCase
{
  public function testOnlySkipTheMatchingPreviewFormWhileItIsMounted(): void
  {
    WpStubs::reset();
    $previous = $_POST;
    try {
      $fields = [['key' => 'field_1']];
      $render = static fn($block) => apply_filters('acf/pre_render_fields', $fields, $block);
      $_POST = ['clientId' => 'selected', 'query' => ['preview' => 'true']];
      BlockPreviewPreloadProvider::reuseForm();
      $this->assertSame($fields, $render('block_selected'));
      $_POST['cloakwp_mounted_form'] = '1';
      $_POST['query']['form'] = 'true';
      BlockPreviewPreloadProvider::reuseForm();
      $this->assertSame($fields, $render('block_selected'));
      unset($_POST['query']['form']);
      BlockPreviewPreloadProvider::reuseForm();
      $this->assertSame([], $render('block_selected'));
      $this->assertSame($fields, $render('block_other'));
    } finally {
      $_POST = $previous;
      WpStubs::reset();
    }
  }

  public function testSplitBeforeTheFirstCollectionPreservesOrderAndValues(): void
  {
    $leading = [
      ['type' => 'accordion'],
      ['type' => 'true_false', 'value' => false],
      ['type' => 'radio', 'value' => 'carousel'],
    ];
    $rows = [
      ['type' => 'repeater', 'key' => 'field_items'],
      ['type' => 'flexible_content', 'key' => 'field_extra'],
      ['type' => 'accordion', 'endpoint' => true],
    ];
    $this->assertSame([$leading, $rows], SavedBlockForm::sections([...$leading, ...$rows]));
    $this->assertSame([[$leading[1]], [$rows[1]]], SavedBlockForm::sections([$leading[1], $rows[1]]));
  }

  public function testStreamLeadingChoicesBeforeTheOtherWidgetsInACompactForm(): void
  {
    $fields = [
      ['type' => 'accordion'],
      ['type' => 'radio', 'key' => 'field_style'],
      ['type' => 'button_group', 'key' => 'field_theme'],
      ['type' => 'true_false', 'key' => 'field_enabled'],
      ['type' => 'repeater', 'key' => 'field_people', 'wrapper' => ['data-cloakwp-rows' => '{}']],
      ['type' => 'accordion', 'endpoint' => true],
    ];
    $this->assertSame([array_slice($fields, 0, 3), array_slice($fields, 3)], SavedBlockForm::sections($fields));
    $fields[1]['conditional_logic'] = [[['field' => 'field_enabled']]];
    $this->assertSame([$fields], SavedBlockForm::sections($fields));
  }

  public function testLocalPlanStopsBeforeExpensiveFieldsAndRequiresLeadingChoices(): void
  {
    $style = ['type' => 'radio', 'key' => 'style'];
    $theme = ['type' => 'button_group', 'key' => 'theme'];
    $widgets = [['type' => 'group', 'key' => 'settings'], ['type' => 'repeater', 'key' => 'items']];
    $fields = [$style, $theme, ...$widgets];
    $this->assertSame([[$style, $theme], $widgets], SavedBlockForm::sections($fields, true));
    $this->assertSame([$widgets], SavedBlockForm::sections($widgets, true));
    $fields[0]['conditional_logic'] = [[['field' => 'settings']]];
    $this->assertSame([$fields], SavedBlockForm::sections($fields, true));
  }

  public function testAConditionThatDependsOnALaterSectionKeepsTheWholeFormTogether(): void
  {
    $fields = [
      ['type' => 'text', 'key' => 'field_name', 'conditional_logic' => [[['field' => 'field_later']]]],
      ['type' => 'repeater', 'key' => 'field_rows'],
      ['type' => 'radio', 'key' => 'field_later'],
    ];
    $this->assertSame([$fields], SavedBlockForm::sections($fields));
  }

  public function testNeverSplitTabsNestedAccordionsOrAnEmptyFirstSection(): void
  {
    foreach ([
      ['repeater', 'text'],
      ['text', 'tab', 'repeater'],
      ['accordion', 'text', 'repeater'],
      ['text', 'accordion', 'repeater'],
      ['text', 'radio'],
    ] as $types) {
      $fields = array_map(static fn(string $type) => ['type' => $type], $types);
      $this->assertSame([$fields], SavedBlockForm::sections($fields));
    }
  }
}
