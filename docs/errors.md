# Errors

Every error code, its HTTP status, what it means and how to fix it. Search this page for the code you got.

Every failure is a `GroveIndexError` with a stable `code`, a `message`, a `hint` that names the fix when there is one, and `details`:

```json
{ "error": { "code": "not_found", "message": "Unknown job.", "details": {} } }
```

The same shape reaches every surface:

- **Library:** `catch (e) { if (e instanceof GroveIndexError) ... e.code }`
- **Command line:** exit code 1 and `error <code>: <message>`, then `hint: <hint>`. With `--json`, `{ "error": { ... } }` on stderr.
- **HTTP:** the status below and `{ "error": { "code", "message", "hint", "details" } }`. The GroveIndex client rethrows it unchanged.
- **MCP:** a tool result with `isError: true` and the same `error` object.

A server of a later version can send a code not in this table. Over HTTP, treat it by its status. The client passes it on unchanged with its message, hint and details but not the status, so a client user goes by its message and hint.

An unexpected failure that is not a `GroveIndexError` shows as code `internal` on the command line, in MCP and over HTTP. From the library it arrives as the error it is.

## Which errors to send again

| Code | Send it again? |
| --- | --- |
| `store_locked` | Yes, a read or a write: nothing was written. Not on a server that no longer writes its copy (`details.lacking`): send the write to the server that does. |
| `quota_exceeded`, `rate_limited` | Yes, after `details.retryAfterMs` when it is there. |
| `unavailable` | Yes, in a few seconds. A save that got it may have been kept, and sending it again is safe. |
| `remote_failed` from a server that could not be reached | Yes. A write may have been done: putting the same document or removing the same id twice changes nothing. |
| `deadline_exceeded` | Yes, with more time. |
| Every other code | No: change the request, the settings or the index first, as the table below says. |

The [GroveIndex client](library.md#the-groveindex-client) does the first four by itself: it tries a read again up to `retries` times (3 by default) with growing pauses, and a write only after `store_locked`.

## Codes

| Code | HTTP | Means | Fix |
| --- | --- | --- | --- |
| `invalid_input` | 400 | A request, option, document, filter or field declaration is wrong. | Read the message; `details` names the part. |
| `not_found` | 404 | The server has no such route, operation, collection, job, snapshot or part, or `media` has no such hash. The library reports an unknown job the same way. | Check the name or id. |
| `conflict` | 409 | Another origin holds a document with this id: `details` names both. Or another server took the [copy in a bucket](operations.md#a-copy-in-a-bucket) over at the same moment. Or a [snapshot](operations.md#snapshots) is being taken or restored, or a restore failed, or a [change of embedders](operations.md#change-the-embedder) is not at the step asked for. | Use another id, or change the document through the origin that holds it. For a copy, run one server or `gidx adopt` at a time. For the others, the hint says what to do. |
| `forbidden` | 403 | This key cannot access the requested operation or collection. | Check [Access](access.md). |
| `unauthorized` | 401 | The bearer credential is missing or invalid. | Send a valid API key or signed token. |
| `token_expired` | 401 | The signed token has expired. | Obtain a fresh token from the issuing app. |
| `payload_too_large` | 413 | A body is over the server's `bodyLimit` or its [body budget](operations.md#memory), whichever is smaller, or over [what a caller that only reads may send](server.md#routes), or a pushed document is over the library's or over what the [server's memory](operations.md#memory) allows. The message and `details.limit` name the limit in bytes. | Send a smaller body, or raise `bodyLimit` and the body budget (`bodyBudget`, `--body-budget`), or split the document or give the server more memory. |
| `store_settings_invalid` | 400 | A store or blob source cannot be opened. Check for an unsupported scheme such as `az://` or `gs://`, an index folder whose path is [too long for Windows](operations.md#disk-space), a credential field with no variable named, or credentials or options on a folder or `https://` blob source. | Name a variable for each field in `credentialsEnv`. Or the index folder is on a network drive, such as NFS or SMB: keep it on a disk attached to the machine. |
| `credential_missing` | 500 | The variable for a key is unset or empty: a GroveIndex server's (`--server-key-env`), an S3 store's, a public provider's, a hosted model's or capture service's. Or a hosted service rejected the key (an AWS profile's credentials too). `details.keyEnv` names the variable (or `details.profile` the profile), and for a rejected key `details.status` is the service's HTTP status. | Set that variable to a valid key, such as `UNSPLASH_ACCESS_KEY`, or stop naming the provider, model or service. |
| `native_missing` | 500 | npm can finish successfully after a failed native download. `gidx setup` checks LanceDB, ONNX Runtime and sharp before downloading models. It checks sherpa-onnx only when installing Parakeet. Local `gidx status` and MCP `status` list missing parts in `missingNative`. | Once the connection is stable, run `npm install -g @clockgrove/groveindex` for a global install or `npm install @clockgrove/groveindex` in the project. Then retry the command. |
| `dependency_missing` | 500 | A hosted route's optional peer package is not installed. `details.package` and `details.version` name it, and `details.install` is the command that installs it. | Run the install command, such as `npm install voyage-ai-provider@5.0.0`. |
| `quota_exceeded` | 429 | The tenant has reached its [concurrent read cap](server.md#query-caps), or the server holds [request bodies](operations.md#memory) up to its budget. | Wait `details.retryAfterMs` milliseconds (the `Retry-After` header, in seconds) before retrying. |
| `rate_limited` | 429 | A hosted embedder's service answered 429, and it outlasted the SDK's retries. Or a capture service's quota is spent. `details.retryAfterMs` is set when the service sent one. | Wait, then retry. |
| `source_unclean` | 400 | The source reports uncommitted changes, so the index would match no commit. | Commit or stash, then sync again. |
| `store_locked` | 409 | The writer waited past `lockTimeoutMs` for its turn in the index folder. Or the server no longer writes its [copy in a bucket](operations.md#a-copy-in-a-bucket), or follows one, or [stands by](operations.md#two-servers-one-that-takes-over) while there is no writer: `details.lacking` is then the number of its saves the copy did not confirm, and a retry on this server does not help. A server that follows a copy answers it to every write until it has taken the copy over, as at the end of an [update on Cloudflare](deploy.md#updates). | Retryable for a folder's turn: wait, or raise `lockTimeoutMs`. For a server that is taking a copy over: send the write again. |
| `disk_full` | 507 | The disk of an index folder has no room left for a save, or the folder is at its [own limit](operations.md#a-limit-for-the-folder). Nothing of the save was written. Searches and removals go on. `details.freeBytes` and `details.neededBytes` say how much is free and how much the save needs, and `details.limitBytes` the limit, when that is what refused it. A change of embedders, or the restore of a snapshot, that the disk has no room for is refused with it too, whatever the limit. | Make room or raise the limit, then send the save again. |
| `store_corrupt` | 500 | A file of the index is missing or unreadable. `details.table` names the table when known, and `damaged` in a server's status names it too. A server with [`--saved-in-copy`](operations.md#a-damaged-index) repairs this by itself: it ends and starts again, and answers `unavailable` meanwhile. | With a [copy in a bucket](operations.md#a-damaged-index), go back to it. Else restore a backup, or run `gidx index --rebuild`, or sync with `rebuild: true`. A rebuild replaces the damaged tables of a local index. Index other origins and collections again if theirs were among them. |
| `index_format_unsupported` | 409 | The store root's [format record](concepts.md#index-format) holds the index format and writer versions. An existing index has no record, an invalid record or a format this server cannot read. Or the bucket of a [copy](operations.md#a-disk-that-does-not-outlive-the-server) holds an index in another form. A release reads what the [release before it](operations.md#two-releases-on-one-index) wrote. | Use a version that reads the index, restore a complete backup or rebuild from source in a new store root. |
| `embedder_changed` | 409 | The index was built by other embedders than this request uses, or indexes given to `findAcross` differ. Also a hosted response whose vector length is not the declared dimension. | Rebuild (`gidx index --rebuild`, or sync with `rebuild: true`), or use matching embedders. A server can [change embedders without a gap](operations.md#change-the-embedder). |
| `version_unsupported` | 409 | The client and the server run versions that are not compatible: their major versions differ. `details.server` is the server's version. | Use a client and a server of the same major version. |
| `unsupported_media` | 415 | GroveConvert reads no pushed file of this type. Or the speech model does not know the language of a pushed recording (`details.reason: "language_unsupported"`). | Send a [readable media type](library.md#put-and-remove), or [choose another speech model](models.md#the-language-of-recordings). |
| `decode_failed` | 422 | A recording or a pushed file could not be read. `details.reason: "ffmpeg_missing"` means no FFmpeg was found; run `gidx setup`. | Install FFmpeg on `PATH`, or set `GROVEINDEX_FFMPEG` or `--ffmpeg`. |
| `hash_unresolvable` | 422 | A byte-less view's hash is not in the blob source (`details.reason: "missing"`) or the source refused it (`"refused"`). | Put the bytes at `sha256/<hash>`, or send the view's bytes. |
| `hash_mismatch` | 500 | Downloaded model bytes, an FFmpeg archive or executable, or bytes read from a blob source, do not match their hash. With HTTP 400: the bytes sent as a [part](server.md#media-in-parts) are not what its name says. | Check the host or blob source; nothing was written. |
| `model_missing` | 500 | A model is not installed; run `gidx setup`. | Run `gidx setup` (or the MCP `setup` tool), or call `setupModel({ modelsDir, manifest })`. |
| `browser_missing` | 500 | The browser that web indexing captures with cannot be launched or reached; run `gidx setup` when it is the installed headless shell. | Run `gidx setup`, or `gidx setup --channel chrome`. |
| `model_unpinned` | 500 | The model manifest has no pinned revision or hashes. | Re-pin with `node scripts/pin-model.ts` in the clone. |
| `download_failed` | 500 | A model file or FFmpeg could not be fetched from any of its hosts. | Check the [download hosts](privacy.md) and run setup again. For FFmpeg you can also run `gidx setup --ffmpeg <path>`. |
| `platform_unsupported` | 500 | This platform is not supported (Intel macOS). | Use another machine, or a server on one through `--server`. |
| `unavailable` | 503 | The [local text model server](hosted.md#local-model-servers) is unavailable. Or the server is stopping and takes no new request, also when it starts again to repair a [damaged index](operations.md#a-damaged-index). Or the connection to object storage kept dropping: a read is sent up to three times, and a write is read back before it is sent a second time. Or the copy in the bucket did not confirm a save in time: it may still be kept. Or the index is [going back to a snapshot](operations.md#restore-a-snapshot). Or, [on Cloudflare](deploy.md#always-on), the server is starting or being replaced and did not answer: that answer is the Worker's. | Check the endpoint in the message and start the server. On Cloudflare, or for a save the copy did not confirm: send it again in a few seconds. |
| `deadline_exceeded` | 504 | A read (including `warm`) ran out of time or its library `signal` was aborted. No partial result is returned. | Check the remaining `deadlineMs` budget and cancellation signal before retrying. |
| `remote_failed` | 500 | A server, public provider, capture service or hosted embedder's service failed, took too long to embed a search's words or example, or answered with a body that does not have GroveIndex's error shape. | Check the server or provider; `details` has the URL and status, for a hosted embedder `route`, `vendor`, `model` and the HTTP `status` when the service answered. |
| `internal` | 500 | An unexpected failure: a bug, or a problem of the machine. | Read the message, and the server's log. Report it if it persists. |

A document that fails in an [ingest job](library.md#ingest-jobs) does not fail the request that made the job. The job's status lists it in `errors`, each with the document's `id` and the same `code` and `message`.

An error caused by a missing piece of the local baseline (`model_missing`, `decode_failed` with `details.reason: "ffmpeg_missing"`, and `browser_missing`) names the piece and says "Run `gidx setup` (or the MCP `setup` tool)". Its `details` carry `piece`, `title`, `setup: "gidx setup"` and `mcpTool: "setup"`.

A `remote_failed` from a hosted embedder's job route (`twelvelabs`) has one of these causes:

- A task failed. The message holds the vendor's reason, and the next sync submits it again.
- Tasks were still running after `jobs.timeoutMs`. Their ids are kept in the index, and the next sync resumes them.

Some `invalid_input` errors carry a `details.reason`:

| `details.reason` | Means |
| --- | --- |
| `transcriber_not_named` | A sync or put would run a paid or off-machine transcriber that the request did not name. Name it with `transcriber: "<id>"` or `gidx put --transcriber <id>`. |

## Serving an index

A 503 from `GET /readyz` has a body whose code says [what keeps the server from being ready](server.md#warm-up-and-health). The server's log says more.

API keys and [signed tokens](access.md#signed-tokens) select the single tenant `default`. The collection in the URL does not select a tenant.

For `store_settings_invalid`, check the scheme and the [credential variable names](cli.md#gidx-serve) for the copy and blob source separately. A server with `--copy` also answers it when its folder is not the writer of the copy in the bucket, or the copy's prefix holds anything else: see [A copy in a bucket](operations.md#a-copy-in-a-bucket).

`--body-limit` (`startServer`'s `bodyLimit`) must be a positive integer in bytes. The default and maximum are 268435456 bytes (256 MiB). An invalid setting fails startup with `invalid_input`. A request body over the configured limit returns `payload_too_large` (413) with the limit in bytes in `details.limit`. To keep media bytes out of the body, [send views by hash](server.md#read-media-by-hash).
