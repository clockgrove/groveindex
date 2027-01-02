# Operations

How to run a GroveIndex [HTTP server](server.md) day to day: how much memory and disk it needs, how to back it up, what to do when something breaks, and how to read its log and metrics.

| To | Read |
| --- | --- |
| Check that the server is up and ready | [Health](#health) |
| Size its memory and disk | [Memory](#memory), [Disk space](#disk-space) |
| Stop it without losing work | [Stopping](#stopping) |
| Back up and restore | [Snapshots](#snapshots) for a server with a copy in a bucket, [Back up and restore](#back-up-and-restore) for any other |
| Survive a lost disk or a lost server | [A copy in a bucket](#a-copy-in-a-bucket), [Two servers](#two-servers-one-that-takes-over) |
| Recover a damaged index | [A damaged index](#a-damaged-index) |
| Change the embedder without a gap | [Change the embedder](#change-the-embedder) |
| Update GroveIndex | [Two releases on one index](#two-releases-on-one-index) |
| Find out why a request was slow or failed | [Logs](#logs), [Metrics](#metrics) |

A server with a copy and snapshots, the most a single server keeps safe:

```sh
gidx serve --config server.json --index /data \
  --copy s3://bucket/index --copy-endpoint https://s3.example.com \
  --backup s3://other-bucket/snapshots --backup-every 24h
```

Every flag here is also a setting in the environment, `GROVEINDEX_` and the flag's name, as in `GROVEINDEX_COPY_ENDPOINT` ([gidx serve](cli.md#gidx-serve)).

## Shared folder processes

Local [`gidx mcp`](mcp.md#local) sessions and the [shared library backend](library.md#sharing-a-folder-index) automatically start a detached Node process running the GroveIndex server for the folder’s collections. It listens on a local socket or Windows named pipe and shows local paths in answers. It opens no TCP port. Programs using the same state directory share it when the package version, real index path, resolved process options (including `cacheLimit`) and values of named key variables match. MCP also includes the absolute source folder and whether the index path was supplied explicitly so it can report folder freshness. An MCP session and a library client therefore use separate processes even for the same index.

Collection names and `fields` do not select a process. Each collection (default `"default"`) searches only its own documents and can declare fields beyond the built-ins for `filter`, `where` and `perValue`. Use one type per stored column name across the folder. While the process runs, opening a collection again requires the same set of field names and types. A mismatch gives `invalid_input` naming the field. The process keeps opened collections and loads the search models once. The shared backend's `cacheLimit` covers all their LanceDB caches together, as in `startServer`. It defaults to a quarter of the memory the process may use. A value other than a positive safe integer of bytes gives `invalid_input`.

Look in `<state>/shared` for `<digest>.log` and the running process's `<digest>.json`. The [state directory](cli.md#global-options) defaults to `GROVEINDEX_STATE` or the user cache. Match the record's pid to `status().shared.pid`. **Keep the record private.** It contains the socket address and a random write key for this run. On Linux and macOS the record and socket have mode `0600` in directories of mode `0700`. For a long state path the socket directory goes in the system temporary directory. Windows uses a random pipe name from the record.

Closing one collection leaves the others running. Closing the last index across all collections or losing its program lets the server finish runnable job documents, stop listening, remove the record and close the indexes. There is no idle timer. Paused jobs and jobs waiting on a service stay in the ledger for the next open. A crash can leave a record behind. The next open checks the socket and process lock before starting a replacement. If startup fails, check `details.reason` on `unavailable` and the log. An error opening the index keeps its own code, such as `model_missing`.

## Health

Three probes need no credential: `GET /healthz` answers 200 while the process is up, `GET /readyz` once it can answer searches, and `GET /writez` while it takes saves. Otherwise they answer 503. [Warm-up and health](server.md#warm-up-and-health) has the details.

## Memory

The server works within the memory the process may use: the container's memory limit, or the machine's memory when that is lower or no limit is set. Two settings take a share of it.

| Setting | Variable | Default | What it bounds |
| --- | --- | --- | --- |
| `--cache-limit <bytes>` | `GROVEINDEX_CACHE_LIMIT` | A quarter of that memory | The LanceDB caches, shared by every store in the process. |
| `--body-budget <bytes>` | `GROVEINDEX_BODY_BUDGET` | An eighth of that memory | The request bodies held at once. In code: `cacheLimit` and `bodyBudget` of [`startServer`](server.md#from-code). |

A request body counts for its bytes and for the memory its JSON takes once read: 64 bytes for each list or object, 24 for each comma and colon outside of strings, and 8 for each comma of a list that holds only numbers. So text and base64 count for little more than their length, vectors written with eight decimals for about 1.7 times theirs, and many small values for several times theirs.

One document may take up to a 64th of that memory: 16 MiB in a 1 GB container. So may the text of a file that the server reads. In a job it may never take more than 64 MiB. A larger one is refused with `payload_too_large`, whose `details.limit` names the limit in bytes, because reading a large text takes about ten times its size. Pictures, sound and video that reach a job [in parts](server.md#media-in-parts), or that an index in the same process reads a view at a time, do not count: they are kept in files beside the job, and one part may be as large as one document.

The local models need room beside that. In a 6 GiB container with a small index, a server with all the default local models peaked at 3.4 GiB while it took files, four at once, and answered searches. That includes the separate process that parses the files, about 0.6 GiB. After it had transcribed recordings too, it peaked at 4.2 GiB. Give such a server 6 GiB, and more for a large index.

Both settings take a positive integer of bytes. Anything else stops the start with `invalid_input`.

Files, recordings and web pages are read in processes beside the server. The limits leave each up to about 1.8 GiB:

| What is read | Memory it takes |
| --- | ---: |
| PDF of a few pages | 0.3 GiB |
| PDF of 50 pages with figures | 0.6 GiB |
| Sound, 90 minutes | 12 MiB |
| HD video | 0.2 GiB |
| 4K video | 0.5 to 0.9 GiB |
| Web page | 0.2 to 0.7 GiB |

- **How many at once.** One of them is read at a time for each 4 GiB the server may use, and at least one, so a server with 6 GiB reads them one after the other. Their time limits start when their turn comes. Sound that a search compares with and the steps of a hosted conversion don't wait.
- **A long recording** is decoded half an hour at a time, and others may come in between, also while it is transcribed and embedded. Whatever its length, its sound takes about 0.4 GiB on top: up to 173 MB in `/tmp`, which may be in memory, and the rest in the server. The file itself stays on disk, so it may be larger than 2 GiB.
- **Sound whose channels or sample rate change midway** takes up to 0.7 GB in `/tmp`, and FFmpeg up to 1.6 GiB. Past about 90 minutes such a recording fails alone with `decode_failed`: convert it to one format first.
- **Over the limits.** One that needs more than its limits fails alone with `decode_failed`, as an 8K video may. When the container still runs out of memory, the kernel ends one of these processes before the server.

Of the cache limit, three quarters go to the index cache and one quarter to the metadata cache. LanceDB's own defaults (6 GB and 1 GB) are not used. In a 6 GB container the caches get 1.5 GB and the bodies 768 MiB.

A server loads the text and vector indexes into the index cache when it starts. A search then does not wait for them. An index that does not fit is not loaded, and searches read it from the store. Compare `groveindex_index_bytes` with `groveindex_cache_limit_bytes{cache="index"}`. A text index takes several times its files' size in memory, so leave room.

A body counts against the budget as its bytes arrive, until its response is ready. Each object and list of a JSON body counts 64 bytes more, which it takes once read. A request whose body stops arriving for 30 seconds is refused. A request past the budget gets 429 `quota_exceeded` with `details.retryAfterMs` (1000), `details.budget` and a `Retry-After` header in seconds. Every error with `details.retryAfterMs` carries that header, the [concurrent read cap](server.md#query-caps) included. A body larger than the whole budget is 413 `payload_too_large`: the limit of one request is the lower of `bodyLimit` and the budget, less for a body of many small objects.

## Stopping

On SIGTERM or SIGINT, `gidx serve` stops listening. On Windows only Ctrl+C does this, as a process sent SIGTERM there is ended at once. A new request, on a connection already open too, gets 503 `unavailable` with `Connection: close`, health probes included, so `/readyz` fails. Requests in progress, and the document each collection's jobs are at, may finish for up to the stop timeout. What is not done then is ended: a job's document stays queued and the next server makes it again, from the vectors that were already made. The server then closes the remaining connections, gives the upkeep and the last publish to a [copy in a bucket](#a-copy-in-a-bucket) up to 5 seconds, releases the store and exits with code 0. The same signal sent again ends the process at once.

| Setting | Variable | Default | What it bounds |
| --- | --- | --- | --- |
| `--stop-timeout <ms>` | `GROVEINDEX_STOP_TIMEOUT` | 20000 | How long the work in progress may finish, from 0 to 600000. 0 ends it at once. In code: `stopTimeoutMs`. |

`server.close()` from the library drains the same way. Give the container a stop grace period at least 8 seconds longer than the timeout. The [Docker recipe](deploy.md) sets `stop_grace_period: 30s`, and its [update script](deploy.md#update-without-a-gap) stops a server only after another one has its traffic.

## Disk space

An index folder checks the free space of its disk before each batch of saves. `status()` and `gidx status` say when the disk is almost full: fewer bytes are free than the documents table takes, which its upkeep can need for a time. Until there is room again, the upkeep only deletes what was replaced and merges nothing. With still fewer, a save is refused with [`disk_full`](errors.md) before anything of it is written, while searches go on. A removal always goes through, and room is kept for writing the files again without what was removed. Make room, then send the refused saves again.

**Give the index three times its size.** Changes write new files, and the ones they replace stay for 2 minutes, for the searches that read them; where [searches show what the copy holds](#a-disk-that-does-not-outlive-the-server), also until the copy has the new ones. Upkeep moves at most 8,192 live rows of the documents table per step. Several steps and saves can leave old files on disk at the same time, and refreshing the indexes can also take space for a second copy of them. While a table changes, its replaced files can stay longer, until they take a quarter of its size. Two minutes after its last change the upkeep deletes them all.

The index folder must be on a disk attached to the machine, not a network drive: its ledger and its locks rely on the file system of one machine. On Windows its full path can have 134 characters at most, as the files in it have long names.

### A limit for the folder

By default the index folder may take the whole disk. `--disk-limit <bytes>`, or `GROVEINDEX_DISK_LIMIT`, sets the most it may take. Everything in the folder counts: the index, replaced files that wait to go, waiting jobs and media sent in parts. A save that would take the folder past the limit is refused with `disk_full`; searches and removals go on. What the folder holds is counted when the save asks, so saves at the same time can pass the limit together. While a part of the folder cannot be read, saves are refused too. A folder `lost+found` at its root does not count. `status` counts the bytes left under the limit as free. Set it well above the size of the index, as the folder needs the room described above, and at least 4 MiB for its ledger.

The limit refuses saves and nothing else. A removal can pass it until its replaced files are gone. A [change of embedders](#change-the-embedder) needs room on the disk and not under the limit: its second table counts too, so saves can be refused until `--finish`. A server with a [copy in a bucket](#a-copy-in-a-bucket) starts, follows and takes over with the whole index also when that is larger than the limit, and then takes no saves until there is room. Models and temporary files are outside the folder and do not count.

## Back up and restore

A server with a copy in a bucket can keep [snapshots](#snapshots) and [go back to one](#restore-a-snapshot) with no file to copy by hand. The steps here are for every other index.

An index is its folder, and nothing outside it. A [copy in a bucket](#a-copy-in-a-bucket) is everything under its prefix. For a server in the [Docker recipe](deploy.md) that is its volume, or the folder `GROVEINDEX_DATA` names. A copy holds every document, vector and unfinished ingest job, so keep it as private as the index.

1. **Stop the server** and wait until it has exited. In the Docker recipe, finish an interrupted [update](deploy.md#update-without-a-gap) first, or a second server can still write. A copy made while it writes can hold files from different moments, and may not open.
2. **Copy everything** under the folder or the prefix to a new place, for example `aws s3 sync s3://my-index/index s3://my-backups/index-2026-01-05`. For R2, [set the AWS CLI up](deploy.md#back-up) first. Include every file and folder.
3. **Start the server.**

To restore:

1. **Stop the server.**
2. **Empty the folder or prefix**, then copy the backup into it. A file left from the newer index can keep it from opening.
3. **Start the server**, of the same version or a later one that reads the [index format](concepts.md#index-format).

Restore a folder's backup into a folder and a bucket's into a bucket. To make a folder from a copy in a bucket, use [`gidx adopt`](cli.md#gidx-adopt), not a file sync.

**A server with `--copy`** takes no saves on a folder restored from an older backup: the folder no longer matches its copy, so each is refused with `store_locked`. Keep [snapshots](#snapshots), or back up the bucket instead. To restore a backup of the bucket, copy the backup to an empty prefix, run `gidx adopt` with that prefix and an empty folder, and start the server on both.

The index is then as it was when it was copied. Documents written since are missing, so put them again. Documents removed since are back, so remove them again: [removing a document](privacy.md#removed-documents) does not reach its copies in backups.

## Snapshots

A server that keeps a [copy in a bucket](#a-copy-in-a-bucket) can also keep snapshots: earlier states of the index, each whole, in another place in a bucket.

```sh
gidx serve --config server.json --index /data --copy s3://bucket/index --copy-endpoint https://s3.example.com \
  --backup s3://other-bucket/snapshots --backup-every 24h --backup-keep 30d
```

- **The place** needs a prefix of its own that holds nothing else, not inside the copy's nor around it. For the loss of a bucket or an account, use another one: `--backup-endpoint`, `--backup-region` and `--backup-credential` name it, and what they leave out is the copy's. One place holds the snapshots of one index. The bucket needs no versioning.
- **When.** With `--backup-every` the server takes one that often, and a restart does not change when the next is due. [`gidx snapshot`](cli.md#gidx-snapshot) takes one at once. With [two servers](#two-servers-one-that-takes-over), give both the same place: the one that writes the index takes them.
- **What is in it.** All tables, the ingest jobs and the documents they wait with, as they were at one moment. Everything answered before the snapshot began is in it. Searches and saves go on meanwhile.
- **Its size.** The first snapshot sends the whole index. Each later one sends only the files that are new since, and shares the others.
- **How long.** Each is deleted after `--backup-keep`, with the files that no other snapshot has. The newest one stays until there is another.
- **When it fails,** as while a bucket cannot be reached, the server tries again after a minute, then after growing pauses of up to an hour. It goes on with the files already sent. A snapshot is listed only once every file of it is there.
- **Status.** `backup` in the index's status holds `last`, the newest snapshot, `next`, when the server takes another, `making`, the id of one being taken, `restoring`, the id of a restore being made, and `error` when the last try failed.
- **Removed documents** stay in the snapshots taken before. [`removal`](privacy.md#removed-documents) names them.

[`gidx snapshots`](cli.md#gidx-snapshots) lists them and deletes one. Over HTTP it is [`/v1/snapshots`](server.md#snapshots).

### Restore a snapshot

[`gidx restore`](cli.md#gidx-restore) has the server that writes the index set it back to a snapshot, by its id or `latest`:

```sh
gidx restore latest --server https://index.example.com
```

- **It is made whole or not at all.** The server builds the earlier state in the folder `restoring` beside the index, and then changes one record in the bucket. A restore that fails, or a server that is killed before that, has changed nothing.
- **The disk** needs room for the files of the snapshot that the index no longer has. Without it the restore is refused at once with `disk_full`, whose `details.neededBytes` says how much.
- **Saves** are taken while the files are downloaded. They are then refused with `unavailable` until the server has started again. Searches go on until it ends.
- **The present state** is kept as a snapshot first, so you can go back to it too.
- **The server ends** with code 75 when the restore is made, and its next start has the restored index. Docker and Cloudflare start it again. A follower goes on with the restored index by itself. With [`--take-over`](#two-servers-one-that-takes-over) the second server does too, and one of the two writes the index once the writer has been silent for 30 seconds. The second one takes nothing over while the restore is being made: when the writer is lost before that, the index is as it was.
- **Removed documents stay removed.** What was removed since the snapshot is taken out of it again, also when a document was saved under the same id since. A document that was only saved or patched since comes back as it was. Where the server cannot tell the two apart, the document does not come back either: after a rebuild since, and after any removal since when the snapshot is older than 30 days or a command also saved documents to the index folder. Ingest work that waited in the snapshot and does not wait now is cancelled. With `--bring-back` both come back.
- **Saves since the snapshot are not in the index.** `copy.restored` in the status counts them in `notInIt` and names the first 100, and does the same for the `cancelled` saves: send those documents again. `removedAgain` counts the documents that were taken out. One that the index no longer had is counted and not named. One whose id was in use again is also in `notInIt`. All names go once one of those documents is removed.

The server needs the embedders and fields the index had then: else the restore is refused with `embedder_changed`. After a [change of embedder](#change-the-embedder), `gidx reindex --back` goes back to the ones before while their table is kept. A change that was being built then comes back paused, and `gidx job <id> --resume` goes on with it: `gidx reindex` names the job.

**When the index and its bucket are lost,** make an empty place in a bucket the copy of a new index with the state of a snapshot:

```sh
gidx restore latest --backup s3://other-bucket/snapshots --copy s3://new-bucket/index --bring-back
```

It needs no server and changes nothing in the snapshots. If the command ends early, run it again. Every document of the snapshot is in the new index, so remove again what was removed since. Then start a server on the place, with an empty folder and `--saved-in-copy`, or run [`gidx adopt`](cli.md#gidx-adopt). Give it a new place for its own snapshots.

## A copy in a bucket

A server on a host keeps its index in a folder on the host's disk. With [`--copy`](cli.md#gidx-serve) it also keeps a copy of the folder in a bucket, so that a lost disk loses nothing that was saved long enough ago to be copied.

```sh
gidx serve --config server.json --index /data --copy s3://bucket/index --copy-endpoint https://s3.example.com
```

- **A save** is answered once it is on the disk. The copy follows in the background, after each save. A server with nothing new sends the bucket nothing.
- **A search** reads the folder alone and asks the bucket nothing, however large the index is.
- **A removal** is answered once the copy has it too, so a restore does not bring the documents back. While the bucket cannot be reached, `remove` answers HTTP 202 with a `job`: search no longer finds the documents, and the [job](server.md#ingest-jobs) is `running` until the copy has the removal. A job that removes documents waits the same way. Nothing has to be sent again.
- **Status.** `copy` in the index's status holds `writer`, whether this server writes the copy, `lacking`, the number of saves the copy does not have yet, `publishing`, whether the server is sending to the bucket now, and `error` while publishing fails.
- **Removed documents** leave the copy with the folder's own files: [`removal`](privacy.md#removed-documents) is complete only once no object or unfinished upload in the bucket holds them.

One folder writes a copy. A server that starts with an empty folder and finds a copy in the bucket refuses to start, with `store_settings_invalid`, and changes nothing in the bucket: an empty or missing folder never replaces or deletes the copy. A server also refuses a prefix that holds anything else, so give the copy a prefix of its own. A table that is missing from the folder stops publishing until it is back or [rebuilt](errors.md).

**After a lost disk**, run [`gidx adopt`](cli.md#gidx-adopt) with a new, empty folder, then start the server on it. If the command ends early, run it again on the same folder: no program opens a folder that was not taken over completely. The folder then holds what the copy held: every save the old disk made after its last publish is lost, which is what `lacking` counted.

**A replaced server**, one whose copy another folder adopted while it ran, notices at its next publish, or within a second while it is idle. It then refuses every write with `store_locked`. `details.lacking` is the number of its saves that the copy did not confirm; the last of them may be in it. It still answers searches. Stop it, and send the writes to the new server. Files it was uploading at that moment can stay in the bucket until the new server next completes a removal.

When a read of the copy stalls or the connection breaks partway through the body, GroveIndex asks for that object again from the start. It keeps files that arrived whole. It allows 5 seconds of silence for a record or a file of up to 256 KiB, and 60 seconds for a larger file or one of unknown size. Each piece of a download starts the clock again. The clock stops when the response ends, before the final sync to disk. Stalls and broken connections share three tries, with pauses of 0.1 and 0.2 seconds. If all three fail, the read fails with `unavailable` and says the connection was lost if any try broke, or that the bucket did not answer if all three were silent. That gives a silent bucket 15.3 seconds per small object or 180.3 seconds per larger or unknown object.

**A follower** is a server started with `--follow` on a folder that holds no index of its own. It downloads the copy, looks for a new one every second, and answers searches from it. It takes no writes, and it never changes the bucket. It deletes a replaced file 2 minutes after the copy names it no more, and leaves [`removal`](privacy.md#removed-documents) out of its status: ask the writer. Only when it could not delete such a file does its status have `removal`, with `complete: false` and an `error`. It can start again on the folder it had, also when it was ended in the middle of a download. A folder with an index of its own is refused with `store_settings_invalid`, and nothing in it is changed. So is one with tables and no `ledger.db` that did not come from a copy, as earlier versions wrote it: give the follower an empty folder. Until a follower takes the index over, other programs can search its folder, and their saves there are refused with `store_locked`. When the copy can no longer be followed, it ends with code 1 and says why. After the writer resets its index, a follower answers from the new index as soon as the copy holds it.

### A disk that does not outlive the server

Where the disk goes with the server, as in a container, start it with `--saved-in-copy`. The copy is then what stays:

- **A save, a patch, a removal and a job** are answered once the copy has them: the files are uploaded, and one small record in the bucket, `current`, is changed to name them. A small save changes it once. While the bucket cannot be reached or does not answer, searches go on and a write waits for the copy until 45 seconds after its request came, what it waited for before counted in. A write that comes to wait for the copy only after 40 seconds or more waits 5 seconds for it, but not past 57 seconds after its request, so that a caller or a proxy that waits a minute has the answer before it gives up. One that comes to it after a minute or more has a caller that waits longer, and waits 45 seconds. It then gets 503 `unavailable`: it may still be kept, and sending it again is safe. The client library and `gidx index --server` send such a `sync` again themselves, for up to 10 minutes.
- **The media of a document sent [in parts](server.md#media-in-parts)** is in the bucket before the job that names it is answered, a file for each part. It is uploaded beside other saves, which do not wait for it. It counts toward the 45 seconds a write waits. A request that ended meanwhile is sent again and goes on: what the bucket has is not uploaded twice, and one job results. The parts leave the bucket when their job is done, cancelled or replaced, and those of a request that never became a job once the server no longer keeps their bytes. The server's disk keeps a job's parts as long: they are deleted with the job.
- **A search** shows a document only once the copy has it, so it never shows what a lost disk would take away again.
- **A start** takes the copy over and then makes the folder what the copy holds. What the folder held beside that was never answered, and is discarded. A removal that was not finished goes on from what the copy records of it, so a start with none open writes no file of the index again. The server answers searches as soon as the folder is complete. It publishes the ledger again with the first write or [snapshot](#snapshots), a scheduled one that is due at the start included, or else after 10 seconds, and then deletes what the server before left in the bucket. Until that is done, `removal` is not complete. A folder that another program has open is refused with `store_locked`, and that program goes on. A folder that holds another index than the bucket is refused with `store_settings_invalid`, and nothing in either is changed: each index has an id, which its folder and its copy both hold. With no copy in the bucket yet, the folder is published as it is.
- **A server that another one took the copy from** notices at its next save. That save and every later one is refused with `store_locked`, and everything it had answered is in the copy. A save it was still sending may be in the copy too: sending it again to the new server is safe.
- **A follower** started with `--follow --saved-in-copy` takes the copy over when it gets `SIGUSR2`, which needs Linux or macOS, and goes on answering searches meanwhile. It takes over from the record it holds, so it holds every save the writer before has answered, and that writer's later saves are refused. A server that follows nothing goes on as it is when it gets the signal. `GET /writez` then answers 200.

### Two servers, one that takes over

With `--take-over`, two servers keep one index: one writes it, the other answers searches and takes over by itself when the first is lost. Each runs on a host of its own, with a folder of its own and the same copy:

```sh
# On host a. On host b, --own-url names host b and --peer host a.
gidx serve --config server.json --index /data --copy s3://bucket/index --copy-endpoint https://s3.example.com \
  --take-over --own-url https://a.internal.example.com --peer https://b.internal.example.com
```

- **Send requests to either server.** The one that stands by answers searches from its own disk, a moment behind the writer. It passes saves, jobs, parts, snapshots, `held-documents`, a [change of embedders](#change-the-embedder) and `/mcp` on to the writer, with the caller's own credential, at the address the writer gave as `--own-url`. It does so only when that is one of its own `--peer` addresses. Use https: plain http is fine only on a private network, where nobody else can read what the servers send each other. Without these addresses, or while there is no writer, such a request gets 409 `store_locked` with `Retry-After`, and nothing was done: the client library sends it again.
- **A save** is answered once the copy has it, as with [`--saved-in-copy`](#a-disk-that-does-not-outlive-the-server). So a takeover loses no save that was answered. One that was on its way may be kept, and sending it again is safe.
- **The writer shows that it lives** by changing one small record in the bucket at least every 5 seconds. When that record has not changed for 30 seconds, the other server takes the index over, and saves go on once it has. A writer sends no such sign while its models are not loaded, its disk is full or it cannot publish, so it is replaced then too. A server that cannot reach the bucket replaces nobody.
- **A server that was replaced**, as after a pause or while it was cut off, confirms nothing more. It ends with exit code 75. Have a supervisor start it again after any exit, as Docker's `restart: unless-stopped` does.
- **A start needs no decision.** The server that wrote the index goes on writing it, if no other has taken it over. Any other stands by, and drops what its folder held of this index that the copy never confirmed. A folder with the documents of another index is refused, and so is one with tables and no `ledger.db` that did not come from the copy.
- **Status.** On the server that stands by, `copy.writer` is false, `copy.error` says why its last takeover failed, and `removal` is left out: ask the writer. Only when this server could not delete a replaced file is `removal` there, with `complete: false` and an `error`. `GET /writez` answers 200 from the writer alone.
- **Another program on the writer's folder** can search it and finds what the copy holds. Its saves are refused with `store_locked` while the server runs: send them to the server. While it does not run, send them to the other one: a save into the folder is dropped once another server has taken the index over.

A step of the writer that hangs, while the server itself goes on, is not noticed: no other server takes over. The writer's `/readyz` and its [metrics](#metrics) show it. Restart it then.

To turn this on, start the server that writes the index with `--take-over`, then the second one. From then on a server without the setting is refused, and so is a version of GroveIndex that does not know it. To turn it off, stop both servers and run [`gidx adopt`](cli.md#gidx-adopt) with an empty folder. A follower without the setting does not take the index over. To hand the index over at a moment you choose, as before an update, send `SIGUSR2` to the server that stands by.

A copy that needs a feature this version does not know is refused with `index_format_unsupported`, and is not taken over. So is a bucket that holds an index LanceDB itself wrote there: build the index again under an empty prefix.

### A damaged index

When a read, a save or the upkeep fails on a file of a table, the server looks at the files themselves, also one that stands by or follows a copy. When one of the newest version is missing or unreadable, it logs one line with `"event":"damaged"`. What follows depends on the copy:

- **With `--saved-in-copy`** the copy holds every answered save, so the server repairs the index. It checks that the bucket has every file of the copy, leaves a note of the damage beside it and in the folder, answers `unavailable` from then on and exits with code 75. Docker and Cloudflare start it again. That start downloads every file, whatever the disk holds, and `/readyz` answers 200 once the whole index was read and is whole. Jobs that were accepted go on, and removals that were not finished are finished. A save that was not answered may be lost: send it again.
- **With [`--take-over`](#two-servers-one-that-takes-over)** the server ends in the same way, and its next start stands by with every file downloaded again. The other server takes the index over meanwhile, reads all of its own files, and `/readyz` answers 200 once they are whole.
- **A server that stands by, or follows a copy,** has no save of its own. It leaves a note in its folder and exits with code 75, and its next start downloads every file again. `/readyz` answers 200 once all of them were read. The server that writes the index goes on meanwhile.
- **When the copy is damaged too,** the server stays up and does not start again and again. If the copy lacks a file, nothing is replaced. If the index is still damaged after the repair, `/readyz` stays 503 and the log says `store_corrupt`. Another start on the same folder does not download everything again. Restore a [backup](#back-up-and-restore), or rebuild the index.
- **With a copy that follows in the background,** nothing is replaced by itself, as the copy can lack the last saves. Stop the server and run [`gidx adopt`](cli.md#gidx-adopt) with a new, empty folder: the saves that `copy.lacking` counts are lost. Or rebuild the index.
- **When the folder's `ledger.db` is damaged,** a start is refused with `store_corrupt`, and nothing is changed: without it the server cannot tell whose index the folder holds. With `--saved-in-copy`, start with a new, empty folder.
- **Without a copy,** restore a backup or [rebuild the index](errors.md).

`damaged` in the status holds the table and what to do. A table that lacks a file, or has one cut short, is not published: the copy keeps the last whole version.

The copy is in the same form as the folder, and only GroveIndex reads it: download it with `gidx adopt` or a follower, not with a file sync.

## Change the embedder

A local index and a server can build a second table while searches and saves continue on the first. The switch takes one commit. See [what carries over](concepts.md#fields).

### In a local folder

Run `gidx reindex --folder <dir>` with the embedder options you want to use next. The folder records what searches use now. Check the plan, then repeat with `--start`. For example, to add a local text endpoint to a scripted index, run

```sh
gidx reindex --folder ./library --embedder scripted --text-url http://127.0.0.1:8080/v1 --text-model local
gidx reindex --folder ./library --embedder scripted --text-url http://127.0.0.1:8080/v1 --text-model local --start
```

Keep searching with the old options until the command reports the switch. Another start shows progress while the first holds the folder lock. Ctrl+C lets the current batch finish. Run the same command again to continue. To abandon a stopped build, run `gidx reindex --folder <dir> --cancel`.

Repeat the folder’s `--remove-secrets` and `--convert-with` options. The command embeds stored text, including pushed Markdown, then syncs the folder once to read pictures and sound and remove files that disappeared. When the command does not name the outgoing endpoint, it still syncs unchanged media and removals before switching. It reports the switch and applies additions and edits with the new models. If the folder sync is pending, repeat `gidx reindex --start` with the same folder and target options before `--finish`. A regular `gidx index` can also restore missing folder media. If media is still missing, it lists the ids and exits successfully. Resume with `--start` after restoring missing files, or use the same target options with `--switch` to switch without the missing media. Then send pushed documents again with `gidx put` and the new options. Repeat the original `gidx index --feed` or `gidx index --url-file` with the new options for feeds or pages.

After the switch, search with the new options. Run `gidx reindex --folder <dir> --back` with the earlier options to catch up indexed saves and switch back. Run `gidx index` separately to bring in unindexed disk edits. Run `gidx reindex --folder <dir> --finish` to discard the inactive table and free its space.

With the library, open the folder with its current embedders and give `next` the complete replacement set. To change only an additional space, keep the first embedder and give `next.spaces` the new list. Omitting that list removes all additional spaces.

```ts
const index = await openIndex({
  backend: "local", dir, fields, embedder,
  next: { embedder: replacement, spaces: [textSpace] },
});
const plan = await index.reindex();
await index.controlReindex("start");
```

Inspect the plan before starting. It includes the document count, embedding work, missing media and disk estimate. Without `next`, both calls fail with `invalid_input`. The job runs in this process. Check `(await index.status()).reindex` or call `await index.reindex()` for progress. Keep the index open while the job runs. To interrupt it, `await index.close()` lets the current batch finish. Reopen with the same options and call `controlReindex("start")` to continue.

The index switches automatically when the new table is ready. At `missing`, send the media again or call `controlReindex("switch")` and send it later. After the switch, open with the new embedders. With both sets configured, the index uses the active table and `controlReindex("back")` updates and switches to the earlier table. Call `controlReindex("finish")` to drop the inactive table and give up that way back.

### On a server

1. **Name the next embedder.** Set `--next-embedder` and its key, in the environment `GROVEINDEX_NEXT_EMBEDDER` and `GROVEINDEX_NEXT_EMBEDDER_KEY`, and [update the server](deploy.md#change-the-embedder). Other spaces stay as they are.
2. **Look first.** `gidx reindex --server <url>` prints how many documents there are, which ones are missing, what each embedder has to embed, the price, and the disk it needs beside what is free. It spends nothing, and reads every document, so it takes longer the larger the index is. While a build goes on, it prints how far that is, at once. The price is `unknown` where a hosted model charges by the token and the server has no tokenizer for it, as with every one that `gidx serve` opens: the number of texts then says how much it is.
3. **Start it** with `gidx reindex --start`. A job builds a second table, and later saves, patches and removals reach that table too. Text is embedded from the index, and media from vectors already made or from the [blob source](server.md#read-media-by-hash). A passage too long for the next embedder is cut shorter. `gidx job <id>` pauses, resumes or cancels it; cancelling drops the new table. A cancelled way back keeps its table. It does not start, and it pauses, while the disk is short of room.
4. **Send what is missing.** The index does not hold original media, so a document whose media is nowhere to be read is listed as `missing`. A [`sync`](server.md#sync-modes) sends them again; put again what you put.
5. **It switches by itself** once no document is missing and the new table's indexes are built. Saves wait for a moment while it does, and searches then use the next embedder. `gidx reindex --switch` switches with documents still missing: they stay in the index, but searches do not find their media until they are sent.
6. **Finish or go back.** The old table stays as it was at the switch. `gidx reindex --finish` drops it, and there is no way back after that. `gidx reindex --back` brings it up to date and switches to it, so no save is lost. A save after the switch has its media embedded for the embedder in use only, as nothing is paid for a way back that was not asked for. Going back then waits and lists those documents as `missing`. Send them again as in step 4, or go back without them with `gidx reindex --switch`. A server with a blob source reads them from there. `--back` is refused when neither setting names the embedder the old table was built with.

`status` has the state in `reindex`. A follower that does not name the new embedder is not ready after the switch. The disk holds both tables until `--finish`. The server uses whichever of its two embedders the index is on, also after a restart. After `--finish`, name the new one as `--embedder` and take `--next-embedder` out with the next update.

## Two releases on one index

A release opens, writes and hands back what the release before it wrote: the index folder, its [copy in a bucket](#a-copy-in-a-bucket) and the work that waits in it. So both can run on an index during an update, and going back one release loses nothing. That holds from one release to the next, not across several.

- **A change of format ships in two releases.** The first reads the new format and goes on writing the old one. The next writes the new one. An index or a copy that holds the new format keeps its number when the first of them writes to it.
- **A format this release does not read** is refused with [`index_format_unsupported`](errors.md), and nothing is changed or taken over.
- **Waiting work in such a format** stays waiting, and other work goes on. `newerWork` in the status counts its documents and names their formats. The work is done once a release that reads it runs on the index. Until then the removal of a document that was sent in the same request does not become `complete`.

## Logs

The server writes one JSON object per line to stdout. Its `event` says what the line is about:

| `event` | When it is written |
| --- | --- |
| `started` | Once the server has started. Machine details the system cannot report are left out. |
| `request` | For each request, just before its response is sent. Health probes and `/metrics` scrapes are not logged. |
| `step` | For each step of an ingest job. |
| `upkeep` | After each upkeep of the folder that changed something. |
| `publish` | After each publish to the [copy in a bucket](#a-copy-in-a-bucket) that took more than 2 seconds. With `upkeep`, it says [what ran beside a slow save](#what-ran-beside-a-slow-save). |
| `unready` | When `/readyz` begins to answer 503 for a new reason. |
| `damaged` | When the server finds [its index damaged](#a-damaged-index). |
| `undeleted` | When it [could not delete a replaced file](privacy.md#removed-documents), with the error's kind in `failure`. |
| `restored`, `restore-failed` | At the end of a [restore of a snapshot](#restore-a-snapshot). |
| `elsewhere` | At the start of a server that Cloudflare runs in [another region than asked](deploy.md#choose-a-region). |

`gidx serve` prints its address first, as plain text, and a plain line when it takes a copy over: "This server now writes the index's copy." From the library, pass `log` to `startServer` to take the lines yourself.

A line never holds query text, a document's id or content, a file name, or a credential. An `unready` line holds the error's message, which can name the index folder, an embedder or a bucket. A collection the server does not have is left out, because its name is the caller's text.

```json
{
  "time": "2026-01-05T09:30:12.481Z",
  "event": "request",
  "requestId": "0b9f…",
  "tenant": "default",
  "keyId": "4c1e…",
  "operation": "find",
  "collection": "photos",
  "hits": 10,
  "latencyMs": 38,
  "status": 200,
  "outcome": "ok",
  "usage": { "queries": 1, "texts": 1 }
}
```

| Field | On | What it is |
| --- | --- | --- |
| `event` | every line | One of the events above. "Both" in this column means `request` and `step`. |
| `version` | started | The GroveIndex version. |
| `cpuModel` | started | The name of the first processor the system reports. |
| `availableParallelism` | started | How many processors the server can use in parallel. |
| `memoryBytes` | started | The machine's memory in bytes, capped at the container's [memory limit](#memory). |
| `requestId` | request | A new id, also returned in the `X-Request-Id` response header. |
| `tenant` | both | Always `default`. |
| `keyId` | request | The API key's id. |
| `kid`, `sub`, `jti` | request | A [signed token](access.md#signed-tokens)'s signing key and claims. |
| `job` | step | The job's id. |
| `operation` | request | The operation, `job`, `job-pause`, `job-resume`, `job-cancel`, `reindex`, `reindex-start`, `reindex-switch`, `reindex-back`, `reindex-finish`, `snapshots`, `take-snapshot`, `delete-snapshot`, `restore-snapshot`, `part`, `put-part`, `mcp`, `capabilities`, `collections`, `openapi` or `unknown`. |
| `collection` | both | The collection, when the path names one. |
| `collections` | request | The collections a find over several named. |
| `hits` | request | Hits returned, for a find. |
| `latencyMs` | both, upkeep, publish | Time taken. |
| `computeS` | step | Time spent converting, transcribing and embedding. |
| `status` | request | The HTTP status, or 499 in the log when the caller disconnects before the answer. |
| `outcome` | both | `ok`, `client_closed` for a caller disconnect, or an [error code](errors.md). A step reports the last document that failed in it. |
| `lockHolder` | request | On a folder lock timeout, the lock's `name`, the `work` holding it and how long in milliseconds it had held it (`heldMs`). If the server cannot see a holder, as when another process holds the lock, `work` is `unknown` and the time is absent. |
| `failure` | both, upkeep, undeleted, restore-failed | What broke, when the server answers `internal`, an upkeep could not count the rows that wait (below), a step could not write the index, a file could not be deleted or a restore failed: the error's name, its kind, where in the code it was thrown, and its cause. Its message is left out. |
| `reason` | unready | What keeps the server from being ready: `starting`, `models`, `store`, `restored` while a [repaired index](#a-damaged-index) is read, or an [error code](errors.md). |
| `table`, `repair` | damaged | The damaged table, and whether the server ends to be started again and repaired. |
| `restore`, `snapshot` | restored, restore-failed | The id of the restore and, once it is made, of its snapshot. |
| `region`, `location`, `wantedRegion`, `restarts`, `image`, `localModels` | elsewhere | As in `server` of the status. |
| `message` | unready, damaged, restored | The same in words: for `unready`, the error's own message when the reason is an error code. |
| `work` | upkeep | What it did, below. |
| `files`, `bytes`, `largest`, `tries` | publish | What it uploaded, below. |
| `failed` | upkeep, publish | `true` when the work broke off, below. |
| `usage` | both | The units used, below. |

Every response also has a `Server-Timing` header with the milliseconds the server took: `total`, `embed` for its embedder calls, and for a search, save or patch each of its stages. Stages can overlap. Those of a search are in the [metrics](#metrics). Those of a save or patch:

| Stage | What the save or patch did |
| --- | --- |
| `convert` | Read and converted what was sent. |
| `read` | Read what the index holds of its documents. |
| `patch` | Read the indexed rows to patch and the rows they replace. |
| `room` | Checked the room on the disk. |
| `turn` | Waited for the saves of other callers. |
| `lock` | Waited for the folder's lock, which jobs and other programs also take. |
| `make` | Cut the documents and ran the models, `embed` included. |
| `ledger` | Wrote the folder's ledger. |
| `documents` | Wrote the documents table. |
| `cache` | Wrote the vector cache. |
| `copy` | Waited for the folder's copy in a bucket, where saves wait for it. |
| `upkeep` | Ran beside the folder's upkeep for this long. |

When saves are written together, the time of the write is in one of them, and the others have it in `turn`.

A field with no value is left out.

`usage` leaves out units that are zero:

| Unit | What it counts |
| --- | --- |
| `queries` | Finds and ranks. |
| `documents` | Documents written, patched or removed. A job's documents count in the step that commits them. |
| `texts`, `images` | Texts and images embedded, counted once in each space. Content already in the vector cache is not embedded again. |
| `audioS`, `videoS` | Seconds of audio and video embedded, where the length is known. |
| `transcribedS` | Seconds of audio transcribed. |
| `pages` | Pages of the paged documents processed. |
| `price` | `{ "usd": n }` as the [hosted embedder](hosted.md)'s service reported it, or `"unknown"` when any of its responses reported none. Absent without hosted work. |

### What ran beside a slow save

With `--saved-in-copy`, saves wait for the copy to take the new files. A large publish can exceed the 45 seconds a save waits. If it gets `unavailable`, the [GroveIndex client](library.md#the-groveindex-client) sends a `sync` again by itself. After a `put`, `patch` or `remove` your code does it. Nothing that was answered is lost, and sending the save again is safe. Searches go on.

A save waits up to 60 seconds for the step lock. Upkeep gives it back between tables when deleting files that no version names and after each move of up to 8,192 rows when splitting, merging or erasing files. A single exclusive step can still take too long. If the save gets `store_locked`, send it again. On a lock timeout, look for `lockHolder` in the request log. For example, `{"name":"step","work":"upkeep","heldMs":62000}` means the upkeep had held the step lock for 62 seconds when the wait ended. The wait for the copy described above still applies.

Saves go on beside the folder's upkeep and the publishes of its copy, and share the processor, the disk and the network with them. Where saves wait for the copy, a slow publish makes them slow by itself. Such work began `latencyMs` before the `time` of its line. The first upkeep after a start can begin earlier still, as `latencyMs` leaves out the wait between its initial indexing and cleanup:

```json
{
  "time": "2026-01-05T09:31:40.112Z",
  "event": "upkeep",
  "latencyMs": 9120,
  "work": [
    { "kind": "indexes", "table": "documents_…", "latencyMs": 7480, "behind": 640 },
    { "kind": "merge", "table": "vectors", "latencyMs": 1590, "behind": 212 }
  ]
}
```

One upkeep can do several things. The first upkeep lists its initial index work before any moves that prepared the table for it. To see which ran beside a save, use each entry’s `startedAt` and `latencyMs`. Background vector builds run one column at a time in a child process so the server keeps its LanceDB threads for other requests. The child inherits the server’s thread settings and asks the operating system for below-normal priority so saves get processor time first when both are busy. If the worker cannot start or load, GroveIndex warns once and builds in the calling process. Saves can take longer during that build.

| Field | What it is |
| --- | --- |
| `kind` | `indexes`: took new rows into the table's indexes, or built an index of its vectors. `merge`: split an oversized file or merged small files. `erasure`: wrote it again without what was removed, its indexes included. `versions`: deleted its old versions. Background moves of document rows leave them outside the indexes. Deleting old versions and compacting the vector cache can also take new rows into the indexes. |
| `table` | The documents table, or `vectors`, the cache of vectors. |
| `column` | The vector column when this work built an index for one column. |
| `startedAt` | When this work began, in milliseconds since the Unix epoch. Absent on a separate report of a counting failure. |
| `latencyMs` | The time this took. |
| `behind` | The rows that waited outside the table's index before it: 0 for a table that is gone, whose last files it deleted. Left out when they could not be counted. |
| `message` | The error text when an upkeep operation failed. Treat logs as private because an error can quote data. |
| `failed` | `true` when it broke off. Part of it may be done. The next upkeep does the rest. |
| `failure` | On an entry of its own, after one that lost to a save: why the rows that still waited could not be counted. The work is then tried again as if they were many. It has the form of a request's `failure`. |

```json
{
  "time": "2026-01-05T09:32:27.904Z",
  "event": "publish",
  "latencyMs": 45210,
  "files": 41,
  "bytes": 734003200,
  "largest": { "kind": "index", "bytes": 402653184 }
}
```

`files` and `bytes` are what the publish uploaded, without the small record that then names the files. The `kind` of the largest one is `data` (a table's rows), `index`, `manifest` (the list of a table's files), `ledger`, or `queue` (media of waiting jobs). `largest` is left out when nothing was uploaded. A publish that is tried again has one line, once it has landed: its time covers every try and the pauses between them, and `tries` says how many there were. `failed` is `true` on one that was given up, as when the server stops.

## Metrics

`GET /metrics` serves [OpenMetrics](https://openmetrics.io/) text. It has its own credential, and API keys and signed tokens never open it. Create one, put its `entry` in the server configuration's `metricsKeys` array and give the `secret` to the scraper as a bearer credential:

```sh
credential=$(gidx metrics-keys new --label prometheus)
printf '%s' "$credential" | jq '.entry'  # add to "metricsKeys" in server.json
printf '%s' "$credential" | jq -r '.secret'  # the scraper's bearer credential
```

The configuration holds only a hash of the secret. Without `metricsKeys`, `/metrics` always answers 401. `createMetricsKey()` does the same from the library.

Metrics are for running the server, not for billing. Counters start at zero with the process. No label names a caller, a collection or a document.

| Metric | Type | Labels | What it is |
| --- | --- | --- | --- |
| `groveindex_requests_total` | counter | `operation`, `outcome` | Requests, including caller disconnects under `client_closed`. |
| `groveindex_request_duration_seconds` | histogram | `operation` | Time to answer. |
| `groveindex_embed_duration_seconds` | histogram | `input` | Time of each embedder call, retries included. |
| `groveindex_embed_retries_total` | counter | | Requests sent again after Cloudflare's embedding service refused or failed one. |
| `groveindex_find_stage_duration_seconds` | histogram | `stage` | Time of one stage of a find: `embed` the query, find by `words`, find by `vectors`, read the `rows` of the results, `rerank` them, and check `freshness`. Stages can overlap, and time waiting for a processor counts. |
| `groveindex_find_embed_duration_seconds` | histogram | `space` | Time one space took to embed the words or an example of a find. The spaces of a find are embedded side by side, so their times overlap. |
| `groveindex_write_queue_depth` | gauge | | Writes in progress in an index folder, and writes that wait for their turn elsewhere. |
| `groveindex_copy_requests_total` | counter | `operation` | Requests sent to the bucket of the [copy](#a-copy-in-a-bucket) and of its snapshots, each try counted, by S3 operation, as in `GetObject`. A search sends none. |
| `groveindex_ingest_items` | gauge | `state` | Documents `queued`, which wait to be written, and those that `failed` in the last 30 days. Every save goes through the ledger, so a direct `put` counts too. |
| `groveindex_ingest_oldest_item_age_seconds` | gauge | | Age of the oldest document not yet settled. |
| `groveindex_ingest_staging_bytes` | gauge | | Size of the processed documents waiting to be committed. |
| `groveindex_ingest_commit_lag_seconds` | histogram | | Time each document waited between being processed and committed. |
| `groveindex_ingest_steps_total` | counter | `outcome` | Job steps run. |
| `groveindex_ingest_stage_duration_seconds` | histogram | `stage` | Time of one stage of a job's step, and of the folder's work beside it, [below](#where-the-time-of-a-job-goes). |
| `groveindex_ingest_stage_running` | gauge | `stage` | Upkeeps (`upkeep`) and publishes (`copy`) of the folder that are not over. Their time is counted once they are. |
| `groveindex_ingest_backpressure_pauses_total` | counter | | Times a job paused because the store could not be written or an embedder limited its rate. |
| `process_cpu_seconds_total` | counter | | Processor time the server's process has used, in seconds. |
| `process_resident_memory_bytes` | gauge | | Memory the server's process holds. Processes it starts to convert files are not counted. |
| `groveindex_memory_bytes` | gauge | `kind` | What that memory is: `heap` and `heap_used` of JavaScript, `external` and the `array_buffers` in it, and on Linux `native` memory and mapped `files`. |
| `groveindex_index_bytes` | gauge | `index` | Files of the `text` indexes and the `vectors` indexes of every collection, when the server last loaded them. |
| `groveindex_cache_limit_bytes` | gauge | `cache` | What the `index` cache and the `metadata` cache may hold. |
| `groveindex_store_up` | gauge | | 0 when the store did not answer this scrape. The ledger metrics are then missing. |

The ledger metrics cover every collection in the store and are read from it on each scrape.

### Where the time of a job goes

The stages of `groveindex_ingest_stage_duration_seconds`. Some hold others, and `upkeep` and `copy` run beside the rest, so they do not add up to the time of the job:

| Stage | What it is |
| --- | --- |
| `queue` | Took documents from the queue, and read what the index holds of them. |
| `make` | Made one document ready to be written: `convert`, `embed` and the writes of the vector cache between documents included. Where a [hosted model](#documents-of-a-job-and-a-hosted-model) embeds text, the first document of a group has the requests for all of it. |
| `convert` | Read one document from the queue and converted it. |
| `embed` | One embedder call. |
| `cache` | Wrote finished vectors to the vector cache. |
| `lock` | Waited for the folder's lock, which saves and other programs also take. |
| `commit` | One commit, with the stages below and its `cache` write included. |
| `read` | Read again what the index holds of the documents to commit. |
| `patch` | Read the indexed rows to patch and the rows they replace. |
| `room` | Checked the room on the disk. |
| `documents` | Wrote the documents table. |
| `ledger` | Wrote the folder's ledger, which holds the queue. |
| `upkeep` | One upkeep of the folder: it merges files, writes the indexes and erases what was removed. Saves start it too. |
| `copy` | One publish of the folder's copy in a bucket. Saves start it too. |

### Documents of a job and a hosted model

A job works in steps, each of up to 64 waiting documents. For a [hosted text model](hosted.md), a step sends the texts of its short documents together, in as few requests as the model's limits on inputs and tokens allow. So 64 notes of one sentence are one request to a model that takes 100 texts, and 64 to one that takes a single text. Each hosted space gets its own requests. Where a model limits the tokens of a request, a text counts for its tokens if the embedder was given `countTokens`, and for its bytes if not.

- **Which documents.** Those sent as text, Markdown or a canonical document of up to 64 KiB. Files, pictures, sound and long documents are made one after the other, each with requests of its own. The converted text and the vectors that a step holds take about as much memory as [one document may](#memory), and the documents that do not fit go in a later request.
- **What is kept.** Each answer, also of a file's request, is written to the vector cache, in one write, before the next request is sent. A server that is killed pays again for the requests that were under way, and for no other. What a document that was removed or saved again meanwhile was made of is not written.
- **A text the model refuses.** The request is sent again in halves until that text is alone. Its document fails with its own error, and the others are kept.
- **A busy service.** After a 429 or a failure of the service, nothing more of the texts that were to go together is sent to that space. The documents without an answer wait, and are sent together again. This counts as no failed try of theirs. The other documents of the step, such as a file, still send their own requests.
- **Another failure.** After one such as a lost connection, each document of the request has one failed try of three, and they are sent together again. When the last try of one fails, the request is sent again in halves, as a refused one is, so that a text that always fails takes no other with it.

A single save sends its own request at once and waits for no other document.

### What to watch

- `groveindex_store_up` at 0: the store is unreachable.
- `groveindex_ingest_oldest_item_age_seconds` rising while `groveindex_ingest_steps_total` stands still: jobs are stuck, or paused by a caller.
- `groveindex_index_bytes` near `groveindex_cache_limit_bytes{cache="index"}`: searches start to read indexes from the store. Raise `--cache-limit` or take a larger container.
- `groveindex_write_queue_depth` staying above zero: writes arrive faster than the store commits them.
