<?php

/** Use a copy of an existing page. The fixture blocks exist only in this process. */
use CloakWP\Decoupled\Blocks\SavedBlockPreviews;
use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\Providers\BlockPreviewPreloadProvider;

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
$entries = SavedBlockPreviews::forPost($fixture);
$entry = reset($entries);
if (count($entries) !== 1 || $entry['form'] !== '' || !str_contains($entry['html'], 'block-preview-iframe')
  || !str_contains($entry['html'], 'data-cloakwp-deferred-form="' . key($entries) . '"')
  || !str_contains($entry['html'], 'block_' . key($entries)) || !str_contains($entry['html'], 'token=')) {
  throw new RuntimeException('Expected one signed preview without a form.');
}
$complete = SavedBlockPreviews::forPost($fixture, ['acf/fixture-preview']);
$first = reset($complete);
if (empty($first['form']) || str_contains($first['html'], 'data-cloakwp-deferred-form')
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
  if (SavedBlockPreviews::forPost($fixture) !== []) {
    throw new RuntimeException('Expected native ACF handling.');
  }
}
echo "Saved preview and fallback checks passed.\n";

// Only the form-only request for saved attributes can omit unused definitions.
$originalPost = $_POST;
$hook = 'cloakwp/acf/inner_blocks/form_layouts';
$originalFilter = isset($GLOBALS['wp_filter'][$hook]) ? clone $GLOBALS['wp_filter'][$hook] : null;
$marker = ['cloakwp_deferred_form' => '1', 'query' => ['form' => 'true']];
$attributes = ['data' => [
  'items' => ['acf/heading'], '_items' => 'field_items',
  'other' => '', '_other' => 'field_other',
]];
$saved = ['block' => wp_slash(wp_json_encode($attributes))];
$template = static fn(string $key) => apply_filters($hook, null, ['key' => $key]);
try {
  foreach ([
    $saved,
    ['query' => ['form' => 'true', 'preview' => 'true']] + $marker + $saved,
    ['block' => wp_slash('{"data":{"field_items":[]}}')] + $marker,
    ['block' => 'invalid'] + $marker,
  ] as $request) {
    $_POST = $request;
    BlockPreviewPreloadProvider::prepareForm();
    if ($template('field_items') !== null) {
      throw new RuntimeException('Ordinary ACF requests must retain all fields.');
    }
  }

  $_POST = $marker + $saved;
  add_filter('cloakwp/block_parser/value_aware_fields', '__return_true', 10);
  BlockPreviewPreloadProvider::prepareForm();
  if ($template('field_items') !== ['acf/heading'] || $template('field_other') !== []
    || apply_filters($hook, null, ['key' => 'field_other', 'default_value' => ['acf/heading']]) !== null) {
    throw new RuntimeException('Deferred layout selection lost rows or defaults.');
  }
  add_filter('cloakwp/block_parser/value_aware_fields', '__return_false', 20);
  if ($template('field_other') !== null) {
    throw new RuntimeException('Opting out of value-aware fields must keep complete definitions.');
  }
} finally {
  $_POST = $originalPost;
  remove_filter('cloakwp/block_parser/value_aware_fields', '__return_false', 20);
  remove_filter('cloakwp/block_parser/value_aware_fields', '__return_true', 10);
  if ($originalFilter) {
    $GLOBALS['wp_filter'][$hook] = $originalFilter;
  } else {
    unset($GLOBALS['wp_filter'][$hook]);
  }
}
echo "Deferred form checks passed.\n";
