# Run your own server

Each release publishes the [GroveIndex server](server.md) as a container image. Run it [on a Docker host](#on-a-docker-host) or [on Cloudflare](#on-cloudflare). Both read the same settings, and neither needs a file edited or an image rebuilt to choose an embedder, a store or a key.

| Image | Compressed size | Local models | Use |
| --- | --- | --- | --- |
| `ghcr.io/clockgrove/groveindex:<version>` | About 4.0 GB | Bekko, MiniLM, SigLIP 2, CLAP, Whisper, Parakeet, Silero VAD and BGE base | Text, pictures, sound, video and browser capture |
| `ghcr.io/clockgrove/groveindex:<version>-slim` | About 0.8 GB (estimate) | BGE base for [the words of a search](hosted.md#words-embedded-on-the-server) | Hosted document embeddings and browser capture. Requires an embedder |
| `ghcr.io/clockgrove/groveindex:<version>-text` | At most 900 MB | Bekko and the MiniLM reranker | Local text search without a provider key or model download |

For text, leave the embedder and reranker unset. Bekko embeds the documents and queries, and MiniLM reranks the best hits. To use the same ranking on full, set `GROVEINDEX_RERANKER=bundled` there. A collection of text documents moves between these images at the same version without rebuilding. Use full for media or pages that need a browser. The text image refuses these with `model_missing`. For documents with embedded pictures, it indexes the text and reports the skipped pictures in `unread`. See `server.image` and `server.localModels` in `status` for the image and its bundled models.

To select text, use the [release digest](#update) of the `-text` tag in both cases.

- **Compose** — Set `GROVEINDEX_IMAGE=ghcr.io/clockgrove/groveindex:<version>-text@sha256:<digest>` in `.env`. The recipe defaults to full.
- **Cloudflare** — In the template's `Dockerfile`, make sure the line `FROM ghcr.io/clockgrove/groveindex:<version>-text@sha256:<digest> AS text` names the release you want. Change the last line to `FROM text`. To restore automatic selection, change it back to `FROM full`.

Each image is signed: [verify it](#verify-an-image) before you run it. A release does not publish an image with a known high or critical vulnerability, except those without a fixed version that [`accepted-findings.json`](https://github.com/clockgrove/groveindex/blob/main/deploy/image/accepted-findings.json) lists with a reason.

No image calls a paid provider unless you name one. The slim image refuses to run on local models, with `model_missing`, naming the full image. Images are for x64 Linux.

From nothing to a working server, follow the page in this order:

1. [Make a key](#make-a-key).
2. Read [Settings](#settings), and [choose an embedder](#choose-an-embedder) if the local models of the full image are not what you want.
3. Follow [On a Docker host](#on-a-docker-host) or [On Cloudflare](#on-cloudflare).
4. [Check it](#check-it).

Later, come back for [Back up](#back-up) and [Update](#update).

## Make a key

On any machine with Node 26 or later:

```sh
npx @clockgrove/groveindex keys new --scope write
```

It prints one line of JSON with two parts:

```json
{"secret":"<the client's key>","entry":{"scope":"write","label":"","tenantId":"default","keyId":"<id>","secretHash":"<hash>"}}
```

Keep `secret` for the client: it is the value of `GROVEINDEX_API_KEY` below. Put `entry` in the server's `GROVEINDEX_CONFIG_JSON`, as `{"keys": [<entry>]}` on one line. The server holds only the key's hash. [Access](access.md) covers read keys, filtered keys and signed tokens.

## Settings

Every flag of [`gidx serve`](cli.md#gidx-serve) is also read from a variable: `GROVEINDEX_` and the flag's name in capitals, so `--copy-endpoint` is `GROVEINDEX_COPY_ENDPOINT`. An on/off flag takes `true` or `false`, and one named `--no-…` leaves out the `NO_`: `--no-embed-words` is `GROVEINDEX_EMBED_WORDS=false`. A repeatable flag takes its values with commas between them. An empty variable counts as unset, and a flag on the command line wins. These are the ones a deploy usually sets:

| Variable | Secret | What it is |
| --- | --- | --- |
| `GROVEINDEX_CONFIG_JSON` | yes | The [keys and signing keys](access.md), and your own [fields](server.md#declare-fields) |
| `GROVEINDEX_EMBEDDER` | no | A hosted embedder in place of the local models, `<route>/<vendor>/<model>` |
| `GROVEINDEX_EMBEDDER_KEY` | yes | Its key |
| `GROVEINDEX_EMBEDDER_DIMENSION` | no | Its vector length, for a model GroveIndex does not know |
| `GROVEINDEX_NEXT_EMBEDDER`, `GROVEINDEX_NEXT_EMBEDDER_KEY` | key | The embedder to [change to](#change-the-embedder), and its key |
| `GROVEINDEX_SPACE`, `GROVEINDEX_SPACE_KEY` | key | A second text space from a hosted embedder, and its key. On the text image, set a hosted `GROVEINDEX_EMBEDDER` to use this option. |
| `GROVEINDEX_RERANKER`, `GROVEINDEX_RERANKER_KEY` | key | `none`, `bundled` (with the local models only) or a [hosted reranker](models.md#hosted-rerankers), and its key. A `cloudflare` one also needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID` |
| `GROVEINDEX_EMBED_WORDS` | no | `false` stops a search from sending its words to a hosted embedder |
| `GROVEINDEX_SPEECH` | no | The [speech model](#the-language-of-recordings) |
| `GROVEINDEX_INDEX` | no | The folder the index lives in: `/data` in the image |
| `GROVEINDEX_COPY`, `GROVEINDEX_COPY_ENDPOINT` | no | A [copy of the index folder in a bucket](operations.md#a-copy-in-a-bucket), and its endpoint |
| `GROVEINDEX_BLOB_SOURCE` | no | Where [media is read by hash](server.md#read-media-by-hash). May be another bucket |
| `GROVEINDEX_BLOB_ENDPOINT`, `GROVEINDEX_BLOB_REGION` | no | That bucket's endpoint and region. Only with a source |
| `GROVEINDEX_CACHE_LIMIT`, `GROVEINDEX_BODY_BUDGET` | no | Bytes for the caches and for request bodies held at once. [Memory](operations.md#memory) |
| `GROVEINDEX_DISK_LIMIT` | no | The most bytes the index folder may take. [Disk space](operations.md#a-limit-for-the-folder) |
| `GROVEINDEX_STOP_TIMEOUT` | no | Milliseconds to finish requests on stop. [Stopping](operations.md#stopping) |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | yes | The credentials of the `s3://` copy and blob source |

## Choose an embedder

On Cloudflare, `GROVEINDEX_EMBEDDER=cloudflare/baai/bge-base-en-v1.5` gives the fastest text searches with the slim image: the server [embeds the words of a search itself](hosted.md#words-embedded-on-the-server). It also needs `GROVEINDEX_EMBEDDER_KEY`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID`.

That model is for English only. For other languages, set these before you load documents:

- `GROVEINDEX_EMBEDDER=cloudflare/qwen/qwen3-embedding-0.6b` for texts. Each search then waits for a call to Cloudflare.
- `GROVEINDEX_SPEECH=whisper-large-v3-turbo` for recordings, with the full image.

The local text model of the full and text images reads other languages. [Languages other than English](models.md#languages-other-than-english) gives the scores and the settings to use.

## The language of recordings

Recordings are taken to be in English by default. The default speech model also covers other European languages. For any other language, such as Japanese or Arabic, set `GROVEINDEX_SPEECH=whisper-large-v3-turbo` and restart the server; the full image already holds that model. Recordings already indexed keep their old words until you push them again; `status` lists them under `heardOtherwise`. [Local models](models.md#the-language-of-recordings) says more.

## On a Docker host

The recipe in [`deploy/docker`](https://github.com/clockgrove/groveindex/tree/main/deploy/docker) runs the image behind Caddy, which obtains and renews the TLS certificate. It needs an x64 Linux host with Docker Engine 25 or later and the Compose plugin.

1. **Point a DNS name at the host**, and open ports 80 and 443.
2. **Get the recipe** and make your `.env`:

   ```sh
   git clone https://github.com/clockgrove/groveindex
   cd groveindex/deploy/docker
   cp .env.example .env
   ```

3. **Fill in `.env`.** Three lines are required; every other line is a comment that keeps its default.

   | Line | Value |
   | --- | --- |
   | `GROVEINDEX_IMAGE` | The image, by version and digest. The file names one; [Update](#update) says how to name another |
   | `GROVEINDEX_DOMAIN` | The DNS name of step 1 |
   | `GROVEINDEX_CONFIG_JSON` | `{"keys":[<entry>]}`, with the `entry` of [your key](#make-a-key), on one line and without quotes around it |

4. **On Ubuntu 23.10 or later**, load the recipe's AppArmor profile, as [below](#the-sandbox-and-apparmor).
5. **Start it:**

   ```sh
   docker compose up --detach --wait
   ```

6. **[Check it](#check-it)** at `https://<your domain>`.

On a host that already uses port 80 or 443, set `GROVEINDEX_HTTP_PORT` and `GROVEINDEX_HTTPS_PORT` in `.env`. The public ports 80 and 443 must still reach them, or Caddy cannot obtain the certificate.

The command returns once the server has loaded its models. A recipe whose image is older than it needs does not start: `docker compose logs groveindex` then says which version to name in `.env`, and `./update.sh` says so before it changes anything. The index is kept in the `index` volume. To also keep a [copy of it in a bucket](operations.md#a-copy-in-a-bucket), set `GROVEINDEX_COPY`. To keep it [on another disk](#make-the-disk-or-the-machine-bigger), set `GROVEINDEX_DATA` to a folder there.

### The sandbox and AppArmor

The server runs without root and without capabilities, on a read-only file system. It can write to the index and to `/tmp`, which is in memory. It parses files in a [sandbox of its own](server.md#ffmpeg-sandbox), built from user namespaces, which Docker's default profiles forbid. The recipe lifts those profiles for this one container. Without that, the server still answers searches and refuses to parse files.

Ubuntu, from 23.10 on, also restricts user namespaces on the host. There, load the recipe's AppArmor profile once and set `GROVEINDEX_APPARMOR=groveindex` in `.env`:

```sh
sudo cp groveindex.apparmor /etc/apparmor.d/groveindex
sudo apparmor_parser --replace /etc/apparmor.d/groveindex
```

### Update without a gap

Set `GROVEINDEX_IMAGE` in `.env` to the new version and digest, or change any other setting of the server there. Then:

```sh
./update.sh
```

Searches and saves go on during the update:

1. A second server starts with the new settings beside the first, on the same index, and loads its models.
2. Once it is ready, the proxy sends it every new request. The first server answers the requests it has, finishes its step and stops.
3. The first server starts again with the new settings. Once it is ready it gets the requests back, and the second one stops the same way.

A search never waits for a server to start. A save can wait while the other server finishes its step. A document that a stopping server does not finish within 30 seconds is indexed again by the other one.

A new version that does not get ready gets no request. The script shows its last log lines, removes it and ends with an error, while the server before it goes on answering. That is the case when the server exits, when its models do not load, when it cannot read the [index format](concepts.md#index-format), and when it [uses another embedder](#change-the-embedder) than the index was built with. A server has 10 minutes to get ready before the script gives it up; set `GROVEINDEX_START_PERIOD` to change that, such as `20m`.

- **To go back**, name the old image in `.env` and run the script again. This works while both versions read the same index format. The release's notes say when an index must be rebuilt.
- **After an interrupted update**, run the script again: the second server may still be the one that answers. The script goes on from there.
- **After a restart of the machine during an update**, the first server alone answers. It runs the old version or the new one, or does not run at all if the restart came while it was being replaced. Run the script again then too.
- **The index stays the same.** The script refuses a changed `GROVEINDEX_DATA`, `GROVEINDEX_INDEX` or `GROVEINDEX_COLLECTION`.
- **The machine needs memory for two servers** during an update.
- **With `GROVEINDEX_SAVED_IN_COPY`** two servers cannot share the index, as each start takes it over. The script then says that the new version did not get ready, and the first server goes on. Update with `docker compose up --detach groveindex`: nothing is answered until the new server is ready.
- **The proxy's settings**, the domain and the ports, need `docker compose up --detach --wait`. That command also applies a new image, but nothing answers until the new server is ready.

### Two hosts

A second host, in another zone, goes on when the first is lost. Set up both hosts as above, each with its own `.env`, and add to both the [copy in a bucket](operations.md#a-copy-in-a-bucket) and these:

```sh
GROVEINDEX_TAKE_OVER=true
# Each host's own address, and the other one's.
GROVEINDEX_OWN_URL=https://a.index.example.com
GROVEINDEX_PEER=https://b.index.example.com
```

Put a load balancer before them that asks each one's `/readyz`. Either host takes every request. [Two servers](operations.md#two-servers-one-that-takes-over) says what happens when one is lost.

To update, run `docker compose up --detach` on the host whose `/writez` answers 503, wait until its `/readyz` answers 200, then do the same on the other. `update.sh` refuses with this setting: it would run two servers on one folder.

### Change the embedder

An index holds the vectors of the embedders it was built with. A server with another embedder, or with one more space, is not ready, so `update.sh` refuses it. A release that changes a default model does the same; its notes say so.

On the text image, automatic MiniLM reranking turns off while `GROVEINDEX_NEXT_EMBEDDER` is set. Both indexes share the reranker setting.

1. Leave `GROVEINDEX_EMBEDDER` as it is, set `GROVEINDEX_NEXT_EMBEDDER` and `GROVEINDEX_NEXT_EMBEDDER_KEY` in `.env`, and run `./update.sh`.
2. See what it takes, then start it. The server switches by itself once the new table is whole. [Change the embedder](operations.md#change-the-embedder) describes each step.

   ```sh
   gidx reindex --server https://index.example.com
   gidx reindex --server https://index.example.com --start
   ```

3. After the switch, leave both settings as they are. `gidx reindex --back` goes back.
4. When you are satisfied, run `gidx reindex --finish`. Then set `GROVEINDEX_EMBEDDER` and its key to the new embedder, take `GROVEINDEX_NEXT_EMBEDDER` and its key out, and run `./update.sh`.

### Make the disk or the machine bigger

The index, the disk and the machine are separate: either can grow, and the index stays.

**The disk.** Keep the index on a volume of its own, which most providers can enlarge while it is in use. Mount it, for example at `/mnt/index`, and list it in `/etc/fstab`, so that it is mounted before Docker starts after a restart. Give the server a folder on it before the first start:

```sh
sudo install --directory --owner 10001 /mnt/index/data
echo "GROVEINDEX_DATA=/mnt/index/data" >> .env
```

To enlarge it later, enlarge the volume at the provider, then the file system on it. `lsblk --fs` shows the device and the file system:

```sh
sudo resize2fs /dev/sdb          # ext4
sudo xfs_growfs /mnt/index       # XFS
```

If the volume has a partition table, enlarge the partition first, with `sudo growpart /dev/sdb 1`. The server sees the new space at once and needs no restart. Some providers want the volume unmounted first: run `docker compose stop groveindex` before, and `docker compose up --detach --wait` after. A volume cannot be made smaller.

To move an index from the `index` volume to such a folder, finish an interrupted update first by running `./update.sh` again. Then stop the server and copy the index. The volume's name starts with the name of the recipe's folder, here `docker`; `docker volume ls` shows it.

```sh
docker compose stop groveindex
sudo mkdir -p /mnt/index/data
sudo cp -a "$(docker volume inspect --format '{{.Mountpoint}}' docker_index)/." /mnt/index/data/
echo "GROVEINDEX_DATA=/mnt/index/data" >> .env
docker compose up --detach --wait
```

The old volume still holds every document. Once the server answers from the new place, delete it:

```sh
docker volume rm docker_index
```

**The machine.** Run `docker compose stop`, change the machine's size at the provider, start it, and run `docker compose up --detach --wait`. The server reads the memory and the processors it has at each start, and [sizes its caches](operations.md#memory) to them. Nothing answers while the machine is off.

## On Cloudflare

The template in [`deploy/cloudflare`](https://github.com/clockgrove/groveindex/tree/main/deploy/cloudflare) is a Worker in front of a Container that a Durable Object runs. The server is [always on](#always-on). The index is a folder on the Container's disk, and its [copy in R2](operations.md#a-disk-that-does-not-outlive-the-server) is what stays: a save is answered once R2 has it. It needs a Workers Paid plan, and Node and a running Docker on the machine that deploys.

1. **Get the template** and sign in:

   ```sh
   git clone https://github.com/clockgrove/groveindex
   cd groveindex/deploy/cloudflare
   npm install
   npx wrangler login                 # or set CLOUDFLARE_API_TOKEN
   ```

2. **Make an R2 API token.** In the Cloudflare dashboard, open **R2**, then **Manage API tokens**, and create an Account API token with **Object Read & Write** on all buckets. Keep the page open: it shows the token's two keys and the S3 endpoint once.
3. **Set the endpoint.** In `wrangler.jsonc`, set `GROVEINDEX_COPY_ENDPOINT` to that S3 endpoint, `https://<account id>.r2.cloudflarestorage.com`. `npx wrangler whoami` also prints the account id. Every [setting](#settings) that is not a secret can be a variable there. Choose [the region](#choose-a-region) and [the size](#size-and-cost) now if the template's are not yours: `wnam` and `standard-4`.
4. **Fill in the secrets.** `.dev.vars.example` lists every one. Copy it, and never commit the copy:

   ```sh
   cp .dev.vars.example secrets.env
   ```

   | Line | Value |
   | --- | --- |
   | `GROVEINDEX_CONFIG_JSON` | `{"keys":[<entry>]}`, with the `entry` of [your key](#make-a-key) |
   | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | The R2 token's two keys |

5. **Deploy:**

   ```sh
   npm run deploy -- --secrets-file secrets.env
   ```

6. **[Check it](#check-it)** at the `workers.dev` address the deploy prints. The first request with a key also starts the server.

The deploy first checks that the images in the `Dockerfile` are as new as the template needs, and stops with nothing changed when they are not. It creates the bucket, the Durable Objects and the Container. It needs no dashboard, and running it again [updates them](#updates). The server then starts by itself, which can take 15 minutes, or at once with the first request that carries a key: [Check it](#check-it) sends one. A first start can take longer than a request waits: it is then answered 503 `unavailable`, so send it again.

The Worker checks the key or token of every request before it passes it on. Without one the answer is 401.

### Always on

The server runs until you delete it. The Durable Object looks after it with an alarm every minute, a cron trigger sets that alarm again should it be lost, and:

- **It starts the server again when it stops**, as soon as it does: after a crash, for want of memory, or when Cloudflare restarts the machine, which it does without a warning. The new server takes the index over in the bucket and downloads it; nothing that was answered is lost with the old disk. Requests wait up to 30 seconds for it, and then get 503 `unavailable`. A large index takes longer to download: in [our runs](bench.md#measured-on-cloudflare) of the full image on `standard-4`, the first search was answered 14 seconds after a kill with 1,000 documents, 30 with 10,000, and 71 to 129 with 100,000.
- **It repairs a damaged index.** A server that finds a file of its index missing or unreadable ends, and the next one [restores the index from the bucket](operations.md#a-damaged-index).
- **It waits longer after each start that fails**, from 2 seconds up to a minute, and starts over with 2 seconds once a server stayed up for 10 minutes, or when you deploy a change. So a server with a wrong setting is not started over and over. The Worker's log says why it stopped.

No request can stop the server. `status` answers `server`: in `restarts`, how many times it stopped by itself and was started again since the last update, and in `region` and `location`, where it runs.

The Container uses Cloudflare's [`durable_object` scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/), which is in public beta. The other policy, `default`, is deprecated. For you that means: Cloudflare may still change how it works, and then the server needs a newer version of the template. The index in the bucket does not depend on it.

### A second server

Without one, a lost Container is started again and downloads the index first, and searches wait meanwhile. With `"GROVEINDEX_TAKE_OVER": "true"` in `wrangler.jsonc`, a second Container runs all the time, answers searches when the first cannot, and [takes the index over](operations.md#two-servers-one-that-takes-over) by itself. It costs as much as the first one. `GROVEINDEX_OWN_URL` is not needed: the Worker sends each request to the server that can answer it.

To turn it off, set it to `"false"` and deploy: the new server takes the index over as in any update, and the second one stops. Keep the value until that is done. A server without any value does not take such an index over.

### Updates

When a deploy changes the image, the size, a setting or a secret, a second server starts beside the one that serves, within a minute of the deploy. Then:

1. **The old server goes on** while the new one downloads the index from the bucket, follows it, and loads its models (`/readyz`).
2. **The new one takes all requests.** Searches have no gap. The old one finishes the requests it has, for up to `GROVEINDEX_STOP_TIMEOUT`, and stops.
3. **The new one takes the index over** once the old one has stopped, from the record it holds, so it has every save that was answered. Until then a save gets 409 `store_locked`: send it again.

A deploy also cuts off the requests that are under way at that moment, even one that changes nothing. The Worker sends a search or another read once more by itself. A write gets 503 `unavailable`: it may have been done, so repeat it.

**An update that fails leaves the old server as it was.** When the new server is not ready within 10 minutes, it is stopped, and the old one goes on with its own image and settings, also after a restart. `status` then says when, in `server.failedUpdate`, and the Worker's log says why the new server stopped. Correct the cause and deploy again. A gradual deployment that lasts over 10 minutes can also leave the update undone, until the next deploy.

[In your own Worker](#in-your-own-worker), `await groveIndex(env).deployment()` returns the Worker version ID in `deploy` and a `state`. It reads the router's choice without starting a server or advancing an update. Keep the cron trigger running. If you show the result outside the Worker, put it behind your own sign-in.

- `pending` means the router has yet to select or begin updating to this version.
- `updating` means the replacement is getting ready.
- `serving` means the selected server matches the deploy, including when nothing changed. A write may still have to wait for the handoff.
- `failed` means the old server stays. `at` is the time in `server.failedUpdate`. The last check gives the `reason` — `stopped` (with numeric `exitCode` when known), `running` (still running but unready), `unreachable` or `version-mismatch`. If that detail is unavailable, including after the router loses its memory, `timeout` means the server missed the readiness deadline.

For example, check up to 180 times for the version ID you deployed, ignoring answers from an earlier deploy.

```ts
import { groveIndex } from "@clockgrove/groveindex/cloudflare";

async function waitForDeploy(env: Env, expected: string) {
  const index = groveIndex(env);
  for (let attempt = 0; attempt < 180; attempt++) {
    const result = await index.deployment();
    if (result.deploy === expected) {
      if (result.state === "serving") return result;
      if (result.state === "failed") {
        const code = result.reason === "stopped" ? result.exitCode : undefined;
        throw new Error(`${result.at} ${result.reason} ${code ?? ""}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error("Still waiting for the deployed server");
}
```

The Durable Object keeps the image, the size and the `vars` its server was started with. It does not keep secrets: a restart always uses the ones that were deployed last. So if you deploy a wrong secret and the old server crashes before you correct it, it cannot come back.

**API keys** are checked twice. The Worker uses the deployed ones at once, so a key you took out stops working with the deploy. The server learns new keys when it is replaced: until the switch, a new key can get 401.

**A new major version** only works with a client of the same one: the others get `version_unsupported`. Your [own Worker](#in-your-own-worker) takes both in one deploy, so its client is the new one at once, while the old server still answers. Its searches fail until the new server takes over. If that update fails, they go on failing until you deploy the app's previous version.

**Mixed `embedWords` defaults** can cause a gap even within the same major version. If the old server predates `skipWordEmbedding`, it returns `invalid_input` when [`findAcross`](library.md#search-across-indexes) sends that option for a word search. These searches fail until the new server takes over.

**A new place for the index.** When a deploy changes `GROVEINDEX_COPY` or its endpoint, the new server does not follow the old one: it starts on the new place by itself, with the index it finds there or an empty one. The old server answers and takes saves until the new one is ready, into the old place: a save made there in that time is not in the new index, so send it again after the switch.

**To change the embedder,** deploy with `GROVEINDEX_NEXT_EMBEDDER` and its key beside the embedder in use, and follow [the same steps](#change-the-embedder) as on a Docker host, with a deploy in place of `./update.sh`. A deploy that changes only `GROVEINDEX_EMBEDDER` fails after 10 minutes, as its server never gets ready on the index.

An update costs a second Container, from its start until the old one has stopped: a few minutes, or 10 for one that fails. For `standard-4` that is 1 to 7 cents. The rest of the time there is only one.

### Choose a region

Each write makes requests to the bucket, so the server should run in the same area. `npm run deploy` asks Cloudflare for that, and `status` shows the result. The deploy creates the bucket near `SERVER_LOCATION`, reads where Cloudflare put it, and names that area for the server. A bucket that exists already decides, whatever `SERVER_LOCATION` says. When the deploy cannot tell where the bucket is, it stops.

The template names western North America. Run what calls the server there too, since each search also travels between the two. For another region, set `SERVER_LOCATION` in `wrangler.jsonc` before the first deploy:

| Region | `SERVER_LOCATION` |
| --- | --- |
| Western North America | `wnam` |
| Eastern North America | `enam` |
| Western Europe | `weur` |
| Eastern Europe | `eeur` |
| Asia-Pacific | `apac` |
| Oceania | `oc` |

The area is a wish, not a guarantee, and it places the Durable Object, not the Container. Cloudflare [puts the Durable Object](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint) near it, once, when it is first made. It [chooses a place for the Container](https://developers.cloudflare.com/containers/concepts/placement/) at each start, and that can be another region. `status` says where the server runs, and names the bucket's area as `wantedRegion` when the server is not in it. The server also logs that once, and stays where it is.

In eastern North America, the median time of one read from the bucket was about 40 to 95 ms, depending on the city the Container ran in and on its size.

### With the button

The button needs no terminal, except to [make a key](#make-a-key).

1. Make an R2 API token, as in step 2 [above](#on-cloudflare).
2. Press the button and choose the account and a name for the repository it makes.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/clockgrove/groveindex/tree/main/deploy/cloudflare)

3. Fill in these four, and leave the rest as they are. If you do rename the bucket, name it in `GROVEINDEX_COPY` too: `s3://<bucket>/index`.

   | Field | Value |
   | --- | --- |
   | `GROVEINDEX_COPY_ENDPOINT` | The S3 endpoint, `https://<account id>.r2.cloudflarestorage.com` |
   | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | The token's two keys |
   | `GROVEINDEX_CONFIG_JSON` | `{"keys": [<entry>]}`, with the key's `entry` |

4. Deploy. The server answers at the `workers.dev` address the page ends with. [Send it a request](#check-it) to start it at once.

The button runs the same `npm run deploy`, so the server is asked for in the area of the bucket, also when Cloudflare made the bucket nearest to you.

### Size and cost

`SERVER_SIZE` in `wrangler.jsonc` is the Container's size: `standard-4` by default, the size we recommend for the full image. The full image needs at least `standard-2`, and the slim image also fits `basic`. Change it and deploy again, and the server is replaced. A large index needs more processors to answer fast.

[Measured](bench.md#measured-on-cloudflare) on 2026-12-25 on `standard-4`, with four searches at a time. Milliseconds within which 95% were answered:

| Documents | Words | An example picture |
| ---: | ---: | ---: |
| 1,000 | 668 | 1,517 |
| 10,000 | 505 | 647 |
| 100,000, on a newer machine | 736 | 809 |
| 100,000, on an older, busier one, two runs | 1,402 and 1,744 | 1,887 and 2,296 |

Cloudflare picks the machine at each start, and it offers no choice of the processor, so the same server can be twice as slow or more after a restart. Two of our three runs with 100,000 documents were on such a machine. The [server's metrics](operations.md#metrics) show how long searches take. For steady speed, run it [with Docker](#on-a-docker-host) on a machine whose processors are yours alone. 1,000,000 documents need such a machine too: their index is larger than a Container's disk.

The size sets the largest document the server takes, because reading a large text takes about ten times its size in memory. It also sets the price. A month is for a server that runs all of it:

| `SERVER_SIZE` | Processors | Memory | Disk | Largest document in a put | In a job | A month, without processor time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `basic` | 1/4 | 1 GB | 4 GB | 16 MB | 16 MB | $7 |
| `standard-1` | 1/2 | 4 GB | 8 GB | 64 MB | 64 MB | $28 |
| `standard-2` | 1 | 6 GB | 12 GB | 96 MB | 64 MB | $42 |
| `standard-3` | 2 | 8 GB | 16 GB | 128 MB | 64 MB | $56 |
| `standard-4` | 4 | 12 GB | 20 GB | 192 MB | 64 MB | $83 |

From `standard-3` on, the first save after a pause does not wait for the process that reads the text to start: the server [keeps one ready](server.md#document-conversion-and-ocr). On `standard-4` it then takes about 2 seconds in place of 4.

Memory and disk are paid for all the time, and a processor only while it works: $0.072 an hour, at most $53 a month for each. These are [Cloudflare's prices](https://developers.cloudflare.com/containers/platform/pricing/) for 730 hours. On top come:

- the Workers Paid plan, requests, logs and the bucket.
- the [Durable Object's own time](https://developers.cloudflare.com/durable-objects/platform/pricing/), as it is always active: about 336,000 GB-s a month. The plan includes 400,000 for all Durable Objects of the account, and each million above costs $12.50.
- what the Container sends out, also to the bucket: $0.025 a GB in North America and Europe after 1 TB a month, and [more elsewhere](https://developers.cloudflare.com/containers/platform/pricing/#network-egress).

Disk and memory can also be sized apart. Give each part a number of its own in place of a name:

```jsonc
"SERVER_SIZE": { "vcpu": 1, "memoryMib": 6144, "diskMb": 20000 }
```

Cloudflare allows [at most](https://developers.cloudflare.com/containers/platform/limits/) 8 processors, 24 GiB of memory and 40 GB of disk, and raises that on request. The image counts toward the disk, and the index needs [three times its own size](operations.md#disk-space).

For 100,000 documents, that depends on what they are. Those of [our runs](bench.md#measured-on-cloudflare), texts, images, and a few recordings and videos, take 4.6 GB, so the index needs 14 GB beside the image: use `standard-4`. Recordings and videos have more parts than a text and take more.

On a GitHub runner with 16 GB of memory, the full image was ready 4.7 seconds after its start, with an empty index. After a first save and search the container used 2.6 GiB of memory.

A new size starts a new Container with a new disk. What was on the old disk is gone, as after every restart, and nothing of the index is lost: it is in the bucket.

Unless you select text explicitly, the deploy uses the slim image when `GROVEINDEX_EMBEDDER`, and `GROVEINDEX_NEXT_EMBEDDER` if it is set, name hosted embedders, and the full image otherwise.

### In your own Worker

An app that is a Worker already can run the server itself, and call it without a second Worker or a public address. The package has the template's own Durable Objects, so [Always on](#always-on) and [Updates](#updates) hold here too. A deploy of your app replaces the server only when its image, size, settings or secrets changed.

1. Install the package, and make a bucket in the [area](#choose-a-region) your app is used from:

   ```sh
   npm install @clockgrove/groveindex
   npx wrangler r2 bucket create my-index --location wnam
   npx wrangler r2 bucket info my-index   # the area it is in
   ```

2. Name the server's image in `groveindex/Dockerfile`, with the package's version and [that image's digest](#update):

   ```dockerfile
   FROM ghcr.io/clockgrove/groveindex:<version>@sha256:<digest>
   ```

3. Add this to your `wrangler.jsonc`, beside what each list there has already:

   ```jsonc
   {
     "triggers": { "crons": ["* * * * *"] },
     "containers": [
       {
         "class_name": "GroveIndexServer",
         "scheduling_policy": "durable_object",
         "images": { "server": { "dockerfile": "./groveindex/Dockerfile" } },
         "observability": { "enabled": true }
       }
     ],
     "durable_objects": {
       "bindings": [
         { "name": "GROVEINDEX_SERVER", "class_name": "GroveIndexServer" },
         { "name": "GROVEINDEX_ROUTER", "class_name": "GroveIndexRouter" }
       ],
       "code_update_strategy": { "mode": "immediate" }
     },
     "migrations": [
       { "tag": "groveindex-1", "new_sqlite_classes": ["GroveIndexServer", "GroveIndexRouter"] }
     ],
     "version_metadata": { "binding": "GROVEINDEX_DEPLOY" },
     "vars": {
       "GROVEINDEX_SETTINGS": {
         "SERVER_SIZE": "standard-4",
         "SERVER_LOCATION": "wnam",
         "GROVEINDEX_COPY": "s3://my-index/index",
         "GROVEINDEX_COPY_ENDPOINT": "https://<account id>.r2.cloudflarestorage.com",
         "GROVEINDEX_COPY_REGION": "auto",
         "GROVEINDEX_SAVED_IN_COPY": "true"
       }
     }
   }
   ```

   `GROVEINDEX_COPY` names the bucket that keeps the index. The server's own disk goes with its Container, so leave `GROVEINDEX_SAVED_IN_COPY` on: a save is then answered once the bucket has it. `SERVER_LOCATION` is the area the bucket is in. Every other [setting](#settings) that is not a secret goes beside it. Your `compatibility_date` must be 2024-09-23 or later.

4. Export the two classes from your main file, look after the server each minute, and call it where you need it:

   ```ts
   import { GroveIndexClient } from "@clockgrove/groveindex/client";
   import { groveIndex } from "@clockgrove/groveindex/cloudflare";

   export { GroveIndexRouter, GroveIndexServer } from "@clockgrove/groveindex/cloudflare";

   export default {
     async scheduled({ cron }, env) {
       if (cron === "* * * * *") await groveIndex(env).scheduled();
     },
     async fetch(request, env) {
       const { pathname, searchParams } = new URL(request.url);
       if (pathname === "/search") {
         const client = new GroveIndexClient({
           url: "https://groveindex.internal", // any name: the request stays in this Worker
           key: env.GROVEINDEX_API_KEY,
           fetch: groveIndex(env).fetch,
         });
         return Response.json(await client.find({ words: searchParams.get("words") ?? "" }));
       }
       // For clients elsewhere, which need a key. Without this line the server has no public address.
       if (pathname.startsWith("/v1/")) return groveIndex(env).fetch(request);
       return new Response("Not found", { status: 404 });
     },
   } satisfies ExportedHandler<Env>;
   ```

5. Set the secrets with `npx wrangler secret put <name>`: `GROVEINDEX_CONFIG_JSON`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` for the server, and `GROVEINDEX_API_KEY`, the `secret` of [a key](#make-a-key), for your app. Then run `npx wrangler types` and deploy as you always do. The server starts with the first request your app sends it. Without one it starts when Cloudflare first runs the cron trigger, which took about 16 minutes after the first deploy in our runs, and once more than 20.

`code_update_strategy` holds for all Durable Objects of a Worker. Without it, the server's go on with the old code for up to 5 minutes after a deploy, and an update begins that much later.

The server gets the values it reads from your Worker: every `GROVEINDEX_*` one except `GROVEINDEX_API_KEY`, and also `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID`. If your Worker has `AWS_*` keys or a `version_metadata` binding of its own, give the server its values under the names it knows:

```ts
import { GroveIndexServer as Server } from "@clockgrove/groveindex/cloudflare";

export class GroveIndexServer extends Server {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, {
      ...env,
      AWS_ACCESS_KEY_ID: env.INDEX_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.INDEX_SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN: undefined,
      GROVEINDEX_DEPLOY: env.VERSION,
    });
  }
}
```

### Call it from another Worker

A Worker in the same account reaches the server through a service binding, with no public address:

```jsonc
"services": [{ "binding": "GROVEINDEX", "service": "groveindex" }]
```

```ts
import { GroveIndexClient } from "@clockgrove/groveindex/client";

const client = new GroveIndexClient({
  url: "https://groveindex.internal", // any name: the binding decides where it goes
  key: env.GROVEINDEX_API_KEY,
  fetch: (url, init) => env.GROVEINDEX.fetch(url, init),
});
const { hits } = await client.find({ words: "red lantern" });
```

## Check it

With the key's `secret` in `GROVEINDEX_API_KEY`, and your server's address in place of `index.example.com`:

```sh
export GROVEINDEX_API_KEY=<secret>
curl -s https://index.example.com/healthz -H "Authorization: Bearer $GROVEINDEX_API_KEY" -o /dev/null -w '%{http_code}\n'
printf '# Red lantern\n\nA paper lantern glowing red.\n' > lantern.md
npx @clockgrove/groveindex --server https://index.example.com put lantern.md --id notes/lantern
npx @clockgrove/groveindex --server https://index.example.com find "red lantern"
```

It prints `200`, then what it saved, then the hit. The score depends on the embedder:

```text
200
put: 1 written, 0 unchanged
1. notes/lantern  1.0000  text Red lantern
```

The command line reads the key from `GROVEINDEX_API_KEY`. On Cloudflare every request needs a key or a token, `/healthz` and `/readyz` included; a first request can be answered 503 `unavailable` while the server starts, so send it again. `gidx remove notes/lantern` with the same `--server` deletes the note.

## Verify an image

GitHub signs two statements about each image: the workflow run and commit it was built from, and the list of the packages in it (an SBOM, in SPDX). Check both with the [GitHub CLI](https://cli.github.com), signed in, before you run an image:

```sh
image=ghcr.io/clockgrove/groveindex:<version>@sha256:<digest>
gh attestation verify "oci://$image" --repo clockgrove/groveindex \
  --signer-workflow clockgrove/groveindex/.github/workflows/release.yml
gh attestation verify "oci://$image" --repo clockgrove/groveindex \
  --signer-workflow clockgrove/groveindex/.github/workflows/release.yml \
  --predicate-type https://spdx.dev/Document/v2.3
```

Each command fails unless this repository's release workflow signed that digest. To save the list of packages, add this to the second command:

```sh
  --format json --jq '.[0].verificationResult.statement.predicate' > sbom.spdx.json
```

The list has the system and npm packages, Node.js and FFmpeg. It does not have the models or the headless browser.

The image's FFmpeg is built from the [FFmpeg release](https://ffmpeg.org/releases/) that `deploy/image/Dockerfile` names, under the LGPL 2.1 or later. It has the containers and codecs GroveIndex reads, and no network access. Its source and licence are in the image, in `/opt/ffmpeg`.

## Back up

The index is all there is to back up: the `index` volume on a Docker host, or the folder `GROVEINDEX_INDEX` names. On Cloudflare it is the copy under `GROVEINDEX_COPY`. A server with a copy in a bucket can keep [snapshots](operations.md#snapshots) by itself. [Back up and restore](operations.md#back-up-and-restore) has the steps for a server you can stop.

The server on Cloudflare always runs, so copy the bucket while nothing is written:

1. **Stop sending documents**, and let the jobs you have sent end.
2. **Copy everything** under the path to a new one, with the bucket's keys in the environment. R2 has no object tags, which the AWS CLI asks for when it copies a file in parts. The first line makes it copy files of up to 5 GB whole:

   ```sh
   aws configure set default.s3.multipart_threshold 5GB
   aws s3 sync s3://my-index/index s3://my-index/backup-2026-01-05 --delete \
     --endpoint-url https://<account id>.r2.cloudflarestorage.com --region auto
   ```

3. **Run the same command again.** If it prints nothing, the backup is whole. If it copies or deletes something, the server was still writing: repeat it.

To restore, name the backup's path in `GROVEINDEX_COPY` and deploy. The server moves to it as to any [new place](#updates), and from then on writes there, so copy it first if you want to keep the backup as it is.

## Update

An image is named by its version and its digest. The version says which release it is; the digest decides what runs, so change both together.

1. **Read the [release's notes](https://github.com/clockgrove/groveindex/releases).** They say when an index must be rebuilt.
2. **[Back up the index](#back-up).** An older version may not read an index a newer one has written.
3. **Get the new digest.** Append `-slim` or `-text` to the version for that image.

   ```sh
   docker buildx imagetools inspect ghcr.io/clockgrove/groveindex:<version> --format '{{.Manifest.Digest}}'
   ```

4. **[Verify it](#verify-an-image).**
5. **Name it and start it.**
   - On a Docker host, set `GROVEINDEX_IMAGE` in `.env` to `ghcr.io/clockgrove/groveindex:<version>@sha256:<digest>` and run [`./update.sh`](#update-without-a-gap).
   - On Cloudflare, set the version and digest of all three images in the template's `Dockerfile` and run `npm run deploy -- --secrets-file secrets.env`.
   - In your own Worker, set them in `groveindex/Dockerfile`, install the same version of the package, and deploy. For a [new major version](#updates), choose a quiet time.
6. **[Check it](#check-it).**
7. **[Remove old images](#remove-old-images)** on Cloudflare.

To go back, name the old version and digest again. If that version refuses the index, restore the backup.

### Remove old images

Each deploy with a new digest puts a copy of that image in your Cloudflare account, which holds [50 GB](https://developers.cloudflare.com/containers/platform/limits/) of images. List the server's, oldest first:

```sh
npx wrangler containers images list --filter <your Worker's name>-groveindexserver | sort
```

Do this for one Worker at a time, and keep the last two of each: the one that runs, and the one before it to go back to. Delete each older one by its name and tag:

```sh
npx wrangler containers images delete <repository>:<tag>
```

The list can still name a deleted image for a while. If you went back to an older version, keep its image too: a server whose image is gone cannot start again.
