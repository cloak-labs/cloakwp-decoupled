<?php

declare(strict_types=1);

namespace CloakWP\Decoupled\Providers;

use CloakWP\Decoupled\CMS;
use CloakWP\Decoupled\ImageLibrary\ProjectImageLookup;
use CloakWP\Decoupled\ImageLibrary\Routes;

final class ImageLibraryProvider implements ServiceProvider
{
  public function register(CMS $cms): void
  {
    // Saves and deletions usually happen in a separate request from library reads.
    ProjectImageLookup::registerHooks();
  }

  public function boot(CMS $cms): void
  {
    if ($cms->context()->isRest()) {
      (new Routes())->register($cms->images()->format(...));
    }
  }
}
