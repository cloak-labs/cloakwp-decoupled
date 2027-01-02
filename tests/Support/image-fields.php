<?php

declare(strict_types=1);

use CloakWP\Decoupled\Tests\WpStubs;

function acf_get_field(string $key): array|false
{
  WpStubs::$acfOptions['loaded'][] = $key;
  return WpStubs::$acfOptions[$key] ?? false;
}

function get_field_objects(): never
{
  throw new LogicException('The reverse index must use the primed metadata.');
}
