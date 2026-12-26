#!/bin/bash
# with-descriptors.sh <program> [arguments]
# macOS shells default to 256 descriptors, too few for 1,000 streams with an upstream each.
ulimit -n 20000 && exec "$@"
