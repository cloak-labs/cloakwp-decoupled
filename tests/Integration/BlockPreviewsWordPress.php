<?php

/** Use a copy of an existing page. The fixture blocks exist only in this process. */
use CloakWP\Decoupled\Blocks\SavedBlockPreviews;
use CloakWP\Decoupled\CMS;
use CloakWP\AcfPerformance\Forms\SavedBlockForm;
use CloakWP\AcfPerformance\Core\SavedBlocks;

$page = get_posts(['post_type' => 'page', 'posts_per_page' => 1, 'cloakwp_virtual_fields' => false])[0] ?? null;
if (!$page || !function_exists('acf_register_block_type')) {
  throw new RuntimeException('A published page and ACF Pro are required.');
}
$fixture = clone $page;
$original = $GLOBALS['post'] ?? null;
$callback = [CMS::getInstance(), 'renderBlockIframePreview'];
foreach (['fixture-preview' => $callback, 'fixture-custom' => '__return_empty_string'] as $name => $render) {
  acf_register_block_type([
    'name' => $name, 'title' => $name, 'acf_block_version' => 3, 'render_callback' => $render,
  ]);
}

$block = '<!-- wp:acf/fixture-preview {"name":"acf/fixture-preview","data":{"label":"Saved"}} /-->';
$fixture->post_content = '<!-- wp:group -->' . $block . '<!-- /wp:group -->';
$loads = [];
add_action(SavedBlockPreviews::LOAD_FIELDS, static function ($name) use (&$loads) {
  $loads[] = $name;
});
$entries = SavedBlockPreviews::forPost($fixture);
$entry = reset($entries);
if (count($entries) !== 1 || $entry['form'] !== '' || !str_contains($entry['html'], 'block-preview-iframe')
  || empty($entry['deferred'])
  || !str_contains($entry['html'], 'block_' . key($entries)) || !str_contains($entry['html'], 'token=')) {
  throw new RuntimeException('Expected one signed preview without a form.');
}
$hash = key($entries);
if (!SavedBlockPreviews::supports($fixture)
  || (SavedBlocks::find($fixture, $hash, 'acf/fixture-preview')['data']['label'] ?? null) !== 'Saved'
  || SavedBlocks::find($fixture, $hash, 'acf/fixture-custom') !== null) {
  throw new RuntimeException('Expected the original saved instance only.');
}
$complete = SavedBlockPreviews::forPost($fixture, ['acf/fixture-preview']);
$first = reset($complete);
if (empty($first['form']) || !empty($first['deferred'])
  || !str_contains($first['html'], 'block-preview-iframe')) {
  throw new RuntimeException('Expected ACF to preload the full form for the configured block.');
}
if (($GLOBALS['post'] ?? null) !== $original) {
  throw new RuntimeException('Rendering changed the current post.');
}

foreach ([
  $block . $block . $block,
  '<!-- wp:query -->' . $block . '<!-- /wp:query -->',
  str_replace('fixture-preview', 'fixture-custom', $block),
  '<!-- wp:acf/fixture-preview {"name":"acf/fixture-preview","data":{}} /-->',
] as $excluded) {
  $fixture->post_content = $excluded;
  if (SavedBlockPreviews::forPost($fixture) !== []
    || SavedBlocks::find($fixture, $hash, 'acf/fixture-preview') !== null) {
    throw new RuntimeException('Expected native ACF handling.');
  }
}
if ($loads !== ['acf/fixture-preview', 'acf/fixture-preview']) {
  throw new RuntimeException('Only the supported preview and its preloaded form should request fields.');
}
echo "Saved preview and fallback checks passed.\n";

// Only the form-only request for saved attributes can omit unused definitions.
$hook = 'cloakwp/acf/inner_blocks/form_layouts';
$originalFilter = isset($GLOBALS['wp_filter'][$hook]) ? clone $GLOBALS['wp_filter'][$hook] : null;
$attributes = ['data' => [
  'items' => ['acf/heading'], '_items' => 'field_items',
  'other' => '', '_other' => 'field_other',
]];
$template = static fn(string $key) => apply_filters($hook, null, ['key' => $key]);
try {
  SavedBlockForm::configure(['field_items' => ['acf/heading']]);
  if ($template('field_items') !== null) {
    throw new RuntimeException('Serialized edits must keep complete definitions.');
  }
  add_filter('cloakwp/block_parser/value_aware_fields', '__return_true', 10);
  SavedBlockForm::configure($attributes['data']);
  if ($template('field_items') !== ['acf/heading'] || $template('field_other') !== []
    || apply_filters($hook, null, ['key' => 'field_other', 'default_value' => ['acf/heading']]) !== null) {
    throw new RuntimeException('Deferred layout selection lost rows or defaults.');
  }
  add_filter('cloakwp/block_parser/value_aware_fields', '__return_false', 20);
  if ($template('field_other') !== null) {
    throw new RuntimeException('Opting out of value-aware fields must keep complete definitions.');
  }
} finally {
  remove_filter('cloakwp/block_parser/value_aware_fields', '__return_false', 20);
  remove_filter('cloakwp/block_parser/value_aware_fields', '__return_true', 10);
  if ($originalFilter) {
    $GLOBALS['wp_filter'][$hook] = $originalFilter;
  } else {
    unset($GLOBALS['wp_filter'][$hook]);
  }
}
echo "Deferred form checks passed.\n";

// The first controls must be the same native ACF fields, resolved before the
// heavy collection or any of its descendants. Only use process-local fixtures.
$name = 'acf/fixture-preview';
acf_add_local_field_group([
  'key' => 'group_fixture_form',
  'title' => 'Fixture form',
  'location' => [[['param' => 'block', 'operator' => '==', 'value' => $name]]],
  'fields' => [
    ['key' => 'field_fixture_style', 'name' => 'style', 'type' => 'radio', 'choices' => ['a' => 'A', 'b' => 'B']],
    ['key' => 'field_fixture_extra', 'name' => 'extra', 'type' => 'true_false'],
    ['key' => 'field_fixture_rows', 'name' => 'items', 'type' => 'repeater', 'sub_fields' => [
      ['key' => 'field_fixture_title', 'name' => 'title', 'type' => 'text'],
    ]],
  ],
]);
$loaded = [];
$track = static function ($field) use (&$loaded) {
  $loaded[] = $field['key'];
  return $field;
};
add_filter('acf/load_field', $track);
try {
  $first = SavedBlockForm::initialChoices($name);
  if ($loaded !== ['field_fixture_style'] || ($first['next'] ?? '') !== 'field_fixture_extra') {
    throw new RuntimeException('Expected only the leading local choice to load.');
  }
  $fields = acf_get_block_fields(['name' => $name]);
  if ($first['fields'] !== [$fields[0]] || !in_array('field_fixture_title', $loaded, true)) {
    throw new RuntimeException('The streamed choice must match the complete ACF schema.');
  }
} finally {
  remove_filter('acf/load_field', $track);
}
foreach (['acf/load_fields', 'acf/get_fields'] as $hook) {
  add_filter($hook, 'array_reverse');
  try {
    if (SavedBlockForm::initialChoices($name) !== null) {
      throw new RuntimeException('A custom list filter must control the entire field order.');
    }
  } finally {
    remove_filter($hook, 'array_reverse');
  }
}
echo "Early choice and field filter checks passed.\n";
