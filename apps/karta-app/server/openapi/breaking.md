# Breaking changes since the last release

The API is promised in [docs/api-stability.md](../../../../docs/api-stability.md) (D-220). CI compares `admin.json` and `pub.json` with those of the last release, and refuses a change that would break someone's script, unless this page names it.

One line for each break: the number of the decision that allows it, then the break exactly as `pnpm api:guard` prints it. Say the same in `CHANGELOG.md`, in words for the people it concerns. After a release, take all the lines out: they are no longer breaks, and the check says so.

## Named breaks

- D-252: `POST /api/maps/{id}/images`: the error `key_not_allowed` (403) is gone
