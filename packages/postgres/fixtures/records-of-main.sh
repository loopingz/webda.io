#!/bin/sh
# Write records-of-main.json again: the records of src/recordsofmain.spec.ts, stored by the code before the protected attributes
#
# Usage, from packages/postgres, with the PostgreSQL server of the tests: fixtures/records-of-main.sh <folder of the worktree>
set -e
here=$(pwd)
git worktree add --detach "$1" 17e6eb663c
cp src/recordsofmain.spec.ts "$1/packages/postgres/src/"
cd "$1"
pnpm install --no-frozen-lockfile
pnpm --filter "@webda/postgres..." run build
cd packages/postgres
rm -f "$here/fixtures/records-of-main.json"
RECORDS_OF_MAIN="$here/fixtures/records-of-main.json" npx vitest run --coverage.enabled=false src/recordsofmain.spec.ts
cd "$here" && npx prettier --write fixtures/records-of-main.json
