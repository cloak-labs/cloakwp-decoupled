<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\ImageLibrary;

use CloakWP\Core\Media\LibraryFilters;
use CloakWP\Core\Rest\RestApi;
use CloakWP\Core\Rest\Route;

final class Routes
{
  public function register(callable $formatImage): void
  {
    RestApi::make('cloakwp')
      ->routes([
        Route::get('/image-library', new ListImageLibrary(new ImageLibraryQuery($formatImage)))
          ->public()
          ->args($this->imageLibraryArgs()),
        Route::get('/image-library/filters', new ListImageLibraryFilters())->public(),
      ])
      ->register();
  }

  /**
   * @return array<string, array<string, mixed>>
   */
  private function imageLibraryArgs(): array
  {
    $args = [
      'page' => [
        'type' => 'integer',
        'required' => false,
        'default' => 1,
        'minimum' => 1,
      ],
      'per_page' => [
        'type' => 'integer',
        'required' => false,
        'default' => ImageLibraryQuery::DEFAULT_PER_PAGE,
        'minimum' => 1,
        'maximum' => ImageLibraryQuery::MAX_PER_PAGE,
      ],
      'include_project' => [
        'type' => 'boolean',
        'required' => false,
        'default' => false,
      ],
      'scatter' => [
        'type' => 'string',
        'required' => false,
        'enum' => [ImageLibraryQuery::SCATTER_NONE, ImageLibraryQuery::SCATTER_PROJECT],
      ],
      'priority' => [
        'type' => 'string',
        'required' => false,
        'description' => 'Ordered taxonomy:termId pairs that scatter should pull toward the top.',
      ],
      'priority_share' => [
        'type' => 'integer',
        'required' => false,
        'default' => 50,
        'minimum' => 0,
        'maximum' => 100,
      ],
    ];

    foreach (LibraryFilters::all() as $filter) {
      $queryVar = $filter->getQueryVar();
      $args[$queryVar] = [
        'type' => 'string',
        'required' => false,
      ];
      if ($filter->allowsExclude()) {
        $args[$queryVar . '_not'] = [
          'type' => 'string',
          'required' => false,
        ];
      }
    }

    return $args;
  }
}
