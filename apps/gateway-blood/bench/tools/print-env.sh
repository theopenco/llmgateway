#!/bin/bash
# The environment both gateways get, as gateway-env.sh exports it, with a NUL after every entry.
. "$(dirname "$0")/../../dev/gateway-env.sh" && env -0
