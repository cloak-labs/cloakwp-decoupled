<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Tests\Unit;

use CloakWP\Decoupled\Blocks\SavedBlockForm;
use PHPUnit\Framework\TestCase;

final class SavedBlockFormTest extends TestCase
{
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
