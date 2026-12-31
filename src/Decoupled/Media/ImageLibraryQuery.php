<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Media;

use CloakWP\Decoupled\Contracts\ImageFormatter;
use CloakWP\Decoupled\ImageLibrary;

/** Adapts the existing formatter API to the standalone image library. */
final class ImageLibraryQuery extends ImageLibrary\ImageLibraryQuery
{
  public function __construct(
    ImageFormatter $formatter,
    ?callable $queryFactory = null,
    ?ImageLibrary\ProjectImageLookup $projectLookup = null,
  ) {
    parent::__construct($formatter->format(...), $queryFactory, $projectLookup);
  }
}
