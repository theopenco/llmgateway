#!/bin/bash
# copy-database.sh <from> <to> [table pattern]...: copies a database, without the rows of these tables.
set -o pipefail
. "$(dirname "$0")/../../dev/stackvars.sh"
from=$1 to=$2
shift 2
pg_dump -x -O "${@/#/--exclude-table-data=}" "$from" | psql -q -v ON_ERROR_STOP=1 "$to"
