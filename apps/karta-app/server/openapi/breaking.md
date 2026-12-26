# Breaking changes since the last release

The API is promised in [docs/api-stability.md](../../../../docs/api-stability.md) (D-220). CI compares `admin.json` and `pub.json` with those of the last release, and refuses a change that would break someone's script, unless this page names it.

One line for each break: the number of the decision that allows it, then the break exactly as `pnpm api:guard` prints it. Say the same in `CHANGELOG.md`, in words for the people it concerns. After a release, take all the lines out: they are no longer breaks, and the check says so.

## Named breaks
- D-220: `DELETE /api/layers/{id}` answer 200: `uploadDeleted` has another type: `boolean` or `null`, was `boolean`
- D-220: `DELETE /api/layers/{id}` answer 204: is gone
- D-220: `DELETE /api/sprite-sets/{id}/icons/{iconId}` answer 200: `job.createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: `DELETE /api/users/{id}` answer 204: is gone
- D-220: `GET /api/audit` query parameter `entity_type`: is gone
- D-220: `GET /api/jobs` answer 200: `jobs[].createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: `GET /api/layers/{id}/attachment-imports/{iid}/files`: the error `field_not_found` has status 422, was 404
- D-220: `GET /api/layers/{id}/attachment-imports/{iid}/preview`: the error `field_not_found` has status 422, was 404
- D-220: `GET /api/layers/{id}/builds` answer 200: `activeJob.createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: `GET /api/layers/{id}/schedule` answer 200: `schedule.setBy.name` has another type: `string` or `null`, was `string`
- D-220: `GET /api/maps` answer 200: `maps[].owner.name` has another type: `string` or `null`, was `string`
- D-220: `GET /api/teams/{id}/permissions` answer 200: `permissions[].action` is gone
- D-220: `GET /api/webhooks/{id}/deliveries` answer 200: `nextCursor` is gone
- D-220: `PATCH /api/layers/{id}/fields/{name}`: the error `field_name_taken` has status 409, was 422
- D-220: `PATCH /api/layers/{id}`: the error `fields_too_large` has status 413, was 422
- D-220: `PATCH /api/layers/{id}`: the error `mode_not_supported` has status 409, was 400
- D-220: `PATCH /api/sprite-sets/{id}/icons/{iconId}` answer 200: `job.createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: `POST /api/fonts` answer 201: `job.createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: `POST /api/layers/empty`: the error `field_name_taken` has status 409, was 422
- D-220: `POST /api/layers/{id}/attachment-imports/{iid}/stop` answer 200: `import.createdBy.name` has another type: `string` or `null`, was `string`
- D-220: `POST /api/layers/{id}/attachment-imports` answer 201: `upload.headers` is gone
- D-220: `POST /api/layers/{id}/attachment-imports` answer 201: `upload.method` is gone
- D-220: `POST /api/layers/{id}/attachment-imports` answer 201: `upload.partCount` is gone
- D-220: `POST /api/layers/{id}/attachment-imports` answer 201: `upload.partSize` is gone
- D-220: `POST /api/layers/{id}/attachment-imports` answer 201: `upload.upload` is gone
- D-220: `POST /api/layers/{id}/attachment-imports` answer 201: `upload.url` is gone
- D-220: `POST /api/layers/{id}/exports`: the error `invalid_filters` (400) is gone
- D-220: `POST /api/layers/{id}/fields`: the error `field_name_taken` has status 409, was 422
- D-220: `POST /api/layers/{id}/publish`: the error `mode_not_supported` has status 409, was 400
- D-220: `POST /api/layers`: the error `geometry_column_not_found` has status 422, was 400
- D-220: `POST /api/layers`: the error `table_not_found` has status 422, was 404
- D-220: `POST /api/maps/{id}/images`: the error `image_too_large` (413) is gone
- D-220: `POST /api/sprite-sets/{id}/icons` answer 201: `job.createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: `PUT /api/layers/{id}/permissions/{teamId}`: the error `not_editable` has status 409, was 400
- D-220: `PUT /api/maps/{id}`: the error `invalid_filter` has status 400, was 422
- D-220: schema `ApiKey` in answers: `userName` is gone
- D-220: schema `AttachmentImport` in answers: `createdBy.name` has another type: `string` or `null`, was `string`
- D-220: schema `Attachment` in answers: `createdBy.name` has another type: `string` or `null`, was `string`
- D-220: schema `Attachment` in answers: `deletedBy.name` has another type: `string` or `null`, was `string`
- D-220: schema `Export` in answers: `requestedBy.name` has another type: `string` or `null`, was `string`
- D-220: schema `Export` in answers: `sizeBytes` is gone
- D-220: schema `Font` in answers: `job.createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: schema `Job` in answers: `createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: schema `LayerPermission` in answers: `action` is gone
- D-220: schema `LayerSchedule` in answers: `setBy.name` has another type: `string` or `null`, was `string`
- D-220: schema `Map` in answers: `owner.name` has another type: `string` or `null`, was `string`
- D-220: schema `PersonData` in answers: `otherMaps[].owner.name` has another type: `string` or `null`, was `string`
- D-220: schema `ShownUpload` in answers: `uploadedBy` has another type: `object` or `null`, was `string` or `null`
- D-220: schema `SpriteSet` in answers: `job.createdBy` has another type: `object` or `null`, was `string` or `null`
- D-220: schema `Upload` in answers: `uploadedBy` has another type: `object` or `null`, was `string` or `null`
- D-220: `GET /pub/layers/{slug}/build.pmtiles`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/layers/{slug}/items/{fid}/attachments`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/layers/{slug}/style.json`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/layers/{slug}/tilejson.json`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/layers/{slug}/tiles/{z}/{x}/{y}`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/maps/{slug}/data/{block}`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/maps/{slug}/data/{block}`: the error `totals_too_slow` (503) is gone
- D-220: `GET /pub/maps/{slug}/fonts/{id}`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/maps/{slug}/images/{name}`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/maps/{slug}/layers/{layerSlug}/items/{fid}/attachments`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/maps/{slug}/search`: the error `invalid_key` (401) is gone
- D-220: `GET /pub/maps/{slug}/style.json`: the error `invalid_key` (401) is gone
